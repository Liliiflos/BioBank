"""Disposable v2 migration, partial edits, clean handoff and ZIP round trip."""
from contextlib import closing
import os
from pathlib import Path
import shutil
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from mathbank import blocks, data_location as loc, portable
from scripts.verify_data_location import fixture


class TestBlocks(unittest.TestCase):
    def setUp(self):
        tmp=TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base=Path(tmp.name).resolve()
        local=patch.dict(os.environ,LOCALAPPDATA=str(self.base/"pc1"))
        local.start()
        self.addCleanup(local.stop)
        self.project=self.base/"BioBank"
        self.root=loc.default_path(self.project)
        fixture(self.project)
        with closing(sqlite3.connect(self.project/loc.BANK)) as db:
            db.executescript("CREATE TABLE payload (photo BLOB); INSERT INTO payload VALUES (randomblob(3000000));")
        self.open()

    def open(self):
        self.session=loc.DataSession(self.project).start()
        self.session.ready()
        self.addCleanup(self.session.close)
        self.db=loc.database(self.session.active,loc.BANK)

    def edit(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("INSERT INTO questions VALUES(2)")
            db.commit()

    def test_incremental(self):
        self.assertFalse((self.root/loc.BANK).exists())
        self.assertEqual(self.db.name,"BioBank.db")
        self.assertFalse(self.db.is_relative_to(self.root))
        self.assertEqual(self.session.flush(),{})
        files=lambda: {p.relative_to(self.root):p.stat().st_mtime_ns
                       for p in self.root.rglob("*") if p.is_file()}
        before=files()
        self.edit()
        self.assertEqual(self.session.flush(),{"questions":1})
        changed=[p for p,t in files().items() if before.get(p)!=t]
        self.assertEqual(len(changed),3)
        self.assertEqual(sum(p.parts[0]=="questions" for p in changed),2)
        self.assertIn(Path(loc.MARKER),changed)
        self.assertEqual(loc._marker(self.root)["files"],loc._stamp(self.root))
        self.assertEqual(self.session.flush(),{})
        self.session.close()
        with patch.dict(os.environ,LOCALAPPDATA=str(self.base/"pc2")):
            loc._check_clean(self.root)
            self.assertEqual(loc._counts(self.root)["questions"],2)

    def test_parallel_round_trip_repair_and_shutdown(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("INSERT INTO payload VALUES (zeroblob(10000000))")
            db.commit()
        self.session.flush()
        expected = loc._digest(self.db)
        info = blocks.read_index(self.root, "questions")
        self.assertGreater(len(info["blocks"]), 16)
        self.assertEqual(info["sha256"], expected)
        rebuilt = self.base / "rebuilt.db"
        with rebuilt.open("wb") as output:
            blocks.unpack(self.root, "questions", info, output)
        self.assertEqual(loc._digest(rebuilt), expected)
        part = self.root / "questions" / blocks.name(15, info["blocks"][15])
        raw = part.read_bytes()
        part.write_bytes(raw[:-1] + bytes([raw[-1] ^ 1]))
        with self.assertRaises(ValueError):
            blocks.materialize(self.root, self.session.state["identity"])
        self.assertEqual(self.session.flush(force=True)["questions"], 1)
        self.assertEqual(part.read_bytes(), raw)
        self.edit()
        with patch.object(blocks.ThreadPoolExecutor, "submit", side_effect=RuntimeError("shutdown")):
            self.session.close()
        self.assertEqual(loc._check_clean(self.root)["status"], "ready")
        self.assertEqual(loc._counts(self.root)["questions"], 2)

    @unittest.skipUnless(os.name=="nt","Windows byte-range locking")
    def test_pinned_reader_with_reserved_lock(self):
        import msvcrt
        expected=loc._digest(self.db)
        with blocks.stable(self.db) as pinned, pinned.open("r+b") as reservation:
            # Simulate the lock page at a small offset on this disposable fixture.
            reservation.seek(1024*1024+1)
            msvcrt.locking(reservation.fileno(),msvcrt.LK_NBLCK,1)
            try:
                with patch.object(blocks,"SQLITE_LOCK_PAGE",1024*1024):
                    self.assertEqual(blocks.write(self.root,"questions",pinned),0)
                    self.assertEqual(blocks.read_index(self.root,"questions")["sha256"],expected)
            finally:
                reservation.seek(1024*1024+1)
                msvcrt.locking(reservation.fileno(),msvcrt.LK_UNLCK,1)

    def test_copy_and_export(self):
        self.edit()
        archive=self.base/"all.zip"
        portable.build(self.root,archive,self.session)
        to=self.base/"unzip"
        with ZipFile(archive) as z:
            self.assertIsNone(z.testzip())
            self.assertFalse(any(n.endswith((".db",".exe","local_token","x.png")) for n in z.namelist()))
            z.extractall(to)
        loc._validate_attachment(to)
        self.assertEqual(loc._check_clean(to)["files"],loc._stamp(self.root))
        self.assertEqual(loc._counts(to,verify=True)["questions"],2)
        target=self.base/"sync"
        target.mkdir()
        (target/"desktop.ini").write_text("[.ShellClassInfo]")
        (target/".stfolder").mkdir()
        for dest in (target,to):
            loc.schedule(self.project,self.session.active,loc.preview(self.project,self.session.active,str(dest)))
            self.session.close()
            self.open()
            self.assertEqual(self.session.active,dest)
            self.assertTrue(loc.split(dest))
            self.assertEqual(loc._counts(dest)["questions"],2)
        self.assertTrue((target/".stfolder").is_dir())
        self.assertEqual((target/"desktop.ini").read_text(),"[.ShellClassInfo]")

    def test_attach_on_a_different_computer(self):
        self.edit()
        self.session.close()
        second=self.base/"second"/"BioBank"
        second.mkdir(parents=True)
        with patch.dict(os.environ,LOCALAPPDATA=str(self.base/"pc2")):
            fresh=loc.DataSession(second).start()
            fresh.ready()
            self.addCleanup(fresh.close)
            plan=loc.preview(second,fresh.active,str(self.root))
            self.assertEqual(plan["mode"],"attach")
            self.assertEqual(plan["counts"]["questions"],2)
            loc.schedule(second,fresh.active,plan)
            fresh.close()
            for _ in range(2):
                session=loc.DataSession(second).start()
                self.addCleanup(session.close)
                session.ready()
                self.assertEqual(session.active,self.root)
                self.assertEqual(loc._counts(session.active)["questions"],2)
                session.close()

    def copied_folder(self):
        dest = self.base / "同步盘" / "BioBank-数据"
        shutil.copytree(self.root, dest)
        with self.assertRaises(loc.RecoverableCopy) as prompt:
            loc.preview(self.project, self.root, str(dest), recover=False, revision="")
        self.assertEqual(prompt.exception.path, str(dest))
        self.assertFalse(loc.local_state(self.project).get("pending"))
        return dest, prompt.exception.revision

    def test_recover_open_copy_requires_confirmation(self):
        dest, revision = self.copied_folder()
        original = loc._marker(dest)
        self.edit()
        plan = loc.preview(self.project, self.root, str(dest), recover=True, revision=revision)
        self.assertEqual(plan["mode"], "recover")
        self.assertEqual(plan["counts"]["questions"], 1)
        with self.assertRaises(loc.LocationError):
            loc.schedule(self.project, self.root, dict(plan, mode="attach"))
        loc.schedule(self.project, self.root, plan)
        self.assertEqual(loc._marker(dest), original)
        self.session.close()
        # A stale local cache could contain unrelated changes. Only published
        # blocks in the selected folder can become the new session's source.
        with closing(sqlite3.connect(loc.database(dest, loc.BANK))) as cached:
            cached.execute("INSERT INTO questions VALUES(3)")
            cached.commit()
        self.open()
        self.assertEqual(self.session.active, dest)
        self.assertEqual(loc._counts(dest)["questions"], 1)
        self.assertEqual(loc._counts(self.root)["questions"], 2)
        self.assertNotEqual(loc._marker(dest)["owner"], original["owner"])
        self.session.close()
        self.assertEqual(loc._check_clean(dest)["files"], original["files"])
        self.open()
        self.assertEqual(self.session.active, dest)

    def test_recover_copy_guards(self):
        dest, revision = self.copied_folder()
        original = loc._marker(dest)
        def confirm():
            return loc.preview(self.project, self.root, str(dest), recover=True, revision=revision)
        with loc._machine_lock(dest), self.assertRaises(loc.LocationError):
            confirm()
        for change in ({"identity":"different"}, {"owner":"another"}, {"status":"ready"},
                       {"writer":"other"}, {"files":{}}):
            with self.subTest(change=change):
                loc._replace(dest/loc.MARKER, dict(original, **change))
                with self.assertRaises(loc.LocationError):
                    confirm()
        loc._replace(dest/loc.MARKER, original)
        image = dest / loc.IMAGES / "a.png"
        image.write_bytes(b"BIOLOGY")
        with self.assertRaises(loc.LocationError):
            confirm()
        image.write_bytes(b"biology")
        damaged = next((dest/"questions").glob("*.bb"))
        raw = damaged.read_bytes()
        damaged.write_bytes(raw[:-1] + bytes([raw[-1]^1]))
        with self.assertRaises(ValueError):
            confirm()
        self.assertEqual(loc._marker(dest), original)
        self.assertFalse(loc.local_state(self.project).get("pending"))

    def test_recover_rechecks_before_start(self):
        dest, revision = self.copied_folder()
        plan = loc.preview(self.project, self.root, str(dest), recover=True, revision=revision)
        loc.schedule(self.project, self.root, plan)
        self.session.close()
        changed = dict(loc._marker(dest), writer="updated")
        loc._replace(dest / loc.MARKER, changed)
        self.open()
        self.assertEqual(self.session.active, self.root)
        self.assertTrue(loc.status(self.project, self.root)["error"])
        self.assertEqual(loc._marker(dest), changed)

    def test_handoff_from_322_after_incremental_edit(self):
        # A source ZIP unpacked under a different name starts in an empty
        # default library with its own owner, local pointer and working cache.
        marker = loc._marker(self.root)
        marker.pop("published", None)
        self.edit()
        self.session.flush()
        dest = self.base / "同步文件夹" / "BioBank-数据"
        shutil.copytree(self.root, dest)
        loc._replace(dest / loc.MARKER, marker)
        self.assertNotEqual(marker["files"], loc._stamp(dest))
        second = self.base / "BioBank-3.2.2"
        fixture(second)
        with patch.dict(os.environ, LOCALAPPDATA=str(self.base / "pc2")):
            app = loc.DataSession(second).start()
            self.addCleanup(app.close)
            app.ready()
            self.assertNotEqual(app.state["identity"], marker["identity"])
            with self.assertRaises(loc.RecoverableCopy) as prompt:
                loc.preview(second, app.active, str(dest))
            self.assertEqual(prompt.exception.details["counts"]["questions"], 2)
            self.assertNotIn("pending", loc.local_state(second))
            self.assertEqual(loc._marker(dest), marker)
            plan = loc.preview(second, app.active, str(dest), recover=True,
                               revision=prompt.exception.revision)
            loc.schedule(second, app.active, plan)
            app.close()
            for _ in range(2):
                opened = loc.DataSession(second).start()
                self.addCleanup(opened.close)
                opened.ready()
                self.assertEqual(opened.active, dest)
                self.assertEqual(loc.active_path(second), dest)
                self.assertEqual(loc._counts(dest)["questions"], 2)
                self.assertEqual(loc._marker(dest)["files"], loc._stamp(dest))
                opened.close()

    def test_synced_open_marker_on_relaunch(self):
        self.session.close()
        previous = loc._marker(self.root)
        other = dict(previous, status="open", owner="second-computer", writer="different-session")
        loc._replace(self.root / loc.MARKER, other)
        with patch.object(loc, "_confirm_startup_handoff", return_value=False):
            with self.assertRaises(loc.LocationError):
                self.open()
        self.assertEqual(loc._marker(self.root), other)
        with patch.object(loc, "_confirm_startup_handoff", return_value=True) as ask:
            self.open()
            ask.assert_called_once()
        self.assertTrue(self.session.writable())
        self.assertNotEqual(loc._marker(self.root)["writer"], other["writer"])

    def test_handoff_rejects_incomplete_snapshot(self):
        dest, revision = self.copied_folder()
        original = loc._marker(dest)
        with self.assertRaises(loc.LocationError):
            loc.preview(self.project, self.root, str(dest), recover=True)
        (dest / loc.IMAGES / "a.png").unlink()
        with self.assertRaises(loc.LocationError):
            loc.preview(self.project, self.root, str(dest))
        self.assertEqual(loc._marker(dest), original)
        self.assertNotIn("pending", loc.local_state(self.project))

    def test_sync_change_during_attachment(self):
        dest = self.base / "second"
        loc._copy(self.root, dest)
        plan = loc.preview(self.project, self.root, str(dest))
        loc.schedule(self.project, self.root, plan)
        self.session.close()
        original_counts = loc._counts

        def interrupted(root, *, verify=False):
            result = original_counts(root, verify=verify)
            if root == dest:
                chunk = next((dest / "questions").glob("*.bb"))
                data = chunk.read_bytes()
                chunk.write_bytes(data[:-1] + bytes([data[-1] ^ 1]))
            return result

        with patch.object(loc, "_counts", interrupted):
            self.open()
        self.assertEqual(self.session.active, self.root)
        self.assertTrue(loc.status(self.project, self.root)["error"])
        self.assertEqual(loc._marker(dest)["status"], "ready")

    def test_incomplete_sync(self):
        self.session.close()
        damaged=next((self.root/"questions").glob("*.bb"))
        raw=damaged.read_bytes()
        damaged.write_bytes(raw[:-1]+bytes([raw[-1]^1]))
        with self.assertRaises(ValueError):
            loc.DataSession(self.project).start()
        self.assertEqual(loc._marker(self.root)["status"],"ready")
        damaged.write_bytes(raw)
        self.open()

    def test_local_recovery(self):
        self.edit()
        # A writer exits after a database commit but before the next sync.
        self.session._opened=False
        self.session.close()
        with self.assertRaises(loc.LocationError):
            loc._check_clean(self.root)
        self.open()
        self.assertEqual(loc._counts(self.root)["questions"],2)
        self.session.close()
        self.assertEqual(loc._check_clean(self.root)["status"],"ready")
        self.assertEqual(blocks.read_index(self.root,"questions")["sha256"],loc._digest(self.db))

    def test_crash_during_planned_switch(self):
        dest=self.base/"cloud"
        self.edit()
        loc.schedule(self.project,self.root,loc.preview(self.project,self.root,str(dest)))
        self.session._opened=False
        self.session.close()
        self.open()
        self.assertEqual(self.session.active,dest)
        self.assertEqual(loc._check_clean(self.root)["status"],"ready")
        self.assertEqual(loc._counts(dest)["questions"],2)

    def test_empty_cache_after_crash(self):
        self.session._opened=False
        self.session.close()
        prior=blocks.read_index(self.root,"questions")
        self.db.write_bytes(b"")
        with self.assertRaises(ValueError):
            loc.DataSession(self.project).start()
        self.assertEqual(blocks.read_index(self.root,"questions"),prior)


if __name__=="__main__":
    unittest.main()
