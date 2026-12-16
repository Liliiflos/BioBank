"""Exercise a shared-library import across the 128-item transaction batches."""
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch


def verify(work):
    from mathbank import paths
    paths.DATABASE_FILE = paths.DATABASE_PATH = work / "share.db"
    paths.SYSTEM_GENERATED_DIR = work / "runtime"
    paths.DATA_BACKUP_DIR = work / "backup"
    paths.SCHEMA_SNAPSHOT_DIR = work / "snapshots"
    paths.LOCAL_CONTENT_SOURCES_PATH = work / "sources.json"
    paths.UPLOADS_DIR = work / "uploads"
    paths.UPLOADS_DIR.mkdir()
    from mathbank import database as db, question_duplicate_service as index
    from mathbank.library_transfer import export_library_zip, import_library_zip
    from mathbank.bio_review import DUPLICATE_SCAN_VERSION
    assert Path(db.engine.url.database) == paths.DATABASE_FILE
    db.init_db()
    archive = work / "library.zip"
    try:
        with db.SessionLocal() as session:
            def stem(i):
                return f"编号 {i} 样本的读数是多少？\n\nA. {i}\nB. {i + 20}\nC. {i + 40}\nD. {i + 60}"
            for i in (*range(129), 0):
                q = db.Question(content=stem(i), answer_markdown="A")
                q.bio_topics.append(db.BioQuestionTopic(topic_id="12.8.2", role="primary", position=0))
                session.add(q)
            session.commit()
            ids = sorted(v for v, in session.query(db.Question.id))
            export_library_zip(session, archive, uploads_dir=paths.UPLOADS_DIR, question_ids=ids)
        with db.SessionLocal() as session, patch.object(index, "bio_recall_index", wraps=index.bio_recall_index) as build:
            result = import_library_zip(session, archive, uploads_dir=paths.UPLOADS_DIR)
            assert result["imported_count"] == len(ids) and build.call_count == 1
            first, final = (result["id_map"][i] for i in (ids[0], ids[-1]))
            links = {(r.left_id, r.right_id) for r in session.query(db.BioDuplicatePair)}
            assert (ids[0], first) in links and (first, final) in links
            assert session.query(db.BioQuestionProfile).filter_by(duplicate_scan_version=DUPLICATE_SCAN_VERSION).count() == len(ids)
            assert session.query(db.QuestionFingerprint).count() == len(ids)
            assert session.query(db.Question).count() == 2 * len(ids)
            print("分享包跨批次查重通过，130 道题共用一次索引，原库与新增题均能识别。")
    finally:
        db.engine.dispose()


if __name__ == "__main__":
    with TemporaryDirectory() as folder:
        verify(Path(folder))
