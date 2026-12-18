"""Read-only regression checks for the scope-revision catalog and distributed papers.

Run with the bundled Python from the app folder: python -B -m scripts.verify_bio_catalog
"""
import hashlib
import json
from pathlib import Path
from unittest import TestCase
from zipfile import ZipFile

from mathbank.bio_catalog_upgrade import reviewed
from mathbank.bio_paper import read_paper_package, validate_question
from mathbank.bio_difficulty import estimate_difficulty
from mathbank.bio_taxonomy import normalize_bio_topics, search_taxonomy, taxonomy, topic_index


def main():
    root = Path(__file__).resolve().parents[1]
    source = root.parent
    catalog = taxonomy()
    check = TestCase()
    check.assertEqual(catalog["levels"], ["学科", "专题", "知识点"])
    check.assertEqual(len(catalog["disciplines"]), 12)
    check.assertEqual(sum(len(d["sections"]) for d in catalog["disciplines"]), 132)
    check.assertEqual(len(topic_index()), 856)
    check.assertEqual(sum(item["section"] in {"12.9", "12.10"} for item in topic_index().values()), 15)
    normalize_bio_topics([{"id": "12.8.2", "role": "primary"}])
    check.assertEqual(search_taxonomy("鱼鳃逆流")[0]["id"], "8.7.8")
    check.assertEqual(search_taxonomy("7.13.3", discipline="7", section="7.13")[0]["title"], "消化道分区")
    check.assertFalse(search_taxonomy("7.13.3", discipline="8"))
    for code, item in topic_index().items():
        if item["section"] in {"12.9", "12.10"}:
            with check.assertRaises(ValueError):
                normalize_bio_topics([{"id": code, "role": "primary"}])
            normalize_bio_topics([{"id": "9.7.1", "role": "primary"}, {"id": code, "role": "secondary"}])
    primary = {"id": "7.13.3", "role": "primary"}
    secondary = {"id": "8.8.2", "role": "secondary"}
    check.assertEqual(normalize_bio_topics([secondary, primary])[0]["role"], "primary")
    for invalid in ([], [secondary], [primary, dict(secondary, role="primary")],
                    [primary, dict(primary, role="secondary")], [dict(primary, id="7.13.3.1")],
                    [primary] + [dict(secondary, id=f"8.8.{i}") for i in range(1, 5)]):
        with check.assertRaises(ValueError):
            normalize_bio_topics(invalid)
    print("三级目录及主次考点校验通过")
    book = source / "outputs" / "联赛知识体系" / catalog["workbook"]["name"]
    if book.exists():
        check.assertEqual(hashlib.sha256(book.read_bytes()).hexdigest(), catalog["workbook"]["sha256"])
        print("来源工作簿指纹一致")
    plugin = source / "bio-exam-cleaner.zip"
    if plugin.exists():
        with ZipFile(plugin) as bundle:
            catalog_files = [name for name in bundle.namelist() if name.endswith("/bio_taxonomy.json")]
            check.assertEqual(len(catalog_files), 1)
            check.assertEqual(bundle.read(catalog_files[0]), (root / "bio_taxonomy.json").read_bytes())
            for name in ("bio_sources.py", "bio_topic_rules.py", "bio_taxonomy_search.py", "bio_difficulty.py",
                         "bio_group_text.py", "bio_visual.py"):
                script = next(n for n in bundle.namelist() if n.endswith("/" + name))
                check.assertEqual(bundle.read(script).decode("utf-8-sig").splitlines(),
                                  (root / "mathbank" / name).read_text("utf-8-sig").splitlines(), name)
        print("插件与题库目录、检索及规则一致")
    exams = source / "examples" / "chsbo-full"
    if exams.is_dir():
        for year, count in ((2020, 103), (2022, 105), (2023, 100), (2025, 72), (2026, 72)):
            file = exams / f"chsbo-{year}-full.biobank.json"
            package = read_paper_package(file.read_bytes())
            check.assertEqual(package.paper["year"], year)
            check.assertEqual(package.paper["source"], "联赛题目")
            check.assertEqual(len(package.questions), count)
            check.assertEqual(package.data["taxonomy_version"], 5)
            plan = reviewed()[package.paper["id"]]["assignments"]
            for n, question in enumerate(package.questions, 1):
                check.assertEqual(question["number"], str(n))
                check.assertIsInstance(question.get("difficulty_assessment"), dict)
                rating = estimate_difficulty(question["difficulty_assessment"])
                check.assertEqual(rating["level"], question["difficulty"])
                tags = normalize_bio_topics(question["topics"])
                check.assertEqual([tag["topic_id"] for tag in tags], plan[str(n)], (year, n))
                if year == 2026:
                    check.assertEqual(tags[0]["topic_id"], catalog["examples_2026"][str(n)]["topic"], n)
            print(f"{year} 年 {count} 题校验通过")
        sample = next(item for item in package.questions if not item.get("material_id")
                      and not item["has_visual"] and "asset:" not in json.dumps(item))
        rating = sample["difficulty_assessment"]
        for invalid in (None, dict(rating, score=99), dict(rating, dimensions={}),
                        dict(rating, dimensions={k: dict(v, evidence="重复填写同样的文字")
                                                for k, v in rating["dimensions"].items()})):
            for version in (1, 2):
                with check.assertRaises(ValueError):
                    validate_question(dict(sample, difficulty_assessment=invalid), {}, set(), {}, version=version)
        for scores, expected in (((1,1,0,0), "easy"), ((1,1,1,0), "medium"), ((3,0,0,0), "hard"),
                                 ((2,2,2,2), "hard"), ((3,2,2,2), "expert")):
            dims = {k: dict(v, level=n) for (k, v), n in zip(rating["dimensions"].items(), scores)}
            result = estimate_difficulty(dict(version=1, target=rating["target"], dimensions=dims))
            check.assertEqual(result["level"], expected)
        print("四维判据与难度分档校验通过")


if __name__ == "__main__":
    main()
