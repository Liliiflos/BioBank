"""Literal question searches over copies with image destinations masked.

Stored text and assets stay untouched. SQLite first checks the original text,
then calls the pure text projection only for fields that could match, so a
search never materializes the library's question/knowledge ORM graphs.
"""

import json
import re
from collections import Counter

from sqlalchemy import and_, case, false, func, or_, select
from sqlalchemy.orm import aliased

from mathbank.question_assets import _HTML_IMAGE_TAG, _IMAGE, image_search_spans
from mathbank.bio_sources import classify_source, source_fields


SQLITE_SEARCH_FUNCTION = "mathbank_search_text"
_SEQUENCE = re.compile(r"(?P<exact>#)?(?P<number>[0-9]+)\Z")
_SQLITE_MAX_INTEGER = (1 << 63) - 1
MAX_SEARCH_RULES = 8
MAX_SEARCH_RULE_KEYWORD = 64
_TEXT_FIELDS = ("content", "answer_markdown", "review", "source", "tags")
_IMAGE_START = re.compile(r"!\[|\\includegraphics|<img", re.IGNORECASE)


def searchable_question_text(value: str | None) -> str:
    """Mask actual image URI targets; keep visible alt text and literal code."""
    source = str(value or "")
    if not _IMAGE_START.search(source):
        return source
    chars = list(source)
    for start, end in image_search_spans(source):
        chars[start:end] = " " * (end - start)
    return "".join(chars)


def _search_candidate(value, keyword):
    """Skip Markdown parsing when an exact hit lies outside every possible image.

    The two image patterns cover all destinations considered by image_search_spans.
    Uncertain matches (alt text, code, case folding) retain the full parser.
    """
    source = str(value or "")
    if not _IMAGE_START.search(source):
        return source
    hit = source.find(keyword)
    if hit >= 0 and "\0" not in source:
        end = hit + len(keyword)
        if not any(m.start() < end and m.end() > hit
                   for pattern in (_IMAGE, _HTML_IMAGE_TAG) for m in pattern.finditer(source)):
            return source
    return searchable_question_text(source)


def register_search_functions(connection) -> None:
    """Register a deterministic, read-only projection on a SQLite connection."""
    connection.create_function(
        SQLITE_SEARCH_FUNCTION, 1, searchable_question_text, deterministic=True,
    )
    connection.create_function(SQLITE_SEARCH_FUNCTION, 2, _search_candidate, deterministic=True)
    # Metadata-free archives retain their original strings, with the same
    # classifier used by the cleaner and the paper selectors.
    connection.create_function("biobank_category", 1, lambda src: classify_source(src)[0], deterministic=True)
    connection.create_function("biobank_institution", 1, lambda src: classify_source(src)[1], deterministic=True)


def literal_text_match(column, keyword: str, *, mask_image_targets=False):
    """Build a literal LIKE, projecting only raw matches when text has images."""
    raw_match = column.contains(keyword, autoescape=True)
    if not mask_image_targets:
        return raw_match
    # CASE guarantees SQLite does not run Python's image parser for every field
    # in every question, unlike an unguarded UDF around each full-text column.
    return case(
        (raw_match, getattr(func, SQLITE_SEARCH_FUNCTION)(column, keyword).contains(keyword, autoescape=True)),
        else_=False,
    )


def _citation_rows():
    """Use the displayed citation, falling back to the archive only for legacy rows."""
    from mathbank.database import BioQuestionCitation as Citation, BioQuestionOrigin as Origin, BioSourcePaper

    current = select(Citation.question_id, Citation.year, Citation.number)
    has_citation = select(Citation.question_id).where(Citation.question_id == Origin.question_id).exists()
    legacy = (select(Origin.question_id, BioSourcePaper.year, Origin.number)
              .join(BioSourcePaper, BioSourcePaper.id == Origin.paper_id)
              .where(~has_citation))
    return current.union_all(legacy).subquery()


def citation_match(*, year=None, year_from=None, year_to=None, number=None):
    from mathbank.database import Question

    rows = _citation_rows()
    ids = select(rows.c.question_id)
    if year is not None:
        ids = ids.where(rows.c.year == year)
    if year_from is not None:
        ids = ids.where(rows.c.year >= year_from)
    if year_to is not None:
        ids = ids.where(rows.c.year <= year_to)
    if number:
        ids = ids.where(rows.c.number == number.strip())
    return Question.id.in_(ids)


