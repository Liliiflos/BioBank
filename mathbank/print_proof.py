"""Shared, process-local print artifacts. Neither previews nor page images write to the library."""
from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
import hashlib
import io
import json
from pathlib import Path
import re
import secrets
import threading
import time
import zipfile

import pymupdf

from .question_assets import image_reference_spans
from .content_sources import content_sources_notice
from .word_export_helper import build_word_document

# A generous limit for a complete illustrated paper, bounded across different drafts.
_MAX_BYTES = 96 * 1024 * 1024
_MAX_ENTRIES = 6
_TTL = 1800
_lock = threading.RLock()
# A Word job may take several seconds. Cache lookups and requests for previously
# printed pages must remain responsive throughout the print.
_build = threading.Lock()
_raster = threading.Lock()
_cache = OrderedDict()
_bitmaps = OrderedDict()
_MAX_PNG_BYTES = 24 * 1024 * 1024
_MAX_PNG_ENTRIES = 48


@dataclass
class PrintFile:
    docx: bytes = b""
    report: dict | None = None
    pdf: bytes = b""
    pages: tuple = ()
    starts: tuple = ()
    engine: str = ""
    token: str = ""
    sha256: str = ""
    checked: bool = False
    touched: float = 0


def _key(options):
    """Include the resolved questions, group texts, score, order, fonts and actual image files."""
    # Recording a download increments usage_count. Review and analysis metadata
    # also change independently of the text, media, grouping and print settings.
    transient = {"usage_count", "possible_duplicate_count", "duplicate_review_pending",
                 "difficulty_estimate", "bio_difficulty", "bio_topics", "bio_topic_status",
                 "knowledge_points", "sub_knowledge", "review", "tags"}
    rendered = [{**item, "question": {k: v for k, v in item["question"].items() if k not in transient}}
                for item in options["questions_data"]]
    signature = dict(options, questions_data=rendered, sources=content_sources_notice())
    digest = hashlib.sha256(json.dumps(signature, ensure_ascii=False, sort_keys=True,
                                       separators=(",", ":"), default=str).encode())
    root = options.get("uploads_dir")
    if root:
        names = set()
        for item in options["questions_data"]:
            q = item["question"]
            names.update(Path(str(name)).name for name in q.get("image_paths") or [])
            for text in (q.get("content"), q.get("answer_markdown"), (q.get("bio_group") or {}).get("material")):
                if text:
                    names.update(Path(path).name for _, _, path in image_reference_spans(text))
        for name in sorted(names):
            path = Path(root) / name
            digest.update(name.encode("utf-8"))
            if path.is_file() and not path.is_symlink():
                digest.update(b"\x01")
                with path.open("rb") as f:
                    for block in iter(lambda: f.read(262144), b""):
                        digest.update(block)
            else:
                digest.update(b"\x00")
    return digest.hexdigest()


def _trim():
    now = time.monotonic()
    total = sum(len(v.docx) + len(v.pdf) for v in _cache.values())
    while _cache:
        first = next(iter(_cache.values()))
        if now - first.touched < _TTL and len(_cache) <= _MAX_ENTRIES and (total <= _MAX_BYTES or len(_cache) == 1):
            break
        total -= len(first.docx) + len(first.pdf)
        _cache.popitem(last=False)
        if first.token:
            for bitmap in list(_bitmaps):
                if bitmap[0] == first.token:
                    del _bitmaps[bitmap]


def _touch(key, entry):
    entry.touched = time.monotonic()
    _cache[key] = entry
    _cache.move_to_end(key)
    _trim()


def _lookup(key):
    with _lock:
        _trim()
        entry = _cache.get(key)
        if entry:
            _touch(key, entry)
        return entry


def _document(options, key):
    entry = _lookup(key)
    if not entry:
        docx, report = build_word_document(**options)
        entry = PrintFile(docx=docx, report=report)
        if not report["failed_formulas"] and not report["missing_images"]:
            with _lock:
                _touch(key, entry)
    return entry


def word_document(title, subtitle, paper_type, questions_data, *, paginate=None, **kwargs):
    options = dict(title=title, subtitle=subtitle, paper_type=paper_type, questions_data=questions_data, **kwargs)
    key = _key(options)
    with _build:
        entry = _document(options, key)
        if (not entry.pdf and paginate and not kwargs.get("include_answers")
                and "{pages}" in (kwargs.get("layout") or {}).get("summary_text", "")):
            # A Word download can beat the debounced preview. Seed the field even in this order.
            # Reuse this PDF after a subsequent resource preflight and image count check.
            result = paginate(entry.docx, entry.report)
            if result:
                _set_pdf(entry, *result)
                with _lock:
                    _touch(key, entry)
        return entry.docx, entry.report.copy()


