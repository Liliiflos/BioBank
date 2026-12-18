"""Disposable v2 migration, partial edits, clean handoff and ZIP round trip."""
from contextlib import closing
import os
from pathlib import Path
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
        self.assertEqual(len(changed),2)
        self.assertTrue(all(p.parts[0]=="questions" for p in changed))
        self.assertEqual(self.session.flush(),{})
        self.session.close()
        with patch.dict(os.environ,LOCALAPPDATA=str(self.base/"pc2")):
            loc._check_clean(self.root)
            self.assertEqual(loc._counts(self.root)["questions"],2)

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
