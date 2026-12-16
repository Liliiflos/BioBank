"""Figure and table detection shared with the external paper cleaner."""

import re


_FENCED_CODE = re.compile(r"(?ms)^ {0,3}(`{3,}|~{3,})[^\n]*\n.*?^ {0,3}\1[^\n]*$")
_FIGURE = re.compile(r"(?<!\\)!\[[^\]\n]*\]\([^)\n]+\)|<img\b|\\includegraphics\b|\\begin\s*\{tikzpicture\}", re.I)
_TABLE = re.compile(r"<table\b|\\begin\s*\{(?:tabular\*?|tabularx|longtable|tblr)\}", re.I)
_TABLE_DIVIDER = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$")


def has_visual_material(*texts):
    """Detect visual material in the question-facing fields supplied by the caller."""
    for text in texts:
        source = _FENCED_CODE.sub("", text or "")
        if _FIGURE.search(source) or _TABLE.search(source):
            return True
        lines = source.splitlines()
        if any("|" in header and _TABLE_DIVIDER.fullmatch(divider)
               for header, divider in zip(lines, lines[1:])):
            return True
    return False


def package_has_visual(question, material=""):
    return has_visual_material(material, question["stem"],
                               *(option["text"] for option in question.get("options", [])))
