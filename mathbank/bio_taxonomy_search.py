"""Catalog retrieval shared by BioBank and the external cleanup plugin."""

import re
import unicodedata


_TERM_BREAK = re.compile(r"[\s、，,；;（）()：:与及和]+")
_SECTION_NUMBER = re.compile(r"^(?:(?:chapter|concept)\s+)?\d+(?:\.\d+)*[.:\s]+", re.I)


def _key(text):
    return "".join(char for char in unicodedata.normalize("NFKC", text).casefold()
                   if char.isalnum())


def _terms(topic):
    values = [topic["title"], *topic.get("aliases", [])]
    values.extend(term for term in _TERM_BREAK.split(topic["title"]) if len(term) >= 3)
    values.extend(_SECTION_NUMBER.sub("", ref["original_section"]).strip()
                  for ref in topic.get("references", []) if ref.get("original_section"))
    return dict.fromkeys(values)


def search_taxonomy(catalog, query, *, discipline=None, section=None, limit=8):
    """Return observable lexical matches and their textbook references."""
    disciplines = {entry["id"] for entry in catalog["disciplines"]}
    sections = {item["id"]: item for entry in catalog["disciplines"] for item in entry["sections"]}
    if discipline and discipline not in disciplines:
        raise ValueError("请选择当前目录中的学科。")
    if section and section not in sections:
        raise ValueError("请选择当前目录中的专题。")
    if type(limit) is not int or not 1 <= limit <= 30:
        raise ValueError("每次检索可返回 1 到 30 条候选。")
    query_key = _key(query[:10000])
    if len(query_key) < 2:
        return []
    matches = []
    for entry in catalog["disciplines"]:
        if discipline and discipline != entry["id"]:
            continue
        for topic in entry["topics"]:
            section_id = topic["section"]
            if section and section_id != section:
                continue
            matched = []
            if query.strip() == topic["id"]:
                matched.append((1000, topic["id"]))
            for term in _terms(topic):
                key = _key(term)
                if len(key) < 2:
                    continue
                if key == query_key:
                    matched.append((200 + len(key), term))
                elif key in query_key:
                    matched.append((100 + min(len(key), 70), term))
                elif 2 <= len(query_key) <= 12 and query_key in key:
                    matched.append((40 + len(query_key), term))
            for value in (topic["scope"], topic["requirement"]):
                if query_key in _key(value):
                    matched.append((30 + len(query_key), query.strip()))
                elif len(query_key) > 10:
                    for term in _TERM_BREAK.split(value):
                        token = _key(term)
                        if len(token) >= 3 and token in query_key:
                            matched.append((20 + len(token), term))
            if matched:
                matched.sort(key=lambda item: (-item[0], item[1]))
                matches.append((matched[0][0], {
                    "id": topic["id"], "title": topic["title"],
                    "discipline": entry["id"], "discipline_title": entry["title"],
                    "section": section_id, "section_title": sections[section_id]["title"],
                    "secondary_only": section_id in catalog.get("secondary_only_sections", ("12.9", "12.10")),
                    "scope": topic["scope"], "requirement": topic["requirement"],
                    "matched": [term for _, term in matched[:4]],
                }))
    matches.sort(key=lambda item: (-item[0], item[1]["id"]))
    return [result for _, result in matches[:limit]]
