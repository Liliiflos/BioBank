"""Small, read-only projections for paper coverage and question use."""

from collections import defaultdict

from fastapi import APIRouter, Body, Depends, HTTPException, Query
from sqlalchemy import func
from sqlalchemy.orm import Session

from .bio_taxonomy import primary_topic_ids, topic_index
from .bio_archive import cached_projection
from .paper_layout import MAX_PAPER_QUESTIONS
from .database import (
    BioQuestionOrigin, BioQuestionProfile, BioQuestionTopic, BioSourcePaper,
    Paper, PaperQuestion, Question, get_db, paper_catalog,
)

router = APIRouter(prefix="/api/bio")


@router.get("/questions/{question_id}/usage")
def question_usage(question_id: int, db: Session = Depends(get_db)):
    rows = (
        db.query(Paper.id, Paper.title, Paper.created_at, PaperQuestion.order_index, PaperQuestion.score)
        .join(PaperQuestion, PaperQuestion.paper_id == Paper.id)
        .filter(PaperQuestion.question_id == question_id)
        .order_by(Paper.created_at.desc(), Paper.id.desc())
    )
    return {"papers": [
        {"id": row.id, "title": row.title, "created_at": row.created_at.isoformat() + "Z" if row.created_at else None,
         "position": row.order_index, "score": row.score}
        for row in rows
    ]}


def _recent_papers(db):
    """The dashboard links to three originals, or saved papers in an empty archive."""
    originals = db.query(func.count(BioSourcePaper.id)).scalar()
    saved = db.query(func.count(Paper.id)).scalar()
    if originals:
        rows = db.query(BioSourcePaper.id, BioSourcePaper.title, BioSourcePaper.year).order_by(
            BioSourcePaper.year.desc(), BioSourcePaper.title.desc(), BioSourcePaper.id.desc()).limit(3).all()
        counts = dict(db.query(BioQuestionOrigin.paper_id, func.count()).filter(
            BioQuestionOrigin.paper_id.in_([r.id for r in rows])).group_by(BioQuestionOrigin.paper_id).all())
        items = [dict(key=f"source:{pid}", kind="source", title=title, year=year,
                      count=counts.get(pid, 0)) for pid, title, year in reversed(rows)]
    else:
        rows = db.query(Paper.id, Paper.title, Paper.created_at).order_by(
            Paper.created_at.desc(), Paper.id.desc()).limit(3).all()
        counts = dict(db.query(PaperQuestion.paper_id, func.count()).filter(
            PaperQuestion.paper_id.in_([r.id for r in rows])).group_by(PaperQuestion.paper_id).all())
        items = [dict(key=f"saved:{pid}", kind="saved", title=title, year=created.year if created else None,
                      count=counts.get(pid, 0)) for pid, title, created in reversed(rows)]
    return dict(papers=items, original_count=originals, saved_count=saved)


@router.get("/analysis/papers")
def paper_index(db: Session = Depends(get_db), dashboard: bool = False):
    if dashboard:
        return _recent_papers(db)
    return cached_projection(db, "analysis_papers", lambda: _all_papers(db))


def _all_papers(db):
    Catalog = paper_catalog(db)
    originals = (
        db.query(Catalog, func.count(BioQuestionOrigin.question_id))
        .outerjoin(BioQuestionOrigin, Catalog.id == BioQuestionOrigin.paper_id)
        .group_by(Catalog.id).order_by(Catalog.year, Catalog.title, Catalog.id)
    )
    saved = (
        db.query(Paper.id, Paper.title, Paper.created_at, func.count(PaperQuestion.id))
        .outerjoin(PaperQuestion, Paper.id == PaperQuestion.paper_id)
        .group_by(Paper.id).order_by(Paper.created_at, Paper.id)
    )
    items = [{**paper.to_dict(), "key": "source:" + paper.id,
              "kind": "source", "count": count, "expected": paper.expected_count}
             for paper, count in originals]
    for paper_id, title, created, count in saved:
        items.append({"key": f"saved:{paper_id}", "title": title, "year": created.year if created else None,
                      "created_at": created.isoformat() + "Z" if created else None,
                      "kind": "saved", "count": count, "expected": count})
    return {"papers": items}


@router.post("/analysis/coverage")
def cart_coverage(paper: list[str] = Body(default=[]), cart: list[int] = Body(default=[]),
                  db: Session = Depends(get_db)):
    """Keep large selections out of the URL, preserving GET for older clients."""
    return paper_coverage(paper=paper, cart=cart, db=db)


