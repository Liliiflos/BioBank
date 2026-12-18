"""Offline installer tests. Executable files and releases are disposable bytes."""
import hashlib
import json
import os
from pathlib import Path
import stat
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import zipfile

from scripts import install_program as app
from scripts import release_overlay as overlay


OLD = "3.1.1+biobank.20"
NEW = "3.2.0"


def manifest(files, version):
    entries = [dict(path=name, size=len(value), sha256=hashlib.sha256(value).hexdigest())
               for name, value in sorted(files.items())]
    policy = dict(schema_version=1, managed_roots=sorted({k.split("/")[0] for k in files}),
                  protected_paths=sorted(p.as_posix() for p in overlay.HARD_PROTECTED_PATHS))
    return json.dumps(dict(schema_version=1, platform=app.PLATFORM, app_version=version,
                           files=entries, overlay=policy), ensure_ascii=False).encode()


class InstallTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.top = Path(tmp.name).resolve()
        self.root = self.top / "BioBank-融合版"
        self.root.mkdir()
        self.home = self.root / overlay.STATE_DIRECTORY / "update"
        self.archive = self.top / "更新.zip"
        self.old = {name: b"initial" for name in overlay.REQUIRED_FILES[app.PLATFORM]}
        self.old.update({"scripts/obsolete.py": b"retire", "scripts/edited.py": b"original",
                         "python/site-packages/a.py": b"runtime", "static/uploads/.gitkeep": b""})
        self.new = {**self.old, "main.py": b"new version", "scripts/new.py": b"new file"}
        del self.new["scripts/obsolete.py"], self.new["scripts/edited.py"]
        self.local = {".env": b"secret", "preferences.json": b"settings",
                      ".system_generated/data-location.json": b"location", "teaching.db": b"marks",
                      "math_question_bank.db": b"bank", "static/uploads/user.png": b"image",
                      "data_backup/private.zip": b"backup", "scripts/edited.py": b"personal edits",
                      "python/cache.tmp": b"local runtime data"}
        for name, content in {**self.old, **self.local, app.MANIFEST: manifest(self.old, OLD)}.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
        self.external = self.top / "BioBank-数据" / "preferences.json"
        self.external.parent.mkdir()
        self.external.write_bytes(b"external profile")
        self.package()

    def package(self, *, overrides=None, extra=None, prefix=app.PREFIX):
        payload = {**self.new, app.MANIFEST: manifest(self.new, NEW), **(overrides or {})}
        with zipfile.ZipFile(self.archive, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr(prefix, b"")
            z.writestr(prefix + "scripts/", b"")
            for name, value in payload.items():
                z.writestr(prefix + name, value)
            if extra:
                z.writestr(extra, b"extra")

    def install(self):
        return app.install(self.root, self.archive, NEW)

    def check_personal(self):
        for name, value in self.local.items():
            self.assertEqual((self.root / name).read_bytes(), value)
        self.assertEqual(self.external.read_bytes(), b"external profile")
        self.assertEqual((self.root / "python/python.exe").read_bytes(), b"initial")

    def check_original(self):
        self.assertEqual((self.root / app.MANIFEST).read_bytes(), manifest(self.old, OLD))
        self.assertEqual((self.root / "main.py").read_bytes(), b"initial")
        self.assertEqual((self.root / "scripts/obsolete.py").read_bytes(), b"retire")
        self.assertFalse((self.root / "scripts/new.py").exists())
        self.assertFalse((self.root / app.STATE_MANIFEST).exists())
        self.assertFalse((self.root / app.STATE_DIGEST).exists())
        self.check_personal()

    def test_update_and_overlay_idempotence(self):
        runtime = (self.root / "python/python.exe").stat()
        result = self.install()
        self.assertEqual(result["status"], "updated")
        self.assertEqual(result["version"], NEW)
        self.assertEqual(result["deleted"], 1)
        self.assertFalse(result["backup"])
        self.assertFalse(list(self.home.glob("*/installed.json")))
        self.assertFalse((self.root / "scripts/obsolete.py").exists())
        self.assertEqual((self.root / "scripts/new.py").read_bytes(), b"new file")
        self.assertEqual((self.root / "main.py").read_bytes(), b"new version")
        self.assertEqual(overlay.apply_release_overlay(self.root, app.PLATFORM)["status"], "unchanged")
        self.assertTrue(os.path.samestat(runtime, (self.root / "python/python.exe").stat()))
        self.assertEqual(self.install()["status"], "unchanged")
        self.assertEqual(app.recover(self.root)["status"], "clean")
        self.check_personal()

    def test_bridge_followed_by_regular_release(self):
        self.package(prefix=app.LEGACY_PREFIX, overrides={app.MANIFEST: manifest(self.new,app.BRIDGE_MANIFEST)})
        self.assertEqual(self.install()["version"], NEW)
        self.assertEqual(overlay.apply_release_overlay(self.root,app.PLATFORM)["status"],"unchanged")
        self.new["main.py"]=b"next version"
        self.package(overrides={app.MANIFEST: manifest(self.new,"3.2.1")})
        self.assertEqual(app.install(self.root,self.archive,"3.2.1")["version"], "3.2.1")
        self.assertEqual((self.root/"main.py").read_bytes(),b"next version")
        self.check_personal()

    def test_bridge_rejects_other_version_suffixes(self):
        self.package(prefix=app.LEGACY_PREFIX, overrides={app.MANIFEST: manifest(self.new,NEW+"+biobank.1")})
        with self.assertRaises(app.InstallError):
            self.install()
        self.check_original()

    def test_manifest_and_member_integrity(self):
        for values in ({"main.py": b"bad version"}, {"python/python.exe": b"altered"},
                       {app.MANIFEST: b"{"}, {app.MANIFEST: manifest(self.new, OLD)},
                       {app.MANIFEST: manifest({**self.new, "scripts/missing.py": b"absent"}, NEW)}):
            with self.subTest(name=next(iter(values))):
                self.package(overrides=values)
                with self.assertRaises(app.InstallError):
                    self.install()
                self.check_original()

    def test_runtime_change_or_corruption(self):
        self.new["python/site-packages/a.py"] = b"upgrade"
        self.package()
        with self.assertRaisesRegex(app.InstallError, "Python"):
            self.install()
        self.check_original()
        self.new["python/site-packages/a.py"] = b"runtime"
        self.package()
        (self.root / "python/site-packages/a.py").write_bytes(b"damaged")
        with self.assertRaises(app.InstallError):
            self.install()
        self.check_original()

    def test_extra_members_and_traversal(self):
        for name in ("other/hidden.py", app.PREFIX + "scripts/other.py",
                     app.PREFIX + "scripts/../outside", app.PREFIX + "README.. ",
                     app.PREFIX + "MAIN.PY", app.PREFIX + "scripts/x:stream"):
            with self.subTest(name=name):
                self.package(extra=name)
                with self.assertRaises(app.InstallError):
                    self.install()
                self.check_original()
        self.package(prefix="wrong/")
        with self.assertRaises(app.InstallError):
            self.install()

    def test_manifest_cannot_grant_permissions(self):
        for name in (".env", ".system_generated/session", "preferences.json", "teaching.db",
                     "data_backup/test", "static/uploads/user.png", "scripts/../escape",
                     "scripts/CON.txt", "scripts/something.", "OTHER/file.py", "scripts/TEST~1.py"):
            with self.subTest(name=name):
                self.new[name] = b"evil"
                self.package()
                del self.new[name]
                with self.assertRaises(app.InstallError):
                    self.install()
                self.check_original()

    def test_archive_link_and_local_junction(self):
        link = zipfile.ZipInfo(app.PREFIX + "scripts/link")
        link.create_system = 3
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        self.package(extra=link)
        with self.assertRaises(app.InstallError):
            self.install()
        self.new["docs/test.txt"] = b"test"
        self.package()
        target = self.root / "docs"
        try:
            target.symlink_to(self.external.parent, target_is_directory=True)
        except OSError:
            if os.name != "nt":
                raise
            import _winapi
            _winapi.CreateJunction(str(self.external.parent), str(target))
        with self.assertRaises(app.InstallError):
            self.install()
        self.assertFalse((self.external.parent / "test.txt").exists())
        self.check_original()

    def test_existing_unmanaged_file(self):
        conflict = self.root / "scripts/new.py"
        conflict.write_bytes(b"local private file")
        with self.assertRaises(app.InstallError):
            self.install()
        self.assertEqual(conflict.read_bytes(), b"local private file")
        self.check_personal()

    def test_runtime_lock(self):
        with overlay._runtime_lock(self.root), self.assertRaises(app.InstallError):
            self.install()
        self.check_original()

    def interrupt(self, error):
        write = app._write

        def fail(source, target, expected):
            if target == self.root / app.STATE_DIGEST:
                raise error
            write(source, target, expected)

        with patch.object(app, "_write", side_effect=fail):
            self.install()

    def test_install_failure_rolls_back(self):
        with self.assertRaisesRegex(app.InstallError, "已恢复"):
            self.interrupt(OSError("disk error"))
        self.check_original()
        self.assertEqual(len(list(self.home.glob("*/rolled-back.json"))), 1)
        self.assertEqual(self.install()["status"], "updated")

    def test_restart_after_interruption(self):
        with self.assertRaises(KeyboardInterrupt):
            self.interrupt(KeyboardInterrupt())
        self.assertTrue((self.home / "pending.json").exists())
        self.archive.unlink()
        self.assertEqual(app.recover(self.root)["status"], "rolled_back")
        self.check_original()
        self.assertEqual(app.recover(self.root)["status"], "clean")

    def test_corrupted_preimage_and_unrelated_changes(self):
        with self.assertRaises(KeyboardInterrupt):
            self.interrupt(KeyboardInterrupt())
        saved = next(self.home.glob("*/previous/main.py"))
        saved.write_bytes(b"corrupt")
        with self.assertRaises(app.InstallError):
            app.recover(self.root)
        self.assertEqual((self.root / "main.py").read_bytes(), b"new version")
        saved.write_bytes(b"initial")
        (self.root / "main.py").write_bytes(b"independent changes")
        with self.assertRaises(app.InstallError):
            app.recover(self.root)
        self.assertEqual((self.root / "main.py").read_bytes(), b"independent changes")
        self.assertTrue((self.home / "pending.json").exists())
        self.check_personal()


if __name__ == "__main__":
    unittest.main(verbosity=2)
