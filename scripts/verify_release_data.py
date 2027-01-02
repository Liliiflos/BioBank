"""Run python -B -m scripts.verify_release_data. Only synthetic, temporary profiles."""

from contextlib import closing
import json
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


def verify(project):
    from mathbank import data_location as loc

    check = TestCase()
    root = project.parent / "同步资料"
    images = root / loc.IMAGES
    (images / "tmp").mkdir(parents=True)
    (images / "tmp/draft.png").write_bytes(b"draft")
    (images / "local.png").write_bytes(b"local")
    (images / "figure.png").write_bytes(b"original image")
    loc._replace(root / loc.SETTINGS, dict(
        mathbank_local_drafts=json.dumps([dict(saved_question_id=1, content="/static/uploads/tmp/draft.png")]),
        mathbank_paper_cart=json.dumps([dict(id=1, score=1)])))
    (root / loc.BANK).touch()
    with closing(sqlite3.connect(root / loc.TEACHING)) as db:
        db.executescript("""
            CREATE TABLE students (id TEXT);
            CREATE TABLE exam_results (id TEXT, paperKey TEXT, previous TEXT, deleted INTEGER);
            CREATE TABLE exam_marks (examId TEXT);
            INSERT INTO students VALUES ('private-student');
            INSERT INTO exam_results VALUES ('e1','source:abc',NULL,0),('e2','saved:5',NULL,0);
            INSERT INTO exam_marks VALUES ('e1');
        """)
    identity = dict(identity="release-test", format=loc.FORMAT, status="ready")
    loc._replace(root / loc.MARKER, identity)
    loc._replace(project / loc.POINTER, dict(active=str(root), identity=identity["identity"]))

    if os.environ.get("TEST_BLOCKS"):
        identity=loc.convert(root,identity)
    def refresh():
        if loc.split(root):
            loc.blocks.flush(root,identity["identity"])
        loc._replace(root / loc.MARKER, dict(identity, files=loc._stamp(root)))
    from mathbank import backup, database, paths, release_data as rel

    check.assertEqual(paths.PROJECT_ROOT, project)
    check.assertEqual(paths.DATABASE_FILE, loc.database(root,loc.BANK))
    check.assertEqual(Path(database.engine.url.database), loc.database(root,loc.BANK))
    database.Base.metadata.create_all(database.engine)
    database.engine.dispose()
    with closing(sqlite3.connect(loc.database(root,loc.BANK))) as db:
        db.executescript(f"""
            PRAGMA user_version={rel.LATEST_SCHEMA_VERSION};
            INSERT INTO questions(id,content,created_at,usage_count)
                VALUES (1,'first /static/uploads/figure.png','2026-01-10',1),
                       (2,'new version','2026-01-10',0),(3,'new question','2026-01-10',0);
            INSERT INTO bio_source_papers(id,title,source,instructions,expected_count,digest,package)
                VALUES ('abc','Test','source','',1,'same',x'00');
            INSERT INTO bio_question_origins(question_id,paper_id,position,number,section)
                VALUES (1,'abc',1,'1','');
            INSERT INTO papers(id,title) VALUES (5,'personal-paper');
            CREATE TABLE campus_counter (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
            INSERT INTO campus_counter VALUES ('paper',77);
            INSERT INTO paper_questions(id,paper_id,question_id,order_index,score)
                VALUES (1,5,1,1,3);
            INSERT INTO library_import_receipts VALUES ('import-history','2026-01-01',3);
        """)
    loc._replace(paths.METADATA_FILE, {"version": "new"})
    refresh()
    releases = project.parent / "发布"
    package = rel.create_release(releases)
    loc._check_clean(root)
    manifest = backup.verify_full_backup(package)
    for table in rel._LOCAL:
        check.assertEqual(manifest["database"]["row_counts"][table], 0)
    with ZipFile(package) as archive:
        raw = archive.read("database/BioBank.db")
        for phrase in [b"personal-paper", b"import-history", b"private-student", b"campus_counter"]:
            check.assertNotIn(phrase, raw)
        check.assertEqual({name for name in archive.namelist() if name.startswith("uploads/")},
                          {"uploads/figure.png"})

    def change(sql):
        with closing(sqlite3.connect(loc.database(root,loc.BANK))) as db:
            db.executescript(sql)
        refresh()

    loc._replace(paths.METADATA_FILE, {"version": "old"})
    change("""UPDATE questions SET created_at='2025-01-10' WHERE id=1;
              UPDATE questions SET content='local version' WHERE id=2;
              DELETE FROM questions WHERE id=3;
              INSERT INTO questions(id,content) VALUES (4,'local only');""")
    original = loc._check_clean(root)
    # A new identifier alone grants no permission. Even an approved block
    # remains protected against changes to a sibling's answer or image.
    import hashlib
    from mathbank import reviewed_groups
    change("""INSERT INTO questions(id,content,created_at) VALUES (6,'sibling /static/uploads/figure.png','2026-01-10');
              INSERT INTO bio_question_origins(question_id,paper_id,position,number,section)
                      VALUES (6,'abc',2,'2','');
              INSERT INTO bio_question_profiles(question_id,has_visual) VALUES (1,1),(6,1);""")
    with closing(loc._read(paths.DATABASE_FILE)) as db:
        old = rel._migration_rows(db,[1,6])
    change("""INSERT INTO bio_question_groups(id,paper_id,material_id,title,content,expected_count)
                      VALUES (1,'abc','bb43-linked-1-2','group','material',2);
              UPDATE bio_question_profiles SET group_id=1, group_position=CASE WHEN question_id=1 THEN 1 ELSE 2 END;""")
    sample = rel.create_release(releases / "shared")
    with closing(loc._read(paths.DATABASE_FILE)) as db:
        new = rel._migration_rows(db,[1,6])
    change("""UPDATE bio_question_profiles SET group_id=NULL,group_position=NULL;
              DELETE FROM bio_question_groups;""")
    check.assertFalse(rel.preview(sample)["can_apply"])
    token = hashlib.sha256(repr([(old[i],new[i]) for i in (1,6)]).encode()).hexdigest()
    with patch.object(reviewed_groups, "REVIEWED", {token}):
        check.assertTrue(rel.preview(sample)["can_apply"])
        change("UPDATE questions SET answer_markdown='changed' WHERE id=6")
        check.assertFalse(rel.preview(sample)["can_apply"])
        change("UPDATE questions SET answer_markdown=NULL WHERE id=6")
        change("UPDATE bio_question_origins SET score=4 WHERE question_id=1")
        check.assertFalse(rel.preview(sample)["can_apply"])
    change("""DELETE FROM bio_question_profiles;
              DELETE FROM bio_question_origins WHERE question_id=6;
              DELETE FROM questions WHERE id=6;
              UPDATE bio_question_origins SET score=NULL WHERE question_id=1;""")
    original = loc._check_clean(root)
    corrupt = releases / "tampered.zip"
    with ZipFile(package) as source, ZipFile(corrupt, "w") as dest:
        for name in source.namelist():
            raw = source.read(name)
            dest.writestr(name, b"modified image" if name == "uploads/figure.png" else raw)
    with check.assertRaises(RuntimeError):
        rel.apply(corrupt)
    check.assertEqual(loc._check_clean(root), original)
    pointer = loc.local_state(project)
    loc._replace(project / loc.POINTER, dict(pointer, pending={"mode": "copy"}))
    check.assertFalse(rel.preview(package)["can_apply"])
    loc._replace(project / loc.POINTER, pointer)
    with loc._machine_lock(root):
        report = rel.preview(package)
        check.assertTrue(report["can_apply"])
        check.assertEqual(report["current"]["students"], 1)
        check.assertEqual(report["current"]["saved"], 1)
        check.assertEqual(report["changes"], dict(added=1, changed=1, removed=1))
        with check.assertRaises(loc.LocationError):
            rel.apply(package)
    check.assertEqual(loc._check_clean(root), original)
    change("UPDATE bio_source_papers SET digest='different'")
    check.assertFalse(rel.preview(package)["can_apply"])
    change("UPDATE bio_source_papers SET digest='same'; UPDATE questions SET content='other' WHERE id=1")
    check.assertGreaterEqual(len(rel.preview(package)["blockers"]), 3)
    with check.assertRaisesRegex(RuntimeError, "个人组卷"):
        rel.apply(package)
    loc._check_clean(root)
    change("UPDATE questions SET content='first /static/uploads/figure.png' WHERE id=1")
    (images / "figure.png").write_bytes(b"other image")
    check.assertFalse(rel.preview(package)["can_apply"])
    (images / "figure.png").write_bytes(b"original image")
    original = loc._check_clean(root)
    with patch.object(rel, "_merge_private", side_effect=RuntimeError("rollback")):
        with check.assertRaisesRegex(RuntimeError, "rollback"):
            rel.apply(package)
    check.assertEqual(loc._check_clean(root), original)
    result = rel.apply(package,version="2026.12.16.1")
    restored = loc._check_clean(root)
    check.assertEqual(restored["dataVersion"],"2026.12.16.1")
    for key in ["teaching/index.json" if loc.split(root) else loc.TEACHING, loc.SETTINGS]:
        check.assertEqual(restored["files"][key], original["files"][key])
    check.assertEqual(loc._json(paths.METADATA_FILE)["version"], "new")
    check.assertEqual((images / "tmp/draft.png").read_bytes(), b"draft")
    check.assertEqual((images / "local.png").read_bytes(), b"local")
    check.assertNotIn("backup",result)
    with closing(loc._read(loc.database(root,loc.BANK))) as db:
        check.assertEqual(db.execute("SELECT title FROM papers").fetchone(), ("personal-paper",))
        check.assertEqual(db.execute("SELECT name,value FROM campus_counter").fetchone(), ("paper", 77))
        check.assertEqual(db.execute("SELECT id FROM questions ORDER BY id").fetchall(), [(1,), (2,), (3,)])
        check.assertEqual(db.execute("SELECT content FROM questions WHERE id=2").fetchone(), ("new version",))
        check.assertEqual(db.execute("SELECT created_at,usage_count FROM questions WHERE id=1").fetchone(),
                          ("2025-01-10", 1))
        check.assertEqual(db.execute("SELECT count(*) FROM library_import_receipts").fetchone(), (1,))
    print("发布包清理、影响预览、个人关联保护、停服锁、回滚、离线更新及关库校验通过")
    if os.environ.get("TEST_BLOCKS"):
        verify_live_update(root,rel,loc,paths,package,releases)


