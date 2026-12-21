"""Shared emphasis rules for the editable paper and its TeX export."""

import re
from collections.abc import Iterator

from .word_math import iter_word_math_spans, mask_word_math_literals


# Keep infix products such as a*b*c. A triple marker also highlights one
# letter inside a sequence. Chinese text can directly touch a Latin name.
_EMPHASIS = re.compile(
    r"(?<![\\*])(?:(?<![A-Za-z0-9_])|(?=\*{3}))"
    r"(\*{1,3})(?![\s*])([^*\n\r<>\\`$|{}]+)(?<!\s)\1"
    r"(?!\*)(?:(?![A-Za-z0-9_])|(?<=\*{3}))"
)


def emphasis_runs(text: str) -> Iterator[tuple[str, int]]:
    """Yield original text and marker width (plain, italic, bold, both)."""
    cursor = 0
    if text.count("*") >= 2:
        scan = mask_word_math_literals(text)
        if "$" in scan or "\\" in scan:
            chars = list(scan)
            for span in iter_word_math_spans(text, masked_source=scan):
                chars[span.start:span.end] = "\0" * (span.end - span.start)
            scan = "".join(chars)
        for match in _EMPHASIS.finditer(text):
            start, end = match.span()
            if scan[start:end] != match[0] or not any(c.isalpha() for c in match[2]):
                continue
            if start > cursor:
                yield text[cursor:start], 0
            yield match[2], len(match[1])
            cursor = end
    if cursor < len(text):
        yield text[cursor:], 0


def latex_emphasis(text: str) -> str:
    parts = []
    for part, width in emphasis_runs(text):
        if width:
            part = re.sub(r"([&%#_])", r"\\\1", part)
            if width & 1:
                part = r"\textit{" + part + "}"
            if width & 2:
                part = r"\textbf{" + part + "}"
        parts.append(part)
    return "".join(parts)
