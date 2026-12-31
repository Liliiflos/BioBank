"""Exercise typed sources, old v19 tables and paper/ZIP round-trips in a disposable DB."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from fastapi import HTTPException
from scripts.verify_bio_selection import trial_package


def check(work):
    from mathbank import paths
    paths.DATABASE_FILE = paths.DATABASE_PATH = work / "source.db"
    paths.SYSTEM_GENERATED_DIR = work / "runtime"
    paths.DATA_BACKUP_DIR = work / "snapshots"
    paths.SCHEMA_SNAPSHOT_DIR = work / "schema"
    paths.LOCAL_CONTENT_SOURCES_PATH = work / "content_sources.json"
    paths.UPLOADS_DIR = work / "images"
    paths.UPLOADS_DIR.mkdir()
    from mathbank import database as db, scores
    from mathbank.bio_analysis import paper_index
    from mathbank.bio_api import create_bio_router, import_package, read_paper_package, summary
    from mathbank.bio_selection import selection_pool
    from mathbank.bio_sources import classify_source
    from mathbank.library_transfer import export_library_zip, import_library_zip
    from mathbank.question_search import bio_filter_options, filter_source_labels
    from mathbank.question_queries import QuestionReadSnapshot, page_questions

    test = TestCase()
    test.assertEqual(Path(db.engine.url.database), paths.DATABASE_FILE)
    router = create_bio_router(uploads_dir=paths.UPLOADS_DIR, uploads_prefix="static/uploads",
                               index_question=None, schedule_export=None)
    api = {route.path: route.endpoint for route in router.routes}
    fixture = trial_package("custom", "城市选拔试卷")
    for invalid in (dict(institution="甲"), dict(source_category="错误类别"),
                    dict(source_category="学校考试", institution="甲"),
                    *(dict(source_category="培训机构", institution=s)
                      for s in (None, "", "  ", "一\n二", "学校考试", "甲"*101))):
        with test.assertRaises(ValueError):
            read_paper_package(json.dumps(dict(fixture, paper={**fixture["paper"], **invalid})).encode())
    for label in ("IBO", "USABO", "BBO", "臺灣生物競賽"):
        test.assertEqual(classify_source(label), ("国际竞赛", ""))
    try:
        db.init_db()
        with db.engine.begin() as conn:
            # Reconstruct the legacy schema, including its original indexes.
            conn.exec_driver_sql("DROP INDEX ix_bio_paper_catalog")
            for table in ("bio_question_citations", "bio_source_papers"):
                for field in ("source_category", "institution"):
                    conn.exec_driver_sql(f"ALTER TABLE {table} DROP COLUMN {field}")
        db.init_db()
        db.ensure_source_columns(db.engine)
        with db.engine.connect() as conn:
            test.assertIn("ix_bio_paper_catalog", {row[1] for row in conn.exec_driver_sql(
                "PRAGMA index_list(bio_source_papers)")})
        with db.SessionLocal() as session:
            def add(data):
                package = read_paper_package(json.dumps(data).encode())
                return import_package(session, package, paths.UPLOADS_DIR, "static/uploads", lambda *a: None)

            def query(include=None, exclude=None):
                return api["/api/bio/papers"](db=session, bio_source=include, bio_exclude_source=exclude)

            def questions(include=None, exclude=None):
                return filter_source_labels(session.query(db.Question), db.Question.source, include, exclude)

            add(fixture)
            pid = fixture["paper"]["id"]
            previous = session.get(db.BioSourcePaper, pid).digest
            fixture["paper"].update(source_category="培训机构", institution="新机构")
            test.assertEqual(add(fixture)[:2], (0, 1))
            test.assertEqual(session.get(db.BioSourcePaper, pid).digest, previous)
            raw = api["/api/bio/papers/{paper_id}/package"](pid, db=session).body
            test.assertEqual(read_paper_package(raw).paper["institution"], "新机构")
            test.assertEqual(add(json.loads(raw))[:2], (0, 1))
            with test.assertRaises(HTTPException):
                add(dict(fixture, paper=dict(fixture["paper"], institution="其他机构")))
            for suffix, brand in (("new", "新机构"), ("another", "二号机构"), ("alias", "远程")):
                data = trial_package(suffix, "城市选拔试卷")
                data["paper"].update(source_category="培训机构", institution=brand)
                if suffix == "new":
                    data["questions"].append(dict(data["questions"][0], number="二"))
                add(data)
            add(trial_package("legacy", "远程根基计划"))
            add(trial_package("self", "自主命题"))
            test.assertEqual(summary(read_paper_package(json.dumps(data).encode()))["paper"]["institution"], "愿程")
            test.assertEqual(query("institution:新机构")["matched"], 2)
            test.assertEqual(query("category:培训机构", "institution:愿程")["matched"], 3)
            test.assertEqual(query(["category:自主命题", "institution:二号机构"])["matched"], 2)
            test.assertEqual(query("城市选拔试卷")["matched"], 4)
            test.assertEqual(questions("category:培训机构", "institution:新机构").count(), 3)
            records = questions("institution:新机构")
            test.assertEqual(records.count(), 3)
            shared_id = records.first().id
            test.assertEqual(records.first().to_summary_dict("A")["institution"], "新机构")
            snapshot = QuestionReadSnapshot(session)
            try:
                page = page_questions(records, snapshot, page=1, page_size=2, single_scan=True)
                test.assertEqual((page.total, len(page.items)), (3, 2))
            finally:
                snapshot.close()
                session.rollback()
            for items in (paper_index(session)["papers"], scores._paper_list()):
                test.assertEqual(sum(p["institution"] == "新机构" for p in items), 2)
            test.assertEqual(scores._paper("source:" + pid)["institution"], "新机构")
            archive = work / "share.zip"
            export_library_zip(session, archive, uploads_dir=paths.UPLOADS_DIR, question_ids=[shared_id])
            session.rollback()
            result = import_library_zip(session, archive, uploads_dir=paths.UPLOADS_DIR)
            test.assertEqual(questions("institution:新机构").count(), 4)
            copy = session.get(db.Question, result["id_map"][shared_id])
            test.assertEqual(copy.to_dict("A")["institution"], "新机构")
            test.assertIsNone(copy.bio_origin)
            pool = selection_pool(session)
            test.assertEqual(sum(q["institution"] == "新机构" for q in pool["items"]), 4)
            for report in (query(), bio_filter_options(session), pool):
                cat = report["source_catalog"]
                test.assertEqual(sum(item["count"] for item in cat), 6)
                for brand, count in (("新机构", 2), ("二号机构", 1), ("愿程", 2)):
                    test.assertEqual(sum(item["count"] for item in cat if item["institution"] == brand), count)
            print("来源扩展、旧库接入、同名引文过滤、原卷与分享包、组卷及成绩关联验证通过")
    finally:
        db.engine.dispose()


if __name__ == "__main__":
    with TemporaryDirectory(prefix="BioBank-source-") as tmp:
        check(Path(tmp))
