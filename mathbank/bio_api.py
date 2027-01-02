"""Local file intake, source-paper archive and original-order export."""

from collections import Counter, OrderedDict
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import sqlite3
import time
import tempfile
from threading import Lock, Timer
from time import monotonic
from typing import Annotated
from urllib.parse import quote
from uuid import uuid4
import zipfile
import zlib

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import Response
from sqlalchemy import func
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from .asset_lifecycle import serialize_asset_lifecycle
from .asset_security import AssetSecurityError, UploadTooLargeError, read_stream_limited, resolve_upload_asset
from .bio_archive import annotate as annotate_archive, cached_projection
from .bio_difficulty import LEVEL_IDS, UNRATED, difficulty_rubric
from .bio_groups import manifest_groups
from .bio_group_layout import FORM_RULES
from .bio_paper import decode_package_images, MARKDOWN_IMAGE, MAX_PACKAGE_BYTES, estimate_for_item, image_ids, question_parts, read_paper_package, replace_images
from .bio_review import duplicate_candidate_items, warm_import_index, begin_import_index, finish_import_index
from .bio_staging import StagedPapers
from . import blocks
from .bio_sources import LEAGUE_SOURCE, source_and_year, source_fields
from .question_search import filter_source_labels, source_choices, source_catalog, question_source_fields
from .bio_taxonomy import normalize_bio_topics, taxonomy
from .bio_visual import package_has_visual
from .database import BioDuplicatePair, BioQuestionCitation, BioQuestionGroup, BioQuestionOrigin, BioQuestionProfile, BioQuestionTopic, BioSourcePaper, Question, get_db, paper_catalog
from .processing_limits import MIB
from .processing_timeouts import WORD_CONVERSION_TIMEOUT_SECONDS
from .runtime_components import find_usable_pandoc


def load_upload(file, *, stage=False):
    try:
        if (getattr(file, "size", None) or 0) > MAX_PACKAGE_BYTES:
            raise UploadTooLargeError()
        raw = read_stream_limited(file.file, MAX_PACKAGE_BYTES)
        if stage:
            return read_paper_package(raw, decode_images=False)
        return read_paper_package(raw)
    except UploadTooLargeError as exc:
        raise HTTPException(413, f"本机单份试卷的处理上限为 {MAX_PACKAGE_BYTES // MIB} MiB。") from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    finally:
        file.file.close()


def normalized_paper(paper):
    source, year = source_and_year(paper["source"], paper["year"])
    return {**paper, "source": source or "手工录入", "year": year}


