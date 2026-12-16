"""Validation shared by BioBank and its offline exam cleaner."""

import unicodedata

ROLE_WEIGHTS = {"primary": 1.0, "secondary": 0.6}
MAX_SECONDARY_TOPICS = 3
SECONDARY_ONLY_SECTIONS = frozenset({"12.9", "12.10"})


def secondary_only(topic_id):
    return topic_id.rpartition(".")[0] in SECONDARY_ONLY_SECTIONS


def validate_catalog(catalog):
    """Check canonical workbook IDs, unique names, and one path per topic."""
    def child_index(rows, parent, depth):
        result = {}
        for row in rows:
            code = row["id"]
            parts = code.split(".")
            if (len(parts) != depth or not all(part.isascii() and part.isdecimal() for part in parts)
                    or code.rpartition(".")[0] != parent or code in result):
                raise ValueError(f"请核对全科目录中的编号及所属路径（{code}）。")
            result[code] = row
        return result

    if catalog.get("version") != 5 or not catalog.get("disciplines"):
        raise ValueError("请选择考查范围修订版三级目录（版本 5）。")
    if set(catalog.get("secondary_only_sections", SECONDARY_ONLY_SECTIONS)) != SECONDARY_ONLY_SECTIONS:
        raise ValueError("生物统计基础和统计建模专题限定为次考点。")
    names = set()
    for discipline_id, discipline in child_index(catalog["disciplines"], "", 1).items():
        sections = child_index(discipline["sections"], discipline_id, 2)
        topics_seen = set()
        for section_id in sections:
            topics = child_index((topic for topic in discipline["topics"] if topic["section"] == section_id),
                                 section_id, 3)
            if not topics or len(topics) != sections[section_id]["count"]:
                raise ValueError(f"请核对专题 {section_id} 的知识点数量。")
            topics_seen.update(topics)
            for topic in topics.values():
                name = "".join(unicodedata.normalize("NFKC", topic["title"]).casefold().split())
                if not name or name in names or topic["discipline"] != discipline_id:
                    raise ValueError(f"请为知识点 {topic['id']} 指定唯一名称和所属学科。")
                if not topic.get("scope") or not topic.get("requirement"):
                    raise ValueError(f"请补齐 {topic['id']} 的考查范围和作答要求。")
                names.add(name)
        if len(topics_seen) != len(discipline["topics"]) or len(topics_seen) != discipline["count"]:
            raise ValueError(f"请为学科 {discipline_id} 的每个知识点指定唯一专题。")
    return catalog


def validate_topic_assignments(value, topic_ids):
    """Validate current-catalog labels and return them in primary-first order."""
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_SECONDARY_TOPICS + 1:
        raise ValueError("每道题须有 1 个主要知识点，可另选最多 3 个次要知识点。")
    seen = set()
    for item in value:
        if not isinstance(item, dict) or set(item) != {"id", "role"}:
            raise ValueError("每个知识点须提供 id 和 role。")
        topic_id, role = item["id"], item["role"]
        if not isinstance(topic_id, str) or topic_id not in topic_ids:
            raise ValueError("知识点编号须取自考查范围修订版的三级目录。")
        if not isinstance(role, str) or role not in ROLE_WEIGHTS:
            raise ValueError("知识点角色须为 primary（主要）或 secondary（次要）。")
        if role == "primary" and secondary_only(topic_id):
            raise ValueError(f"{topic_id} 属于生物统计学，只能作为次考点。请选取题目研究的生物学问题作为主考点。")
        if topic_id in seen:
            raise ValueError("每个知识点在同一道题中须只选一次。")
        seen.add(topic_id)
    if sum(item["role"] == "primary" for item in value) != 1:
        raise ValueError("每道题须恰有 1 个主要知识点。")
    return sorted(value, key=lambda item: item["role"] != "primary")
