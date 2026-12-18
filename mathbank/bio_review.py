"""Question-facing figure labels and persisted duplicate review candidates."""

from sqlalchemy import case, or_
from sqlalchemy.dialects.sqlite import insert

from .asset_lifecycle import ASSET_LIFECYCLE_LOCK
from .bio_difficulty import LEVEL_IDS, UNRATED
from .bio_visual import has_visual_material
from .database import BioDuplicatePair, BioQuestionProfile, Question
from .question_duplicate_service import (bio_recall_index, find_indexed_candidates, fingerprint_for_question,
                                         select_visible_question_images, upsert_question_fingerprints)
from .question_references import (_question_occurrences, extract_source_labels, sync_question_references,
                                  sync_question_source_labels)
from .question_ordering import sequence_mapping
from .question_search import question_source_fields


DUPLICATE_SCAN_VERSION = 2
SIGNAL_LABELS = {
    "STEM_MATCH": "题干一致",
    "STEM_NEAR": "设问文字相近",
    "OPTIONS_MATCH": "选项内容一致",
    "OPTIONS_CHANGED": "部分选项改变",
    "POLARITY_CHANGED": "题干否定词有变化",
    "FIGURE_MISSING": "配图存在差异",
    "FIGURE_COUNT_DIFF": "图数不同",
    "EXACT_TEXT": "规范化题干和选项一致",
    "SIMILAR_TEXT": "题面文字相近",
    "SAFE_NORMALIZATION_ONLY": "存在空白或排版差异",
    "FIGURE_EXACT": "题面图片指纹一致",
    "FIGURE_DIFF": "题面图片有差异",
    "TIKZ_DIFF": "绘图内容有差异",
    "VISUAL_SIGNATURE_PENDING": "请核对原始配图",
    "OPTION_ORDER_CHANGED": "选项顺序有变化",
    "OPTION_COUNT_DIFF": "选项数量有差异",
    "ANSWER_DIFF": "答案或解析有差异",
    "TYPE_DIFF": "题型有差异",
    "CRITICAL_MATH_MATCH": "关键数值与公式一致",
    "NUMBER_CHANGED": "题面数值有差异",
    "RELATION_CHANGED": "关系符号有差异",
    "QUANTIFIER_CHANGED": "限定条件有差异",
    "VARIABLE_CHANGED": "变量有差异",
    "OPERATOR_CHANGED": "运算符有差异",
    "MATH_STRUCTURE_CHANGED": "公式结构有差异",
}


def question_has_visual(question):
    if has_visual_material(question.content, question.tikz_code):
        return True
    return bool(select_visible_question_images(
        question.content, question.answer_markdown or "", question.display_image_paths,
        question.content_tikz_assets, review=question.review or "",
    ))


def ensure_profile(question):
    if question.bio_profile is None:
        question.bio_profile = BioQuestionProfile(has_visual=question_has_visual(question))
    return question.bio_profile


def update_visual_profile(question):
    profile = ensure_profile(question)
    profile.has_visual = question_has_visual(question)
    return profile


def question_review_fields(question, *, compact=False):
    profile = question.bio_profile
    estimate = profile.difficulty_estimate if profile else None
    level = estimate.get("level") if isinstance(estimate, dict) else None
    group = profile.group if profile else None
    info = ({"id": group.material_id, "title": group.title, "position": profile.group_position,
             "size": group.expected_count, "source_paper_id": group.paper_id} if group else None)
    paper_fields = {}
    # The cart can already use a compact, standalone result without fetching
    # its detail record. Supply the same print-only caption there as well.
    if not group and getattr(question, "bio_origin", None):
        from .bio_group_text import clean_standalone
        paper_fields["paper_number"] = question.bio_origin.number
        body = clean_standalone(question.content or "", question.bio_origin.number)
        if body != question.content:
            paper_fields["paper_content"] = body
    if group and not compact:
        from .bio_group_text import clean_title, clean_material, clean_child
        from .bio_group_layout import split_group_copy
        info["material"] = group.content
        info["paper_number"] = number = question.bio_origin.number if question.bio_origin else ""
        info["paper_title"] = clean_title(group.title, getattr(question.bio_origin, "section", ""))
        shared, raw = split_group_copy(question.content, group.content, number)
        normalized = clean_material(shared or group.content, number)
        if normalized != group.content:
            info["paper_material"] = normalized
        body = clean_child(raw, number)
        if body != raw or shared != group.content:
            info["paper_body"] = body
    return {
        "has_visual": profile.has_visual if profile else question_has_visual(question),
        "difficulty_estimate": estimate,
        "bio_difficulty": level if level in LEVEL_IDS else UNRATED,
        "possible_duplicate_count": question.possible_duplicate_count or 0,
        "duplicate_review_pending": profile is None or profile.duplicate_scan_version != DUPLICATE_SCAN_VERSION,
        "bio_group": info,
        **paper_fields,
    }


def related_pairs(question_id):
    return or_(BioDuplicatePair.left_id == question_id, BioDuplicatePair.right_id == question_id)


