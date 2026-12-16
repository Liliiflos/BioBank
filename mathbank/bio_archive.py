"""Classify archived papers from current primary subjects and rubric levels."""
from collections import Counter, defaultdict
from decimal import Decimal, ROUND_HALF_UP

from sqlalchemy import and_, func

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


def annotate(papers, db, taxonomy):
    """Compute independent paper metrics before applying question-level filters."""
    from .database import BioQuestionOrigin as Origin, BioQuestionTopic as Topic, Question

    ids = [paper["id"] for paper in papers]
    if not ids:
        return
    subjects = {topic["id"]: subject["title"] for subject in taxonomy["disciplines"]
                for topic in subject["topics"]}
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
