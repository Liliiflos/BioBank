"""Exercise image retirement using disposable storage.

Run with python -m scripts.verify_asset_locations. BIOBANK_VERIFY_OTHER_TEMP
can point to a writable scratch directory on a second volume.
"""

import errno
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from mathbank import asset_lifecycle as assets
from mathbank.asset_security import resolve_upload_asset


class AssetLocations(unittest.TestCase):
    sample = b"test-image" * 200000
    url = "/static/uploads/batch/sample.png"

    def setUp(self):
        self.root = self.temporary()
        self.uploads = self.root / "data" / "images"
        self.store = self.root / "local" / "retained"
        self.image = self.uploads / "batch" / "sample.png"
        self.image.parent.mkdir(parents=True)
        self.image.write_bytes(self.sample)
        for context in (patch.object(assets, "_STORES", {}),
                        patch("mathbank.tiered_storage.get_storage", return_value=None)):
            context.start()
            self.addCleanup(context.stop)

    def temporary(self, parent=None):
        folder = tempfile.TemporaryDirectory(prefix="verify-images-", dir=parent)
        self.addCleanup(folder.cleanup)
        return Path(folder.name).resolve()

    @property
    def retained(self):
        return self.store / "files" / "batch" / self.image.name

    def retire(self):
        assets.register_asset_store(self.uploads, self.store)
        return assets.quarantine_asset(self.url, uploads_dir=self.uploads,
                                       url_prefix="static/uploads", reason="verify")

    def roundtrip(self):
        self.assertTrue(self.retire())
        self.assertFalse(self.image.exists())
        self.assertEqual(self.retained.read_bytes(), self.sample)
        metadata = self.store / "metadata" / "batch" / "sample.png.json"
        record = json.loads(metadata.read_text(encoding="utf-8"))
        self.assertEqual(record["sha256"], hashlib.sha256(self.sample).hexdigest())
        self.assertEqual(record["original_url"], self.url)
        self.assertEqual(resolve_upload_asset(self.url, uploads_dir=self.uploads,
                                              url_prefix="static/uploads"), self.image)
        self.assertEqual(self.image.read_bytes(), self.sample)
        self.assertFalse(self.retained.exists())
        self.assertEqual(list(self.root.rglob(".biobank-image-*")), [])
        self.assertEqual(list(self.store.rglob(".biobank-image-*")), [])

    def test_same_volume(self):
        self.roundtrip()

    def test_other_volume(self):
        folder = os.getenv("BIOBANK_VERIFY_OTHER_TEMP")
        if not folder:
            self.skipTest("Set BIOBANK_VERIFY_OTHER_TEMP for a real second volume")
        other = self.temporary(folder)
        self.assertNotEqual(self.root.stat().st_dev, other.stat().st_dev)
        self.store = other / "retained"
        self.roundtrip()

    def test_different_anchors(self):
        with patch("os.path.commonpath", side_effect=ValueError("Different drives")), \
             patch("os.link", side_effect=OSError(errno.EXDEV, "Different volumes")):
            self.roundtrip()

    def test_unsupported_hardlinks(self):
        for error in (NotImplementedError(), OSError(errno.ENOTSUP, "unsupported"),
                      OSError(errno.EPERM, "denied")):
            with self.subTest(error=error), patch("os.link", side_effect=error):
                self.roundtrip()

    def test_conflict_and_identical_duplicate(self):
        self.retained.parent.mkdir(parents=True)
        self.retained.write_bytes(b"older image")
        with self.assertRaises(assets.AssetLifecycleError):
            self.retire()
        self.assertEqual(self.retained.read_bytes(), b"older image")
        self.assertEqual(self.image.read_bytes(), self.sample)
        self.retained.write_bytes(self.sample)
        self.roundtrip()

    def test_late_conflict(self):
        write = assets._write_metadata

        def add_other_file(path, values):
            write(path, values)
            self.retained.parent.mkdir(parents=True)
            self.retained.write_bytes(b"another writer")

        with patch.object(assets, "_write_metadata", side_effect=add_other_file), \
             patch("os.link", side_effect=OSError(errno.EXDEV, "different volumes")), \
             self.assertRaises(assets.AssetLifecycleError):
            self.retire()
        self.assertEqual(self.retained.read_bytes(), b"another writer")
        self.assertEqual(self.image.read_bytes(), self.sample)
        self.assertEqual(list(self.root.rglob(".biobank-image-*")), [])

    def test_failed_copy(self):
        def corrupt_copy(original, target, length):
            target.write(b"x" * len(self.sample))

        for failure in (OSError(errno.ENOSPC, "disk full"), corrupt_copy):
            with self.subTest(failure=failure), patch("os.link", side_effect=NotImplementedError), \
                 patch("shutil.copyfileobj", side_effect=failure), \
                 self.assertRaises(assets.AssetLifecycleError):
                self.retire()
            self.assertEqual(self.image.read_bytes(), self.sample)
            self.assertFalse(self.retained.exists())
            self.assertEqual(list(self.root.rglob(".biobank-image-*")), [])

    def test_failed_restore(self):
        self.assertTrue(self.retire())
        with patch("os.link", side_effect=NotImplementedError), \
             patch("shutil.copyfileobj", side_effect=OSError(errno.ENOSPC, "disk full")), \
             self.assertRaises(assets.AssetLifecycleError):
            assets.restore_asset(self.image, uploads_dir=self.uploads)
        self.assertFalse(self.image.exists())
        self.assertEqual(self.retained.read_bytes(), self.sample)
        self.assertEqual(list(self.root.rglob(".biobank-image-*")), [])
        self.assertTrue(assets.restore_asset(self.image, uploads_dir=self.uploads))

    def test_disjoint_roots_and_containment(self):
        for path in (self.uploads, self.uploads.parent, self.uploads / "private"):
            with self.subTest(path=path), self.assertRaises(assets.AssetLifecycleError):
                assets.register_asset_store(self.uploads, path)
        with self.assertRaises(assets.AssetLifecycleError):
            assets.restore_asset(self.uploads / ".." / "sample.png", uploads_dir=self.uploads)

    def test_link_in_recovery_path(self):
        self.store.mkdir(parents=True)
        link = self.store / "files"
        try:
            link.symlink_to(self.uploads, target_is_directory=True)
        except OSError:
            if os.name != "nt":
                raise
            import _winapi
            _winapi.CreateJunction(str(self.uploads), str(link))
        with self.assertRaises(assets.AssetLifecycleError):
            self.retire()
        self.assertEqual(self.image.read_bytes(), self.sample)


if __name__ == "__main__":
    unittest.main(verbosity=2)
