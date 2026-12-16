"""Check native printing without touching the question bank, templates or open documents.

Run .\python\python.exe -B -m scripts.verify_word_native
"""

from io import BytesIO
from pathlib import Path
import re
import subprocess
import time
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from mathbank import word_native as native


def _test_document(limit=12):
    """Only print a file generated here by the application's own builder."""
    from mathbank.bio_paper import question_parts, read_paper_package
    from mathbank.word_export_helper import build_word_document

    path = Path(__file__).resolve().parents[2] / "examples/chsbo-full/chsbo-2026-full.biobank.json"
    if not path.is_file():
        raise unittest.SkipTest("请准备 2026 年联赛示例卷")
    package = read_paper_package(path.read_bytes())
    items = []
    for question in package.questions:
        stem, _ = question_parts(question)
        if question.get("material_id") or "![" in stem or question["question_type"] != "mtf":
            continue
        items.append({"question": {"id": len(items) + 1, "question_type": "mtf", "content": stem}, "score": 2})
        if len(items) == limit:
            break
    docx, _ = build_word_document(package.paper["title"], "", "exam", items,
                                  layout={"summary_text": "本卷共 {pages} 页，{count} 题。"})
    return docx, len(items)


class NativeWordTest(unittest.TestCase):
    def tearDown(self):
        native.shutdown()

    def test_only_internal_package(self):
        for extra in ("word/vbaProject.bin", "word/activeX/test", "word/embeddings/object",
                      "word/_rels/document.xml.rels"):
            package = BytesIO()
            with ZipFile(package, "w") as archive:
                archive.writestr("word/document.xml", b"")
                archive.writestr(extra, b'<Relationship TargetMode="External"/>')
            with patch.object(native, "_print") as conversion:
                with self.assertRaises(RuntimeError):
                    native.convert(package.getvalue())
                conversion.assert_not_called()
        with self.assertRaises(RuntimeError):
            native.convert(b"")

    def test_timeout_and_recovery(self):
        package = BytesIO()
        with ZipFile(package, "w") as archive:
            archive.writestr("word/document.xml", b"")
        with (patch.object(native, "_compiler", return_value=Path("csc.exe")),
              patch.object(native, "_retry_at", 0.0),
              patch.object(native.time, "monotonic", return_value=1000.0) as now,
              patch.object(native, "_print", side_effect=subprocess.TimeoutExpired("render", 19)) as run):
            self.assertTrue(native.available())
            with self.assertRaises(RuntimeError):
                native.convert(package.getvalue())
            self.assertFalse(native.available())
            with self.assertRaises(RuntimeError):
                native.convert(package.getvalue())
            run.assert_called_once()
            now.return_value += native._COOLDOWN_SECONDS
            self.assertTrue(native.available())

    def test_expired_warmup(self):
        generation = native._generation
        native.shutdown()
        with patch.object(native, "_acquire_worker") as acquire:
            native._prewarm(generation)
            acquire.assert_not_called()

    def test_mismatched_reply(self):
        worker = native._WordWorker.__new__(native._WordWorker)
        worker.replies = native.queue.Queue()
        worker.replies.put(b"earlier")
        with self.assertRaises(RuntimeError):
            worker._expect(b"newer")

    def test_recover_interrupted_session(self):
        from unittest.mock import Mock
        old, fresh = Mock(), Mock()
        old.print_document.side_effect = native._SessionEnded()
        fresh.print_document.return_value = b"%PDF-new"
        with (patch.object(native, "_worker", old),
              patch.object(native, "_acquire_worker", side_effect=[old, fresh])):
            self.assertEqual(native._print("compiler", b"draft"), b"%PDF-new")
            old.close.assert_called_once()
            fresh.print_document.assert_called_once_with(b"draft")
        with patch.object(native, "_acquire_worker", return_value=old) as acquire:
            with self.assertRaises(native._SessionEnded):
                native._print("compiler", b"draft")
            acquire.assert_called_once()

    @unittest.skipUnless(native.available(), "实机验证需要 Windows、Word 和 .NET Framework")
    def test_live_print(self):
        import pymupdf
        document, count = _test_document()
        start = time.monotonic()
        native.warm_up()
        pdf = native.convert(document)
        worker = native._worker
        with pymupdf.open(stream=pdf, filetype="pdf") as pages:
            text = "\n".join(page.get_text() for page in pages)
            self.assertGreater(len(pages), 1)
            self.assertRegex(text, rf"本卷共\s*{len(pages)}\s*页，\s*{count}\s*题")
            numbers = [int(i) for i in re.findall(r"(?m)^(\d+)\.\s", text)]
            self.assertEqual(numbers, list(range(1, count + 1)))
            for label in "ABCD":
                self.assertEqual(len(re.findall(rf"(?m)^{label}[.．]", text)), count)
            print(f"Microsoft Word 验收通过，{count} 题，{len(pages)} 页，{time.monotonic() - start:.2f} 秒")

        # A different page count detects accidental reuse of the previous output.
        document, count = _test_document(2)
        start = time.monotonic()
        with patch.object(native, "_IDLE_SECONDS", 1):
            changed = native.convert(document)
        self.assertIs(worker, native._worker)
        with pymupdf.open(stream=changed, filetype="pdf") as pages:
            self.assertEqual(len(pages), 1)
            self.assertRegex(pages[0].get_text(), rf"本卷共\s*1\s*页，\s*{count}\s*题")
        print(f"再次排版 {time.monotonic() - start:.2f} 秒")
        self.assertFalse(list(worker.work.glob("*.docx")))
        self.assertFalse(list(worker.work.glob("*.pdf")))
        worker.idle.join(timeout=8)
        self.assertIsNone(native._worker)
        self.assertEqual(worker.process.returncode, 0)
        self.assertFalse(worker.work.exists())


if __name__ == "__main__":
    unittest.main()
