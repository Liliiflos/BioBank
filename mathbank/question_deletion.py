"""Plan a library change against stable question IDs, then apply it in one writer transaction."""
from collections import defaultdict
from dataclasses import dataclass
import hashlib
import hmac
import json
import secrets
import time

from fastapi import HTTPException
from sqlalchemy import func, select, text

from .database import (BioQuestionGroup, BioQuestionOrigin, BioQuestionProfile, BioQuestionTopic,
                       BioSourcePaper, Paper, PaperQuestion, Question, QuestionSourceLabel)
from .question_assets import embedded_question_assets, structured_question_assets
from .question_references import refresh_reference_targets_for_labels


_KEY = secrets.token_bytes(32)
_VALID_SECONDS = 900


def _chunks(values, size=400):
    values = sorted(values)
    for start in range(0, len(values), size):
        yield values[start:start+size]


def _encode(value):
    return json.dumps(value, sort_keys=True, default=str, ensure_ascii=False, separators=(",", ":")).encode()


@dataclass
class Deletion:
    summary: dict
    empty_groups: set
    references: set
    labels: set
    associations: set
    paper_ids: set[str]


def plan(db, payload, *, confirm=False):
    """Include the actual records and dependencies in a short-lived, stateless confirmation."""
    scopes = {"ids", "paper_id", "paper_ids"}
    allowed = scopes | {"delete_archive"} | ({"token"} if confirm else set())
    if not isinstance(payload, dict) or payload.keys() - allowed or len(payload.keys() & scopes) != 1:
        raise HTTPException(422, "请选择题目列表或原卷列表。")
    archive = payload.get("delete_archive", False)
    if type(archive) is not bool or (archive and "ids" in payload):
        raise HTTPException(422, "请从原卷档案选择整卷删除范围。")
    now = int(time.time())
    stamp = now
    stale = HTTPException(409, "题目、题组或关联试卷已变化，请刷新列表后重新确认。")
    if confirm:
        token = payload.get("token")
        if not isinstance(token, str) or len(token) > 100 or not token.isascii() or not token.partition(".")[0].isdigit():
            raise HTTPException(422, "请先核对本次删除范围。")
        stamp = int(token.partition(".")[0])
        if not 0 <= now - stamp <= _VALID_SECONDS:
            raise HTTPException(409, "本次预览已到期，请重新核对删除范围。")
    fingerprint = hmac.new(_KEY, str(stamp).encode(), hashlib.sha256)
    selected = set()
    archives = {}
    if "ids" not in payload:
        raw = [payload["paper_id"]] if "paper_id" in payload else payload["paper_ids"]
        if (not isinstance(raw, list) or not raw or
                any(not isinstance(pid, str) or not 0 < len(pid) <= 96 or not pid.strip() for pid in raw)):
            raise HTTPException(422, "请勾选至少一份有效的原卷。")
        selected = set(raw)
        ids = []
        # Archive IDs are the authority, including zero-question snapshots.
        # Fetch metadata only and hold the same transaction across all chunks.
        src = BioSourcePaper
        origin = BioQuestionOrigin
        for chunk in _chunks(selected):
            for row in (db.query(src.id, src.digest, src.title, src.year, src.source)
                        .filter(src.id.in_(chunk)).order_by(src.id)):
                fingerprint.update(_encode(list(row)))
                archives[row.id] = dict(id=row.id, title=row.title, year=row.year, source=row.source, count=0)
            if any(pid not in archives for pid in chunk):
                raise HTTPException(404, "原卷档案已更新，请刷新列表。")
            for pid, qid in (db.query(origin.paper_id, origin.question_id)
                             .filter(origin.paper_id.in_(chunk))):
                ids.append(qid)
                archives[pid]["count"] += 1
        ids.sort()
        if not ids and not archive:
            raise HTTPException(422, "所选原卷在题库中共有 0 题，可选择删除原卷档案。")
    else:
        raw = payload["ids"]
        if not isinstance(raw, list) or not raw or any(type(q) is not int or not 1 <= q < 2**63 for q in raw):
            raise HTTPException(422, "请勾选至少一道有效题目。")
        ids = sorted(set(raw))
    targets = set(ids)
    groups, papers, sources = set(), set(), set(selected)
    refs, labels, associations = set(), set(), set()
    table = Question.__table__
    for chunk in _chunks(ids):
        found = 0
        for row in db.execute(select(table).where(table.c.id.in_(chunk)).order_by(table.c.id)).mappings():
            found += 1
            fingerprint.update(_encode(dict(row)))
            if row["association_group_id"]:
                associations.add(row["association_group_id"])
            refs.update(embedded_question_assets(row["content"], row["answer_markdown"], row["review"]))
            try:
                refs.update(x for x in json.loads(row["image_paths"] or "[]") if isinstance(x, str))
                refs.update(structured_question_assets(row["content_tikz_assets"], row["answer_tikz_assets"],
                                                       legacy_reference=row["tikz_reference_image_path"]))
            except (ValueError, TypeError, RuntimeError):
                # The mandatory backup validates legacy assets before the write.
                pass
        if found != len(chunk):
            raise stale
        origins = db.query(BioQuestionOrigin.question_id, BioQuestionOrigin.paper_id,
                           BioQuestionOrigin.position).filter(BioQuestionOrigin.question_id.in_(chunk))
        for row in origins.order_by(BioQuestionOrigin.question_id):
            fingerprint.update(_encode(list(row)))
            sources.add(row.paper_id)
        topic = BioQuestionTopic
        for row in (db.query(topic.question_id, topic.topic_id, topic.role, topic.position)
                    .filter(topic.question_id.in_(chunk)).order_by(topic.question_id, topic.topic_id)):
            fingerprint.update(_encode(list(row)))
        groups.update(g for (g,) in db.query(BioQuestionProfile.group_id)
                      .filter(BioQuestionProfile.question_id.in_(chunk)) if g is not None)
        papers.update(pid for (pid,) in db.query(PaperQuestion.paper_id)
                      .filter(PaperQuestion.question_id.in_(chunk)))
        labels.update((book, label) for book, label in db.query(QuestionSourceLabel.book_key,
                      QuestionSourceLabel.label_key).filter(QuestionSourceLabel.question_id.in_(chunk)))
    if archive:
        for chunk in _chunks(selected):
            groups.update(g for (g,) in db.query(BioQuestionGroup.id)
                          .filter(BioQuestionGroup.paper_id.in_(chunk)))
    keep_groups = set()
    for chunk in _chunks(groups):
        profile = BioQuestionProfile
        for row in (db.query(profile.group_id, profile.question_id).filter(profile.group_id.in_(chunk))
                    .order_by(profile.group_id, profile.question_id)):
            fingerprint.update(_encode(list(row)))
            if row.question_id not in targets:
                keep_groups.add(row.group_id)
        for group in (db.query(BioQuestionGroup.id, BioQuestionGroup.content, BioQuestionGroup.paper_id)
                      .filter(BioQuestionGroup.id.in_(chunk)).order_by(BioQuestionGroup.id)):
            fingerprint.update(_encode(list(group)))
            if group.id not in keep_groups:
                refs.update(embedded_question_assets(group.content))
            elif archive and group.paper_id in selected:
                raise HTTPException(409, "该卷材料关联到其他试题，请先核对组题归属。")
    affected = []
    for chunk in _chunks(papers):
        rows = defaultdict(list)
        for row in (db.query(PaperQuestion.paper_id, PaperQuestion.question_id, PaperQuestion.score)
                    .filter(PaperQuestion.paper_id.in_(chunk)).order_by(PaperQuestion.paper_id, PaperQuestion.order_index)):
            rows[row.paper_id].append((row.question_id, row.score))
        for pid, name in db.query(Paper.id, Paper.title).filter(Paper.id.in_(chunk)).order_by(Paper.id):
            removed = sum(qid in targets for qid, _ in rows[pid])
            fingerprint.update(_encode([pid, rows[pid]]))
            affected.append(dict(id=pid, title=name, removed=removed, remaining=len(rows[pid])-removed))
    title = next(iter(archives.values()))["title"] if len(archives) == 1 else ""
    result = dict(status="success", count=len(ids), ids=ids, group_count=len(groups), archives=list(archives.values()),
                  partial_group_count=len(keep_groups), source_count=len(sources),
                  archive_title=title, delete_archive=archive, affected_paper_count=len(affected),
                  affected_papers=affected)
    fingerprint.update(_encode(result))
    result["token"] = f"{stamp}.{fingerprint.hexdigest()}"
    if confirm and not hmac.compare_digest(token, result["token"]):
        raise stale
    return Deletion(result, groups - keep_groups, refs, labels, associations, selected)


