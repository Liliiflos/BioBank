"""Minimal selection metadata for draw and replacement. No answer data."""
from collections import defaultdict
import re

from fastapi import APIRouter, Depends
from sqlalchemy import func
from sqlalchemy.orm import Session

from .bio_taxonomy import primary_topic_ids, topic_index
from .database import (BioQuestionCitation, BioQuestionOrigin, BioQuestionProfile, BioQuestionTopic,
                       PaperQuestion, Question, get_db, paper_catalog)
from .paper_layout import MAX_PAPER_QUESTIONS
from .question_ordering import sequence_order
from .question_search import source_catalog
from .bio_sources import source_fields

router = APIRouter(prefix="/api/bio/selection")


@router.get("/pool")
def selection_pool(db: Session = Depends(get_db)):
    Catalog = paper_catalog(db)
    tags = defaultdict(list)
    for qid, code, role in db.query(BioQuestionTopic.question_id, BioQuestionTopic.topic_id,
                                    BioQuestionTopic.role).order_by(BioQuestionTopic.position):
        if ((role == "primary" and code in primary_topic_ids()) or
                (role == "secondary" and code in topic_index())):
            tags[qid].append((code, role))
    used = {
        qid for qid, in db.query(PaperQuestion.question_id).distinct()}
    rows = (db.query(Question.id, Question.question_type, Question.source, func.substr(Question.content, 1, 500),
                     BioQuestionOrigin.score, func.coalesce(BioQuestionCitation.year, Catalog.year),
                     func.coalesce(BioQuestionCitation.number, BioQuestionOrigin.number),
                     BioQuestionProfile.has_visual, BioQuestionProfile.group_id, BioQuestionProfile.group_position,
                     BioQuestionProfile.difficulty_estimate["level"].as_string(),
                     Catalog.source, Catalog.source_category, Catalog.institution,
                     BioQuestionCitation.source_category, BioQuestionCitation.institution)
            .outerjoin(BioQuestionOrigin, BioQuestionOrigin.question_id == Question.id)
            .outerjoin(Catalog, Catalog.id == BioQuestionOrigin.paper_id)
            .outerjoin(BioQuestionCitation, BioQuestionCitation.question_id == Question.id)
            .outerjoin(BioQuestionProfile, BioQuestionProfile.question_id == Question.id)
            .order_by(*sequence_order()))
    items = []
    for seq, (qid, kind, source, content, score, year, number, visual, group, group_position, level,
              original, category, institution, shared_category, shared_institution) in enumerate(rows, 1):
        excerpt = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"[\1]", content or "")
        excerpt = " ".join(excerpt.split(r"\begin{choices}")[0].replace("**", "").split())
        if source != original:
            category, institution = shared_category, shared_institution
        items.append(dict(id=qid, seq_num=seq, question_type=kind, source=source, score=score,
                          **source_fields(source, category, institution),
                          year=year, number=number, visual=bool(visual), group=group, group_position=group_position, used=qid in used,
                          difficulty=level or "unrated", excerpt=excerpt[:180],
                          primary=next((code for code, role in tags[qid] if role == "primary"), ""),
                          secondary=[code for code, role in tags[qid] if role == "secondary"]))
    return {"items": items, "cart_limit": MAX_PAPER_QUESTIONS, "source_catalog": source_catalog(db)}