def _page_field(docx, count):
    """Seed the cached value in Word's live NUMPAGES field for readers with field updates off."""
    output = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(docx)) as source, zipfile.ZipFile(output, "w") as target:
        for info in source.infolist():
            data = source.read(info)
            if info.filename == "word/document.xml":
                data = re.sub(rb'(<w:instrText\b[^>]*>\s*NUMPAGES\s*</w:instrText></w:r>'
                              rb'<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>)\d+(</w:t>)',
                              lambda m: m[1] + str(count).encode() + m[2], data)
            # JPEG/PNG streams are compressed already. Repacking a full set of
            # high-resolution graphics for a single field wastes a deflate pass.
            target.writestr(info, data, compress_type=zipfile.ZIP_STORED
                            if info.filename.startswith("word/media/") else info.compress_type)
    return output.getvalue()


def _set_pdf(entry, pdf, engine):
    with _raster, pymupdf.open(stream=pdf, filetype="pdf") as document:
        entry.pages = tuple((round(p.rect.width, 2), round(p.rect.height, 2)) for p in document)
        # Question numbers are set flush at the left edge of the 20 mm margin.
        # Use their positions only as navigation hints when switching to editing.
        entry.starts = tuple(tuple((int(word[4][:-1]), round(word[1] / p.rect.height, 5))
                                   for word in p.get_text("words")
                                   if 54 <= word[0] <= 60 and re.fullmatch(r"\d{1,4}\.", word[4]))
                             for p in document)
    if entry.docx:
        entry.docx = _page_field(entry.docx, len(entry.pages))
    entry.pdf = pdf
    entry.engine = engine
    entry.token = secrets.token_hex(20)
    entry.sha256 = hashlib.sha256(pdf).hexdigest()


def office_print(options, renderer, verify):
    key = _key(options)
    entry = _lookup(key)
    if entry and entry.checked:
        return entry.pdf, entry.engine
    with _build:
        entry = _document(options, key)
        if not entry.pdf:
            pdf, engine = renderer(entry.docx, entry.report)
            _set_pdf(entry, pdf, engine)
        if not entry.checked:
            verify(entry.pdf)
            entry.checked = True
        with _lock:
            _touch(key, entry)
        return entry.pdf, entry.engine


def cached_proof(options, *, as_file=False):
    """Skip rebuilding TeX only for the exact same successfully checked print input."""
    entry = _lookup(_key(options))
    if entry and entry.checked:
        return (entry.pdf, entry.engine) if as_file else _info(entry)
    return None


def _info(entry):
    return dict(engine=entry.engine, id=entry.token, pages=entry.pages, starts=entry.starts,
                page_count=len(entry.pages), choice_columns=(entry.report or {}).get("choice_columns", {}),
                table_widths=(entry.report or {}).get("table_widths", {}),
                image_widths=(entry.report or {}).get("image_widths", {}),
                sha256=entry.sha256)


def proof_info(pdf, engine):
    with _lock:
        entry = next((v for v in _cache.values() if v.pdf is pdf), None)
    if entry is None:  # standalone XeLaTeX or an intervening eviction
        entry = PrintFile()
        _set_pdf(entry, pdf, engine)
        with _lock:
            _touch(entry.token, entry)
    return _info(entry)


def page_png(token, number, compact=False):
    key = (token, number, compact)
    with _lock:
        _trim()
        pair = next(((k, v) for k, v in _cache.items() if v.token == token and v.pdf), None)
        if not pair or not 1 <= number <= len(pair[1].pages):
            return None
        _touch(*pair)
        if key in _bitmaps:
            _bitmaps.move_to_end(key)
            return _bitmaps[key]
        data = pair[1].pdf
    # Keep the native 2.7x raster for high-DPI displays. Both sizes use the
    # same PDF page and therefore share its exact text and illustration boxes.
    with _raster:
        with _lock:
            if key in _bitmaps:
                return _bitmaps[key]
        with pymupdf.open(stream=data, filetype="pdf") as pdf:
            page = pdf[number - 1]
            scale = min(1.9 if compact else 2.7, 2500 / max(page.rect.width, page.rect.height))
            png = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False).tobytes("png")
        with _lock:
            if _cache.get(pair[0]) is pair[1]:
                _bitmaps[key] = png
                total = sum(map(len, _bitmaps.values()))
                while len(_bitmaps) > _MAX_PNG_ENTRIES or total > _MAX_PNG_BYTES:
                    total -= len(_bitmaps.popitem(last=False)[1])
        return png

