"""Exercise validated preview handoff in isolation with a >50 MiB raster.

Run from the application root with python -B -m scripts.verify_import_previews.
"""

import base64
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import random
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest import TestCase
from unittest.mock import patch

from fastapi import BackgroundTasks, HTTPException, UploadFile
from PIL import Image


def large_upload(source):
    # Use one real sample question with deterministic noise as a lossless
    # transport fixture. The raster and test paper live only in this test.
    data = json.loads(source.read_bytes())
    question = next(q for q in data["questions"] if not q.get("material_id") and "asset:" not in str(q))
    question["stem"] += "\n\n![测试图](asset:large)"
    question["has_visual"] = True
    side = 4200
    pixels = random.Random(777).randbytes(side * side * 3)
    checksum = sha256(pixels).digest()
    with BytesIO() as encoded, Image.frombytes("RGB", (side, side), pixels) as image:
        del pixels
        image.save(encoded, format="PNG", compress_level=0)
        image_size = encoded.tell()
        data["assets"] = {"large": base64.b64encode(encoded.getbuffer()).decode("ascii")}
    data["materials"] = []
    data["questions"] = [question]
    data["paper"].pop("instructions", None)
    return json.dumps(data).encode(), image_size, checksum


def verify(root):
    from mathbank import paths

    paths.DATABASE_FILE = paths.DATABASE_PATH = root / "test.db"
    paths.UPLOADS_DIR = paths.TEST_UPLOADS_DIR = root / "uploads"
    paths.UPLOADS_DIR.mkdir()
    from mathbank import bio_api, bio_paper, database
    from mathbank.processing_limits import MIB

    check = TestCase()
    check.assertEqual(Path(database.engine.url.database), paths.DATABASE_FILE)

    def failure(status, call):
        with check.assertRaises(HTTPException) as error:
            call()
        check.assertEqual(error.exception.status_code, status)

    try:
        database.Base.metadata.create_all(database.engine)
        router = bio_api.create_bio_router(uploads_dir=paths.UPLOADS_DIR, uploads_prefix="static/test_uploads",
                                           index_question=lambda db, q: None, schedule_export=lambda *a, **kw: None)
        endpoints = {route.path: route.endpoint for route in router.routes}
        preview = endpoints["/api/bio/import/preview"]
        commit = endpoints["/api/bio/import"]
        examples = sorted((paths.PROJECT_ROOT.parent / "examples" / "chsbo-full").glob("*.biobank.json"))
        check.assertGreaterEqual(len(examples), 5)
        start = perf_counter()
        for source in examples:
            sample = bio_paper.read_paper_package(source.read_bytes())
            info = bio_api.summary(sample)
            digest = bio_api.package_digest(sample)
            check.assertEqual(len(info["questions"]), len(sample.questions))
            normalized = {**sample.data, "paper": bio_api.normalized_paper(sample.paper)}
            legacy = json.dumps(normalized, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
            check.assertEqual(digest, sha256(legacy).hexdigest())
        print(f"{len(examples)} 套原卷串行校验及摘要兼容性检查合计 {perf_counter() - start:.2f} 秒")

        cache = bio_api._ImportPreviews(limit=1)
        old = cache.keep(sample, digest)
        live = cache.keep(sample, digest)
        failure(410, lambda: cache.take(old, digest))
        check.assertIs(cache.take(live, digest), sample)
        check.assertEqual(cache._used, 0)
        check.assertIsNone(bio_api._ImportPreviews(capacity=1).keep(sample, digest))
        short = bio_api._ImportPreviews(ttl=0)
        expired = short.keep(sample, digest)
        failure(410, lambda: short.take(expired, digest))
        with patch.object(bio_api, "MAX_PACKAGE_BYTES", 32):
            failure(413, lambda: preview(file=UploadFile(file=BytesIO(b"x" * 33))))

        raw, image_size, checksum = large_upload(examples[0])
        check.assertGreater(min(len(raw), image_size), 50 * MIB)
        with database.SessionLocal() as db, patch.object(
                bio_paper, "normalize_raster_image", wraps=bio_paper.normalize_raster_image) as normalize:
            start = perf_counter()
            result = preview(file=UploadFile(file=BytesIO(raw), size=len(raw)), keep_preview=True)
            duration = perf_counter() - start
            token = result["preview_token"]
            digest = result["package_digest"]
            print(f"试卷 {len(raw)/MIB:.2f} MiB，单图 {image_size/MIB:.2f} MiB，校验 {duration:.2f} 秒")
            del raw

            def submit(expected):
                return commit(background_tasks=BackgroundTasks(), db=db, preview_token=token,
                              expected_digest=expected)

            failure(409, lambda: submit("0" * 64))
            start = perf_counter()
            check.assertEqual(submit(digest)["imported"], 1)
            print(f"凭证入库 {perf_counter() - start:.2f} 秒")
            failure(410, lambda: submit(digest))
            check.assertEqual(normalize.call_count, 1)
            check.assertEqual(db.query(database.Question).count(), 1)
            files = list(paths.UPLOADS_DIR.glob("bio-*"))
            check.assertEqual(len(files), 1)
            check.assertGreater(files[0].stat().st_size, 50 * MIB)
            with Image.open(files[0]) as saved:
                check.assertEqual(sha256(saved.tobytes()).digest(), checksum)
            print("单次解码、像素一致性、凭证过期与重放、容量和摘要校验通过。")
    finally:
        database.engine.dispose()


if __name__ == "__main__":
    with TemporaryDirectory(prefix="biobank-preview-") as temp:
        verify(Path(temp))
