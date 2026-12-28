"""Pure helpers for question form detection and paper type grouping."""

import re
from unicodedata import normalize

from .question_assets import markdown_literal_ranges


PAPER_TYPE_ORDER = ("single_choice", "multi_choice", "mtf", "fill_in_blank", "detailed_answer", "experimental")
_MTF_STATEMENT_LABEL = re.compile(r"^[ \t]*\*\*([A-Z][.．、)）])\*\*(?=[ \t]|\r?$)[ \t]*", re.MULTILINE)


def split_mtf_statements(content: str) -> tuple[str, list[tuple[str, str]]]:
    """Read the ordered statement blocks emitted by the biology importer."""
    literals = markdown_literal_ranges(content, include_links=False)
    markers = [match for match in _MTF_STATEMENT_LABEL.finditer(content)
               if not any(start <= match.start() < end for start, end in literals)]
    start = next((index for index in range(len(markers) - 1, -1, -1)
                  if markers[index][1].startswith("A")), len(markers))
    markers = markers[start:]
    letters = "".join(match[1][0] for match in markers)
    if len(markers) < 2 or letters != "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[:len(markers)]:
        return content, []

    boundaries = [match.start() for match in markers[1:]] + [len(content)]
    statements = [(match[1], content[match.end():end].strip()) for match, end in zip(markers, boundaries)]
    if not all(body for _, body in statements):
        return content, []
    return content[:markers[0].start()].rstrip(), statements


_MTF_PAIR = re.compile(r"([A-Z])\s*[.:、)]?\s*([TF])")
_MTF_DIVIDER = re.compile(r"[\s,;、/]+")


def mtf_answer_key(content, markdown):
    """Only a complete answer line is a key. Explanations may also contain T/F."""
    first = (markdown or "").strip().partition("\n")[0]
    line = normalize("NFKC", first).strip().upper().replace("**", "").strip("。 ")
    line = re.sub(r"^(?:参考|标准)?答案\s*[:：]?\s*", "", line)
    compact = _MTF_DIVIDER.sub("", line)
    if re.fullmatch(r"[TF]{2,26}", compact):
        result = compact
    else:
        pairs = _MTF_PAIR.findall(line)
        if (len(pairs) < 2 or _MTF_DIVIDER.sub("", _MTF_PAIR.sub("", line))
                or "".join(label for label, _ in pairs) != "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[:len(pairs)]):
            raise ValueError
        result = "".join(value for _, value in pairs)
    _, statements = split_mtf_statements(content or "")
    if statements and len(statements) != len(result):
        raise ValueError
    return result


def display_answer(question):
    """Compact only an unambiguous MTF answer line. Keep the explanation verbatim."""
    answer = question.get("answer_markdown") or ""
    if question.get("question_type") != "mtf" or not answer:
        return answer
    try:
        key = mtf_answer_key(question.get("content"), answer)
    except ValueError:
        return answer
    first, newline, rest = answer.lstrip().partition("\n")
    return key + ("\r" if first.endswith("\r") else "") + newline + rest


def normalize_section_order(value) -> list[str]:
    if not isinstance(value, list):
        return []
    return list(dict.fromkeys(item for item in value if isinstance(item, str) and item))


def paper_type_order(present_types, paper_type: str, question_types=None, section_order=None) -> list[str]:
    """Use saved section order, appending any types that were added afterwards."""
    order = list(PAPER_TYPE_ORDER)
    if paper_type == "exam_19":
        return [value for value in order if value != "mtf"] + [value for value in present_types if value not in order or value == "mtf"]
    present = list(dict.fromkeys(present_types))
    for item in question_types or []:
        value = item.get("value") if isinstance(item, dict) else None
        if isinstance(value, str) and value in present and value not in order:
            order.append(value)
    order.extend(value for value in present if value not in order)
    preferred = normalize_section_order(section_order)
    return preferred + [value for value in order if value not in preferred]


def custom_type_labels(question_types=None) -> dict[str, str]:
    """Custom labels are plain text; each output format must escape them itself."""
    labels = {}
    for item in question_types or []:
        if not isinstance(item, dict):
            continue
        value, label = item.get("value"), item.get("label")
        if isinstance(value, str) and isinstance(label, str) and label.strip():
            labels.setdefault(value, label)
    return labels


def is_written_question_type(q_type: str) -> bool:
    return q_type not in ("single_choice", "multi_choice", "mtf", "fill_in_blank")


QUESTION_FORM_CHOICE = "choice"
QUESTION_FORM_FILL_IN_BLANK = "fill_in_blank"
QUESTION_FORM_DETAILED_ANSWER = "detailed_answer"
QUESTION_FORM_EXPERIMENTAL = "experimental"
QUESTION_FORM_UNKNOWN = "unknown"


_CHOICES_ENV_PATTERN = re.compile(
    r"\\begin\s*\{\s*choices\s*\}",
    re.IGNORECASE,
)
_FILLIN_PATTERN = re.compile(r"\\fillin\b", re.IGNORECASE)


def detect_structured_question_form(content: str) -> str | None:
    """Return a definitive form only when normalized LaTeX structure proves it.

    A choices environment takes precedence because a choice option can itself
    contain a blank-like expression without changing the enclosing question
    into a fill-in-the-blank item.
    """

    normalized = str(content or "")
    if _CHOICES_ENV_PATTERN.search(normalized):
        return QUESTION_FORM_CHOICE
    if _FILLIN_PATTERN.search(normalized):
        return QUESTION_FORM_FILL_IN_BLANK
    return None


def normalize_ai_question_form(value: object) -> str:
    """Collapse model output to a coarse form that cannot encode single/multi."""

    normalized = str(value or "").strip().lower()
    mapping = {
        "choice": QUESTION_FORM_CHOICE,
        "choice_question": QUESTION_FORM_CHOICE,
        "single_choice": QUESTION_FORM_CHOICE,
        "multi_choice": QUESTION_FORM_CHOICE,
        "选择题": QUESTION_FORM_CHOICE,
        "单选题": QUESTION_FORM_CHOICE,
        "多选题": QUESTION_FORM_CHOICE,
        "fill_in_blank": QUESTION_FORM_FILL_IN_BLANK,
        "fill-in-blank": QUESTION_FORM_FILL_IN_BLANK,
        "填空题": QUESTION_FORM_FILL_IN_BLANK,
        "detailed_answer": QUESTION_FORM_DETAILED_ANSWER,
        "解答题": QUESTION_FORM_DETAILED_ANSWER,
        "experimental": QUESTION_FORM_EXPERIMENTAL,
        "实验题": QUESTION_FORM_EXPERIMENTAL,
        "unknown": QUESTION_FORM_UNKNOWN,
        "未知": QUESTION_FORM_UNKNOWN,
    }
    return mapping.get(normalized, QUESTION_FORM_UNKNOWN)
