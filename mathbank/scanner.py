"""Grade optical-reader answers in the immutable order of a paper or retest.

Sheet decoding and student matching live in campus and scores. The scanner's
t1, t2, ... values are in reading order. Keep the original paper positions
separate when the sheet covers a contiguous section or a personal retest.
"""
from contextlib import closing
import json
import re
from string import ascii_uppercase
from unicodedata import normalize
import zlib

from . import scores


_SEPARATORS = re.compile(r"[\s,;、/]+")
_CHOICE = {"single_choice", "multi_choice"}


def _compact(value):
    if value is None:
        return ""
    if not isinstance(value, str) or len(value) > 200:
        raise ValueError("请填写涂卡字母")
    return _SEPARATORS.sub("", normalize("NFKC", value).strip().upper()).replace("。", ".")


def _letters(text):
    if not re.fullmatch(r"[A-Z]{1,26}", text) or len(set(text)) != len(text):
        raise ValueError("请核对选项字母及重复填涂")
    return "".join(sorted(text))


def question_key(row, original=False):
    """Return a bare answer string. Empty means the question needs manual scoring."""
    kind = row["question_type"]
    if kind not in _CHOICE and kind != "mtf":
        return ""
    if original and row.get("answer") is None:
        return ""
    if not original and not (row["answer_markdown"] or "").strip():
        return ""
    if kind == "mtf":
        # Use the exact key used by the downloadable scanner workbook.
        from .mtf_key import _current_answer, _original_answer
        return (_original_answer(row) if original else
                _current_answer(row["content"], row["answer_markdown"]))
    if original:
        options = [o["id"] for o in row["options"]]
        answer = row["answer"]
        if (len(options) < 2 or options != list(ascii_uppercase[:len(options)])
                or not isinstance(answer, list) or any(c not in options for c in answer)):
            raise ValueError("请核对标准答案和卷面选项")
        answer = "".join(answer)
    else:
        # Explanations can contain other option letters. Accept the key line only.
        line = (row["answer_markdown"] or "").strip().partition("\n")[0]
        line = normalize("NFKC", line).replace("**", "").strip(" 。")
        answer = _compact(re.sub(r"^(?:标准|参考)?答案\s*:?\s*", "", line))
    key = _letters(answer)
    if (kind == "single_choice") != (len(key) == 1):
        raise ValueError("请核对题型和答案的选项数量")
    return key


def paper_keys(paper_key, items=None):
    """Resolve the archived source or the exact saved-paper order, once per batch."""
    kind, _, identifier = str(paper_key).partition(":")
    with closing(scores._bank()) as db:
        if kind == "source" and identifier:
            paper = db.execute("SELECT package,expected_count FROM bio_source_papers WHERE id=?",
                               (identifier,)).fetchone()
            if paper is None:
                raise ValueError("请重新选择原卷")
            try:
                questions = json.loads(zlib.decompress(paper[0]))["questions"]
                if not isinstance(questions, list) or len(questions) != paper[1]:
                    raise ValueError
            except (TypeError, ValueError, KeyError, zlib.error) as exc:
                raise ValueError("请核对原卷档案和题量") from exc
            ids = dict(db.execute("SELECT position,question_id FROM bio_question_origins WHERE paper_id=?",
                                  (identifier,)))
        elif kind == "saved" and re.fullmatch(r"[1-9][0-9]{0,17}", identifier):
            questions = [dict(r) for r in db.execute("""
                SELECT p.question_id,q.question_type,q.content,q.answer_markdown
                  FROM papers AS a JOIN paper_questions AS p ON p.paper_id=a.id
                  LEFT JOIN questions AS q ON q.id=p.question_id
                 WHERE a.id=? ORDER BY p.order_index""", (int(identifier),))]
            ids = {i: row["question_id"] for i, row in enumerate(questions, 1)}
        else:
            raise ValueError("请选择原卷或已保存的试卷")
    if not questions or items is not None and len(items) != len(questions):
        raise ValueError("请核对试卷题量和题序")
    keys = []
    for n, question in enumerate(questions, 1):
        qtype = question.get("question_type") if isinstance(question, dict) else None
        if not qtype:
            raise ValueError(f"第 {n} 题请重新关联题库原题")
        if items is not None:
            item = items[n - 1]
            if (item.get("position") != n or item.get("questionId") != ids.get(n)
                    or item.get("questionType") != qtype):
                raise ValueError(f"第 {n} 题卷面顺序或题型已变更，请重新加载试卷")
        try:
            keys.append(question_key(question, original=kind == "source"))
        except (ValueError, TypeError, KeyError) as exc:
            raise ValueError(f"第 {n} 题请核对标准答案及选项顺序") from exc
    return keys


