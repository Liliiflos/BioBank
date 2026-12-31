"""Biology-item comparison. Labels, answer keys and shared material are not stem evidence."""
from collections import Counter, defaultdict
from dataclasses import dataclass
from difflib import SequenceMatcher
from functools import lru_cache
import re

from .question_duplicates import _build_canonical_content

_MTF = re.compile(r"\*\*([A-Z])[.、)]\*\*")
_FIGURE = re.compile(r"\[\[image:\d+\]\]")
_FORMAT = re.compile(r"[\s，,:：。、?!；;！？」「【】“”《》]|(?<!\d)\.|\.(?!\d)")
_LEAD = re.compile(r"^(?:下列|以下|关于|下面|其中|请选择|请问|判断|哪一种|哪种|哪项|哪一项|有关|根据以上材料|依据上述材料|对下列|描述中)+")
_TAIL = re.compile(r"(?:是指|是|有|属于|为|中|哪一项|哪项|哪些|正确|错误|说法|选项|描述|叙述|符合题意|的)+$")
_NEGATION = re.compile(r"不属于|不能|不具有|不正确|错误|错误的|不符合|不是|不包括|不可能|除外|不含|无关|不易|有误")
_NUMBERS = re.compile(r"\d+(?:\.\d+)?%?")
_BINARY = re.compile(r"^(?:正确|错误|对|错|是|否|真|假|[TF])(?:\(?[√×✘✗✓]|(?:\(?\\(?:times|checkmark)))?\)?$")
_REACTION = re.compile(r"([A-Za-z0-9₀-₉⁺⁻()+\-]+)(?:→|⇌|\\(?:right)?arrow|->)([A-Za-z0-9₀-₉⁺⁻()+\-]+)")
_SUBSTITUTIONS = str.maketrans("０１２３４５６７８９", "0123456789")


def _compact(value):
    value = _FIGURE.sub("", value.translate(_SUBSTITUTIONS))
    return _FORMAT.sub("", value.replace("**", "")).strip("_()（）")


def _focus(stem):
    return _TAIL.sub("", _LEAD.sub("", stem))


def _grams(s, n=2):
    return frozenset(s[i:i+n] for i in range(len(s)-n+1)) if len(s) >= n else frozenset([s]) if s else frozenset()


@dataclass(frozen=True)
class Item:
    stem: str
    options: tuple
    focus: str
    grams: frozenset
    last: str


def parts(stem, choices):
    if not choices and "**" in stem:
        marks = list(_MTF.finditer(stem))
        if len(marks) >= 2 and all(mark[1] == chr(65+i) for i, mark in enumerate(marks)):
            choices = [stem[m.end():marks[i+1].start() if i+1 < len(marks) else None]
                       for i, m in enumerate(marks)]
            stem = stem[:marks[0].start()]
    exact = _compact(stem)
    opts = tuple(_compact(x) for x in choices)
    last = re.split(r"[。；;!?？\n]", stem.strip("。；;!?？ \n"))[-1]
    focus = _focus(exact)
    return Item(exact, opts, focus, _grams(focus), _focus(_compact(last)))


def from_fp(fp):
    return parts(fp.canonical_stem, fp.ordered_choices)


@lru_cache(maxsize=6144)
def parse(content):
    _, stem, choices, _ = _build_canonical_content(content)
    return parts(stem, choices)


def _overlap(a, b):
    if not a or not b:
        return 0.0
    return 2 * len(a & b) / (len(a)+len(b))


def _similar(a, b):
    if a == b:
        return 1.0
    if not a or not b:
        return 0.0
    if len(a) * len(b) > 400000:
        return _overlap(_grams(a, 3), _grams(b, 3))
    # Fixed argument order makes similarity invariant under the order of import.
    x, y = sorted((a, b))
    return SequenceMatcher(None, x, y, autojunk=False).ratio()