def _reorder_saved_papers(db, paper_ids, removed_ids):
    for chunk in _chunks(paper_ids):
        by_paper = defaultdict(list)
        for row in (db.query(PaperQuestion.id, PaperQuestion.paper_id, PaperQuestion.order_index, PaperQuestion.score)
                    .filter(PaperQuestion.paper_id.in_(chunk)).order_by(PaperQuestion.paper_id, PaperQuestion.order_index)):
            by_paper[row.paper_id].append(row)
        for paper in db.query(Paper).filter(Paper.id.in_(chunk)):
            rows = by_paper[paper.id]
            paper.total_score = sum(r.score for r in rows)
            # Update in print order. Normal orders start at 1 and only shift down.
            if rows and rows[0].order_index < 1:
                shift = rows[-1].order_index - rows[0].order_index + len(rows) + 1
                db.query(PaperQuestion).filter_by(paper_id=paper.id).update(
                    {PaperQuestion.order_index: PaperQuestion.order_index + shift}, synchronize_session=False)
            patches = [{"pos": i, "rowid": r.id} for i, r in enumerate(rows, 1)
                       if rows[0].order_index < 1 or i != r.order_index]
            if patches:
                db.execute(text("UPDATE paper_questions SET order_index=:pos WHERE id=:rowid"), patches)
            try:
                meta = json.loads(paper.metadata_json or "{}")
            except ValueError:
                continue
            if isinstance(meta, dict):
                for field in ("question_layouts", "solution_spaces"):
                    if isinstance(meta.get(field), dict):
                        meta[field] = {k:v for k,v in meta[field].items() if k not in removed_ids}
                meta.pop("use_signature", None)
                paper.metadata_json = json.dumps(meta, ensure_ascii=False)
        db.flush()


