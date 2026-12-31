"""Run python -B -m scripts.verify_archive [--print] on a temporary bank."""
import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase


def verify(work, print_files=False):
    from mathbank import paths
    paths.DATABASE_FILE = paths.DATABASE_PATH = work / "archive.db"
    paths.SYSTEM_GENERATED_DIR = work / "runtime"
    paths.LOCAL_CONTENT_SOURCES_PATH = work / "sources.json"
    paths.UPLOADS_DIR = work / "uploads"
    paths.UPLOADS_DIR.mkdir()

    from mathbank import database as db
    from mathbank.bio_archive import classify
    from mathbank.bio_api import create_bio_router, import_package, read_paper_package
    from mathbank.bio_taxonomy import taxonomy
    from scripts.verify_bio_selection import trial_package

    check = TestCase()
    check.assertEqual(Path(db.engine.url.database), paths.DATABASE_FILE)
    check.assertEqual(classify({"A": 80, "B": 20}, {})["paper_kind"], "single")
    check.assertEqual(classify({"A": 79, "B": 21}, {})["paper_kind"], "module")
    animal = classify({"动物学": 92, "演化生物学": 23, "生理学": 3, "生态学": 2}, {},
                      {"动物学": 111, "演化生物学": 34, "生理学": 7, "生态学": 6, "细胞生物学": 2})
    check.assertEqual(animal["paper_kind"], "single")
    check.assertAlmostEqual(animal["subject_concentration"], 314/360, places=5)
    check.assertEqual(classify({"A": 60, "B": 40}, {}, {"A": 100, "B": 50})["paper_kind"], "module")
    for group in (("生物化学", "分子生物学", "细胞生物学"), ("植物学", "植物生理学"),
                  ("动物学", "生理学"), ("遗传学", "演化生物学")):
        primary = {group[0]: 75, group[1]: 25}
        result = classify(primary, {}, {group[0]: 95, group[1]: 50})
        check.assertEqual(result["paper_kind"], "module")
        check.assertCountEqual(result["module_subjects"], group[:2])
    check.assertEqual(classify(dict(enumerate([38, 20, 10, 10, 10, 10, 2])), {})["paper_kind"], "module")
    check.assertEqual(classify(dict(enumerate([37, 20, 10, 10, 10, 10, 3])), {})["paper_kind"], "comprehensive")
    unknown = classify({}, {"unrated": 3})
    check.assertEqual(unknown["paper_kind"], "unknown")
    check.assertIsNone(unknown["difficulty_coefficient"])
    check.assertEqual(classify({}, dict(easy=2, hard=1, expert=1, unrated=1))["difficulty_coefficient"], .406)
    topic_ids = [d["topics"][0]["id"] for d in taxonomy()["disciplines"]]
    check.assertEqual(len(topic_ids), 12)
    router = create_bio_router(uploads_dir=paths.UPLOADS_DIR, uploads_prefix="static/uploads",
                               index_question=None, schedule_export=None)
    api = {route.path: route.endpoint for route in router.routes}
    try:
        db.Base.metadata.create_all(db.engine)
        with db.SessionLocal() as session:
            def query(**kwargs):
                return api["/api/bio/papers"](db=session, **dict(
                    {"bio_source": None, "bio_exclude_source": None, "metrics": True}, **kwargs))

            def add(data):
                package = read_paper_package(json.dumps(data).encode())
                import_package(session, package, paths.UPLOADS_DIR, "static/uploads", lambda *args: None)
                return package.paper["id"]

            check.assertEqual(query()["sources"], [])
            sample = trial_package("a", "校本")
            sample["questions"][0]["analysis"] = "解析分界校验"
            first = add(sample)
            second = add(trial_package("b", "校本专题"))
            third = add(trial_package("c", "乙校"))
            report = query(bio_source=["校本"])
            check.assertEqual([p["id"] for p in report["papers"]], [first])
            check.assertEqual(report["source_counts"], {"校本": 1, "校本专题": 1, "乙校": 1})
            check.assertSetEqual(set(report["sources"]), set(report["source_counts"]))
            check.assertEqual(query(bio_exclude_source=["校本"])["matched"], 2)
            check.assertEqual(query(paper_kind="single")["matched"], 3)
            # Exercise cache invalidation from a second physical connection.
            def first_metrics():
                return next(p for p in query()["papers"] if p["id"] == first)

            before = first_metrics()
            check.assertEqual(before["difficulty_counts"]["medium"], 1)
            before["difficulty_counts"]["medium"] = -1
            check.assertEqual(first_metrics()["difficulty_counts"]["medium"], 1)
            with db.SessionLocal() as other:
                qid = other.query(db.BioQuestionOrigin.question_id).filter_by(paper_id=first).scalar()
                origin = other.get(db.BioQuestionOrigin, qid)
                original_score = origin.score
                origin.score = 12.5
                other.get(db.Question, qid).difficulty = "hard"
                other.commit()
                check.assertEqual(first_metrics()["difficulty_counts"]["hard"], 1)
                check.assertEqual(first_metrics()["total_score"], 12.5)
                origin.score = original_score
                other.get(db.Question, qid).difficulty = "medium"
                other.commit()
                check.assertEqual(first_metrics()["difficulty_counts"]["medium"], 1)
                check.assertEqual(first_metrics()["total_score"], before["total_score"])
            check.assertEqual(first_metrics(), query(bio_source=["校本"])["papers"][0])
            # Multiple primary and secondary tags from one subject count once per question.
            labels = session.query(db.BioQuestionTopic).filter_by(question_id=qid).all()
            subject = next(s for s in taxonomy()["disciplines"] if s["id"] == labels[0].topic_id.split('.')[0])
            used = {label.topic_id for label in labels}
            additions = [db.BioQuestionTopic(question_id=qid, topic_id=t["id"], role="secondary", position=i)
                         for i,t in enumerate([t for t in subject["topics"] if t["id"] not in used][:2], 10)]
            session.add_all(additions)
            session.flush()
            check.assertEqual(first_metrics()["subject_coverage"][subject["title"]], 1)
            check.assertEqual(first_metrics(), query(bio_source=["校本"])["papers"][0])
            session.rollback()
            for pid, count in [(second, 1), (third, 6)]:
                for index, topic in enumerate(topic_ids[:count], 2):
                    row = db.Question(content="测试题", difficulty="hard")
                    row.bio_origin = db.BioQuestionOrigin(paper_id=pid, position=index, number=str(index))
                    row.bio_topics.append(db.BioQuestionTopic(topic_id=topic, role="primary", position=0))
                    session.add(row)
                session.get(db.BioSourcePaper, pid).expected_count = count + 1
            session.commit()
            report = query(sort="difficulty_desc")
            check.assertEqual([p["id"] for p in report["papers"]], [third, second, first])
            check.assertEqual(query(paper_kind="comprehensive")["matched"], 1)
            narrow = query(paper_kind="module", item_difficulty="hard", coefficient_min=.458, coefficient_max=.458)
            check.assertEqual(narrow["matched"], 1)
            paper = narrow["papers"][0]
            check.assertEqual((paper["id"], paper["rated_count"], len(paper["matching_ids"])), (second, 2, 1))
            check.assertEqual(paper["difficulty_coefficient"], .458)
            print("来源筛选、原卷分类、题目与整卷难度筛选、排序及边界值通过")
            from io import BytesIO
            from zipfile import ZipFile
            pair = api["/api/bio/papers/{paper_id}/export/{fmt}"]
            for explain in (False, True):
                archive = pair(first, "markdown", explain, session)
                with ZipFile(BytesIO(archive.body)) as docs:
                    paper = docs.read("单题格式校验_试题.md").decode()
                    key = docs.read("单题格式校验_答案.md").decode()
                    check.assertNotIn("【甲】", paper)
                    check.assertNotIn("解析分界校验", paper)
                    check.assertNotIn("完整材料", key)
                    check.assertLess(key.index("答案速查表"), key.index("【甲】"))
                    check.assertIn("【乙】", key)
                    check.assertEqual("解析分界校验" in key, explain)
            if print_files:
                import pymupdf
                for answers in (False, True):
                    response = api["/api/bio/papers/{paper_id}/word"](first, answers=answers, db=session)
                    check.assertTrue(response.body.startswith(b"PK"))
                    pdf = api["/api/bio/papers/{paper_id}/pdf"](first, answers=answers, db=session)
                    check.assertEqual(pdf.media_type, "application/pdf")
                    with pymupdf.open(stream=pdf.body, filetype="pdf") as doc:
                        text = "".join("".join(page.get_text().split()) for page in doc)
                        check.assertIn("单题格式校验", text)
                        check.assertEqual("参考答案与解析" in text, answers)
                for fmt, ext in (("word", "docx"), ("pdf", "pdf")):
                    with ZipFile(BytesIO(pair(first, fmt, False, session).body)) as docs:
                        check.assertEqual(len(docs.namelist()), 2)
                        key = docs.read("单题格式校验_答案." + ext)
                        if fmt == "word":
                            with ZipFile(BytesIO(key)) as word:
                                text = word.read("word/document.xml").decode()
                                check.assertIn("<w:tbl>", text)
                        else:
                            with pymupdf.open(stream=key, filetype="pdf") as doc:
                                text = "".join("".join(page.get_text().split()) for page in doc)
                        check.assertLess(text.index("答案速查表"), text.index("【甲】"))
                        check.assertNotIn("解析分界校验", text)
                print("原卷试题和答案的 Word、PDF 和 Markdown 导出通过")
    finally:
        db.engine.dispose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--print", action="store_true", help="Exercise real local Pandoc and Office conversion.")
    with TemporaryDirectory(prefix="biobank-archive-") as folder:
        verify(Path(folder), parser.parse_args().print)
