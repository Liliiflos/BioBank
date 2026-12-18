"""Canonical biology concepts with a single subject and section per topic."""

from functools import lru_cache
import json

from sqlalchemy import and_, case, func

from .bio_taxonomy_search import search_taxonomy as search_catalog
from .bio_topic_rules import ROLE_WEIGHTS, MAX_SECONDARY_TOPICS, secondary_only, validate_catalog, validate_topic_assignments
from .database import BioQuestionOrigin, BioQuestionTopic, Paper, PaperQuestion, Question
from .paths import PROJECT_ROOT
from .question_search import citation_match, filter_source_labels, question_source_fields


@lru_cache(maxsize=1)
def taxonomy():
    path = PROJECT_ROOT / "bio_taxonomy.json"
    return validate_catalog(json.loads(path.read_text(encoding="utf-8-sig")))


@lru_cache(maxsize=1)
def topic_index():
    return {topic["id"]: topic for discipline in taxonomy()["disciplines"]
            for topic in discipline["topics"]}


@lru_cache(maxsize=1)
def discipline_topics():
    return {discipline["id"]: {topic["id"] for topic in discipline["topics"]}
            for discipline in taxonomy()["disciplines"]}


@lru_cache(maxsize=1)
def section_topics():
    result = {section["id"]: set() for branch in taxonomy()["disciplines"] for section in branch["sections"]}
    for topic in topic_index().values():
        result[topic["section"]].add(topic["id"])
    return result


@lru_cache(maxsize=1)
def primary_topic_ids():
    return frozenset(code for code in topic_index() if not secondary_only(code))


def search_taxonomy(query, *, discipline=None, section=None, limit=8):
    return search_catalog(taxonomy(), query, discipline=discipline, section=section, limit=limit)


def topic_ids_matching_label(keyword):
    """Find tags by canonical title, synonym or original workbook number."""
    term = keyword.casefold()
    selected = {
        topic_id for topic_id, topic in topic_index().items()
        if term == topic_id or any(term in label.casefold() for label in (topic["title"], topic["scope"], topic["requirement"]))
    }
    selected.update(old for old, title in taxonomy().get("legacy_titles", {}).items() if term in title.casefold())
    return selected


def normalize_bio_topics(value):
    labels = validate_topic_assignments(value, topic_index())
    return [{"topic_id": item["id"], "role": item["role"], "position": position}
            for position, item in enumerate(labels)]


def apply_bio_filters(query, *, topic, role, discipline, section=None, year, paper_id, topic_state=None,
                      original_number=None, year_from=None, year_to=None, usage=None, source=None, exclude_source=None):
    if role and role not in ROLE_WEIGHTS:
        raise ValueError("请选择主要或次要知识点。")
    if topic and topic not in topic_index():
        raise ValueError("请选择当前目录中的知识点。")
    if topic_state and topic_state not in {"pending", "classified"}:
        raise ValueError("请选择待复核或已归类。")
    if any(value is not None and not 1 <= value <= 9999 for value in (year, year_from, year_to)):
        raise ValueError("年份应为 1 至 9999 的整数。")
    if year_from is not None and year_to is not None and year_from > year_to:
        raise ValueError("起始年份应早于或等于结束年份。")
    if usage and usage not in {"used", "unused"}:
        raise ValueError("请选择已使用或未使用。")

    topics = {topic} if topic else None
    scopes = (
        (discipline, discipline_topics, "学科"), (section, section_topics, "专题"),
    )
    for code, index, label in scopes:
        if code:
            scope = index().get(code)
            if scope is None:
                raise ValueError(f"请选择当前目录中的{label}。")
            topics = scope if topics is None else topics & scope

    labels = query.session.query(BioQuestionTopic.question_id)
    if topics is not None or role:
        match = labels.filter(BioQuestionTopic.topic_id.in_(topics if topics is not None else topic_index()))
        if role:
            match = match.filter(BioQuestionTopic.role == role)
        query = query.filter(Question.id.in_(match))
    if topic_state:
        invalid_main = and_(BioQuestionTopic.role == "primary", BioQuestionTopic.topic_id.in_(
            [code for code in topic_index() if secondary_only(code)]))
        valid = BioQuestionTopic.role.in_(ROLE_WEIGHTS) & BioQuestionTopic.topic_id.in_(topic_index()) & ~invalid_main
        complete = labels.group_by(BioQuestionTopic.question_id).having(
            func.sum(case((BioQuestionTopic.role == "primary", 1), else_=0)) == 1,
            func.count() <= MAX_SECONDARY_TOPICS + 1,
            func.sum(case((valid, 1), else_=0)) == func.count(),
        )
        classified = Question.id.in_(complete)
        query = query.filter(classified if topic_state == "classified" else ~classified)
    if year is not None or year_from is not None or year_to is not None or original_number:
        query = query.filter(citation_match(year=year, year_from=year_from, year_to=year_to, number=original_number))
    query = filter_source_labels(query, Question.source, source, exclude_source)
    if usage:
        used = (query.session.query(PaperQuestion.id)
                .join(Paper, Paper.id == PaperQuestion.paper_id)
                .filter(PaperQuestion.question_id == Question.id).exists())
        query = query.filter(used if usage == "used" else ~used)
    if paper_id:
        query = query.filter(Question.bio_origin.has(BioQuestionOrigin.paper_id == paper_id))
    return query


def replace_bio_topics(db, question, records):
    if records is None:
        return
    question.bio_topics.clear()
    db.flush()
    question.bio_topics.extend(BioQuestionTopic(**record) for record in records)


def question_bio_fields(question):
    origin = question.bio_origin
    citation = question.bio_citation
    legacy_titles = taxonomy().get("legacy_titles", {})
    labels = []
    for row in question.bio_topics:
        topic = topic_index().get(row.topic_id)
        labels.append({
            "id": row.topic_id,
            "title": topic["title"] if topic else legacy_titles.get(row.topic_id, row.topic_id),
            "discipline": topic.get("discipline") if topic else None,
            "section": topic["section"] if topic else None,
            "needs_review": topic is None or row.role not in ROLE_WEIGHTS or
                            (row.role == "primary" and secondary_only(row.topic_id)),
            "role": row.role,
            "weight": ROLE_WEIGHTS.get(row.role, 0),
        })
    classified = (len(labels) <= MAX_SECONDARY_TOPICS + 1
                  and sum(label["role"] == "primary" for label in labels) == 1
                  and all(not label["needs_review"] for label in labels))
    return {
        "bio_topics": labels,
        "bio_topic_status": "classified" if classified else "pending",
        **question_source_fields(question),
        "source_paper": origin.paper.to_dict() if origin else None,
        "source_year": citation.year if citation else (origin.paper.year if origin else None),
        "original_number": citation.number if citation else (origin.number if origin else None),
        "original_section": origin.section if origin else None,
        "original_order": origin.position if origin else None,
        "score": origin.score if origin else None,
    }