def _canonical(data):
    # Encode strings independently so a single Chinese heading doesn't widen
    # a hundred megabytes of ASCII image data to multi-byte Unicode.
    buf = io.BytesIO()
    enc = json.JSONEncoder(ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    for token in enc.iterencode(data):
        buf.write(token.encode("utf-8"))
    return buf.getvalue()


def _compatible(archived, package):
    archived["paper"] = normalized_paper(archived["paper"])
    incoming = normalized_paper(package.paper)
    for key in ("source_category", "institution"):
        archived["paper"].pop(key, None)
        incoming.pop(key, None)
    return archived == {**package.data, "paper": incoming}


def _edition(db, package, digest, expected, *, catalog=None):
    """Keep full papers and extracts with a shared source ID independently addressable."""
    original = package.paper["id"]
    existing = (db.query(catalog).filter(catalog.id == original).one_or_none()
                if catalog is not None else db.get(BioSourcePaper, original))
    if existing is None or existing.digest == digest:
        return original
    if _compatible(json.loads(zlib.decompress(existing.package)), package):
        return original
    # The suffix is stable across file names, JSON indentation and order of arrival.
    return original[:76] + "-v-" + expected[:16]


def _selection(raw, count):
    if raw is None:
        return set(range(1, count + 1))
    try:
        values = json.loads(raw)
        if (isinstance(values, list) and 0 < len(values) <= count and
                all(type(i) is int and 1 <= i <= count for i in values) and len(set(values)) == len(values)):
            return set(values)
    except (ValueError, RecursionError):
        pass
    raise HTTPException(422, "请选择卷内有效的题目序号。")


def _selected_members(package, raw):
    selected = _selection(raw, len(package.questions))
    if raw is not None:
        for block in manifest_groups(package.data).values():
            if selected.intersection(block["positions"]):
                selected.update(block["positions"])
    return selected


def package_digest(package):
    """Identify the complete previewed edition, including materials, images and answer keys."""
    data = {**package.data, "paper": normalized_paper(package.paper)}
    # Hash one JSON token at a time. A large base64 payload then stays ASCII
    # instead of being widened to match all the Chinese characters in the paper.
    digest = hashlib.sha256()
    encoder = json.JSONEncoder(ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    for token in encoder.iterencode(data):
        digest.update(token.encode("utf-8"))
    return digest.hexdigest()


def _json_bytes(value):
    """Estimate retained heap space; repeated keys count separately for safety."""
    size = sys.getsizeof(value)
    if isinstance(value, dict):
        size += sum(sys.getsizeof(key) + _json_bytes(part) for key, part in value.items())
    elif isinstance(value, list):
        size += sum(map(_json_bytes, value))
    return size


class _ImportPreviews:
    """Short-lived, single-use validated packages, private to this bank's router."""

    def __init__(self, *, capacity=384 * MIB, limit=64, ttl=600):
        self.capacity, self.limit, self.ttl = capacity, limit, ttl
        self._entries = OrderedDict()
        self._lock = Lock()
        self._used = 0
        self._timer = None

    def _remove(self, token):
        _, size, _, package = self._entries.pop(token)
        self._used -= size
        return package

    def _prune(self):
        now = monotonic()
        while self._entries and next(iter(self._entries.values()))[0] <= now:
            self._remove(next(iter(self._entries)))

    def _schedule(self):
        # One daemon timer also releases abandoned previews while the bank is idle.
        if self._entries and self._timer is None:
            deadline = next(iter(self._entries.values()))[0]
            self._timer = Timer(max(0, deadline - monotonic()), self._expire)
            self._timer.daemon = True
            self._timer.start()

    def _expire(self):
        with self._lock:
            self._timer = None
            self._prune()
            self._schedule()

    def keep(self, package, digest):
        size = _json_bytes(package.data) + sum(len(image.data) + 512 for image in package.images.values())
        if size > self.capacity:
            return None
        with self._lock:
            self._prune()
            while len(self._entries) >= self.limit or self._used + size > self.capacity:
                self._remove(next(iter(self._entries)))
            token = uuid4().hex
            self._entries[token] = (monotonic() + self.ttl, size, digest, package)
            self._used += size
            self._schedule()
            return token

    def take(self, token, expected_digest):
        with self._lock:
            self._prune()
            if token not in self._entries:
                raise HTTPException(410, "预览已过期，请重新提交试卷文件。")
            if self._entries[token][2] != expected_digest:
                raise HTTPException(409, "预览摘要已变化，请重新校验试卷。")
            return self._remove(token)


def summary(package):
    paper = {key: package.paper[key] for key in ("id", "title", "source", "year")}
    paper = normalized_paper(paper)
    paper.update(source_fields(paper["source"], package.paper.get("source_category"), package.paper.get("institution")))
    material = package.materials
    groups = manifest_groups(package.data)
    return {"paper": paper, "question_count": len(package.questions), "group_count": len(groups), "questions": [
        {"number": q["number"], "section": q.get("section", ""), "question_type": q["question_type"],
         "has_visual": package_has_visual(q, material.get(q.get("material_id"), "")),
         "difficulty_estimate": estimate_for_item(q),
         "material_id": q.get("material_id"),
         "group_title": groups.get(q.get("material_id"), {}).get("title")}
        for q in package.questions
    ]}


def import_package(db, package, uploads_dir, uploads_prefix, index_question, *,
                   positions=None, raw=None, edition_digest=None):
    selected = _selected_members(package, positions)
    raw = raw if raw is not None else _canonical(package.data)
    digest = hashlib.sha256(raw).hexdigest()
    archive = zlib.compress(raw, 1)
    # Prepare expensive compression before holding either the filesystem lock
    # or the SQLite writer. Each retry recreates every row and file atomically.
    original_id = package.paper['id']
    deadline = monotonic() + 45
    delay = .08
    while True:
        try:
            with blocks.import_gate:
                result = _write_paper(db, package, uploads_dir, uploads_prefix, index_question,
                                      selected, digest, archive, edition_digest)
                if result[0]:
                    blocks.paper_committed()
                return result
        except OperationalError as exc:
            package.paper['id'] = original_id
            db.rollback()
            code = getattr(exc.orig, "sqlite_errorcode", 0) or 0
            # Python 3.10 in the Windows runtime reports the message only.
            busy = (getattr(sqlite3, "SQLITE_BUSY", 5), getattr(sqlite3, "SQLITE_LOCKED", 6))
            if (code & 255) not in busy and not any(s in str(exc.orig).lower() for s in
                                                    ("database is locked", "database table is locked", "database is busy")):
                raise
            if monotonic() >= deadline:
                raise HTTPException(503, "题库正在同步，请稍后重试这一份试卷。") from exc
            time.sleep(delay)
            delay = min(delay * 2, 1)


@serialize_asset_lifecycle
def _write_paper(db, package, uploads_dir, uploads_prefix, index_question,
                 selected, digest, archive, edition_digest):
    written = []
    new_ids = set()
    try:
        # One writer checks slot identity and commits files, source and questions together.
        db.connection().exec_driver_sql("BEGIN IMMEDIATE")
        index_batch = getattr(index_question, "__dict__", {}).get("index_bio_batch")
        if index_batch:
            begin_import_index(db)
        paper_id = package.paper["id"]
        if edition_digest:
            target_id = _edition(db, package, digest, edition_digest)
            if target_id != paper_id:
                paper_id = package.paper["id"] = target_id
                data = _canonical(package.data)
                digest = hashlib.sha256(data).hexdigest()
                archive = zlib.compress(data, 1)
        paper = db.get(BioSourcePaper, paper_id)
        if paper and paper.digest != digest:
            if not _compatible(json.loads(zlib.decompress(paper.package)), package):
                raise HTTPException(409, "此试卷 ID 已对应一份入库原卷，请核对文件内容。不同版本可使用独立试卷 ID。")
            if "source_category" in package.paper:
                metadata = (package.paper["source_category"], package.paper.get("institution"))
                if paper.source_category and (paper.source_category, paper.institution) != metadata:
                    raise HTTPException(409, "此试卷 ID 已有另一组来源分类，请核对机构与试卷 ID。")
                paper.source_category, paper.institution = metadata
        if paper is None:
            paper = BioSourcePaper(**normalized_paper(package.paper), expected_count=len(package.questions),
                                   digest=digest, package=archive)
            db.add(paper)
            db.flush()
        present = {pos for (pos,) in db.query(BioQuestionOrigin.position).filter_by(paper_id=paper_id)}
        material = package.materials
        groups = {group.material_id: group for group in db.query(BioQuestionGroup).filter_by(paper_id=paper_id)}
        group_positions = {}
        paths = {}
        for mid, entry in manifest_groups(package.data).items():
            if not selected.intersection(entry["positions"]):
                continue
            if mid not in groups:
                groups[mid] = BioQuestionGroup(paper_id=paper_id, material_id=mid, title=entry["title"],
                                               expected_count=len(entry["positions"]), content="")
                db.add(groups[mid])
            elif not all(pos in present for pos in entry["positions"]):
                current = groups[mid].content
                original_refs = [match[1][6:] for match in MARKDOWN_IMAGE.finditer(entry["markdown"])]
                rendered_refs = [match[1] for match in MARKDOWN_IMAGE.finditer(current)]
                if len(original_refs) == len(rendered_refs):
                    for aid, reference in zip(original_refs, rendered_refs):
                        try:
                            resolve_upload_asset(reference, uploads_dir=uploads_dir, url_prefix=uploads_prefix)
                        except AssetSecurityError:
                            continue
                        paths[aid] = reference
            group_positions.update({position: rank for rank, position in enumerate(entry["positions"], 1)})
        db.flush()
        rendered_groups = set()
        # Only opt in for an indexer with an explicit batch implementation.
        # Custom callbacks retain their per-row flush and rollback semantics.
        pending = []
        for position, item in enumerate(package.questions, 1):
            if position in present or position not in selected:
                continue
            mid = item.get("material_id")
            shared = material.get(mid, "")
            estimate = estimate_for_item(item)
            stem, answer = question_parts(item, material=shared)
            refs = sorted(image_ids(stem) | image_ids(answer))
            for aid in refs:
                if aid in paths:
                    continue
                image = package.images[aid]
                name = f"bio-{uuid4().hex}{image.extension}"
                target = Path(uploads_dir) / name
                with target.open("xb") as file:
                    written.append(target)
                    file.write(image.data)
                paths[aid] = f"/{uploads_prefix}/{name}"

            question = Question(content=replace_images(stem, paths), question_type=item["question_type"],
                                source=paper.source, answer_markdown=replace_images(answer, paths),
                                difficulty=estimate["level"] if estimate else item.get("difficulty", "medium"),
                                figure_align="center")
            question.image_paths = [paths[aid] for aid in refs]
            group = groups.get(mid)
            if group and mid not in rendered_groups:
                group.content = replace_images(shared, paths)
                rendered_groups.add(mid)
            question.bio_profile = BioQuestionProfile(has_visual=package_has_visual(item, shared),
                                                       group=group, group_position=group_positions.get(position),
                                                       difficulty_estimate=estimate)
            question.bio_origin = BioQuestionOrigin(paper=paper, position=position, number=item["number"],
                                                    section=item.get("section", ""), score=item.get("score"))
            question.bio_citation = BioQuestionCitation(year=paper.year, number=item["number"].strip())
            question.bio_topics.extend(BioQuestionTopic(**values)
                                       for values in normalize_bio_topics(item["topics"]))
            db.add(question)
            if index_batch:
                pending.append(question)
            else:
                db.flush()
                index_question(db, question)
                new_ids.add(question.id)
        if pending:
            db.flush()
            index_batch(db, pending, uploads_dir=uploads_dir, url_prefix=uploads_prefix)
            new_ids.update(question.id for question in pending)
        duplicates = set()
        for id_column in (BioDuplicatePair.left_id, BioDuplicatePair.right_id):
            ids = list(new_ids)
            for start in range(0, len(ids), 500):
                duplicates.update(row[0] for row in db.query(id_column).filter(id_column.in_(ids[start:start + 500])).distinct())
        if index_batch:
            finish_import_index(db)
        db.commit()
    except Exception:
        db.rollback()
        for path in written:
            path.unlink(missing_ok=True)
        raise
    return len(new_ids), len(present & selected), len(duplicates)


def get_source_paper(db, paper_id):
    paper = db.get(BioSourcePaper, paper_id)
    if paper is None:
        raise HTTPException(404, "原卷记录待导入。")
    return paper


def _original_key(package, paths, include_explanations):
    from itertools import groupby
    from .paper_answers import answer_columns, answer_note, quick_answer, split_answer

    heading = "参考答案与解析" if include_explanations else "参考答案"
    blocks = [f"# {plain_markdown(package.paper['title'])} · {heading}", "## 答案速查表"]
    details, keys = [], []
    for section, group in groupby(package.questions, key=lambda q: q.get("section") or ""):
        entries = []
        texts = []
        for question in group:
            number = str(question["number"])
            answer, explanation = split_answer(question)
            short = quick_answer(answer)
            entries.append((number, short))
            keys.append(short)
            if include_explanations or short == "见下文":
                texts.extend((f"**题号 {plain_markdown(number)}**",
                              "**答案**\n\n" + replace_images(answer or "待补充", paths)))
                if include_explanations and explanation:
                    texts.append("**解析**\n\n" + replace_images(explanation, paths))
        if section:
            blocks.append("### " + plain_markdown(section))
            if texts:
                details.append("### " + plain_markdown(section))
        details.extend(texts)
        width = answer_columns([n for n, _ in entries], [a for _, a in entries])
        table = []
        for start in range(0, len(entries), width):
            pairs = entries[start:start+width]
            for column, header in enumerate(["题号", "答案"]):
                cells = [plain_markdown(p[column]) for p in pairs] + [""] * (width - len(pairs))
                table.append("| " + " | ".join([header, *cells]) + " |")
                if len(table) == 1:
                    table.append("|" + ":---:|" * (width + 1))
        blocks.append("\n".join(table))
    if note := answer_note(keys):
        blocks.append(note)
    if details:
        blocks.append("## 逐题答案与解析" if include_explanations else "## 详细答案")
        blocks.extend(details)
    return "\n\n".join(blocks) + "\n", paths


def original_markdown(package, *, answers, include_explanations=True):
    paper = package.paper
    experiments_only = bool(package.questions) and all(
        q["question_type"] == "experimental" for q in package.questions
    )
    paths = {aid: f"images/{aid}{img.extension}" for aid, img in package.images.items()}
    if answers:
        return _original_key(package, paths, include_explanations)
    title = [f"# {plain_markdown(paper['title'])}", f"来源 · {plain_markdown(paper['source'])}"]
    if paper["year"] is not None:
        title.append(f"年份 · {paper['year']}")
    if paper.get("instructions"):
        title.append(replace_images(paper["instructions"], paths))
    elif experiments_only:
        title.append(f"本卷共 {len(package.questions)} 项实验。" + FORM_RULES["experimental"])

    body = []
    section = ""
    previous_material = None
    materials = package.materials
    groups = manifest_groups(package.data)
    for question in package.questions:
        label = question.get("section", "")
        if experiments_only and re.fullmatch(r"\s*(?:[一1][、.．]\s*)?实验题\s*[:：]?\s*", label or ""):
            label = ""
        if label != section:
            section = label
            previous_material = None
            if label:
                body.append(f"## {plain_markdown(label)}")
        mid = question.get("material_id")
        if mid and mid != previous_material:
            body.append(f"### {plain_markdown(groups[mid]['title'])}")
            body.append(replace_images(materials[mid], paths))
        previous_material = mid
        stem, _ = question_parts(question, standalone=True)
        number = plain_markdown(question["number"])
        caption = f"题号 {number}"
        body.extend((caption, replace_images(stem, paths)))
    blocks = title + body
    return "\n\n".join(blocks) + "\n", paths


def plain_markdown(value):
    return "".join("\\" + char if char in r"\`*_{}[]<>()#+-.!|$" else char for char in value)


def original_word(package, *, answers, include_explanations=True):
    runtime = find_usable_pandoc()
    if runtime is None:
        raise HTTPException(503, "原卷 Word 导出需要 Pandoc。可在组卷的 Word 导出中准备组件。")
    pandoc = str(runtime[0])
    content, paths = original_markdown(package, answers=answers, include_explanations=include_explanations)
    with tempfile.TemporaryDirectory(prefix="biobank-original-") as directory:
        root = Path(directory)
        (root / "images").mkdir()
        for aid, path in paths.items():
            (root / path).write_bytes(package.images[aid].data)
        allowed = set(paths.values())
        try:
            parsed = subprocess.run([pandoc, "-f", "markdown+tex_math_single_backslash-raw_html-raw_tex", "-t", "json"],
                                    input=content.encode("utf-8"), capture_output=True, check=True,
                                    timeout=WORD_CONVERSION_TIMEOUT_SECONDS, cwd=root)
            # Pandoc resolves Markdown reference-style images too. Constrain all
            # resolved targets to the package before invoking the document writer.
            stack = [json.loads(parsed.stdout)]
            while stack:
                node = stack.pop()
                if isinstance(node, list):
                    stack.extend(node)
                elif isinstance(node, dict):
                    if node.get("t") == "Image" and node["c"][2][0] not in allowed:
                        raise HTTPException(422, "请将原卷中的每幅图写成规范的资源引用。")
                    stack.extend(node.values())
            converted = subprocess.run([pandoc, "-f", "json", "-t", "docx", "-o", "-", "--resource-path", str(root)],
                                       input=parsed.stdout, capture_output=True, check=True,
                                       timeout=WORD_CONVERSION_TIMEOUT_SECONDS, cwd=root)
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            raise HTTPException(500, "Word 转换遇到异常，可下载原卷 Markdown 和附图。") from exc
    from .word_export_helper import format_original_word
    return format_original_word(converted.stdout)


def download(content, media_type, filename):
    return Response(content, media_type=media_type, headers={
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename, safe='')}",
        "Cache-Control": "no-store",
    })