def index_bio_batch(db, questions, *, uploads_dir, url_prefix):
    """Index a newly inserted paper in original order, in the caller's transaction."""
    # BEGIN IMMEDIATE and SQLite-generated ascending IDs mean each new question
    # can see every old question plus exactly the same predecessors as before.
    # Limit the number of full fingerprints held during large paper imports.
    bio_index = bio_recall_index(db)
    for start in range(0, len(questions), 128):
        chunk = questions[start:start + 128]
        current = {q.id: q for q in chunk}
        fingerprints = {q.id: fingerprint_for_question(q, uploads_dir=uploads_dir, url_prefix=url_prefix)
                        for q in chunk}
        upsert_question_fingerprints(db, ((q, fingerprints[q.id]) for q in chunk))
        for q in chunk:
            refresh_duplicate_candidates(db, q, fingerprints[q.id], uploads_dir=uploads_dir, url_prefix=url_prefix,
                                         replace=False, batch_questions=current, fingerprint_cache=fingerprints,
                                         bio_index=bio_index)
        db.flush()
        # New IDs have no old labels or references to retire. Run the existing
        # writers in order whenever the field parsers find something to index.
        for q in chunk:
            if extract_source_labels(q.source):
                sync_question_source_labels(db, q)
            if _question_occurrences(q):
                sync_question_references(db, q)


def refresh_duplicate_candidates(db, question, fingerprint, *, uploads_dir, url_prefix, replace=True,
                                 batch_questions=None, fingerprint_cache=None, bio_index=None):
    profile = ensure_profile(question)
    if replace:
        db.flush()
        db.query(BioDuplicatePair).filter(related_pairs(question.id)).delete(synchronize_session=False)
    candidates = find_indexed_candidates(db, fingerprint, uploads_dir=uploads_dir, url_prefix=url_prefix,
                                         exclude_id=question.id, limit=12, batch_questions=batch_questions,
                                         fingerprint_cache=fingerprint_cache, bio_index=bio_index, stored=True)
    matched = 0
    for candidate in candidates:
        other = candidate.question
        match = candidate.comparison
        # Matching material is common across different subquestions on a paper.
        if (profile.group_id and other.bio_profile and other.bio_profile.group_id == profile.group_id
                and "EXACT_TEXT" not in match.reasons):
            continue
        left_id, right_id = sorted((question.id, other.id))
        reasons = [signal for signal in match.reasons if signal != "CRITICAL_MATH_MATCH" or fingerprint.critical_tokens]
        if not {"EXACT_TEXT", "STEM_MATCH", "STEM_NEAR"}.intersection(reasons):
            reasons.insert(0, "SIMILAR_TEXT")
        evidence = {"classification": match.classification, "score": match.score, "reasons": reasons,
                    "needs_visual_review": match.needs_visual_review}
        statement = insert(BioDuplicatePair).values(left_id=left_id, right_id=right_id, **evidence)
        db.execute(statement.on_conflict_do_update(index_elements=["left_id", "right_id"], set_=evidence))
        matched += 1
    profile.duplicate_scan_version = DUPLICATE_SCAN_VERSION
    return matched


def clear_duplicate_candidates(db, question):
    db.query(BioDuplicatePair).filter(related_pairs(question.id)).delete(synchronize_session=False)
    ensure_profile(question).duplicate_scan_version = 0


def pending_duplicate_backfill(session_factory, *, uploads_dir, url_prefix):
    """Replace obsolete links atomically. Decode figures only for plausible pairs."""
    with ASSET_LIFECYCLE_LOCK, session_factory() as db:
        db.connection().exec_driver_sql("BEGIN IMMEDIATE")
        stale = db.query(Question.id).outerjoin(BioQuestionProfile).filter(
            or_(BioQuestionProfile.question_id.is_(None),
                BioQuestionProfile.duplicate_scan_version != DUPLICATE_SCAN_VERSION)).first()
        if stale is None:
            return
        missing = db.query(Question).outerjoin(BioQuestionProfile).filter(
            BioQuestionProfile.question_id.is_(None)).yield_per(128)
        for row in missing:
            ensure_profile(row)
        db.flush()
        index = bio_recall_index(db)
        db.query(BioDuplicatePair).delete(synchronize_session=False)
        cache = {}
        for qid, item in index.entries.items():
            if not index.matches(item, qid, previous_only=True):
                continue
            q = db.get(Question, qid)
            fp = cache.get(qid) or fingerprint_for_question(q, uploads_dir=uploads_dir, url_prefix=url_prefix)
            if len(cache) < 512:
                cache[qid] = fp
            refresh_duplicate_candidates(db, q, fp, uploads_dir=uploads_dir, url_prefix=url_prefix,
                                         replace=False, batch_questions={}, fingerprint_cache=cache, bio_index=index)
        db.query(BioQuestionProfile).update({BioQuestionProfile.duplicate_scan_version: DUPLICATE_SCAN_VERSION},
                                            synchronize_session=False)
        db.commit()


def duplicate_candidate_items(db, question_id):
    other_id = case((BioDuplicatePair.left_id == question_id, BioDuplicatePair.right_id),
                    else_=BioDuplicatePair.left_id)
    rank = case((BioDuplicatePair.classification == "exact", 3),
                (BioDuplicatePair.classification == "probable", 2), else_=1)
    query = db.query(BioDuplicatePair, Question).join(Question, Question.id == other_id).filter(related_pairs(question_id))
    rows = query.order_by(rank.desc(), BioDuplicatePair.score.desc(), Question.id).limit(100).all()
    numbers = sequence_mapping(db, [item.id for _, item in rows])
    return [{
        "id": item.id, "seq_num": numbers.get(item.id), "content": item.content,
        "source": item.source, **question_source_fields(item),
        "source_paper": item.bio_origin.paper.to_dict() if item.bio_origin else None,
        "source_year": item.bio_citation.year if item.bio_citation else None,
        "original_number": item.bio_citation.number if item.bio_citation else None,
        "classification": match.classification, "similarity": match.score,
        "signals": [SIGNAL_LABELS[reason] for reason in match.reasons if reason in SIGNAL_LABELS],
        "needs_visual_review": match.needs_visual_review,
    } for match, item in rows]
