"""Regression for confirmed library deletions. Run as python -B -m scripts.verify_question_deletion."""
from pathlib import Path
import json
import tempfile
from unittest import TestCase
from unittest.mock import patch

from fastapi import BackgroundTasks, HTTPException


def check(work):
    import sys
    from mathbank import paths
    paths.TEACHING_FILE = work / "teaching.db"
    paths.USER_SETTINGS_FILE = work / "preferences.json"
    paths.METADATA_FILE = work / "custom_metadata.json"
    paths.DATABASE_FILE = paths.DATABASE_PATH = work / "math_question_bank.db"
    paths.ENV_FILE = work / ".env"
    paths.TEST_UPLOADS_DIR = paths.UPLOADS_DIR = work / "static/uploads"
    paths.DATA_BACKUP_DIR = work / "data_backup"
    paths.RETAINED_UPLOADS_DIR = paths.DATA_BACKUP_DIR / "retained_uploads"
    for key, path in list(vars(paths).items()):
        if isinstance(path, Path) and path.is_relative_to(paths.PROJECT_ROOT):
            rel = path.relative_to(paths.PROJECT_ROOT)
            if rel.parts and rel.parts[0] in (".system_generated", "data_backup"):
                setattr(paths, key, work / rel)
    with patch.object(sys, "argv", [*sys.argv, "pytest-delete"]):
        import main
    from mathbank import database as db
    from mathbank.bio_api import import_package
    from mathbank.bio_paper import read_paper_package
    from mathbank.question_assets import embedded_question_assets
    main.UPLOAD_DIR_REL = "static/uploads"
    test = TestCase()
    test.assertEqual(Path(db.engine.url.database), work / "math_question_bank.db")
    test.assertEqual(Path(main.UPLOAD_DIR), work / "static/uploads")
    folder = main.DATA_BACKUP_DIR / "before-question-delete"
    test.assertTrue(folder.is_relative_to(work))
    package = read_paper_package((paths.PROJECT_ROOT.parent / "examples/chsbo-full/chsbo-2026-full.biobank.json").read_bytes())
    origin = package.paper["id"]
    group = "chsbo-2026-q25-q27"

    def add(package=package):
        with db.SessionLocal() as session:
            return import_package(session, package, main.UPLOAD_DIR, main.UPLOAD_DIR_REL, main.index_bio_question)

    def preview(**body):
        with db.SessionLocal() as session:
            return main.preview_question_deletion(body, session)

    def commit(report, **body):
        with db.SessionLocal() as session:
            return main.confirm_question_deletion(dict(body, token=report["token"]), BackgroundTasks(), session)

    def fails(code, action):
        with test.assertRaises(HTTPException) as error:
            action()
        test.assertEqual(error.exception.status_code, code)

    try:
        test.assertEqual(add()[0], 72)
        with db.SessionLocal() as s:
            # An unrelated question with the same source/year and a shared image.
            fifth = s.get(db.Question, 5)
            other = db.Question(content=fifth.content, source=fifth.source)
            other.image_paths = fifth.image_paths
            other.bio_citation = db.BioQuestionCitation(year=2026, number="5")
            s.add(other)
            shared = Path(main.UPLOAD_DIR) / Path(fifth.image_paths[0]).name
            material = s.query(db.BioQuestionGroup).filter_by(material_id=group).one()
            illustration = Path(main.UPLOAD_DIR) / Path(embedded_question_assets(material.content)[0]).name
            test.assertTrue(shared.is_file() and illustration.is_file())
            s.flush()
            extra = other.id
            s.commit()
        fails(422, lambda: preview(ids=[]))
        fails(422, lambda: preview(ids=[True]))
        fails(422, lambda: preview(ids=[1], paper_id=origin))
        fails(422, lambda: preview(ids=[1], delete_archive=True))
        fails(409, lambda: preview(ids=[1, 999999]))
        first = preview(ids=[25])
        test.assertEqual(first["partial_group_count"], 1)
        with db.SessionLocal() as s:
            saved = main.save_paper(dict(title="组卷联动验收", questions=[
                dict(id=i, score=2, solution_space="3") for i in [1, 25, 26, 27, extra]]), BackgroundTasks(), s)
            saved_id = saved["paper_id"]
            survivors = [p.question_id for p in s.query(db.PaperQuestion).order_by(db.PaperQuestion.order_index)
                         if p.question_id in (1, extra)]
        fails(409, lambda: commit(first, ids=[25]))
        report = preview(ids=[25])
        test.assertEqual(report["affected_papers"][0]["remaining"], 4)
        fails(409, lambda: commit(report, ids=[26]))
        with patch.object(main.question_deletion, "_reorder_saved_papers", side_effect=RuntimeError("fixture")):
            fails(500, lambda: commit(report, ids=[25]))
        test.assertTrue(illustration.is_file())
        test.assertEqual(preview(ids=[25])["count"], 1)
        one = commit(report, ids=[25])
        test.assertEqual(one["ids"], [25])
        test.assertNotIn("backup_name",one)
        test.assertTrue(illustration.exists())
        fails(409, lambda: commit(report, ids=[25]))
        batch = preview(ids=[5, 26, 27, 5])
        test.assertEqual(batch["count"], 3)
        test.assertEqual(batch["partial_group_count"], 0)
        commit(batch, ids=[5, 26, 27])
        test.assertFalse(illustration.exists())
        test.assertTrue(shared.exists())
        with db.SessionLocal() as s:
            paper = s.get(db.Paper, saved_id)
            test.assertEqual(paper.total_score, 4)
            meta = json.loads(paper.metadata_json)
            for key in ("solution_spaces", "question_layouts"):
                test.assertEqual(set(meta[key]), {"1", str(extra)})
            test.assertEqual([(p.question_id, p.order_index) for p in s.query(db.PaperQuestion)
                              .order_by(db.PaperQuestion.order_index)], list(zip(survivors, [1,2])))
            test.assertEqual(s.query(db.BioQuestionGroup).filter_by(material_id=group).count(), 0)
            test.assertEqual(s.query(db.QuestionFingerprint).count(), 68)
        test.assertEqual(add()[:2], (4, 68))
        keep = preview(paper_id=origin, delete_archive=False)
        test.assertEqual(keep["count"], 72)
        fails(409, lambda: commit(keep, paper_id=origin, delete_archive=True))
        commit(keep, paper_id=origin, delete_archive=False)
        empty = preview(paper_id=origin, delete_archive=True)
        test.assertEqual(empty["count"], 0)
        commit(empty, paper_id=origin, delete_archive=True)
        test.assertEqual(add()[0], 72)
        full = preview(paper_id=origin, delete_archive=True)
        test.assertEqual(full["count"], 72)
        commit(full, paper_id=origin, delete_archive=True)
        with db.SessionLocal() as s:
            test.assertIsNotNone(s.get(db.Question, extra))
            test.assertEqual(s.query(db.Question).count(), 1)
            test.assertEqual(s.get(db.Paper, saved_id).total_score, 2)
            for model in (db.BioQuestionOrigin, db.BioSourcePaper, db.BioQuestionGroup, db.QuestionFingerprint,
                          db.BioDuplicatePair, db.BioQuestionTopic):
                test.assertEqual(s.query(model).count(), 0)
            test.assertEqual(s.connection().exec_driver_sql("PRAGMA foreign_key_check").all(), [])
        test.assertTrue(shared.exists())
        test.assertEqual(len(list(folder.glob("*.zip"))), 0)

        # Multiple original papers share one impact report, transaction and backup.
        second = read_paper_package((paths.PROJECT_ROOT.parent / "examples/chsbo-full/chsbo-2025-full.biobank.json").read_bytes())
        origins = [origin, second.paper["id"]]
        test.assertEqual(add()[0], 72)
        test.assertEqual(add(second)[0], 72)
        fails(422, lambda: preview(paper_ids=[]))
        fails(422, lambda: preview(paper_ids=origin))
        fails(422, lambda: preview(paper_ids=[True]))
        fails(422, lambda: preview(paper_ids=origins, paper_id=origin))
        fails(422, lambda: preview(paper_ids=origins, ids=[extra]))
        fails(404, lambda: preview(paper_ids=origins + ["stale"]))
        with db.SessionLocal() as s:
            first_ids = [s.query(db.BioQuestionOrigin.question_id).filter_by(paper_id=pid, position=1).scalar()
                         for pid in origins]
            combined = main.save_paper(dict(title="跨卷练习", questions=[
                dict(id=i, score=2) for i in [*first_ids, extra]]), BackgroundTasks(), s)["paper_id"]
        selected = dict(paper_ids=origins, delete_archive=True)
        plan = preview(**selected)
        test.assertEqual(plan["count"], 144)
        test.assertEqual({p["id"]:p["count"] for p in plan["archives"]}, dict.fromkeys(origins, 72))
        test.assertEqual(plan["affected_papers"][0]["removed"], 2)
        test.assertNotIn(extra, plan["ids"])
        fails(409, lambda: commit(plan, paper_ids=[origin], delete_archive=True))
        fails(409, lambda: commit(plan, paper_ids=origins, delete_archive=False))
        with patch.object(main.question_deletion, "_reorder_saved_papers", side_effect=RuntimeError("fixture")):
            fails(500, lambda: commit(plan, **selected))
        test.assertEqual(preview(**selected)["archives"], plan["archives"])
        keep_all = dict(paper_ids=origins, delete_archive=False)
        commit(preview(**keep_all), **keep_all)
        test.assertFalse(folder.exists())
        with db.SessionLocal() as s:
            test.assertEqual(s.get(db.Paper, combined).total_score, 2)
            test.assertEqual(s.query(db.BioSourcePaper).count(), 2)
        fails(422, lambda: preview(**keep_all))
        empty = preview(**selected)
        test.assertEqual((empty["count"], empty["source_count"]), (0, 2))
        test.assertEqual(add()[0], 72)
        fails(409, lambda: commit(empty, **selected))
        mixed = preview(**selected)
        test.assertEqual(sorted(p["count"] for p in mixed["archives"]), [0,72])
        commit(mixed, paper_ids=origins[::-1], delete_archive=True)
        test.assertFalse(folder.exists())
        with db.SessionLocal() as s:
            test.assertEqual(s.query(db.Question).count(), 1)
            test.assertEqual(s.query(db.BioSourcePaper).count(), 0)
            test.assertEqual(s.connection().exec_driver_sql("PRAGMA foreign_key_check").all(), [])
        print("原卷批量删除通过，覆盖多卷组合、跨卷分值、部分空档案、范围变化及事务回滚。")
        with db.SessionLocal() as s:
            main.delete_question(extra, BackgroundTasks(), s)
            test.assertEqual(s.get(db.Paper, saved_id).total_score, 0)
        test.assertFalse(shared.exists())
        # The slow pass releases image readers. A concurrent change on another
        # connection must cancel the old retention decision.
        import os
        import threading
        import time
        candidate = Path(main.UPLOAD_DIR) / "edited-during-scan.png"
        candidate.write_bytes(b"local-test")
        old = time.time() - 7200
        os.utime(candidate, (old, old))
        scan = main._referenced_question_assets
        acquired = threading.Event()

        def read_lock():
            with main.ASSET_LIFECYCLE_LOCK:
                acquired.set()

        def edit(session, **options):
            result = scan(session, **options)
            reader = threading.Thread(target=read_lock)
            reader.start()
            reader.join(1)
            with db.SessionLocal.begin() as writer:
                writer.add(db.Question(content="![图](/static/uploads/edited-during-scan.png)"))
            return result

        with patch.object(main, "_referenced_question_assets", side_effect=edit):
            main.clean_orphaned_images()
        test.assertTrue(acquired.is_set())
        test.assertTrue(candidate.is_file())
        orphan = candidate.with_name("retention.png")
        orphan.write_bytes(b"unregistered")
        os.utime(orphan, (old, old))
        main.clean_orphaned_images()
        test.assertTrue(candidate.is_file())
        test.assertFalse(orphan.exists())
        restored = main.resolve_upload_asset("/static/uploads/retention.png",
            uploads_dir=main.UPLOAD_DIR, url_prefix=main.UPLOAD_DIR_REL)
        test.assertEqual(restored.read_bytes(), b"unregistered")
        print("删除验收通过，覆盖预检变化、写入回滚、备份、共享图片、组题、题序与分值、原卷保留及移除、再次导入。")
    finally:
        db.engine.dispose()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="biobank-delete-test-") as temp:
        check(Path(temp))