def source_choices(values):
    """Keep both presets available even when the matching count is zero."""
    from .bio_sources import SOURCE_PRESETS
    custom = {v.strip() for v in values if v and v.strip()}.difference(SOURCE_PRESETS)
    return [*SOURCE_PRESETS, *sorted(custom, key=str.casefold)]


def question_source_fields(question):
    """Prefer the original paper where the editable citation still matches."""
    origin = question.bio_origin
    meta = (origin.paper if origin and origin.paper.source == question.source else question.bio_citation)
    return source_fields(question.source, getattr(meta, "source_category", None), getattr(meta, "institution", None))


def source_catalog(db, archive=None, *, include_shared=True):
    """Count papers, never questions. Standalone shared citations contribute zero."""
    from mathbank.database import BioQuestionCitation as Citation, Question, paper_catalog

    if archive is None:
        Paper = paper_catalog(db)
        archive = db.query(Paper.source, Paper.source_category, Paper.institution)
    counts = Counter((row.source, *classify_source(row.source, row.source_category, row.institution))
                     for row in archive)
    if include_shared:
        shared = (db.query(Question.source, Citation.source_category, Citation.institution)
                  .join(Citation, Citation.question_id == Question.id)
                  .filter(Citation.source_category.isnot(None)).distinct())
        for source, category, institution in shared:
            counts.setdefault((source, *classify_source(source, category, institution)), 0)
    return [dict(source=source, source_category=category, institution=institution, count=count)
            for (source, category, institution), count in counts.most_common()]


def filter_source_labels(query, column, include=None, exclude=None, *, paper_model=None):
    """Keep exact source matches alongside typed category: and institution: filters."""
    from mathbank.database import BioQuestionCitation, BioQuestionOrigin, BioSourcePaper, Question

    def labels(raw):
        values = [raw] if isinstance(raw, str) else raw or ()
        return {v.strip() for v in values if v and v.strip()}

    allowed, blocked = labels(include), labels(exclude)
    if not allowed and not blocked:
        return query
    source_ids = None
    name = func.trim(func.coalesce(column, ""))
    if any(v.startswith(("category:", "institution:")) for v in allowed | blocked):
        if column.class_ is Question:
            # The paged search rebuilds its query from WHERE predicates only.
            # Confine joins to an ID subquery, including when collecting cart scores.
            origin = aliased(BioQuestionOrigin)
            paper = aliased(BioSourcePaper)
            citation = aliased(BioQuestionCitation)
            source_ids = (select(Question.id).select_from(Question)
                          .outerjoin(origin, origin.question_id == Question.id)
                          .outerjoin(paper, and_(paper.id == origin.paper_id, paper.source == Question.source))
                          .outerjoin(citation, citation.question_id == Question.id).correlate(None))
            category = func.coalesce(paper.source_category, citation.source_category)
            institution = func.coalesce(paper.institution, citation.institution)
        else:
            model = paper_model if paper_model is not None else BioSourcePaper
            category = model.source_category
            institution = model.institution
        brand = case((category.isnot(None), func.coalesce(institution, "")),
                     else_=func.biobank_institution(name))
        group = func.coalesce(category, func.biobank_category(name))

    def match(values):
        tests = []
        raw = {v for v in values if not v.startswith(("category:", "institution:"))}
        if raw:
            tests.append(name.in_(raw))
        categories = {v[9:] for v in values if v.startswith("category:")}
        if categories:
            tests.append(group.in_(categories))
        institutions = {v[12:] for v in values if v.startswith("institution:") and v[12:]}
        if institutions:
            tests.append(brand.in_(institutions))
        return or_(false(), *tests)

    tests = []
    if allowed:
        tests.append(match(allowed))
    if blocked:
        tests.append(~match(blocked))
    if source_ids is not None:
        return query.filter(Question.id.in_(source_ids.where(*tests)))
    return query.filter(*tests)


def bio_filter_options(db):
    """Reuse year and source labels across visits until the library changes."""
    from mathbank.bio_archive import cached_projection

    return cached_projection(db, "bio_filter_options", lambda: _read_filter_options(db))


