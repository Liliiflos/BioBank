"""Isolated regression tests for data location changes and sync handoff."""
import json
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from contextlib import closing
from mathbank import data_location as loc


def fixture(root):
    root.mkdir()
    (root / loc.UPLOADS).mkdir(parents=True)
    (root / loc.UPLOADS / "a.png").write_bytes(b"biology")
    (root / loc.UPLOADS / "tmp").mkdir()
    (root / loc.UPLOADS / "tmp" / "x.png").write_bytes(b"scratch")
    (root / ".system_generated" / "retained_uploads").mkdir(parents=True)
    (root / ".system_generated" / "retained_uploads" / "r.png").write_bytes(b"retained")
    (root / ".system_generated" / "local_token").write_text("machine-local")
    (root / "data_backup").mkdir()
    (root / "data_backup" / "snapshot.zip").write_bytes(b"archive")
    (root / "data_backup" / "custom_metadata.json").write_text("{}")
    (root / loc.SETTINGS).write_text('{"theme-color":"ocean"}')
    with closing(sqlite3.connect(root / loc.BANK)) as db:
        db.executescript("""
        PRAGMA journal_mode=wal;
        CREATE TABLE questions (id INTEGER PRIMARY KEY);
        CREATE TABLE papers (id INTEGER PRIMARY KEY);
        CREATE TABLE bio_source_papers (id INTEGER PRIMARY KEY);
        INSERT INTO questions VALUES (1);
        """)
    with closing(sqlite3.connect(root / loc.TEACHING)) as db:
        db.executescript("""
        CREATE TABLE students (id INTEGER PRIMARY KEY);
        CREATE TABLE exam_marks (examId INTEGER);
        CREATE TABLE exam_results (id INTEGER PRIMARY KEY, deleted INTEGER);
        INSERT INTO students VALUES (1);
        INSERT INTO exam_results VALUES (1, 0);
        INSERT INTO exam_marks VALUES (1);
        """)


class LocationTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.top = Path(tmp.name).resolve()
        local = patch.dict(os.environ, {"LOCALAPPDATA": str(self.top / "machine")})
        local.start()
        self.addCleanup(local.stop)
        self.root = self.top / "app"
        self.default = self.top / "app-数据"
        self.target = self.top / "云盘" / "生物资料 副本"
        fixture(self.root)

    def schedule(self, project=None, dest=None):
        project = project or self.root
        active = loc.active_path(project)
        plan = loc.preview(project, active, str(dest or self.target))
        status = loc.schedule(project, active, plan)
        self.assertEqual(status["pending"]["mode"], plan["mode"])
        return plan

    def launch(self, project=None):
        server = loc.DataSession(project or self.root,incremental=False).start()
        self.addCleanup(server.close)
        server.ready()
        return server

    def test_new_install_uses_sibling_data(self):
        app = self.top / "BioBank-融合版"
        app.mkdir()
        data = self.top / "BioBank-数据"
        self.assertEqual(loc.active_path(app), data)
        server = self.launch(app)
        self.assertEqual(server.active, data)
        server.close()
        self.assertEqual({p.name for p in data.iterdir()}, {loc.BANK, loc.TEACHING, loc.MARKER, loc.IMAGES})
        self.assertEqual({p.name for p in app.iterdir()}, {".system_generated"})
        self.assertEqual(loc.backup_home(app), self.top / "BioBank-备份")
        self.assertEqual(self.launch(app).active, data)

    def test_default_upgrade_and_private_backups(self):
        self.assertEqual(self.launch().active, self.default)
        info = loc.status(self.root, self.default)
        self.assertEqual(info["path"], str(self.default))
        self.assertEqual(info["defaultPath"], str(self.default))
        self.assertFalse(info["external"])
        self.assertEqual(info["imagePath"], loc.IMAGES)
        backup = loc.backup_path(self.root,self.default)
        self.assertEqual(backup.parent, self.top / "app-备份")
        self.assertEqual(loc._counts(self.root), loc._counts(self.default))
        self.assertEqual((self.default / loc.IMAGES / "a.png").read_bytes(), b"biology")
        self.assertEqual({p.name for p in self.default.iterdir()}, {
            loc.MARKER, loc.BANK, loc.TEACHING, loc.IMAGES, loc.METADATA, loc.SETTINGS})
        self.assertEqual((self.root / "data_backup/snapshot.zip").read_bytes(), b"archive")

    def test_legacy_upgrade_preserves_existing_sibling(self):
        self.default.mkdir()
        existing = self.default / "Personal.pdf"
        existing.write_bytes(b"preserve")
        new_dir = self.launch().active
        self.assertEqual(new_dir.parent, self.top)
        self.assertNotIn(new_dir, (self.root, self.default))
        self.assertEqual(list(self.default.iterdir()), [existing])
        self.assertEqual(existing.read_bytes(), b"preserve")
        self.assertEqual(loc._counts(new_dir), loc._counts(self.root))

    def test_settings_and_documents_move_together(self):
        from mathbank import preferences
        path = self.root / loc.SETTINGS
        self.assertFalse(preferences.bootstrap(path, True)["migrate"])
        preferences.update(path, {"mathbank_paper_cart": '[{"id":1}]',
            "biobank.archive.favorites": '["A","B"]', "mathbank_local_drafts": '[{"content":"草稿"}]',
            "mathbank_paper_meta": '{"name":"练习"}', "dark-mode": "true"})
        preferences.update(path, {"theme-color":"amber"}, initial=True)
        self.assertEqual(preferences.read(path)["theme-color"], "ocean")
        for key, value in (("theme-color","custom"), ("local_token","x"),
                           ("mathbank_paper_cart","{}"), ("dark-mode",False)):
            with self.assertRaises(ValueError):
                preferences.update(path,{key:value})
        directories = ["document_projects", "received_documents", "document_tasks"]
        for name in [*directories, "export_preflights", "library_transfer_tasks"]:
            folder = self.root / ".system_generated" / name
            folder.mkdir()
            (folder/"test.json").write_text("{}")
        (self.root / ".system_generated" / loc.SOURCES).write_text('{"local":true}')
        (self.root / ".env").write_text("MATHBANK_MAX_IMAGE_MIB=27\nMATHBANK_PANDOC_PATH=C:/local")
        self.schedule()
        self.launch().close()
        self.assertEqual((self.target/"processing.env").read_text().strip(),"MATHBANK_MAX_IMAGE_MIB=27")
        for name in directories:
            self.assertTrue((self.target / name / "test.json").is_file())
        self.assertEqual((self.target / loc.SOURCES).read_text(), '{"local":true}')
        self.assertEqual({p.name for p in self.target.iterdir()}, {
            loc.MARKER, loc.BANK, loc.TEACHING, loc.IMAGES, loc.METADATA, loc.SETTINGS,
            loc.SOURCES, "processing.env", *directories})
        copy = self.target / loc.SETTINGS
        self.assertEqual(preferences.read(copy), preferences.read(path))
        self.assertFalse(preferences.bootstrap(copy, False)["migrate"])
        external = self.launch()
        preferences.update(copy, {"mathbank_paper_cart":None, "theme-color":"crimson"})
        external.close()
        self.assertNotIn("mathbank_paper_cart", preferences.read(copy))
        self.assertIn("mathbank_paper_cart", preferences.read(path))
        self.assertEqual(preferences.read(copy)["theme-color"], "crimson")
        self.launch().close()

    def test_draft_images_and_private_files(self):
        images = self.root / loc.UPLOADS
        (images / "tmp" / "live.jpg").write_bytes(b"draft")
        (images / "notes.txt").write_text("unrelated")
        retained = self.root / ".system_generated/retained_uploads/uploads/files/tmp"
        retained.mkdir(parents=True)
        (retained / "old.png").write_bytes(b"recovered")
        drafts = [{"content": "![a](/static/uploads/tmp/live.jpg) ![b](/static/uploads/tmp/old.png)",
                   "answer": '<img src="/static/uploads/a.png">'}]
        (self.root / loc.SETTINGS).write_text(json.dumps({"mathbank_local_drafts": json.dumps(drafts)}))
        self.launch().close()
        self.assertEqual(self.schedule()["counts"]["images"], 3)
        self.launch().close()
        for data in (self.default, self.target):
            copied = {f.relative_to(data / loc.IMAGES).as_posix(): f.read_bytes()
                      for f in (data / loc.IMAGES).rglob("*") if f.is_file()}
            self.assertEqual(copied, {"a.png": b"biology", "tmp/live.jpg": b"draft", "tmp/old.png": b"recovered"})
        (self.target / loc.IMAGES / "tmp/live.jpg").unlink()
        with self.assertRaises(loc.LocationError):
            self.launch()

    def test_incomplete_metadata_sync_and_local_backup(self):
        self.schedule()
        self.launch().close()
        meta = self.target / loc.METADATA
        meta.write_text("[]")
        with self.assertRaises(loc.LocationError):
            self.launch()
        meta.write_text("{}")
        backup = loc.backup_path(self.root, self.target)
        backup.mkdir(parents=True)
        (backup / "snapshot.zip").write_bytes(b"archive")
        self.launch().close()
        (backup / "snapshot.zip").unlink()
        self.launch().close()

    def test_migrate_after_final_write(self):
        session = self.launch()
        plan = self.schedule()
        self.assertEqual(plan["mode"], "copy")
        self.assertEqual(plan["counts"]["images"], 1)
        self.assertEqual(plan["counts"]["marks"], 1)
        self.assertEqual(loc.active_path(self.root), self.default)
        with closing(sqlite3.connect(self.default / loc.BANK)) as db:
            db.execute("INSERT INTO questions VALUES (2)")
            db.commit()
        (self.default / loc.SETTINGS).write_text('{"theme-color":"emerald"}')
        session.close()
        self.launch().close()
        self.assertEqual(loc.active_path(self.root), self.target)
        self.assertEqual(loc._counts(self.target)["questions"], 2)
        self.assertEqual(json.loads((self.target / loc.SETTINGS).read_text())["theme-color"], "emerald")
        self.assertEqual((self.target / loc.IMAGES / "a.png").read_bytes(), b"biology")
        self.assertFalse((self.target / ".system_generated").exists())
        self.assertFalse((self.target / "data_backup").exists())
        self.assertFalse((self.target / loc.IMAGES / "tmp/x.png").exists())
        with closing(sqlite3.connect(self.target / loc.BANK)) as db:
            self.assertEqual(db.execute("PRAGMA journal_mode").fetchone()[0], "delete")
        self.assertEqual(loc._counts(self.default), loc._counts(self.target))
        self.assertEqual(loc._counts(self.root)["questions"], 1)

    def test_reopen_second_machine_and_return(self):
        self.target.mkdir(parents=True)
        self.schedule()
        server = self.launch()
        second = self.top / "app-B"
        fixture(second)
        self.launch(second).close()
        with self.assertRaises(loc.LocationError):
            self.schedule(second)
        (self.target / loc.SETTINGS).write_text('{"theme-color":"amber"}')
        server.close()
        plan = self.schedule(second)
        self.assertEqual(plan["mode"], "attach")
        remote = self.launch(second)
        self.assertEqual(remote.active, self.target)
        self.assertNotEqual(loc.backup_path(second, self.target), loc.backup_path(self.root, self.target))
        with self.assertRaises(loc.LocationError):
            self.launch()
        self.assertEqual(json.loads((self.target / loc.SETTINGS).read_text())["theme-color"], "amber")
        self.schedule(second, loc.default_path(second))
        self.assertEqual(loc.active_path(second), self.target)
        remote.close()
        returned = self.launch(second)
        self.assertEqual(returned.active, loc.default_path(second))
        # The completed switch releases the old library while the new one stays open.
        self.assertEqual(self.launch().active, self.target)
        self.assertTrue(returned.writable())

    def test_return_to_default(self):
        self.launch().close()
        original_backup = loc.backup_path(self.root, self.default)
        self.assertEqual(self.schedule()["mode"], "copy")
        self.assertEqual(loc.active_path(self.root), self.default)
        external = self.launch()
        self.assertEqual(external.active, self.target)
        self.assertTrue(loc.status(self.root, self.target)["external"])
        self.assertNotEqual(original_backup, loc.backup_path(self.root, self.target))
        (self.target / loc.SETTINGS).write_text('{"theme-color":"emerald"}')
        self.assertEqual(self.schedule(dest=self.default)["mode"], "attach")
        external.close()
        self.launch().close()
        self.assertEqual(loc.active_path(self.root), self.default)
        self.assertEqual(original_backup, loc.backup_path(self.root, self.default))
        self.assertEqual(json.loads((self.default / loc.SETTINGS).read_text())["theme-color"], "ocean")
        self.assertEqual(json.loads((self.target / loc.SETTINGS).read_text())["theme-color"], "emerald")

    def test_reject_unrelated_and_nested_directories(self):
        self.launch().close()
        self.target.mkdir(parents=True)
        (self.target / "important").write_text("preserve")
        backups = loc.backup_home(self.root)
        for path in (self.root, self.root / "static/uploads/sub", self.top, self.target, "relative",
                     self.default / "images/sub", backups, backups / "sub"):
            with self.subTest(path=path), self.assertRaises(loc.LocationError):
                self.schedule(dest=path)
        self.assertEqual((self.target / "important").read_text(), "preserve")

    def test_reject_mixed_library_with_marker(self):
        self.launch().close()
        self.schedule()
        self.launch().close()
        self.schedule(dest=self.default)
        self.launch().close()
        foreign = self.target / "Personal.docx"
        foreign.write_bytes(b"preserve")
        with self.assertRaises(loc.LocationError):
            self.schedule()
        self.assertEqual(foreign.read_bytes(), b"preserve")
        self.assertEqual(loc.active_path(self.root), self.default)
        foreign.unlink()
        self.assertEqual(self.schedule()["mode"], "attach")
        foreign.write_bytes(b"another writer")
        self.assertEqual(self.launch().active, self.default)
        self.assertTrue(loc.status(self.root, self.default)["error"])
        self.assertEqual(foreign.read_bytes(), b"another writer")

    def test_preview_bound_to_path_and_cancel(self):
        self.launch().close()
        plan = loc.preview(self.root, self.default, str(self.target))
        with self.assertRaises(loc.LocationError):
            loc.schedule(self.root, self.default, {**plan, "path": str(self.top / "other")})
        self.schedule()
        loc.schedule(self.root, self.default, None)
        self.assertEqual(self.launch().active, self.default)
        self.assertFalse(self.target.exists())

    def test_target_change_keeps_source(self):
        self.launch().close()
        self.schedule()
        self.target.mkdir(parents=True)
        (self.target / "file").write_bytes(b"another writer")
        self.assertEqual(self.launch().active, self.default)
        self.assertTrue(loc.status(self.root, self.default)["error"])
        self.assertEqual(list(self.target.iterdir()), [self.target / "file"])

    def test_incomplete_copy_keeps_source(self):
        self.launch().close()
        self.schedule()
        with patch.object(loc, "_snapshot", side_effect=OSError("disk")):
            self.assertEqual(self.launch().active, self.default)
        self.assertFalse((self.target / loc.MARKER).exists())
        self.assertEqual(loc._counts(self.default)["students"], 1)

    def test_crash_and_conflict_guard(self):
        self.schedule()
        server = self.launch()
        marker = json.loads((self.target / loc.MARKER).read_text())
        marker["writer"] = "other"
        loc._replace(self.target / loc.MARKER, marker)
        self.assertFalse(server.writable())
        server.close()
        self.assertEqual(loc._marker(self.target)["writer"], "other")
        recovered = self.launch()
        self.assertTrue(recovered.writable())
        recovered.close()
        for value in ('{"theme-color":"amber"}', "changed", "[]"):
            (self.target / loc.SETTINGS).write_text(value)
            with self.subTest(settings=value), self.assertRaises(loc.LocationError):
                self.launch()

    def test_boot_failure_restores_pointer(self):
        self.launch().close()
        self.schedule()
        server = loc.DataSession(self.root,incremental=False).start()
        server.close()
        self.assertEqual(loc.active_path(self.root), self.default)
        self.assertTrue(loc.status(self.root, self.default)["error"])

    def test_incomplete_sync_does_not_create_blank_database(self):
        self.schedule()
        self.launch().close()
        (self.target / loc.BANK).unlink()
        with self.assertRaises(loc.LocationError):
            self.launch()
        self.assertFalse((self.target / loc.BANK).exists())


if __name__ == "__main__":
    unittest.main()
