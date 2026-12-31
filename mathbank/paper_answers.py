"""Shared answer/analysis boundaries and quick-reference layout for paper exports."""

from __future__ import annotations

import json
import re
import unicodedata
import zlib
from collections import defaultdict
from typing import Callable, Iterable

from .bio_paper import MARKDOWN_IMAGE
from .question_types import mtf_answer_key


def _heading(label: str) -> re.Pattern:
    # A separator, decoration or line boundary distinguishes a field heading
    # from prose such as “解析度” or “答案表”.
    return re.compile(
        rf"(?:^|(?<=[\s。；;])|(?=【|\*\*))(?:#{{1,6}}[ \t]+)?(?:\*\*)?"
        rf"(?:【{label}】|{label}(?=[\s:：]|\*\*|$))"
        rf"[ \t]*[:：]?[ \t]*(?:\*\*)?[ \t]*[:：]?[ \t]*", re.MULTILINE,
    )


_ANSWER = _heading(r"(?:(?:参考|标准|正确)?答案)")
_ANALYSIS = _heading(r"(?:(?:答案|试题|参考)?解析|解题思路|详解)")
_CHOICE = re.compile(r"[A-Z](?:[\s,，、;；/]*[A-Z]){0,25}[。.]?")
_OBJECTIVE = {"single_choice", "multi_choice", "mtf"}
_SPECIAL_MTF = re.compile(
    r"(?:原|正式)?标准答案(?:为|[:：])\s*((?:[A-Z]\s*[TFN][，、, ]*){2,26})"
    r"。\s*N(?:\s*项任意作答均算正确|[:：]表示该选项的任何作答都算正确)。"
)


def answer_note(keys: list[str]) -> str:
    """Official MTF papers award credit for any response to an N item."""
    if any("N" in key and re.fullmatch(r"[TFN]{2,26}", key) for key in keys):
        return "N 表示该项任意作答均得分。"
    return ""


def _text(value) -> str:
    return str(value if value is not None else "").replace("\r\n", "\n").replace("\r", "\n").strip()


def _answer_value(question: dict) -> str:
    value = question.get("answer")
    if isinstance(value, list):
        return "、".join(map(str, value))
    if isinstance(value, dict):
        ids = [opt["id"] for opt in (question.get("options") or [])] or sorted(value)
        return "".join("T" if value[label] else "F" for label in ids)
    return _text(value)


def _comparable(text: str) -> str:
    # Imported images have a local upload path, and review papers get temporary
    # URLs. The workbook content must always come from the current question.
    return re.sub(r"\n{3,}", "\n\n", MARKDOWN_IMAGE.sub("![图]()", text))


def annotate_answer_parts(questions: Iterable[dict], load_source: Callable[[str], bytes | None]) -> None:
    """Recover original boundaries for imported, possibly multi-paragraph written keys.

    The importer stores answer + blank line + analysis as one editable field.
    Fetch each relevant archive at most once, keeping only the split line and
    never substituting archived content for teacher edits.
    """
    groups = defaultdict(list)
    for question in questions:
        question.pop("_answer_lines", None)
        pid = (question.get("source_paper") or {}).get("id")
        if (pid and question.get("question_type") not in _OBJECTIVE
                and "\n\n" in _text(question.get("answer_markdown"))):
            groups[pid].append(question)
    for pid, group in groups.items():
        packed = load_source(pid)
        if not packed:
            continue
        try:
            rows = json.loads(zlib.decompress(packed))["questions"]
        except (KeyError, ValueError, zlib.error, TypeError):
            continue
        if not isinstance(rows, list):
            continue
        by_number = {(r.get("section") or "", str(r.get("number"))): r
                     for r in rows if isinstance(r, dict)}
        for question in group:
            position = question.get("original_order")
            if isinstance(position, int) and 1 <= position <= len(rows):
                row = rows[position - 1]
            else:
                number = question.get("paper_number") or question.get("original_number")
                row = by_number.get((question.get("original_section") or "", str(number)))
            if not isinstance(row, dict) or not isinstance(row.get("answer"), str):
                continue
            answer = _text(row["answer"])
            analysis = _text(row.get("analysis"))
            current = _text(question["answer_markdown"])
            original = "\n\n".join(filter(None, (answer, analysis)))
            if answer and _comparable(original) == _comparable(current):
                question["_answer_lines"] = answer.count("\n") + 1


