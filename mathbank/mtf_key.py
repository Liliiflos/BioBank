"""Offline scanner keys in the same question order as score entry."""
import json
import re
from io import BytesIO
from unicodedata import normalize
from urllib.parse import quote
import zlib

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy.orm import Session

from .database import BioSourcePaper, Paper, PaperQuestion, Question, get_db
from .paper_layout import MAX_PAPER_QUESTIONS
from .question_types import split_mtf_statements
from .study_exports import XLSX


router = APIRouter()
_LABELS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_PAIR = re.compile(r"([A-Z])\s*[.:、)]?\s*([TF])")
_DIVIDER = re.compile(r"[\s,;、/]+")


def _original_answer(item):
    labels = [option["id"] for option in item["options"]]
    values = item.get("answer")
    if (len(labels) < 2 or labels != list(_LABELS[:len(labels)])
            or not isinstance(values, dict) or set(values) != set(labels)
            or any(type(value) is not bool for value in values.values())):
        raise ValueError
    return "".join("T" if values[label] else "F" for label in labels)


def _current_answer(content, markdown):
    """Only a complete answer line is a key. Explanations may also contain T/F."""
    first = (markdown or "").strip().partition("\n")[0]
    line = normalize("NFKC", first).strip().upper().replace("**", "").strip("。 ")
    line = re.sub(r"^(?:参考|标准)?答案\s*[:：]?\s*", "", line)
    compact = _DIVIDER.sub("", line)
    if re.fullmatch(r"[TF]{2,26}", compact):
        result = compact
    else:
        pairs = _PAIR.findall(line)
        if (len(pairs) < 2 or _DIVIDER.sub("", _PAIR.sub("", line))
                or "".join(label for label, _ in pairs) != _LABELS[:len(pairs)]):
            raise ValueError
        result = "".join(value for _, value in pairs)
    _, statements = split_mtf_statements(content or "")
    if statements and len(statements) != len(result):
        raise ValueError
    return result


def _answers(rows, *, original=False):
    if not rows:
        raise HTTPException(422, "请选择一份含 MTF 试题的试卷。")
    answers = []
    for number, row in enumerate(rows, 1):
        if row["question_type"] != "mtf":
            raise HTTPException(422, f"机读答案适用于全卷 MTF，当前第 {number} 题为其他题型。")
        try:
            answers.append(_original_answer(row) if original else
                           _current_answer(row["content"], row["answer_markdown"]))
        except (ValueError, KeyError, TypeError) as exc:
            raise HTTPException(422, f"请核对第 {number} 题的答案，每项陈述对应一个 T 或 F。") from exc
    return answers


def _paper_answers(db, payload):
    key = payload.get("paperKey")
    if isinstance(key, str) and "questionIds" not in payload:
        kind, _, identifier = key.partition(":")
        if kind == "source":
            # Use the same archived snapshot as the original Word and PDF.
            source = db.get(BioSourcePaper, identifier)
            if source is None:
                raise HTTPException(404, "请重新选择原卷。")
            try:
                rows = json.loads(zlib.decompress(source.package))["questions"]
                if not isinstance(rows, list) or len(rows) != source.expected_count:
                    raise ValueError
                return source.title, _answers(rows, original=True)
            except (ValueError, TypeError, KeyError, zlib.error) as exc:
                raise HTTPException(422, "请核对原卷档案的题序和题量。") from exc
        if kind == "saved" and re.fullmatch(r"[1-9]\d{0,17}", identifier):
            paper = db.get(Paper, int(identifier))
            if paper is None:
                raise HTTPException(404, "请重新选择已保存的试卷。")
            ids = [qid for qid, in db.query(PaperQuestion.question_id).filter_by(
                paper_id=paper.id).order_by(PaperQuestion.order_index)]
            title = paper.title
        else:
            raise HTTPException(422, "请选择原卷或已保存的试卷。")
    elif "paperKey" not in payload:
        ids = payload.get("questionIds")
        title = "当前试卷"
    else:
        raise HTTPException(422, "请指定一个试卷来源。")
    if (not isinstance(ids, list) or not 1 <= len(ids) <= MAX_PAPER_QUESTIONS
            or any(type(qid) is not int or not 0 < qid < 2 ** 63 for qid in ids)
            or len(set(ids)) != len(ids)):
        raise HTTPException(422, "请重新加载试卷并核对题目编号。")
    questions = {}
    for start in range(0, len(ids), 500):
        rows = db.query(Question.id, Question.question_type, Question.content,
                        Question.answer_markdown).filter(Question.id.in_(ids[start:start + 500]))
        questions.update((row.id, row._mapping) for row in rows)
    if len(questions) != len(ids):
        raise HTTPException(409, "题库已更新，请重新加载试卷后导出。")
    return title, _answers([questions[qid] for qid in ids])


def _workbook(answers):
    """Keep the scanner's blank first row, numeric columns and string cell encoding."""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font

    book = Workbook()
    sheet = book.active
    sheet.title = "Sheet1"
    sheet.sheet_format.defaultRowHeight = 15.75
    sheet.sheet_format.defaultColWidth = 9.234375
    center = Alignment(horizontal="center", vertical="center")
    font = Font(name="HarmonyOS Sans SC", size=11)
    for number, answer in enumerate(answers, 1):
        for col, value in enumerate((number, answer, 2, None, 0.2, 1, 2, 0), 1):
            if value is None:
                continue
            cell = sheet.cell(number + 1, col, value)
            cell.font = font
            cell.alignment = center
            if col == 2:
                cell.data_type = "str"  # The scanner reads the text in <v>, as in the supplied file.
    data = BytesIO()
    book.save(data)
    return data.getvalue()


@router.post("/api/paper/export/mtf-key")
def export_key(payload: dict, db: Session = Depends(get_db)):
    title, answers = _paper_answers(db, payload)
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", title or "试卷")[:90] + "机读答案.xlsx"
    return Response(_workbook(answers), media_type=XLSX, headers={
        "Content-Disposition": "attachment; filename*=UTF-8''" + quote(name, safe=""),
        "Cache-Control": "no-store",
    })
