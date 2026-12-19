"""Classify archived papers from current primary subjects and rubric levels."""
from collections import Counter, defaultdict
from copy import deepcopy
from decimal import Decimal, ROUND_HALF_UP
import sqlite3

from sqlalchemy import and_, func, select

from .bio_difficulty import LEVELS, UNRATED


def classify(subjects, levels):
    """One vote per question. A 3% threshold discounts incidental topics."""
    total = sum(subjects.values())
    substantial = sum(count * 100 >= total * 3 for count in subjects.values() if count)
    if not total:
        kind = "unknown"
    elif max(subjects.values()) * 100 >= total * 80:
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


def _whole_archive(db, subjects):
    """Use the narrow difficulty index instead of fetching each full question row."""
    from .database import BioQuestionOrigin as Origin, BioQuestionTopic as Topic, Question
    conn = db.connection()
    ratings = {qid: level for qid, level in conn.execute(select(Question.id, Question.difficulty))}
    primary = {}
    for qid, topic in conn.execute(select(Topic.question_id, Topic.topic_id).where(Topic.role == "primary")):
        # The filtered query also ignores multiple primary subjects for one question.
        primary[qid] = None if qid in primary else subjects.get(topic)
    discipline_counts, levels = defaultdict(Counter), defaultdict(Counter)
    rows = select(Origin.question_id, Origin.paper_id).order_by(Origin.question_id)
    for qid, pid in conn.execute(rows):
        if qid in ratings:
            levels[pid][ratings[qid]] += 1
            if primary.get(qid) is not None:
                discipline_counts[pid][primary[qid]] += 1
    return {pid: classify(discipline_counts[pid], counts) for pid, counts in levels.items()}


def annotate(papers, db, taxonomy, *, whole=False):
    """Compute independent paper metrics before applying question-level filters."""
    from .database import BioQuestionOrigin as Origin, BioQuestionTopic as Topic, Question

    ids = [paper["id"] for paper in papers]
    if not ids:
        return
    subjects = {topic["id"]: subject["title"] for subject in taxonomy["disciplines"]
                for topic in subject["topics"]}
    if whole:
        metrics = cached_projection(db, "paper_subjects", lambda: _whole_archive(db, subjects))
        for paper in papers:
            paper.update(metrics.get(paper["id"]) or classify({}, {}))
        return
    # Group by question to keep a malformed legacy topic pair from doubling its weight.
    rows = db.query(Origin.paper_id, Question.difficulty, func.min(Topic.topic_id),
                    func.count(Topic.topic_id)).select_from(Origin).join(
        Question, Question.id == Origin.question_id).outerjoin(
        Topic, and_(Topic.question_id == Origin.question_id, Topic.role == "primary")).filter(
        Origin.paper_id.in_(ids)).group_by(Origin.question_id)
    discipline_counts, levels = defaultdict(Counter), defaultdict(Counter)
    for pid, level, topic, count in rows:
        levels[pid][level] += 1
        if count == 1 and topic in subjects:
            discipline_counts[pid][subjects[topic]] += 1
    for paper in papers:
        pid = paper["id"]
        paper.update(classify(discipline_counts[pid], levels[pid]))
