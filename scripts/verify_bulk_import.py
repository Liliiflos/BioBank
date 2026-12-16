"""Cross-file regression for the sequential BioBank import queue.

Run from the app root with python -B -m scripts.verify_bulk_import [--benchmark].
The database, managed files and post-commit hooks all belong to this test.
"""
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest import TestCase
from unittest.mock import patch
import zlib

from fastapi import BackgroundTasks, HTTPException, UploadFile


def compare_indexes(test, db, main):
    """Replay the same mixed cohort twice with the same starting IDs and old rows."""
    from mathbank.bio_review import DUPLICATE_SCAN_VERSION

    def replay(batch):
        with db.SessionLocal() as session:
            original = session.query(db.Question).order_by(db.Question.id).limit(3).all()
            first = session.query(db.Question).count() + 1
            pending = []
            # Include an image, a text variant, repeated stems beyond the top-12
            # cutoff and references to both earlier and later members of the set.
            for i in range(21):
                row = original[i % 3 if i < 6 else 0]
                q = db.Question(content=row.content + ("（甲）" if i == 3 else ""),
                                answer_markdown=row.answer_markdown + (" 见例3.2" if i == 0 else " 见例3.1"),
                                source=f"联赛汇编 | 例3.{i + 1}", question_type=row.question_type)
                q.image_paths = row.image_paths
                q.bio_profile = db.BioQuestionProfile(has_visual=row.bio_profile.has_visual)
                session.add(q)
                pending.append(q)
                if not batch:
                    session.flush()
                    main.index_bio_question(session, q)
            if batch:
                session.flush()
                main.index_bio_question.index_bio_batch(session, pending, uploads_dir=main.UPLOAD_DIR,
                                                       url_prefix=main.UPLOAD_DIR_REL)
            session.flush()
            test.assertTrue(all(q.bio_profile.duplicate_scan_version == DUPLICATE_SCAN_VERSION for q in pending))
            pairs = sorted((r.left_id, r.right_id, r.classification, r.score, r.reasons, r.needs_visual_review)
                           for r in session.query(db.BioDuplicatePair).filter(db.BioDuplicatePair.right_id >= first))
            test.assertTrue(any(pair[0] < first for pair in pairs))
            test.assertTrue(any(pair[0] >= first for pair in pairs))
            test.assertTrue(any("FIGURE_EXACT" in pair[4] for pair in pairs))
            test.assertTrue(any({"SIMILAR_TEXT", "STEM_NEAR", "STEM_MATCH"}.intersection(pair[4]) for pair in pairs))
            labels = sorted((r.question_id, r.book_key, r.label_key) for r in session.query(db.QuestionSourceLabel)
                            .filter(db.QuestionSourceLabel.question_id >= first))
            refs = sorted((r.source_question_id, r.target_question_id, r.resolution_state)
                          for r in session.query(db.QuestionReference).filter(db.QuestionReference.source_question_id >= first))
            test.assertEqual(len(labels), len(pending))
            test.assertIn((first, first + 1, "resolved"), refs)
            fingerprints = sorted((r.question_id, r.content_revision_hash, r.exact_hash, r.simhash_hex)
                                  for r in session.query(db.QuestionFingerprint).filter(db.QuestionFingerprint.question_id >= first))
            session.rollback()
            return pairs, labels, refs, fingerprints

    sequential = replay(False)
    test.assertEqual(replay(True), sequential)
    print("逐题与批次索引一致，含", len(sequential[0]), "条重复记录及来源、交叉引用、图像与正文指纹。")


def verify_candidate_bound(test, questions):
    """Cross-check the early exit against complete fingerprints, including changed numbers."""
    from mathbank.question_duplicates import (
        build_question_fingerprint, can_match_candidate, compare_question_fingerprints,
    )

    def fingerprint(content):
        return build_question_fingerprint({"content": content})

    skipped = accepted = 0
    for i, text in enumerate(questions):
        left = fingerprint(text)
        variants = (text, text + "（甲）", text.replace("1", "2"), text.replace("A.", "B."),
                    questions[(i + 1) % len(questions)], questions[(i + 11) % len(questions)])
        for content in variants:
            possible = can_match_candidate(left, content)
            match = compare_question_fingerprints(left, fingerprint(content))
            if match.classification != "none":
                test.assertTrue(possible, (i, match))
                accepted += 1
            skipped += int(not possible)
    test.assertGreater(skipped, 0)
    test.assertGreaterEqual(accepted, len(questions))
    print(f"文字初筛校验通过，{len(questions) * 6} 对候选中保留全部 {accepted} 对匹配。")


