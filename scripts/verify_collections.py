"""Run as python -B -m scripts.verify_collections. Only generated data is used."""
from pathlib import Path
import json
import sys
import tempfile
from unittest import TestCase
from unittest.mock import patch

from fastapi import BackgroundTasks, HTTPException


def check(work):
    from mathbank import data_location
    with patch.object(data_location, "active_path", return_value=work), \
            patch.object(data_location, "backup_path", return_value=work / "recovery"):
        from mathbank import paths
    for k, value in list(vars(paths).items()):
        if isinstance(value, Path) and value.is_relative_to(paths.PROJECT_ROOT):
            rel = value.relative_to(paths.PROJECT_ROOT)
            if rel.parts and rel.parts[0] in (".env", ".system_generated"):
                setattr(paths, k, work / rel)
    paths.TEST_UPLOADS_DIR = work / "uploads"
    assert paths.DATABASE_FILE.parent == work and paths.TEACHING_FILE.parent == work
    with patch.object(sys, "argv", [*sys.argv, "pytest-collections"]):
        import main
    from mathbank import database, live_sync, roster, scores, rescoring
    test = TestCase()
    test.assertEqual(Path(database.engine.url.database), paths.DATABASE_FILE)
    test.assertEqual(scores.DB, paths.TEACHING_FILE)
    try:
        with database.SessionLocal.begin() as db:
            for i in range(1, 4):
                db.add(database.Question(id=i, content="试题 "+str(i), question_type="mtf",
                                         usage_count=3, answer_markdown="TTFF"))
            for i, name in enumerate(("动物学练习一", "动物学练习二", "植物学练习"), 1):
                db.add(database.Paper(id=i, title=name, total_score=6))
            db.flush()
            for i in range(1, 4):
                for n in range(1, 4):
                    db.add(database.PaperQuestion(paper_id=i, question_id=n, order_index=n, score=2))
        with scores._connect(True) as db:
            roster.import_legacy(db, dict(students=[
                dict(id=str(i), name="学员"+str(i), studentNo=f"00{i}") for i in range(3)]))
        payload = dict(name="原考试", paperKey="saved:1", totalScore=6, date="2026-01-01",
                       rows=[dict(studentId=str(i), marks=[0 if n == i else 2 for n in range(3)])
                             for i in range(3)])
        token = json.loads(scores.preview(payload).body)["token"]
        eid = json.loads(scores.import_results(dict(payload, token=token)).body)["examId"]
        original = json.loads(scores.exam_details(eid).body)
        ids = ["0", "1", "2"]
        groups = [rescoring.create_review(eid, dict(version=1, studentIds=ids, title=name))
                  for name in ("动物学巩固", "动物学复测", "周末练习")]
        bid = groups[0]["id"]
        info = dict(version=1, kind="total", rows=[
            dict(paperCode=p["paperCode"], rawScore=1) for p in groups[0]["papers"]])
        token = rescoring.preview(bid, info)["token"]
        graded = rescoring.save(bid, dict(info, token=token))
        if "--serve" in sys.argv:
            import threading
            import uvicorn
            server = uvicorn.Server(uvicorn.Config(main.app, host="127.0.0.1", port=0))

            def stop():
                sys.stdin.readline()
                server.should_exit = True

            threading.Thread(target=stop, daemon=True).start()
            server.run()
            return

        def error(status, action, *args):
            with test.assertRaises(HTTPException) as ctx:
                action(*args)
            test.assertEqual(ctx.exception.status_code, status)

        entries = [dict(id=g["id"], version=1) for g in groups]
        error(409, rescoring.delete_reviews, dict(groups=entries[::-1]))
        error(422, rescoring.delete_reviews, dict(groups=entries[1:]*2))
        test.assertEqual(len(rescoring.list_reviews(eid)), 3)
        error(409, rescoring.delete_personal_papers, bid, dict(version=2, studentIds=ids))
        error(409, rescoring.delete_personal_papers, bid, dict(version=1, studentIds=ids[:2]))
        error(409, rescoring.delete_personal_papers, bid, dict(version=2, studentIds=["0", "missing"]))
        result = rescoring.delete_personal_papers(bid, dict(version=2, studentIds=ids[:2]))
        test.assertEqual(result["group"]["papers"], graded["papers"][2:])
        test.assertEqual(result["group"]["results"], {"2": graded["results"]["2"]})
        test.assertEqual(result["group"]["version"], 3)
        with scores._connect() as db:
            test.assertEqual(set(rescoring._batch(db, bid)[1]["questions"]), {"3"})
        test.assertEqual(json.loads(scores.exam_details(eid).body), original)
        test.assertEqual(rescoring.delete_reviews(dict(groups=entries[1:])), dict(deleted=2))
        test.assertEqual(len(rescoring.list_reviews(eid)), 1)

        with database.SessionLocal() as db:
            papers = main.list_papers(db)["data"]
            selected = [dict(id=p["id"], stamp=p["stamp"]) for p in papers if p["id"] in (1, 2)]
            tasks = BackgroundTasks()
            error(422, main.delete_saved_papers, dict(papers=selected*2), tasks, db)
            error(409, main.delete_saved_papers, dict(papers=selected+[dict(id=888,stamp="x")]), tasks, db)
            error(409, main.delete_saved_papers, dict(papers=[dict(id=1,stamp="old")]), tasks, db)
            test.assertEqual(db.query(database.Paper).count(), 3)
            test.assertEqual(main.delete_saved_papers(dict(papers=selected), tasks, db)["deleted"], 2)
            test.assertEqual(db.query(database.PaperQuestion).count(), 3)
            test.assertEqual([q.usage_count for q in db.query(database.Question)], [1]*3)
            test.assertEqual(main.delete_paper(3, tasks, db)["deleted"], 1)
            test.assertEqual([q.usage_count for q in db.query(database.Question)], [0]*3)
        test.assertEqual(rescoring.review(bid), result["group"])
        test.assertEqual([s["marks"] for s in json.loads(scores.exam_details(eid).body)["scores"]],
                         [s["marks"] for s in original["scores"]])
        test.assertTrue(rescoring.delete_personal_papers(
            bid, dict(version=3, studentIds=["2"], deleteGroup=True))["groupRemoved"])
        test.assertEqual(rescoring.list_reviews(eid), [])
        old = dict(version=1, papers="before", results="{}")
        local = dict(old, version=2, papers="after")
        remote = dict(old, version=2, results='{"2":1}')
        test.assertEqual(live_sync._merge("review_batches", old, local, remote),
                         (local, ["记录"]))
        print("Saved records, grouped and personal retests, stale versions, rollback and score retention passed.")
    finally:
        database.engine.dispose()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="biobank-collections-") as temp:
        check(Path(temp))
