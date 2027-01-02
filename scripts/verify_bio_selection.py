"""Regression for one-record experiments, preset sources and exact label filters.
Run with python -B -m scripts.verify_bio_selection from the app directory.
"""
import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch


def trial_package(suffix="solo", source="自主命题"):
    # Structure-only fixture. Placeholders exercise the original internal numbering.
    return dict(schema="biobank.paper", version=2, taxonomy_version=5,
                paper=dict(id="structure-" + suffix, title="单题格式校验", source=source, year=2026),
                questions=[dict(number="一", question_type="experimental", score=100,
                    stem="【完整材料】"+suffix+"\n\n（1）【第一问】\n\n（2）【第二问】",
                    answer="（1）【甲】\n\n（2）【乙】", has_visual=False,
                    topics=[dict(id="12.8.2",role="primary"),dict(id="12.9.1",role="secondary")],
                    difficulty_assessment=dict(version=1, target="格式测试",
                        dimensions={k:dict(level=n,evidence="【格式校验】"+k)
                                    for k,n in zip(("concept","reasoning","representation","transfer"),(1,2,0,1))}))])


def check(work):
    from mathbank import paths
    paths.TEACHING_FILE = work / "teaching.db"
    paths.USER_SETTINGS_FILE = work / "preferences.json"
    paths.METADATA_FILE = work / "custom_metadata.json"
    paths.DATABASE_FILE = paths.DATABASE_PATH = work / "selection.db"
    paths.SYSTEM_GENERATED_DIR = work / "system"
    paths.DATA_BACKUP_DIR = work / "backup"
    paths.SCHEMA_SNAPSHOT_DIR = work / "snapshots"
    paths.EXPORT_PREFLIGHTS_DIR = work / "reports"
    paths.UPLOADS_DIR = paths.TEST_UPLOADS_DIR = work / "uploads"
    paths.RETAINED_UPLOADS_DIR = work / "retained"
    paths.ENV_FILE = work / ".env"
    with patch.object(sys,"argv",[*sys.argv,"pytest-selection"]):
        import main
    from mathbank import database
    from mathbank.bio_analysis import paper_coverage
    from mathbank.bio_api import import_package, original_markdown, summary
    from mathbank.bio_paper import read_paper_package
    from mathbank.bio_selection import selection_pool
    from mathbank.bio_taxonomy import apply_bio_filters
    from mathbank.question_search import bio_filter_options, filter_source_labels

    test=TestCase()
    def package(data):
        return read_paper_package(json.dumps(data).encode())
    test.assertEqual(Path(database.engine.url.database), paths.DATABASE_FILE)
    try:
        fixture = trial_package()
        document = package(fixture)
        test.assertEqual(summary(document)["question_count"],1)
        test.assertEqual(summary(document)["group_count"],0)
        test.assertIn(fixture["questions"][0]["stem"],original_markdown(document,answers=False)[0])
        broken=trial_package()
        broken["materials"]=[dict(id="separate",markdown="【外部材料】")]
        broken["questions"][0]["material_id"]="separate"
        with test.assertRaisesRegex(ValueError,"整项|实验"):
            package(broken)
        with database.SessionLocal() as db:
            def ingest(data):
                return import_package(db,package(data),main.UPLOAD_DIR,main.UPLOAD_DIR_REL,lambda *a:None)
            test.assertEqual(bio_filter_options(db)["sources"],["联赛题目","自主命题"])
            test.assertEqual(ingest(fixture)[0],1)
            test.assertEqual(ingest(fixture)[0],0)
            test.assertEqual(main.get_db_stats(db,summary=True),{
                "status":"success","total_count":1,"visual_count":0})
            test.assertEqual(main.get_db_stats(db)["bio_difficulty_counts"]["medium"],1)
            items = selection_pool(db)["items"]
            test.assertEqual(len(items),1)
            test.assertEqual(items[0]["question_type"],"experimental")
            test.assertIsNone(items[0]["group"])
            test.assertEqual(items[0]["difficulty"],"medium")
            test.assertEqual(items[0]["score"],100)
            key="source:structure-solo"
            coverage=paper_coverage(paper=[key],cart=[],db=db)["papers"][key]
            test.assertEqual(len(coverage),1)
            test.assertEqual(len(coverage[0]["topics"]),2)
            for index,name in enumerate(["联赛题目","校本","校本专题"]):
                test.assertEqual(ingest(trial_package(str(index),name))[0],1)
            # Opening the source panel repeatedly should reuse a private copy.
            from mathbank import question_search
            db.commit()
            with patch.object(question_search, "_read_filter_options",
                              wraps=question_search._read_filter_options) as read:
                options = bio_filter_options(db)
                expected = options["sources"].copy()
                options["sources"].clear()
                test.assertEqual(bio_filter_options(db)["sources"], expected)
                test.assertEqual(read.call_count, 1)
                # A commit through another connection invalidates the projection.
                with database.SessionLocal() as writer:
                    item = writer.query(database.Question).filter_by(source="校本").one()
                    item.source = "轮换来源"
                    writer.commit()
                    test.assertIn("轮换来源", bio_filter_options(db)["sources"])
                    item.source = "校本"
                    writer.commit()
                test.assertEqual(bio_filter_options(db)["sources"], expected)
                test.assertEqual(read.call_count, 3)
            with patch.object(main, "get_current_curriculum", return_value={}):
                rows = db.query(database.Question).order_by(database.Question.id).all()
                for row, (book, chapter, topic) in zip(rows, [
                    (None,"甲","乙"), ("","甲","乙"), ("册一","章节","主题"), ("册二","","")
                ]):
                    row.category_compulsory = book
                    row.category_chapter = chapter
                    row.category_knowledge = topic
                rows[0].source = "事务内来源"
                db.flush()
                test.assertIn("事务内来源", bio_filter_options(db)["sources"])
                test.assertEqual(main.list_categories(db), {"册一":{"章节":["主题"]},"册二":{}})
                db.rollback()
                test.assertEqual(bio_filter_options(db)["sources"], expected)
            stats=main.get_db_stats(db)
            test.assertEqual(stats["bio_difficulty_counts"]["medium"],4)
            test.assertEqual(main.get_db_stats(db,summary=True),
                             {k:stats[k] for k in ("status","total_count","visual_count")})
            # Test the UTC+8 boundary and avoid caching the view of a write transaction.
            import datetime
            for index, row in enumerate(db.query(database.Question).all()):
                row.created_at=datetime.datetime(2026,1,1,15,59,59,999999)+datetime.timedelta(microseconds=index)
                row.category_compulsory="必修一"
                row.category_chapter="测验"
            db.flush()
            changed=main.get_db_stats(db)
            test.assertEqual(changed["daily_adds"],{"2026-01-01":1,"2026-01-02":3})
            test.assertEqual(changed["compulsory_chapter_counts"],{"必修一":{"测验":4}})
            db.rollback()
            test.assertEqual(main.get_db_stats(db),stats)
            for include,exclude,expected in [
                (None,None,4),("自主命题",None,1),(["联赛题目","校本"],["校本"],1),
                (None,["自主命题","联赛题目"],2),(["校本"],["校本"],0),
                (["校本","自主命题","联赛题目"],["校本专题"],3)]:
                rows=apply_bio_filters(db.query(database.Question),topic=None,role=None,discipline=None,
                    year=None,paper_id=None,source=include,exclude_source=exclude)
                test.assertEqual(rows.count(),expected)
                archive=filter_source_labels(db.query(database.BioSourcePaper),
                    database.BioSourcePaper.source,include,exclude)
                test.assertEqual(archive.count(),expected)
            from fastapi import BackgroundTasks
            sample = trial_package("group")
            sample["materials"] = [{"id": "m", "markdown": "共用材料"}]
            sample["questions"] = [dict(sample["questions"][0], material_id="m", number=str(n),
                question_type="detailed_answer", score=n, stem=f"小题文字 {n}。") for n in (1, 2, 3)]
            test.assertEqual(import_package(db, package(sample), main.UPLOAD_DIR, main.UPLOAD_DIR_REL,
                                            lambda *a: None, positions="[2]")[0], 3)
            [members] = main.browser_metadata(db)["paper_groups"]
            test.assertEqual([score for _,score in members], [1, 2, 3])
            ids = [qid for qid,_ in members]
            payload = dict(title="整组选题", questions=[dict(id=ids[2], score=7, solution_space=4)])
            prepared = main._prepare_paper_export_questions(payload["questions"], db)
            test.assertEqual([row["question"]["id"] for row in prepared], ids)
            test.assertEqual([row["score"] for row in prepared], [1, 2, 7])
            test.assertEqual(prepared[-1]["solution_space"], 4)
            db.rollback()
            saved = main.save_paper(payload, BackgroundTasks(), db)
            test.assertIsInstance(saved, dict)
            written = db.query(database.PaperQuestion).filter_by(paper_id=saved["paper_id"]).order_by(
                database.PaperQuestion.order_index).all()
            test.assertEqual([row.question_id for row in written], ids)
            test.assertEqual([row.score for row in written], [1,2,7])
        print("整项实验入库、重复导入、组卷、考点分析、归档和来源勾选排除校验通过")
    finally:
        database.engine.dispose()


if __name__ == "__main__":
    with TemporaryDirectory(prefix="biobank-selection-") as tmp:
        check(Path(tmp))