def verify(work, benchmark=False):
    from mathbank import paths
    paths.TEACHING_FILE = work / "teaching.db"
    paths.USER_SETTINGS_FILE = work / "preferences.json"
    paths.METADATA_FILE = work / "custom_metadata.json"
    paths.DATA_BACKUP_DIR = work / "data_backup"
    paths.RETAINED_UPLOADS_DIR = work / "retained"
    paths.SCHEMA_SNAPSHOT_DIR = work / "snapshots"

    for key, root in (("DATABASE_FILE", "test.db"), ("DATABASE_PATH", "test.db"),
                      ("ENV_FILE", ".env"), ("UPLOADS_DIR", "uploads"),
                      ("TEST_UPLOADS_DIR", "uploads")):
        setattr(paths, key, work / root)
    for key, path in list(vars(paths).items()):
        if isinstance(path, Path) and path.is_relative_to(paths.PROJECT_ROOT):
            rel = path.relative_to(paths.PROJECT_ROOT)
            if rel.parts and rel.parts[0] in (".system_generated", "data_backup"):
                setattr(paths, key, work / rel)
    with patch.object(sys, "argv", [*sys.argv, "pytest-import-queue"]):
        import main
    from mathbank import database as db
    from mathbank import bio_api
    from mathbank.bio_api import create_bio_router
    from mathbank.bio_selection import selection_pool

    test = TestCase()
    test.assertEqual(Path(db.engine.url.database), work / "test.db")
    test.assertEqual(Path(main.UPLOAD_DIR), work / "uploads")
    test.assertEqual(main.UPLOAD_DIR_REL, "static/test_uploads")
    scheduled = []

    def enqueue(tasks, *, operation):
        scheduled.append(operation)

    def endpoints(index=main.index_bio_question):
        router = create_bio_router(uploads_dir=main.UPLOAD_DIR, uploads_prefix=main.UPLOAD_DIR_REL,
                                   index_question=index, schedule_export=enqueue)
        return {route.path: route.endpoint for route in router.routes}

    api = endpoints()
    base = paths.PROJECT_ROOT.parent / "examples" / "chsbo-full"

    def upload(raw):
        return UploadFile(file=BytesIO(raw), filename="联赛真题.json")

    def preview(raw):
        return api["/api/bio/import/preview"](file=upload(raw))

    def commit(raw, verified, router=api):
        with db.SessionLocal() as session:
            return router["/api/bio/import"](background_tasks=BackgroundTasks(), db=session,
                                              file=upload(raw), expected_digest=verified["package_digest"])

    def snapshot():
        with db.SessionLocal() as session:
            return (session.query(db.Question).count(), session.query(db.BioSourcePaper).count(),
                    session.query(db.QuestionFingerprint).count(), len(scheduled),
                    frozenset((work / "uploads").glob("bio-*")))

    def failed(status, action):
        state = snapshot()
        with test.assertRaises(HTTPException) as error:
            action()
        test.assertEqual(error.exception.status_code, status)
        test.assertEqual(snapshot(), state)

    total = 0
    timings = []
    if benchmark:
        from sqlalchemy import event
        original_import = bio_api.import_package
        executions = []

        def count_sql(conn, cursor, statement, parameters, context, executemany):
            executions.append(statement.partition(" ")[0])

        def timed_import(*args, **kwargs):
            executions.clear()
            start = perf_counter()
            counts = original_import(*args, **kwargs)
            duration = perf_counter() - start
            if counts[0]:
                timings.append((duration, len(executions), executions.count('SELECT')))
            return counts

        event.listen(db.engine, "before_cursor_execute", count_sql)
        bio_api.import_package = timed_import
    try:
        for index, (year, count) in enumerate([(2020, 103), (2022, 105), (2023, 100), (2025, 72), (2026, 72)]):
            raw = (base / f"chsbo-{year}-full.biobank.json").read_bytes()
            before = snapshot()
            verified = preview(raw)
            test.assertEqual(verified["question_count"], count)
            test.assertEqual(verified["paper"]["year"], year)
            test.assertEqual(snapshot(), before)
            if index == 1:
                # Fail the first new question with an image, after at least one paper has committed.
                def interrupt(session, question):
                    if question.image_paths:
                        raise RuntimeError("injected index error")
                with test.assertRaisesRegex(RuntimeError, "injected index error"):
                    commit(raw, verified, endpoints(interrupt))
                test.assertEqual(snapshot(), before)
                with patch("mathbank.bio_review.refresh_duplicate_candidates", side_effect=RuntimeError("batch error")):
                    with test.assertRaisesRegex(RuntimeError, "batch error"):
                        commit(raw, verified)
                test.assertEqual(snapshot(), before)
            result = commit(raw, verified)
            total += count
            test.assertEqual((result["imported"], result["existing"]), (count, 0))
            test.assertEqual(snapshot()[:4], (total, index + 1, total, index + 1))
            print(year, result["imported"], "题，累计", total)
            if benchmark:
                print("import_package: %.3fs, %d SQL (%d SELECT)" % timings[-1])
            if index == 0:
                state = snapshot()
                # Identical content with different JSON whitespace and a changed title with the same ID.
                same = b"\n" + raw + b"\n"
                test.assertEqual(preview(same)["package_digest"], verified["package_digest"])
                repeated = commit(same, verified)
                test.assertEqual((repeated["imported"], repeated["existing"]), (0, count))
                test.assertEqual(snapshot(), state)
                changed = json.loads(raw)
                changed["paper"]["title"] += "（修订）"
                conflict = json.dumps(changed, ensure_ascii=False).encode()
                failed(409, lambda: commit(conflict, preview(conflict)))
                failed(422, lambda: preview(b"{"))
            elif index == 2:
                # Selecting a different package after checking the first must require a fresh preview.
                other = (base / "chsbo-2026-full.biobank.json").read_bytes()
                failed(409, lambda: commit(other, verified))

        with db.SessionLocal() as session:
            report = api["/api/bio/papers"](db=session, bio_source=None, bio_exclude_source=None)
            test.assertEqual((report["total"], report["matched"]), (5, 5))
            test.assertEqual(report["years"], [2026, 2025, 2023, 2022, 2020])
            test.assertEqual(len(selection_pool(session)["items"]), 452)
            test.assertEqual(session.query(db.BioQuestionGroup).count(), 40)
            test.assertEqual(session.query(db.BioQuestionOrigin).count(), 452)
            test.assertEqual(session.query(db.BioQuestionProfile).filter_by(has_visual=True).count(), 174)
            test.assertEqual(session.connection().exec_driver_sql("PRAGMA foreign_key_check").all(), [])
            referenced = {Path(image).name for q in session.query(db.Question) for image in q.image_paths}
            test.assertEqual(referenced, {path.name for path in snapshot()[-1]})
            verify_candidate_bound(test, [q.content for q in session.query(db.Question.content)
                                           .order_by(db.Question.id).limit(64)])
            for paper in session.query(db.BioSourcePaper):
                archived = zlib.decompress(paper.package)
                test.assertEqual(sha256(archived).hexdigest(), paper.digest)
                test.assertEqual(json.dumps(json.loads(archived), sort_keys=True, ensure_ascii=False,
                                            separators=(",", ":")).encode(), archived)
            if benchmark:
                elapsed, queries, selects = map(sum, zip(*timings))
                print("import_package total: %.3fs, %.1f items/s, %d SQL (%d SELECT)" %
                      (elapsed, total / elapsed, queries, selects))
        test.assertEqual(scheduled, ["bio_paper_import"] * 5)
        compare_indexes(test, db, main)
        print("批次验收通过，含重复、同 ID 冲突、预览变更、格式错误和事务回滚。")
    finally:
        if benchmark:
            event.remove(db.engine, "before_cursor_execute", count_sql)
            bio_api.import_package = original_import
        db.engine.dispose()


if __name__ == "__main__":
    with TemporaryDirectory(prefix="biobank-import-queue-") as directory:
        verify(Path(directory), "--benchmark" in sys.argv)