@router.get("/analysis/coverage")
def paper_coverage(paper: list[str] = Query(default=[]), cart: list[int] = Query(default=[]),
                   db: Session = Depends(get_db)):
    """Compact coverage facts. A shared material counts once per selected subquestion."""
    if len(paper) > 30 or len(cart) > MAX_PAPER_QUESTIONS:
        raise HTTPException(422, f"一次可对比 30 张试卷，试题篮可选 {MAX_PAPER_QUESTIONS} 道题。")
    keys = list(dict.fromkeys(paper))
    source_ids, saved_ids = [], []
    result = {key: [] for key in keys}
    for key in keys:
        kind, _, value = key.partition(":")
        if kind == "source" and 1 <= len(value) <= 96:
            source_ids.append(value)
        elif kind == "saved" and value.isascii() and value.isdecimal() and len(value) <= 18:
            saved_ids.append(int(value))
        else:
            raise HTTPException(422, "请选择原卷或已保存试卷。")
    if source_ids:
        rows = db.query(BioQuestionOrigin.paper_id, BioQuestionOrigin.question_id, BioQuestionOrigin.number,
                        BioQuestionOrigin.score).filter(BioQuestionOrigin.paper_id.in_(source_ids)).order_by(
            BioQuestionOrigin.paper_id, BioQuestionOrigin.position)
        for row in rows:
            result["source:" + row.paper_id].append({"id": row.question_id, "number": row.number, "score": row.score})
    if saved_ids:
        rows = db.query(PaperQuestion.paper_id, PaperQuestion.question_id, PaperQuestion.order_index,
                        PaperQuestion.score).filter(PaperQuestion.paper_id.in_(saved_ids)).order_by(
            PaperQuestion.paper_id, PaperQuestion.order_index)
        for row in rows:
            result[f"saved:{row.paper_id}"].append({
                "id": row.question_id, "number": str(row.order_index), "score": row.score,
            })
    if cart:
        active = {qid for start in range(0, len(cart), 500)
                  for qid, in db.query(Question.id).filter(Question.id.in_(cart[start:start + 500]))}
        result["cart"] = [{"id": qid, "number": str(position), "score": None}
                          for position, qid in enumerate(dict.fromkeys(cart), 1) if qid in active]
    ids = list({item["id"] for values in result.values() for item in values})
    tags = defaultdict(list)
    facts = {}
    index = topic_index()
    for start in range(0, len(ids), 750):
        chunk = ids[start:start + 750]
        profiles = (db.query(Question.id, Question.question_type, BioQuestionProfile.has_visual,
                             BioQuestionProfile.group_id, BioQuestionProfile.difficulty_estimate["level"].as_string())
                    .outerjoin(BioQuestionProfile, BioQuestionProfile.question_id == Question.id)
                    .filter(Question.id.in_(chunk)))
        for qid, kind, visual, group, level in profiles:
            facts[qid] = dict(question_type=kind, visual=visual, group=group, difficulty=level or "unrated")
        rows = db.query(BioQuestionTopic).filter(BioQuestionTopic.question_id.in_(chunk))
        for label in rows.order_by(BioQuestionTopic.position):
            if ((label.role == "primary" and label.topic_id in primary_topic_ids()) or
                    (label.role == "secondary" and label.topic_id in index)):
                tags[label.question_id].append({"id": label.topic_id, "role": label.role})
    for questions in result.values():
        for question in questions:
            question["topics"] = tags[question["id"]]
            question.update(facts.get(question["id"], {}))
    return {"papers": result}


@router.get("/analysis/subjects")
def subject_overview(db: Session = Depends(get_db)):
    """Dashboard counts are distinct bank questions grouped by their primary topic."""
    return cached_projection(db, "dashboard_subjects", lambda: _subject_counts(db))


def _subject_counts(db):
    counts = defaultdict(int)
    index = topic_index()
    primary = primary_topic_ids()
    rows = db.query(BioQuestionTopic.topic_id, func.count()).filter(
        BioQuestionTopic.role == "primary").group_by(BioQuestionTopic.topic_id)
    for topic_id, count in rows:
        if topic_id in primary:
            counts[index[topic_id]["discipline"]] += count
    return {"counts": counts}


@router.get("/analysis/usage-counts")
def usage_counts(db: Session = Depends(get_db)):
    rows = db.query(PaperQuestion.question_id, func.count(func.distinct(PaperQuestion.paper_id))).group_by(
        PaperQuestion.question_id)
    return {"counts": dict(rows.all())}
