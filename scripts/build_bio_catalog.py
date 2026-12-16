"""Generate the offline BioBank catalogue from the scope-revision workbook (read only).

Run from the application directory with Python 3.10+ and openpyxl installed.
"""
import hashlib
import json
import sys
from pathlib import Path
from openpyxl import load_workbook

root = Path(__file__).resolve().parents[1]
if __name__ == "__main__":
    sys.path.insert(0, str(root))
from mathbank.bio_topic_rules import SECONDARY_ONLY_SECTIONS, validate_catalog


def catalogue(path):
    workbook = load_workbook(path, read_only=True, data_only=True)
    sheets = {s.title: list(s.values)[6:] for s in workbook}
    workbook.close()
    groups = {}
    nodes = {}
    subjects = {}
    for row in sheets["学科导航"]:
        if row[2]:
            code, name = row[2].split(" ", 1)
            subjects[code] = dict(id=code, title=name, paper_part=row[1], count=row[3], sections=[], topics=[])
    for index, row in enumerate(sheets["知识点总表"], 7):
        _, code, subject, section, title, scope, requirement = row
        parent, _ = code.rsplit(".", 1)
        root = parent.split(".")[0]
        branch = subjects[root]
        if subject != branch["title"] or code in nodes or not scope or not requirement:
            raise ValueError(f"知识点总表第 {index} 行的编号、学科或考查要求待核对。")
        if parent not in groups:
            groups[parent] = dict(id=parent, title=section, count=0)
            branch["sections"].append(groups[parent])
        if groups[parent]["title"] != section:
            raise ValueError(f"专题 {parent} 的名称待核对。")
        groups[parent]["count"] += 1
        nodes[code] = dict(id=code, title=title, discipline=root, section=parent, scope=scope,
                           requirement=requirement, workbook_row=index)
        branch["topics"].append(nodes[code])
    if any(s["count"] != len(s["topics"]) for s in subjects.values()):
        raise ValueError("请核对学科导航与知识点总表中各学科的知识点数量。")
    examples = {}
    for _, num, option, task, code, subject, name in sheets["真题索引"]:
        if str(num) in examples:
            raise ValueError(f"请核对真题索引中重复的第 {num} 题。")
        if nodes[code]["title"] != name or subjects[code.split(".")[0]]["title"] != subject:
            raise ValueError(f"真题索引第 {num} 题对应的知识点名称待核对。")
        examples[str(num)] = dict(topic=code, option=option, task=task)
    if set(examples) != set(map(str, range(1, 73))):
        raise ValueError("请核对 2026 年真题索引的 72 个题号。")
    return {
        "version": 5, "levels": ["学科", "专题", "知识点"],
        "secondary_only_sections": sorted(SECONDARY_ONLY_SECTIONS, key=lambda code: int(code.split(".")[1])),
        "workbook":{"name":path.name, "sha256":hashlib.sha256(path.read_bytes()).hexdigest(),
                    "topic_sheet":"知识点总表","topic_range":f"B7:G{6+len(nodes)}",
                    "directory_sheet":"学科导航","references_sheet":"教材索引","examples_sheet":"真题索引"},
        "books":[dict(subject=row[1],title=row[2],note=row[3]) for row in sheets["教材索引"]],
        "examples_2026":examples, "disciplines":list(subjects.values()),
    }


if __name__ == "__main__":
    source = root.parent / "outputs/联赛知识体系/生物竞赛知识点体系（考查范围修订版）.xlsx"
    data = validate_catalog(catalogue(source))
    output = (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    (root / "bio_taxonomy.json").write_bytes(output)
    plugin = root.parent / "bio-exam-cleaner/skills/clean-bio-exam/references"
    if plugin.is_dir():
        (plugin / "bio_taxonomy.json").write_bytes(output)
    print("学科", len(data["disciplines"]), "知识点", sum(d["count"] for d in data["disciplines"]))