def _printable_original(db, paper):
    """Use the corrected shared passages for print while preserving the stored JSON and digest."""
    from .bio_groups import hydrate_package
    package = read_paper_package(zlib.decompress(paper.package), validate=False)
    package.data = hydrate_package(package.data, db.connection().connection.driver_connection)
    return package


def create_bio_router(*, uploads_dir, uploads_prefix, index_question, schedule_export):
    router = APIRouter(prefix="/api/bio")

    @router.get("/taxonomy")
    def get_taxonomy():
        return taxonomy()

    @router.get("/taxonomy/search")
    def taxonomy_search(q: str = "", discipline: str | None = None, section: str | None = None):
        from .bio_taxonomy import search_taxonomy

        try:
            return {"items": search_taxonomy(q[:300], discipline=discipline, section=section)}
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc

    @router.get("/difficulty-rubric")
    def get_difficulty_rubric():
        return difficulty_rubric()

    @router.get("/questions/{question_id}/duplicates")
    def question_duplicates(question_id: int, db: Session = Depends(get_db)):
        question = db.get(Question, question_id)
        if question is None:
            raise HTTPException(404, "题库中尚待收录该试题。")
        from .question_ordering import sequence_mapping
        current = {"id": question.id, "seq_num": sequence_mapping(db, [question.id]).get(question.id),
                   "source": question.source, "content": question.content, **question_source_fields(question),
                   "source_paper": question.bio_origin.paper.to_dict() if question.bio_origin else None,
                   "source_year": question.bio_citation.year if question.bio_citation else None,
                   "original_number": question.bio_citation.number if question.bio_citation else None}
        return {"current": current, "items": duplicate_candidate_items(db, question_id),
                "count": question.possible_duplicate_count}

    previews = _ImportPreviews()
    staging = StagedPapers()

    @router.post("/import/discard")
    def discard_import(tokens: dict[str, list[str]]):
        staging.discard(tokens.get("tokens", []))
        return {"status": "success"}

    @router.post("/import/preview")
    def preview_import(file: UploadFile = File(...), keep_preview: Annotated[bool, Form()] = False,
                       stage: Annotated[bool, Form()] = False, db: Session = Depends(get_db)):
        package = load_upload(file, stage=stage)
        if stage:
            raw = _canonical(package.data)
            digest = hashlib.sha256(raw).hexdigest()
            expected = digest if package.paper == normalized_paper(package.paper) else package_digest(package)
            # Every selected position belongs to the original edition, including
            # positions omitted in a prior partial import.
            catalog = paper_catalog(db)
            paper_id = _edition(db, package, digest, expected, catalog=catalog)
            stored = db.query(catalog.digest).filter(catalog.id == paper_id).one_or_none()
            positions = [i for i, in db.query(BioQuestionOrigin.position).filter_by(
                paper_id=paper_id).order_by(BioQuestionOrigin.position)] if stored else []
            complete = positions == list(range(1, len(package.questions) + 1))
            if complete and paper_id != package.paper["id"]:
                data = {**package.data, "paper": {**package.paper, "id": paper_id}}
                if stored.digest != hashlib.sha256(_canonical(data)).hexdigest():
                    raise HTTPException(409, "此试卷版本编号已有其他内容，请核对原卷。")
            db.rollback()  # Release the reader before any pixel work.
            result = {**summary(package), "package_digest": expected, "staged": True,
                      "existing_positions": positions}
            if paper_id != package.paper["id"]:
                result["original_id"] = package.paper["id"]
                result["paper"]["id"] = paper_id
            for i, (q, item) in enumerate(zip(result["questions"], package.questions), 1):
                stem = MARKDOWN_IMAGE.sub("〔图〕", item["stem"][:800])
                q.update(position=i, excerpt=" ".join(stem.split())[:180])
            if not complete:
                if getattr(index_question, "__dict__", {}).get("index_bio_batch"):
                    warm_import_index(db.get_bind())
                try:
                    package = decode_package_images(package)
                except ValueError as exc:
                    raise HTTPException(422, str(exc)) from exc
                token = staging.keep(package, expected, raw)
                if token:
                    result["preview_token"] = token
            return result

        digest = package_digest(package)
        result = {**summary(package), "package_digest": digest}
        if keep_preview:
            token = previews.keep(package, digest)
            if token:
                result["preview_token"] = token
        return result

    @router.post("/import")
    def import_paper(background_tasks: BackgroundTasks, file: Annotated[UploadFile | None, File()] = None,
                     db: Session = Depends(get_db), expected_digest: Annotated[str | None, Form()] = None,
                     preview_token: Annotated[str | None, Form()] = None,
                     positions: Annotated[str | None, Form()] = None, stage: Annotated[bool, Form()] = False):
        raw = None
        if preview_token is not None:
            if file is not None:
                raise HTTPException(422, "请单独提交预览凭证或试卷文件。")
            if preview_token.startswith("stage-"):
                package, raw = staging.take(preview_token, expected_digest)
                stage = True
            else:
                package = previews.take(preview_token, expected_digest)
        else:
            if file is None:
                raise HTTPException(422, "请选择试卷文件。")
            package = load_upload(file)
            if expected_digest is not None and expected_digest != package_digest(package):
                raise HTTPException(409, "文件内容已变化，请重新选择文件。")
        source_id = package.paper["id"]
        imported, existing, duplicates = import_package(
            db, package, uploads_dir, uploads_prefix, index_question, positions=positions,
            raw=raw, edition_digest=expected_digest if stage else None)
        if imported:
            schedule_export(background_tasks, operation="bio_paper_import")
        result = {**summary(package), "imported": imported, "existing": existing, "duplicate_questions": duplicates}
        if stage or positions is not None:
            result["selected_positions"] = sorted(_selected_members(package, positions))
            if source_id != package.paper["id"]:
                result["original_id"] = source_id
        return result

    def paper_metrics(papers, db, item_type, item_difficulty, visual, topic_path, topic_role, *, whole):
        """Count each matching question once even if several of its topics match."""
        if not papers:
            return
        origin = BioQuestionOrigin
        profile = BioQuestionProfile
        topic = BioQuestionTopic
        indexed = {p["id"]: p for p in papers}
        in_archive = origin.paper_id.in_(list(indexed))
        annotate_archive(papers, db, taxonomy(), whole=whole)
        for p in papers:
            p.update(total_score=None, visual_count=0)
        counts = db.query(
            origin.paper_id, func.count(origin.score), func.sum(origin.score),
            func.count(profile.question_id),
        ).outerjoin(profile, (profile.question_id == origin.question_id) & profile.has_visual.is_(True)
        ).group_by(origin.paper_id)
        if not whole:
            counts = counts.filter(in_archive)

        def read_counts():
            return [tuple(row) for row in counts]

        totals = cached_projection(db, "paper_totals", read_counts) if whole else read_counts()
        for pid, scored, score, visuals in totals:
            if pid not in indexed:
                continue
            p = indexed[pid]
            if scored == p["expected_count"] and scored == p["question_count"] and score is not None:
                p["total_score"] = round(score, 6)
            p["visual_count"] = visuals or 0

        if not any((item_type, item_difficulty, topic_path, topic_role, visual is not None)):
            return
        matches = db.query(origin.paper_id, origin.question_id).filter(in_archive)
        if item_type or item_difficulty:
            matches = matches.join(Question, Question.id == origin.question_id)
            if item_type:
                matches = matches.filter(Question.question_type == item_type)
            if item_difficulty:
                matches = matches.filter(Question.difficulty == item_difficulty)
        if visual is not None:
            matches = matches.outerjoin(profile, profile.question_id == origin.question_id).filter(
                func.coalesce(profile.has_visual, False) == visual)
        if topic_path or topic_role:
            if topic_path and not re.fullmatch(r"\d{1,4}(?:\.\d{1,4}){0,2}", topic_path):
                raise HTTPException(422, "知识点编号格式错误。")
            topics = db.query(topic.question_id).filter(
                topic.role.in_([topic_role] if topic_role else ["primary", "secondary"]))
            if topic_path:
                topics = topics.filter((topic.topic_id == topic_path) | topic.topic_id.startswith(topic_path + "."))
            matches = matches.filter(origin.question_id.in_(topics))
        for p in papers:
            p["matching_ids"] = []
        for pid, qid in matches:
            indexed[pid]["matching_ids"].append(qid)

    @router.get("/papers")
    def source_papers(year: int | None = None, source: str | None = None, year_from: int | None = None,
                      year_to: int | None = None, title: str = "", sort: str = "year_desc",
                      source_exact: bool = False, unknown_year: bool = False,
                      metrics: bool = False, item_type: str = "", item_difficulty: str = "",
                      paper_kind: str = "", paper_level: str = "",
                      coefficient_min: float | None = None, coefficient_max: float | None = None,
                      visual: bool | None = None, topic_path: str = "", topic_role: str = "",
                      bio_source: list[str] | None = Query(None), bio_exclude_source: list[str] | None = Query(None),
                      db: Session = Depends(get_db)):
        interval = year_from is not None or year_to is not None
        if sum((year is not None, interval, unknown_year)) > 1:
            raise HTTPException(422, "请选用单年、年份区间或年份待补中的一项。")
        if any(value is not None and not 1 <= value <= 9999 for value in (year, year_from, year_to)):
            raise HTTPException(422, "年份范围为 1 至 9999。")
        if year_from is not None and year_to is not None and year_from > year_to:
            raise HTTPException(422, "请选择早于或等于结束年份的起始年份。")
        if len(title) > 200:
            raise HTTPException(422, "请输入 200 字以内的卷名。")
        Catalog = paper_catalog(db)
        newest = (Catalog.year.is_(None), Catalog.year.desc())
        ordering = {
            "year_desc": newest,
            "year_asc": (Catalog.year.is_(None), Catalog.year.asc()),
            "title_asc": (Catalog.title.collate("NOCASE"), *newest),
            "count_desc": (Catalog.expected_count.desc(), *newest),
        }
        difficulty_sort = sort in ("difficulty_desc", "difficulty_asc")
        if difficulty_sort:
            ordering[sort] = newest
        if sort not in ordering:
            raise HTTPException(422, "请选择年份、卷名、难度系数或原卷题量排序。")
        if paper_kind not in ("", "single", "module", "comprehensive", "unknown"):
            raise HTTPException(422, "请核对原卷分类。")
        if paper_level not in ("", UNRATED, *LEVEL_IDS):
            raise HTTPException(422, "请核对原卷难度。")
        bounded = coefficient_min is not None or coefficient_max is not None
        low = coefficient_min if coefficient_min is not None else 0
        high = coefficient_max if coefficient_max is not None else 1
        if not 0 <= low <= high <= 1:
            raise HTTPException(422, "难度系数范围为 0 至 1，起点应小于等于终点。")
        # Choices always span the archive, including years outside the current result.
        archive = db.query(Catalog.year, Catalog.source,
                           Catalog.source_category, Catalog.institution).all()
        count = db.query(func.count(BioQuestionOrigin.question_id)).filter(
            BioQuestionOrigin.paper_id == Catalog.id).correlate(Catalog).scalar_subquery()
        query = db.query(Catalog, count)
        query = filter_source_labels(query, Catalog.source, bio_source, bio_exclude_source, paper_model=Catalog)
        if unknown_year:
            query = query.filter(Catalog.year.is_(None))
        if year is not None:
            query = query.filter(Catalog.year == year)
        if year_from is not None:
            query = query.filter(Catalog.year >= year_from)
        if year_to is not None:
            query = query.filter(Catalog.year <= year_to)
        if title.strip():
            compact = func.replace(func.replace(Catalog.title, " ", ""), "　", "")
            for word in dict.fromkeys(title.split()):
                query = query.filter(compact.contains(word, autoescape=True))
        if source:
            name, label_year = source_and_year(source)
            if name and (source_exact or name == LEAGUE_SOURCE):
                query = query.filter(Catalog.source == name)
            elif name:
                query = query.filter(Catalog.source.contains(name, autoescape=True))
            if label_year is not None:
                query = query.filter(Catalog.year == label_year)
        papers = [{**paper.to_dict(), "expected_count": paper.expected_count, "question_count": total}
                  for paper, total in query.order_by(*ordering[sort], Catalog.title, Catalog.id)]
        if (metrics or item_type or item_difficulty or visual is not None or topic_path or topic_role
                or paper_kind or paper_level or bounded or difficulty_sort):
            paper_metrics(papers, db, item_type, item_difficulty, visual, topic_path, topic_role,
                          whole=len(papers) == len(archive))
            papers = [p for p in papers if p.get("matching_ids", True)
                      and (not paper_kind or p["paper_kind"] == paper_kind)
                      and (not paper_level or p["difficulty_level"] == paper_level)
                      and (not bounded or (p["difficulty_coefficient"] is not None
                                          and low <= p["difficulty_coefficient"] <= high))]
            if difficulty_sort:
                direction = -1 if sort == "difficulty_desc" else 1
                papers.sort(key=lambda p: (p["difficulty_coefficient"] is None,
                                           direction * (p["difficulty_coefficient"] or 0)))
        source_counts = Counter(row.source.strip() for row in archive if row.source and row.source.strip())
        return {
            "papers": papers, "total": len(archive), "matched": len(papers),
            "years": sorted({row.year for row in archive if row.year is not None}, reverse=True),
            "has_unknown_year": any(row.year is None for row in archive),
            "sources": [name for name in source_choices(source_counts) if name in source_counts],
            "source_counts": dict(source_counts),
            "source_catalog": source_catalog(db, archive, include_shared=False),
        }

    @router.get("/papers/{paper_id}")
    def source_paper(paper_id: str, db: Session = Depends(get_db)):
        paper = get_source_paper(db, paper_id)
        rows = db.query(Question).join(BioQuestionOrigin).filter(BioQuestionOrigin.paper_id == paper.id).order_by(
            BioQuestionOrigin.position).all()
        intro = paper.instructions or ""
        refs = {key: f"/api/bio/papers/{paper.id}/intro/{key}.png" for key in image_ids(intro)}
        return {"paper": {**paper.to_dict(), "instructions": replace_images(intro, refs)},
                "expected_count": paper.expected_count, "questions": [q.to_dict() for q in rows]}

    @router.get("/papers/{paper_id}/intro/{aid}.png")
    def intro_image(paper_id: str, aid: str, db: Session = Depends(get_db)):
        # Intro-only figures live in the immutable archive, outside question uploads.
        paper = get_source_paper(db, paper_id)
        if aid not in image_ids(paper.instructions or ""):
            raise HTTPException(404, "请核对卷首插图编号。")
        package = read_paper_package(zlib.decompress(paper.package), validate=False, decode_images=False)
        package.data["assets"] = {aid: package.data["assets"][aid]}
        image = decode_package_images(package).images[aid]
        return Response(image.data, media_type=image.media_type,
                        headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-cache"})

    @router.get("/papers/{paper_id}/groups/{group_id}")
    def source_group(paper_id: str, group_id: str, db: Session = Depends(get_db)):
        group = db.query(BioQuestionGroup).filter_by(paper_id=paper_id, material_id=group_id).one_or_none()
        if group is None:
            raise HTTPException(404, "该原卷题组待入库。")
        rows = db.query(Question).join(BioQuestionProfile).filter(BioQuestionProfile.group_id == group.id).order_by(
            BioQuestionProfile.group_position).all()
        return {"group": {"id": group.material_id, "title": group.title, "material": group.content},
                "questions": [q.to_dict() for q in rows], "expected_count": group.expected_count}

    @router.get("/papers/{paper_id}/markdown")
    def source_markdown(paper_id: str, answers: bool = False, db: Session = Depends(get_db)):
        paper = get_source_paper(db, paper_id)
        content, _ = original_markdown(_printable_original(db, paper), answers=answers)
        return download(content, "text/markdown", f"{paper.id}.md")

    @router.get("/papers/{paper_id}/archive")
    def source_archive(paper_id: str, answers: bool = False, db: Session = Depends(get_db)):
        paper = get_source_paper(db, paper_id)
        package = _printable_original(db, paper)
        content, paths = original_markdown(package, answers=answers)
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(f"{paper.id}.md", content)
            for aid, path in paths.items():
                if f"]({path})" in content:
                    archive.writestr(path, package.images[aid].data)
        return download(output.getvalue(), "application/zip", f"{paper.id}.zip")

    @router.get("/papers/{paper_id}/package")
    def source_package(paper_id: str, db: Session = Depends(get_db)):
        paper = get_source_paper(db, paper_id)
        raw = zlib.decompress(paper.package)
        if paper.source_category:
            # A legacy archived file can have its classification added later.
            data = json.loads(raw)
            if "source_category" not in data["paper"]:
                data["paper"]["source_category"] = paper.source_category
                if paper.institution:
                    data["paper"]["institution"] = paper.institution
                raw = json.dumps(data, separators=(",", ":")).encode()
        return download(raw, "application/json", f"{paper.id}.json")

    @router.get("/papers/{paper_id}/export/{fmt}")
    def source_pair(paper_id: str, fmt: str, include_explanations: bool = False, db: Session = Depends(get_db)):
        from .office_pdf import original_pdf, PdfRenderError
        ext = {"pdf": "pdf", "word": "docx", "markdown": "md"}.get(fmt)
        if not ext:
            raise HTTPException(422, "请选择 Word、PDF 或 Markdown。")
        paper = get_source_paper(db, paper_id)
        package = _printable_original(db, paper)
        name = re.sub(r'[/\\?%*:|"<>\x00-\x1f]', '_', package.paper["title"].strip())[:90] or "试卷"
        output = io.BytesIO()
        assets = {}
        with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
            for key, suffix in [(False, "试题"), (True, "答案")]:
                if fmt == "markdown":
                    data, paths = original_markdown(package, answers=key, include_explanations=include_explanations)
                    assets.update({aid: path for aid, path in paths.items() if f"]({path})" in data})
                else:
                    data = original_word(package, answers=key, include_explanations=include_explanations)
                    if fmt == "pdf":
                        try:
                            data = original_pdf(data)
                        except PdfRenderError as exc:
                            raise HTTPException(422, f"{suffix} · {exc}。{exc.fix}") from exc
                archive.writestr(f"{name}_{suffix}.{ext}", data)
            for aid, path in assets.items():
                archive.writestr(path, package.images[aid].data)
        return download(output.getvalue(), "application/zip", f"{name}_试题与答案_{fmt}.zip")

    @router.get("/papers/{paper_id}/word")
    def source_word(paper_id: str, answers: bool = False, db: Session = Depends(get_db)):
        paper = get_source_paper(db, paper_id)
        package = _printable_original(db, paper)
        suffix = "-answers" if answers else ""
        return download(original_word(package, answers=answers),
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                        f"{paper.id}{suffix}.docx")

    @router.get("/papers/{paper_id}/pdf")
    def source_pdf(paper_id: str, answers: bool = False, db: Session = Depends(get_db)):
        from .office_pdf import original_pdf, PdfRenderError
        paper = get_source_paper(db, paper_id)
        package = _printable_original(db, paper)
        try:
            content = original_pdf(original_word(package, answers=answers))
        except PdfRenderError as exc:
            raise HTTPException(422, f"{exc}。{exc.fix}") from exc
        suffix = "-answers" if answers else ""
        return download(content, "application/pdf", f"{paper_id}{suffix}.pdf")

    return router