def verify_live_update(root,rel,loc,paths,package,releases):
    import uuid
    from mathbank import live_sync as ls, roster, scores, study_backup
    with closing(sqlite3.connect(paths.TEACHING_FILE)) as db:
        db.executescript("DROP TABLE exam_marks; DROP TABLE exam_results; DROP TABLE students;")
        for mod in (roster,scores,study_backup):
            mod.ensure_schema(db)
        db.execute("INSERT INTO students(id,name) VALUES('private','private-student')")
        db.commit()
    with closing(sqlite3.connect(paths.DATABASE_FILE)) as db:
        db.executescript("""UPDATE questions SET content='older content' WHERE id=2;
          DELETE FROM questions WHERE id=3;
          INSERT INTO questions(id,content) VALUES(4,'only local');""")
    mark=loc._marker(root)
    loc.blocks.flush(root,mark["identity"],force=True)
    mark.update(status="live",replica=uuid.uuid4().hex,files=loc._stamp(root))
    loc._replace(root/loc.MARKER,mark)
    sync=ls.LiveSync(root,mark)
    paths.USER_SETTINGS_FILE=sync.settings
    sync.tick()
    check=TestCase()
    check.assertTrue(rel.preview(package)["can_apply"])
    with patch.object(ls.LiveSync,"_collect",side_effect=RuntimeError("rollback")):
        with check.assertRaisesRegex(RuntimeError,"rollback"):
            rel.apply(package,version="2026.12.28.1")
    check.assertEqual(loc.catalog_version(root),"2026.12.16.1")
    with closing(loc._read(paths.DATABASE_FILE)) as db:
        check.assertEqual(db.execute("SELECT content FROM questions WHERE id=2").fetchone(),("older content",))
    with patch.object(ls,"PART_TARGET",10):
        report=rel.apply(package,version="2026.12.28.1")
    check.assertEqual(report["changes"],dict(added=1,changed=1,removed=1))
    check.assertEqual(loc.catalog_version(root),"2026.12.28.1")
    check.assertEqual(loc._marker(root),mark)
    peer=root.parent/"第二台设备"
    shutil.copytree(root,peer)
    batches=sorted((peer/"changes"/mark["replica"]).glob("*.bbx"))
    check.assertGreater(len(batches),1)
    last=batches[-1]
    raw=last.read_bytes()
    last.unlink()
    second=ls.LiveSync(peer,loc._check_clean(peer))
    second.tick()
    check.assertGreater(second.pending,0)
    check.assertEqual(loc.catalog_version(peer),"2026.12.16.1")
    with second.transaction(False) as db:
        check.assertEqual(db.execute("SELECT content FROM questions WHERE id=2").fetchone(),("older content",))
    last.write_bytes(raw)
    second.tick()
    check.assertEqual(second.pending,0)
    check.assertEqual(loc.catalog_version(peer),"2026.12.28.1")
    for site in [sync,second]:
        with site.transaction(False) as db:
            check.assertEqual(db.execute("SELECT id FROM questions ORDER BY id").fetchall(),[(1,),(2,),(3,)])
            check.assertEqual(db.execute("SELECT content FROM questions WHERE id=2").fetchone(),("new version",))
            check.assertEqual(db.execute("SELECT title FROM papers").fetchone(),("personal-paper",))
            check.assertEqual(db.execute("SELECT name FROM students").fetchone(),("private-student",))
            check.assertEqual(db.execute("SELECT usage_count FROM questions WHERE id=1").fetchone(),(1,))
    public=rel.create_release(releases)
    with ZipFile(public) as z:
        body=z.read("database/BioBank.db")
        for field in (b'_bb_preferences',b'_bb_dirty',b'private-student',b'personal-paper'):
            check.assertNotIn(field,body)
    print("实时同步状态下的题库更新、分段延迟、版本同步和个人数据保护通过")


if __name__ == "__main__":
    source = Path(__file__).resolve().parent.parent
    for split in ("","yes"):
      with TemporaryDirectory() as tmp:
        project = Path(tmp).resolve() / "BioBank"
        shutil.copytree(source / "mathbank", project / "mathbank",
                        ignore=shutil.ignore_patterns("__pycache__"))
        subprocess.run([
            sys.executable, "-B", "-X", "utf8", "-c",
            "import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); "
            "from scripts.verify_release_data import verify; verify(Path(sys.argv[1]))",
            str(project),
        ], check=True, cwd=source, env=dict(os.environ, LOCALAPPDATA=tmp,TEST_BLOCKS=split))
