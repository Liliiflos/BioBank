"""Run python -B -m scripts.verify_storage_restore using two disposable profiles."""

from contextlib import closing
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from zipfile import ZipFile


def verify(project: Path, current: bool):
    from mathbank import data_location as loc

    check = TestCase()
    root = project.parent / "同步文件夹"
    images = root / (loc.IMAGES if current else loc.UPLOADS)
    metadata = root / ("custom_metadata.json" if current else "data_backup/custom_metadata.json")
    (images / "tmp").mkdir(parents=True)
    metadata.parent.mkdir(exist_ok=True)
    metadata.write_text('{"version":1}')
    (images / "test.png").write_bytes(b"old")
    (images / "tmp/draft.png").write_bytes(b"draft")
    prefs = {"mathbank_local_drafts": ["/static/uploads/tmp/draft.png"]}
    loc._replace(root / loc.SETTINGS, prefs)
    with closing(sqlite3.connect(root / loc.TEACHING)) as db:
        db.execute("CREATE TABLE students (id INTEGER)")
    with closing(sqlite3.connect(root / loc.BANK)) as db:
        db.executescript("""
            CREATE TABLE questions (id INTEGER, content TEXT);
            CREATE TABLE papers (id INTEGER);
            CREATE TABLE paper_questions (id INTEGER);
            CREATE TABLE question_curriculums (id INTEGER);
            INSERT INTO questions VALUES (1, '/static/uploads/test.png');
        """)
    marker = dict(identity="test", format=loc.FORMAT if current else loc.LEGACY_FORMAT, status="ready")
    loc._replace(root / loc.MARKER, dict(marker, files=loc._stamp(root, current=current)))
    loc._replace(project / loc.POINTER, dict(active=str(root), identity="test", owner="test-machine"))

    from mathbank import backup, paths
    from scripts import restore

    check.assertEqual(paths.PROJECT_ROOT, project)
    check.assertEqual(paths.DATA_ROOT, root)
    check.assertEqual(paths.METADATA_FILE, metadata)
    check.assertFalse(paths.DATA_BACKUP_DIR.is_relative_to(root))
    archive = backup.create_full_backup()
    with ZipFile(archive) as files:
        check.assertEqual(files.read("metadata/custom_metadata.json"), metadata.read_bytes())
    with closing(sqlite3.connect(root / loc.BANK)) as db:
        db.execute("INSERT INTO questions VALUES (2, 'new')")
        db.commit()
    metadata.write_text('{"version":2}')
    (images / "test.png").write_bytes(b"new")
    with check.assertRaises(loc.LocationError):
        backup.restore_full_backup(archive)
    previous = dict(marker, files=loc._stamp(root))
    loc._replace(root / loc.MARKER, previous)
    with loc._machine_lock(root), check.assertRaises(loc.LocationError):
        backup.restore_full_backup(archive)
    with backup.acquire_runtime_lock(), check.assertRaises(backup.RuntimeLockError):
        backup.restore_full_backup(archive)
    check.assertEqual(loc._check_clean(root), previous)

    replace = loc._replace

    def fail_publication(path, value):
        if path == root / loc.MARKER and value.get("status") == "ready" and value != previous:
            raise OSError("simulated manifest failure")
        replace(path, value)

    with patch.object(loc, "_replace", fail_publication), check.assertRaisesRegex(OSError, "simulated"):
        backup.restore_full_backup(archive)
    check.assertEqual(loc._check_clean(root), previous)
    check.assertEqual((images / "test.png").read_bytes(), b"new")

    with patch.object(sys, "argv", ["restore", str(archive), "--apply", "--yes"]):
        check.assertEqual(restore.main(), 0)
    published = loc._check_clean(root, "test")
    check.assertEqual(published["files"][loc.TEACHING], previous["files"][loc.TEACHING])
    check.assertEqual(loc._json(root / loc.SETTINGS), prefs)
    check.assertEqual((images / "tmp/draft.png").read_bytes(), b"draft")
    check.assertEqual((images / "test.png").read_bytes(), b"old")
    check.assertEqual(loc._json(metadata), {"version": 1})
    with closing(sqlite3.connect(root / loc.BANK)) as db:
        check.assertEqual(db.execute("SELECT id FROM questions").fetchall(), [(1,)])
    restored = paths.DATA_BACKUP_DIR / "restored_content_sources"
    notice, = restored.glob("*/content_sources.json")
    with ZipFile(paths.PRE_RESTORE_BACKUP_DIR / (notice.parent.name + ".zip")) as files:
        check.assertEqual(files.read("metadata/custom_metadata.json"), b'{"version":2}')
    check.assertEqual({f.name for f in root.iterdir()},
                      {loc.BANK, loc.TEACHING, loc.MARKER, loc.SETTINGS,
                       images.relative_to(root).parts[0], metadata.relative_to(root).parts[0]})
    custom = project.parent / "独立恢复"
    custom.mkdir()
    shutil.copy2(root / loc.BANK, custom / loc.BANK)
    shutil.copytree(images, custom / "uploads")
    with loc._machine_lock(root):
        safety = backup.restore_full_backup(
            archive, database_path=custom / loc.BANK, uploads_dir=custom / "uploads",
            metadata_path=custom / loc.METADATA, safety_backup_dir=custom / "safety",
            runtime_lock_path=custom / "runtime.lock",
        )
    check.assertEqual(loc._json(custom / loc.METADATA), {"version": 1})
    check.assertTrue((custom / "restored_content_sources" / safety.stem / "content_sources.json").is_file())
    check.assertEqual(loc._check_clean(root), published)
    print(marker["format"], "元数据、图片、资料锁、回滚、关库和自定义路径校验通过")


if __name__ == "__main__":
    # Separate interpreters exercise real import-time path bindings for both formats.
    source = Path(__file__).resolve().parent.parent
    for mode in ("current", "legacy"):
        with TemporaryDirectory() as tmp:
            project = Path(tmp).resolve() / "BioBank"
            shutil.copytree(source / "mathbank", project / "mathbank",
                            ignore=shutil.ignore_patterns("__pycache__"))
            subprocess.run([
                sys.executable, "-B", "-X", "utf8", "-c",
                "import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); "
                "from scripts.verify_storage_restore import verify; "
                "verify(Path(sys.argv[1]), sys.argv[2] == 'current')",
                str(project), mode,
            ], check=True, cwd=source, env=dict(os.environ, LOCALAPPDATA=tmp))
