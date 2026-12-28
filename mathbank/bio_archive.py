"""Classify papers using primary subjects, per-question coverage and rubric levels."""
from collections import Counter, defaultdict
from copy import deepcopy
from decimal import Decimal, ROUND_HALF_UP
import sqlite3

from sqlalchemy import select

from .bio_difficulty import LEVELS, UNRATED


# The four sections used by recent league papers, in catalogue order.
LEAGUE_BLOCKS = (
    ("生物化学", "分子生物学", "细胞生物学"),
    ("微生物学", "植物学", "植物生理学"),
    ("动物学", "生理学", "生态学"),
    ("遗传学", "演化生物学", "生物信息学"),
)


def classify(subjects, levels, coverage=None):
    """Each classified question votes once for each distinct subject it covers."""
    total = sum(subjects.values())
    coverage = subjects if coverage is None else coverage
    # Breadth is measured by primary votes so cross-cutting secondary tags
    # do not turn a focused module into a comprehensive paper.
    substantial = sum(count * 100 >= total * 3 for count in subjects.values() if count)
    leader = max(subjects, key=subjects.get, default=None)
    primary = subjects.get(leader, 0)
    weighted = primary + 2 * coverage.get(leader, 0)
    block = next((group for group in LEAGUE_BLOCKS
                  if total and sum(subjects.get(s, 0) for s in group) * 100 >= total * 80
                  and sum(subjects.get(s, 0) * 100 >= total * 15 for s in group) >= 2), None)
    if not total:
        kind = "unknown"
    elif primary * 100 >= total * 80:
        kind = "single"
    elif block:
        kind = "module"
    elif primary * 3 >= total * 2 and weighted * 100 >= total * 3 * 80:
        kind = "single"
    elif substantial >= 7:
        kind = "comprehensive"
    else:
        kind = "module"

    # Average the four rubric midpoints in exact half-point units.
    rated = sum(levels.get(key, 0) for key, *_ in LEVELS)
    coefficient = None
    level = UNRATED
    if rated:
        doubled = sum(levels.get(key, 0) * (lo + hi) for key, _, lo, hi in LEVELS)
        weight = Decimal(doubled) / (2 * rated * LEVELS[-1][3])
        coefficient = float(weight.quantize(Decimal("0.001"), rounding=ROUND_HALF_UP))
        level = next(key for key, _, _, upper in LEVELS if doubled < (2 * upper + 1) * rated)
    return dict(paper_kind=kind, subject_count=total, substantial_subjects=substantial,
                subject_coverage=dict(sorted(coverage.items(), key=lambda x: -x[1])),
                subject_concentration=round(weighted / (3 * total), 5) if total else None,
                module_subjects=[s for s in block if subjects.get(s, 0) * 100 >= total * 3]
                if block and kind == "module" else [],
                subject_counts=dict(sorted(subjects.items(), key=lambda x: -x[1])),
                rated_count=rated, difficulty_coefficient=coefficient, difficulty_level=level,
                difficulty_counts={key: levels.get(key, 0) for key, *_ in LEVELS})


def cached_projection(db, name, read):
    """Keep one result per projection on the SQLite connection that read it.

    data_version tracks commits by other connections; total_changes sees this
    connection's own writes. Never retain the view of an active transaction.
    """
    conn = db.connection()
    raw = conn.connection.driver_connection
    if not isinstance(raw, sqlite3.Connection) or raw.in_transaction or db.new or db.dirty or db.deleted:
        return read()

    def revision():
        return raw.total_changes, raw.execute("PRAGMA data_version").fetchone()[0]

    key = "biobank.projection." + name
    before = revision()
    cached = conn.info.get(key)
    if cached and cached[0] == before:
        return deepcopy(cached[1])
    result = read()
    if not raw.in_transaction and before == revision():
        conn.info[key] = before, deepcopy(result)
    return result


def _paper_metrics(db, subjects, ids=None):
    """Use the narrow difficulty index instead of fetching each full question row."""
    from .database import BioQuestionOrigin as Origin, BioQuestionTopic as Topic, Question
    conn = db.connection()
    rating_query = select(Question.id, Question.difficulty)
    topics = select(Topic.question_id, Topic.topic_id, Topic.role)
    rows = select(Origin.question_id, Origin.paper_id).order_by(Origin.question_id)
    if ids is not None:
        matches = select(Origin.question_id).where(Origin.paper_id.in_(ids))
        rows = rows.where(Origin.paper_id.in_(ids))
        rating_query = rating_query.where(Question.id.in_(matches))
        topics = topics.where(Topic.question_id.in_(matches))
    ratings = dict(conn.execute(rating_query).all())
    primary = {}
    secondary = defaultdict(set)
    for qid, topic, role in conn.execute(topics):
        if role == "primary":
            primary[qid] = None if qid in primary else subjects.get(topic)
        elif role == "secondary" and topic in subjects:
            secondary[qid].add(subjects[topic])
    discipline_counts, levels, coverage = defaultdict(Counter), defaultdict(Counter), defaultdict(Counter)
    for qid, pid in conn.execute(rows):
        if qid in ratings:
            levels[pid][ratings[qid]] += 1
            if primary.get(qid) is not None:
                discipline_counts[pid][primary[qid]] += 1
                coverage[pid][primary[qid]] += 1
                for name in secondary.get(qid, ()):
                    if name != primary[qid]:
                        coverage[pid][name] += 1
    return {pid: classify(discipline_counts[pid], counts, coverage[pid]) for pid, counts in levels.items()}


def annotate(papers, db, taxonomy, *, whole=False):
    """Compute independent paper metrics before applying question-level filters."""
    ids = [paper["id"] for paper in papers]
    if not ids:
        return
    subjects = {topic["id"]: subject["title"] for subject in taxonomy["disciplines"]
                for topic in subject["topics"]}
    metrics = (cached_projection(db, "paper_subjects", lambda: _paper_metrics(db, subjects))
               if whole else _paper_metrics(db, subjects, ids))
    for paper in papers:
        paper.update(metrics.get(paper["id"]) or classify({}, {}))
