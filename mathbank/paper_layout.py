"""Small shared layout limits for paper previews and editable exports."""
import math

MAX_SOLUTION_SPACE_CM = 30.0
MAX_PAPER_SCORE = 1000
MAX_PAPER_QUESTIONS = 2000
CHINESE_FONTS = ("SimSun", "方正小标宋_GBK", "Noto Sans SC", "Noto Serif SC")
LATIN_FONTS = ("Times New Roman", "Noto Sans", "Noto Serif")
MATH_FONTS = ("Cambria Math", "Noto Sans Math")


def normalize_paper_layout(value, paper_type):
    """Use the same header defaults for the saved paper, Word and TeX."""
    if value is None:
        value = {}
    if not isinstance(value, dict):
        raise ValueError("请使用卷首设置中的文字和字体。")
    exam = paper_type in {"exam", "exam_19"}
    result = {
        "secret_text": "绝密★启用前" if exam else "",
        "subject_text": "",
        "summary_text": "本卷共 {pages} 页，{count} 题，满分 {score} 分。考试时间 120 分钟。" if exam else "",
        "notice_text": "请填写姓名和考号。{rule}" if exam else "{rule}",
        "body_font": "SimSun",
        "title_font": "方正小标宋_GBK",
        "math_font": MATH_FONTS[0],
        "title_bold": False,
        "latin_font": "Times New Roman",
    }
    for name, limit in (("secret_text", 200), ("subject_text", 200), ("summary_text", 1000), ("notice_text", 4000)):
        text = value.get(name, result[name])
        if not isinstance(text, str) or len(text) > limit or any(ord(c) < 32 and c not in "\r\n\t" for c in text):
            raise ValueError(f"请将卷首 {name} 填写为 {limit} 字以内的文字。")
        result[name] = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if "title_bold" in value:
        if not isinstance(value["title_bold"], bool):
            raise ValueError("请通过卷面设置选择标题字重。")
        result["title_bold"] = value["title_bold"]
    for name, choices in (("body_font", CHINESE_FONTS), ("title_font", CHINESE_FONTS),
                          ("latin_font", LATIN_FONTS), ("math_font", MATH_FONTS)):
        font = value.get(name, result[name])
        if font not in choices:
            raise ValueError("请选择卷面设置中的中文、英文、公式和标题字体。")
        result[name] = font
    return result


def render_paper_summary(layout, question_count, total_score):
    return (layout["summary_text"].replace("{count}", str(question_count))
            .replace("{score}", format_paper_score(total_score)))


def normalize_paper_score(value) -> int | float:
    """Keep the score used by the source paper, including fractions and zero."""
    if isinstance(value, bool):
        raise ValueError("题目分值应为 0 到 1000 之间的数字。")
    try:
        score = float(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("题目分值应为 0 到 1000 之间的数字。") from exc
    if not 0 <= score <= MAX_PAPER_SCORE:
        raise ValueError("题目分值应为 0 到 1000 之间的数字。")
    return int(score) if score.is_integer() else score


def format_paper_score(value) -> str:
    return f"{value:.12g}"


def normalize_solution_space_cm(value, default=0.0) -> float:
    try:
        result = float(value)
    except (TypeError, ValueError):
        result = default
    if not math.isfinite(result):
        result = default
    return round(max(0.0, min(MAX_SOLUTION_SPACE_CM, result)), 1)


def item_solution_space_cm(item, question) -> float:
    value = item.get("solution_space")
    if value is None or value == "":
        value = question.get("solution_space", 0)
    return normalize_solution_space_cm(value)