def _options(a, b):
    if not a or not b:
        return 0.0
    common = Counter(a) & Counter(b)
    identical = sum(common.values())
    left = list((Counter(a)-common).elements())
    right = list((Counter(b)-common).elements())
    credit = float(identical)
    if len(left)*len(right) <= 100:
        scores = sorted(((_similar(x, y), i, j) for i,x in enumerate(left) for j,y in enumerate(right)), reverse=True)
        used_left, used_right = set(), set()
        for score, i, j in scores:
            if score < .48:
                break
            if i not in used_left and j not in used_right:
                used_left.add(i)
                used_right.add(j)
                credit += score
    return 2 * credit / (len(a)+len(b))


def _shared_statements(a, b):
    """Require two separate long statements; option letters and stock responses carry no credit."""
    used = set()
    a,b = sorted((a,b))
    for text in sorted(set(a), key=lambda value: (-len(value), value)):
        if len(text) < 12:
            break
        score, other = max(((_similar(text, value), value) for value in b
                            if len(value) >= 12 and value not in used), default=(0.0, ""))
        if score >= .82:
            used.add(other)
        if len(used) >= 2:
            return True
    return False


def evidence(a, b):
    """Return a review tier and a similarity score, never an automatic merge."""
    same_stem = a.stem == b.stem
    same_opts = a.options == b.options
    equivalent = bool(a.options) and sorted(a.options) == sorted(b.options)
    if same_stem and (same_opts or equivalent):
        if not (a.stem or any(a.options)):
            return None
        return ("probable", .995, ("OPTION_ORDER_CHANGED",) if not same_opts else ("SAFE_NORMALIZATION_ONLY",))
    focus_len = min(len(a.focus), len(b.focus))
    intersect = _overlap(a.grams, b.grams)
    if not same_stem and not equivalent and intersect < .23 and focus_len >= 6:
        return None
    if not same_stem and max(len(a.stem),len(b.stem)) > 2.5 * max(1,min(len(a.stem),len(b.stem))):
        return None
    if not same_stem and ("→" in a.stem or "⇌" in a.stem or "arrow" in a.stem or "->" in a.stem):
        rx, ry = _REACTION.search(a.stem), _REACTION.search(b.stem)
        if rx and ry and rx[1] != ry[1] and rx[2] != ry[2]:
            return None
    stem_score = .62*_similar(a.focus, b.focus) + .38*intersect if focus_len else 0
    if same_stem:
        stem_score = 1.
    # Shared setup often ends in two entirely different questions.
    if (min(len(a.last),len(b.last)) >= 6 and a.last != a.focus and b.last != b.focus
            and _similar(a.last,b.last) < .44):
        return None
    binary = len(a.options) == len(b.options) == 2 and all(_BINARY.fullmatch(x) for x in a.options+b.options)
    if binary or not (a.options or b.options):
        if focus_len < 10 or stem_score < .86:
            return None
        option_score = 0.
        score = stem_score
    else:
        statements = stem_score >= .43 and _shared_statements(a.options, b.options)
        if not equivalent and stem_score < .55 and not same_stem and not statements:
            return None
        option_score = 1.0 if equivalent else _options(a.options, b.options)
        size = sum(map(len,a.options)) + sum(map(len,b.options))
        # Generic prompts require substantial item-specific statement agreement.
        if focus_len < 5:
            if option_score < .89 or size < 30:
                return None
        elif equivalent:
            if stem_score < .46 or intersect < .32:
                return None
        elif not ((statements and option_score >= .45)
                  or (stem_score >= .60 and option_score >= .87 and len(set(a.options) & set(b.options)) >= 3)
                  or (stem_score >= .90 and focus_len >= 30 and option_score >= .40)
                  or (stem_score >= .76 and option_score >= .48)
                  or (stem_score >= .64 and option_score >= .70)
                  or (stem_score >= .55 and option_score >= .90 and focus_len >= 10)
                  or (focus_len >= 12 and (a.focus in b.focus or b.focus in a.focus) and option_score >= .4)
                  or (same_stem and focus_len >= 22 and option_score >= .30)):
            return None
        score = .58 * stem_score + .42 * option_score
    signals = ["STEM_MATCH" if same_stem else "STEM_NEAR"]
    if equivalent:
        signals.append("OPTIONS_MATCH" if same_opts else "OPTION_ORDER_CHANGED")
    elif a.options or b.options:
        signals.append("OPTIONS_CHANGED")
    if bool(_NEGATION.search(a.stem)) != bool(_NEGATION.search(b.stem)):
        signals.append("POLARITY_CHANGED")
    if _NUMBERS.findall(a.stem) != _NUMBERS.findall(b.stem):
        signals.append("NUMBER_CHANGED")
    tier = ("probable" if (score >= .87 or (equivalent and focus_len >= 11 and not binary)) and "POLARITY_CHANGED" not in signals
            and "NUMBER_CHANGED" not in signals and (not a.options or option_score >= .87) else "possible_variant")
    return tier, round(min(.99,score),6), tuple(signals)