def _explanation(text: str) -> str:
    label = _ANALYSIS.match(text)
    if label:
        text = text[label.end():].strip()
    # Some packages mark provisional keys with a bare "参考答案" in analysis.
    return re.sub(r"^(?:\*\*)?参考答案(?:\*\*)?(?:[。.]|$)\s*", "", text)


def split_answer(question: dict) -> tuple[str, str]:
    """Return the complete standard answer and optional explanation as Markdown."""
    kind = question.get("question_type")
    separate = "answer_markdown" not in question and "answer" in question
    text = _answer_value(question) if separate else _text(question.get("answer_markdown"))
    explanation = _text(question.get("analysis") or question.get("explanation"))
    # League answer sheets occasionally put the entire marking decision in
    # the analysis field and use null as the structured key.
    official = text or explanation
    if kind == "mtf" and (match := _SPECIAL_MTF.fullmatch(official)):
        pairs = re.findall(r"([A-Z])\s*([TFN])", match[1])
        if "".join(k for k, _ in pairs) == "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[:len(pairs)]:
            return "".join(v for _, v in pairs), ""
    if kind in _OBJECTIVE and re.fullmatch(r"配套答案将此题列为删除题，计\s*0\s*分。", official):
        return "删除题（0分）", ""
    if kind == "single_choice" and (match := re.fullmatch(r"标准答案接受任一选项，([A-Z])\s*或\s*([A-Z])。", official)):
        return f"{match[1]} 或 {match[2]}", ""
    lines = question.get("_answer_lines")
    if isinstance(lines, int) and lines > 0:
        parts = text.split("\n")
        return "\n".join(parts[:lines]), _explanation("\n".join(parts[lines:]).strip())
    label = _ANSWER.match(text)
    if label:
        text = text[label.end():].strip()
    if not separate:
        # Objective keys are single lines. A discussion may itself include
        # the word “解析” in the middle of a paragraph.
        marker = _ANALYSIS.search(text.partition("\n")[0] if kind in _OBJECTIVE else text)
        if marker:
            text, explanation = text[:marker.start()].strip(), text[marker.end():].strip()
    first, _, rest = text.partition("\n")
    if kind == "mtf":
        try:
            first = mtf_answer_key(question.get("content"), first)
        except ValueError:
            pass
        else:
            return first, _explanation(rest.strip() or explanation)
    if kind in ("single_choice", "multi_choice"):
        key = first.replace("**", "").strip()
        if _CHOICE.fullmatch(key):
            return key.rstrip("。."), _explanation(rest.strip() or explanation)
    # A written solution may contain several paragraphs, tables, or diagrams.
    # In the absence of a reliable delimiter keep all of it in the answer.
    return text, _explanation(explanation)


def _width(value) -> float:
    return sum(1 if unicodedata.east_asian_width(c) in ("W", "F") else
               .83 if c.isupper() else .58 for c in str(value))


def quick_answer(answer: str) -> str:
    """Plain short key for a table cell. Rich/long answers are printed below."""
    value = answer.strip()
    if not value:
        return "待补充"
    if re.fullmatch(r"[TFN]{2,26}", value):
        return value
    if re.fullmatch(r"[A-Z](?:[、,，]\s*[A-Z])+", value) and _width(value) > 5:
        value = "".join(re.findall("[A-Z]", value))
    if _width(value) > 10 or re.search(r"[\n\r|\\$*_#<>{}~]|\!\[", value):
        return "见下文"
    return value


def answer_columns(numbers: list[int | str], keys: list[str]) -> int:
    """Fit up to ten keys per pair of rows on an A4 portrait page."""
    widest = max((_width(value) for value in [*numbers, *keys]), default=0)
    limit = max(1, int(38 / (widest + .45)))
    if 0 < len(numbers) <= min(10, limit):
        return len(numbers)
    return next(n for n in (10, 8, 6, 5, 4, 3, 2, 1) if n <= limit)