def apply(db, change):
    """Call only under the same write transaction and asset lock as the confirmed plan."""
    ids = change.summary["ids"]
    for chunk in _chunks(ids):
        deleted = db.query(Question).filter(Question.id.in_(chunk)).delete(synchronize_session=False)
        if deleted != len(chunk):
            raise HTTPException(409, "试题列表已变化，请重新核对。")
    for chunk in _chunks(change.empty_groups):
        db.query(BioQuestionGroup).filter(BioQuestionGroup.id.in_(chunk)).delete(synchronize_session=False)
    if change.summary["delete_archive"]:
        for chunk in _chunks(change.paper_ids):
            deleted = db.query(BioSourcePaper).filter(BioSourcePaper.id.in_(chunk)).delete(synchronize_session=False)
            if deleted != len(chunk):
                raise HTTPException(409, "原卷列表已变化，请重新核对。")
    for chunk in _chunks(change.associations):
        singles = [key for (key,) in db.query(Question.association_group_id)
                   .filter(Question.association_group_id.in_(chunk)).group_by(Question.association_group_id)
                   .having(func.count() == 1)]
        if singles:
            db.query(Question).filter(Question.association_group_id.in_(singles)).update(
                {Question.association_group_id: ""}, synchronize_session=False)
    _reorder_saved_papers(db, [p["id"] for p in change.summary["affected_papers"]], set(map(str, ids)))
    for labels in _chunks(change.labels, 300):
        refresh_reference_targets_for_labels(db, labels)
    db.flush()