class BioIndex:
    """Transaction-local inverted index of biological text, independent of option order."""

    def __init__(self, rows):
        self.entries = {}
        self.groups = {}
        self.inverted = defaultdict(list)
        self.extend(rows)

    def extend(self, rows):
        """Append newly flushed question IDs to the current transaction's snapshot."""
        for qid, content, gid, material in rows:
            if qid in self.entries:
                raise ValueError("查重索引包含重复的试题 ID")
            text = content.lstrip()
            if gid and material:
                text = text.removeprefix(material).lstrip()
                self.groups[qid] = gid
            item = parse(text)
            self.entries[qid] = item
            for key in self.keys(item):
                self.inverted[key].append(qid)

    def remove(self, qid):
        """Retire a changed or deleted item from every posting list."""
        item = self.entries.pop(qid)
        self.groups.pop(qid, None)
        for key in self.keys(item):
            ids = self.inverted[key]
            ids.remove(qid)
            if not ids:
                del self.inverted[key]

    @staticmethod
    def keys(item):
        if not (item.stem or any(item.options)):
            yield ('visual', '')
        elif item.stem:
            yield ('stem', item.stem)
        if item.options:
            yield ('opts', tuple(sorted(item.options)))
            for statement in set(item.options):
                if len(statement) >= 12:
                    yield ('long', statement)
        for gram in item.grams:
            yield ('g',gram)
        if len(item.focus) < 6:
            for word in set(item.options):
                if len(word) >= 2:
                    yield ('opt',word)

    def matches(self, item, exclude=None, *, previous_only=False):
        counts = Counter()
        direct = set()
        for key in self.keys(item):
            ids = self.inverted.get(key, ())
            if key[0] in ('stem','opts'):
                direct.update(ids)
            elif key[0]=='g':
                counts.update(ids)
            else:
                direct.update(ids)
        # With a query of size A, candidate size B and N shared grams,
        # B >= N, so 2N >= 0.23(A+B) requires 177N >= 23A. Reject common
        # single-gram hits before following millions of dictionary pointers.
        size = len(item.grams)
        minimum = (23 * size + 176) // 177
        direct.update(i for i, n in counts.items()
                      if n >= minimum and n * 2 >= .23 * (size + len(self.entries[i].grams)))
        ranked = []
        for i in direct:
            if exclude == i or (previous_only and i >= exclude):
                continue
            other = self.entries[i]
            if self.groups.get(i) and self.groups[i] == self.groups.get(exclude) and item != other:
                continue
            if not (item.stem or any(item.options) or other.stem or any(other.options)):
                ranked.append((0, i))
                continue
            found = evidence(item, other)
            if found:
                ranked.append((-found[1],i))
        return [i for _,i in sorted(ranked)]