def _read_filter_options(db):
    from mathbank.database import Question

    citations = _citation_rows()
    pairs = (db.query(Question.source, citations.c.year)
             .outerjoin(citations, citations.c.question_id == Question.id)
             .distinct().all())
    years = {year for _, year in pairs if year is not None}
    return {"years": sorted(years, reverse=True),
            "source_catalog": source_catalog(db),
            "sources": source_choices(source for source, _ in pairs)}


def _text_conditions(keyword, fields=_TEXT_FIELDS):
    from mathbank.database import BioQuestionOrigin, BioQuestionTopic, BioSourcePaper, Question

    conditions = [
        literal_text_match(getattr(Question, field), keyword,
                           mask_image_targets=field in ("content", "answer_markdown", "review"))
        for field in fields
    ]
    if "source" in fields:
        titled = select(BioSourcePaper.id).where(literal_text_match(BioSourcePaper.title, keyword))
        conditions.append(Question.id.in_(select(BioQuestionOrigin.question_id).where(
            BioQuestionOrigin.paper_id.in_(titled))))
        if match := re.fullmatch(r"([0-9]{4})\s*年?", keyword):
            conditions.append(citation_match(year=int(match[1])))
        if match := re.fullmatch(r"原题号[\s:：]*(.+)", keyword):
            conditions.append(citation_match(number=match[1]))
    if "tags" in fields:
        from mathbank.bio_taxonomy import topic_ids_matching_label

        matching_topics = topic_ids_matching_label(keyword)
        if matching_topics:
            conditions.append(Question.id.in_(select(BioQuestionTopic.question_id).where(
                BioQuestionTopic.topic_id.in_(matching_topics))))
    return conditions


def decode_question_search_rule(raw: str):
    if len(raw) > 1024:
        raise ValueError("关键词条件格式过长")
    try:
        return json.loads(raw)
    except (ValueError, RecursionError) as exc:
        raise ValueError("关键词条件格式无效") from exc


def apply_question_search_rules(query, rules):
    """Apply all field-specific literal rules before counting or paginating."""
    if not isinstance(rules, list):
        raise ValueError("关键词条件须为列表")
    if len(rules) > MAX_SEARCH_RULES:
        raise ValueError(f"最多可添加 {MAX_SEARCH_RULES} 条关键词条件")
    for rule in rules:
        if not isinstance(rule, dict) or rule.keys() != {"field", "operator", "keyword"}:
            raise ValueError("关键词条件格式无效")
        field, operator, keyword = rule["field"], rule["operator"], rule["keyword"]
        if field not in ("all", *_TEXT_FIELDS) or operator not in ("include", "exclude"):
            raise ValueError("关键词条件的字段或匹配方式无效")
        if not isinstance(keyword, str) or not 1 <= len(keyword.strip()) <= MAX_SEARCH_RULE_KEYWORD:
            raise ValueError(f"每条关键词条件需输入 1 至 {MAX_SEARCH_RULE_KEYWORD} 个字符")
        if "\0" in keyword or any("\ud800" <= char <= "\udfff" for char in keyword):
            raise ValueError("关键词包含无效字符")
        fields = _TEXT_FIELDS if field == "all" else (field,)
        match = or_(*_text_conditions(keyword.strip(), fields))
        # SQL NULL in an optional field counts as no match, even under exclusion.
        query = query.filter(match if operator == "include" else match.is_not(True))
    return query


def apply_question_search(query, keyword: str | None, *, order_plan=None):
    """Keep plain-number compatibility and make #number a strict display lookup."""
    from mathbank.database import Question
    from mathbank.question_ordering import sequence_order

    keyword = str(keyword or "").strip()
    if not keyword:
        return query
    sequence = _SEQUENCE.fullmatch(keyword)
    target_id = None
    if sequence:
        # Avoid binding arbitrarily large user input as a SQLite OFFSET.
        digits = sequence["number"].lstrip("0") or "0"
        number = int(digits) if len(digits) <= 19 else 0
        if 1 <= number <= _SQLITE_MAX_INTEGER:
            target = query.session.query(Question.id).order_by(
                *sequence_order(order_plan=order_plan)).offset(number - 1).limit(1).first()
            if target:
                target_id = target[0]
        if sequence["exact"]:
            return query.filter(Question.id == target_id if target_id is not None else false())
    conditions = _text_conditions(keyword)
    if target_id is not None:
        conditions.append(Question.id == target_id)
    return query.filter(or_(*conditions))
