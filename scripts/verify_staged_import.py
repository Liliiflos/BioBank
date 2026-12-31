"""Exercise the file picker workflow with real SQLite transactions in a temporary bank."""

from io import BytesIO
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import threading
from unittest import TestCase

from fastapi import BackgroundTasks, HTTPException, UploadFile
from sqlalchemy import event


def verify(root):
    from mathbank import paths
    paths.DATABASE_FILE = paths.DATABASE_PATH = root / "bank.db"
    paths.UPLOADS_DIR = paths.TEST_UPLOADS_DIR = root / "uploads"
    paths.UPLOADS_DIR.mkdir()
    from mathbank import bio_api, database

    test = TestCase()
    test.assertEqual(Path(database.engine.url.database), paths.DATABASE_FILE)
    database.Base.metadata.create_all(database.engine)
    router = bio_api.create_bio_router(uploads_dir=paths.UPLOADS_DIR, uploads_prefix="static/test_uploads",
                                       index_question=lambda db, q: None, schedule_export=lambda *a, **kw: None)
    endpoints = {r.path: r.endpoint for r in router.routes}
    examples = (paths.PROJECT_ROOT.parent / "examples" / "chsbo-full").glob("*.biobank.json")
    sample = json.loads(min(examples, key=lambda p: p.stat().st_size).read_bytes())
    asset = next(iter(sample["assets"]))
    sample["paper"]["instructions"] = sample["paper"].get("instructions", "") + f"\n![图](asset:{asset})"
    count = len(sample["questions"])
    test.assertGreater(count, 3)

    def upload():
        return UploadFile(file=BytesIO(json.dumps(sample, ensure_ascii=False).encode()))

    def read():
        return endpoints["/api/bio/import/preview"](file=upload(), stage=True, db=db)

    def commit(info, positions=None, **kwargs):
        args = dict(background_tasks=BackgroundTasks(), db=db, stage=True,
                    expected_digest=info["package_digest"], preview_token=info["preview_token"],
                    positions=json.dumps(positions) if positions is not None else None)
        args.update(kwargs)
        return endpoints["/api/bio/import"](**args)

    def fail(code, info, *args, **kwargs):
        with test.assertRaises(HTTPException) as err:
            commit(info, *args, **kwargs)
        test.assertEqual(err.exception.status_code, code)

    # Hold a competing connection through the first busy timeout.
    locked = threading.Event()

    @event.listens_for(database.engine, "handle_error")
    def busy(ctx):
        if "locked" in str(ctx.original_exception):
            locked.set()

    @event.listens_for(database.engine, "checkout")
    def timeout(conn, *_):
        conn.execute("PRAGMA busy_timeout=50")

    try:
        with database.SessionLocal() as db:
            first = read()
            test.assertEqual(first["questions"][0]["position"], 1)
            test.assertTrue(first["questions"][0]["excerpt"])
            test.assertEqual(first["existing_positions"], [])
            fail(409, first, expected_digest="0"*64)
            endpoints["/api/bio/import/discard"]({"tokens": [first["preview_token"]]})
            fail(410, first)
            for invalid in ([], [0], [count+1], [1, 1], [True], ["1"]):
                fail(422, read(), invalid)

            info = read()
            reader = sqlite3.connect(paths.DATABASE_FILE, check_same_thread=False)
            reader.execute("BEGIN")
            reader.execute("SELECT count(*) FROM questions").fetchone()
            def release_after_lock():
                locked.wait(3)
                reader.rollback()

            release = threading.Thread(target=release_after_lock)
            release.start()
            try:
                result = commit(info, [1, 3])
                test.assertEqual(result["imported"], 2)
                test.assertTrue(locked.is_set())
            finally:
                release.join()
                reader.close()
            fail(410, info)
            pid = sample["paper"]["id"]
            detail = endpoints["/api/bio/papers/{paper_id}"](pid, db)
            test.assertIn(f"/api/bio/papers/{pid}/intro/{asset}.png", detail["paper"]["instructions"])
            intro = endpoints["/api/bio/papers/{paper_id}/intro/{aid}.png"]
            test.assertTrue(intro(pid, asset, db).body.startswith(b"\x89PNG"))
            with test.assertRaises(HTTPException) as error:
                intro(pid, "not-in-intro", db)
            test.assertEqual(error.exception.status_code, 404)
            partial = read()
            test.assertEqual(partial["existing_positions"], [1, 3])
            test.assertEqual(commit(partial)["imported"], count-2)
            test.assertNotIn("preview_token", read())
            again = commit(info, file=upload(), preview_token=None)
            test.assertEqual((again["existing"], again["imported"]), (count, 0))
            sample["questions"][0]["stem"] += "（修订）"
            edition = read()
            test.assertEqual(edition["existing_positions"], [])
            alt = commit(edition)
            test.assertEqual(alt["original_id"], sample["paper"]["id"])
            test.assertNotEqual(alt["paper"]["id"], alt["original_id"])
            reread = read()
            test.assertEqual(reread["paper"]["id"], alt["paper"]["id"])
            test.assertEqual(reread["existing_positions"], list(range(1, count+1)))
            test.assertNotIn("preview_token", reread)
            test.assertEqual(db.query(bio_api.BioSourcePaper).count(), 2)
            test.assertEqual(db.query(bio_api.BioQuestionOrigin).count(), 2*count)
            print("staging, discard, retry, partial import, refill, replay and editions passed")
    finally:
        database.engine.dispose()


if __name__ == "__main__":
    with TemporaryDirectory() as tmp:
        verify(Path(tmp))