def _score(answer, key, maximum, kind):
    if not isinstance(key, str) or not key:
        raise ValueError("请补齐客观题标准答案或使用小题分导入")
    if kind is None:
        kind = ("mtf" if re.fullmatch(r"[TF]{2,26}", key) else
                "single_choice" if len(key) == 1 else "multi_choice")
    response = _compact(answer)
    if kind == "mtf":
        if not re.fullmatch(r"[TF]{2,26}", key):
            raise ValueError("MTF 标准答案应依次填写 T 或 F")
        if not response:
            response = "." * len(key)
        if len(response) != len(key) or not re.fullmatch(r"[TF.]+", response):
            raise ValueError(f"请按顺序填写 {len(key)} 个 T 或 F，漏涂位置用英文句点占位")
        missed = sum(a != k for a, k in zip(response, key))
        # Scanner template: full / half / one tenth / zero. Round in ten-
        # thousandths, half up, only when a custom maximum requires it.
        weight = (10, 5, 1, 0)[min(missed, 3)]
        return response, missed, (maximum * weight + 5) // 10
    if kind not in _CHOICE:
        raise ValueError("请使用客观题或按小题分导入")
    key = _letters(key)
    single = kind == "single_choice"
    if single != (len(key) == 1):
        raise ValueError("请核对题型和标准答案")
    if not response or response == ".":
        return ".", len(key), 0
    response = _letters(response)
    if single and len(response) != 1:
        raise ValueError("单选题请核对多涂的选项")
    missed = int(response != key) if single else len(set(response) ^ set(key))
    return response, missed, maximum if not missed else 0


def grade(answers, keys, maxima=None, reported_total=None, types=None):
    """Return scores in points, answer strings, wrong-option counts and warnings."""
    if (not isinstance(keys, (list, tuple)) or not keys or answers is None
            or any(not isinstance(v, (list, tuple)) or len(v) != len(keys)
                   for v in (answers, maxima, types) if v is not None)):
        raise ValueError("请核对涂卡列数、试题数和各题满分")
    marks, responses, errors, blanks, warnings = [], [], [], [], []
    for i, (answer, key) in enumerate(zip(answers, keys)):
        try:
            maximum = scores._units(maxima[i]) if maxima is not None else None
            if maximum is None:
                maximum = 2 * scores.SCALE
            response, missed, units = _score(answer, key, maximum, types[i] if types else None)
        except ValueError as exc:
            raise ValueError(f"第 {i + 1} 题 · {exc}") from exc
        if "." in response:
            blanks.append(str(i + 1))
        responses.append(response)
        marks.append(units)
        errors.append(missed)
    if blanks:
        warnings.append("涂卡第 " + "、".join(blanks) + " 题含漏涂，按错项计分")
    total = sum(marks)
    try:
        reported = scores._units(reported_total)
    except ValueError:
        warnings.append("原表总分格式待核对，已采用逐题判分合计")
    else:
        if reported is not None and reported != total:
            warnings.append(f"原表总分 {scores._point_label(reported)}，按本卷答案判分为 "
                            f"{scores._point_label(total)}")
    return dict(rawScore=scores._points(total), marks=list(map(scores._points, marks)),
                responses=responses, errorsPerItem=errors, warnings=warnings)


def suggest_start(answers_rows, keys, maxima, totals, types=None):
    """Find a unique 1-based contiguous offset using the scanner's reported totals."""
    if not answers_rows or not keys or not totals or len(totals) != len(answers_rows):
        return None
    width = len(answers_rows[0])
    if (not width or width > len(keys) or any(len(row) != width for row in answers_rows)
            or maxima is not None and len(maxima) != len(keys)
            or types is not None and len(types) != len(keys)):
        return None
    try:
        evidence = [(a, scores._units(t)) for a, t in zip(answers_rows, totals)]
    except ValueError:
        return None
    evidence = [(a, n) for a, n in evidence if n is not None]
    if not evidence:
        return None
    match = None
    for start in range(len(keys) - width + 1):
        span = slice(start, start + width)
        answers = keys[span]
        maximum = maxima[span] if maxima is not None else None
        kinds = types[span] if types is not None else None
        try:
            for row, expected in evidence:
                scored = grade(row, answers, maximum, types=kinds)
                if scores._units(scored["rawScore"]) != expected:
                    break
            else:
                if match is not None:
                    return None
                match = start + 1
        except ValueError:
            continue
    return match
