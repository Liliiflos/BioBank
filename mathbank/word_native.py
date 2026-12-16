"""Optional native printing for freshly generated BioBank Word files on Windows.

The only caller supplies bytes from build_word_document. Never pass an upload
or a user-selected file to this helper. All paths belong to this conversion.
"""

import atexit
from io import BytesIO
import os
from pathlib import Path
import queue
import secrets
import subprocess
import tempfile
import threading
import time
from zipfile import BadZipFile, ZipFile


_SOURCE = Path(__file__).with_suffix(".cs")
_LOCK = threading.Lock()
_IDLE_SECONDS = 60
_worker = None
_generation = 0
_cleanup_registered = False
_COOLDOWN_SECONDS = 180
_retry_at = 0.0


def _compiler():
    if os.name != "nt" or not _SOURCE.is_file():
        return None
    import winreg

    try:
        if winreg.QueryValue(winreg.HKEY_CLASSES_ROOT, r"Word.Application\CLSID").upper() != (
                "{000209FF-0000-0000-C000-000000000046}"):
            return None
        root = Path(os.environ["SystemRoot"]) / "Microsoft.NET"
        for name in ("Framework64", "Framework"):
            exe = root / name / "v4.0.30319" / "csc.exe"
            if exe.is_file():
                return exe
    except (KeyError, AttributeError, OSError):
        pass
    return None


def available() -> bool:
    """Cheap capability check. A stalled print session temporarily selects Writer."""
    return time.monotonic() >= _retry_at and _compiler() is not None


def _check_package(docx):
    # The builder embeds images and formulas. Skip any unexpected active
    # content or linked file before creating the private Word application.
    try:
        with ZipFile(BytesIO(docx)) as package:
            package.getinfo("word/document.xml")
            for entry in package.namelist():
                if (entry.lower().endswith("vbaproject.bin")
                        or entry.lower().startswith(("word/embeddings/", "word/activex/"))
                        or (entry.endswith(".rels") and b"external" in package.read(entry).lower())):
                    raise RuntimeError("Word 排版仅接收题库自建的内嵌资源文档")
    except (BadZipFile, KeyError, TypeError, ValueError) as error:
        raise RuntimeError("请检查题库生成的 Word 文件结构") from error


class _SessionEnded(RuntimeError):
    """The private worker closed its output before acknowledging a new print."""


class _WordWorker:
    """An idle worker owns only a private Word session; each document has a unique path."""

    def __init__(self, compiler):
        global _cleanup_registered
        self.directory = tempfile.TemporaryDirectory(prefix="biobank-word-", ignore_cleanup_errors=True)
        # Register after the first TemporaryDirectory finalizer. Exit callbacks run
        # in reverse order; Windows keeps render.exe locked until our worker exits.
        if not _cleanup_registered:
            atexit.register(shutdown)
            _cleanup_registered = True
        self.work = Path(self.directory.name).resolve()
        self.process = None
        self.idle = None
        helper = self.work / "render.exe"
        options = dict(cwd=self.work, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        try:
            subprocess.run([str(compiler), "/nologo", "/target:exe", "/noconfig",
                            "/reference:Microsoft.CSharp.dll,System.dll,System.Core.dll",
                            "/out:" + str(helper), str(_SOURCE)], timeout=5, **options,
                           stdin=subprocess.DEVNULL, capture_output=True, check=True)
            self.process = subprocess.Popen([str(helper)], **options, stdin=subprocess.PIPE,
                                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            self.replies = queue.Queue()
            threading.Thread(target=self._read, name="BioBank-Word-output", daemon=True).start()
            self._expect(b"ready")
        except Exception:
            self.close()
            raise

    def _read(self):
        # subprocess pipes on Windows do not support select(). A queue gives the
        # caller a deadline independent of the worker's per-document watchdog.
        with self.process.stdout as output:
            try:
                for line in output:
                    self.replies.put(line.strip())
            finally:
                self.replies.put(None)

    def _expect(self, token):
        try:
            response = self.replies.get(timeout=19)
        except queue.Empty as error:
            raise subprocess.TimeoutExpired("Word", 19) from error
        if response is None:
            raise _SessionEnded("本机 Word 排版会话已结束")
        if response != token:
            raise RuntimeError("本机 Word 排版进程已退出")

    def arm_idle(self):
        if self.idle:
            self.idle.cancel()
        self.idle = threading.Timer(_IDLE_SECONDS, _release_idle, args=(self,))
        self.idle.daemon = True
        self.idle.start()

    def print_document(self, docx):
        token = secrets.token_hex(16)
        source = self.work / (token + ".docx")
        output = self.work / (token + ".pdf")
        source.write_bytes(docx)
        self.process.stdin.write(token.encode("ascii") + b"\n")
        self.process.stdin.flush()
        self._expect(token.encode("ascii"))
        result = output.read_bytes()
        if not result.startswith(b"%PDF-"):
            raise RuntimeError("请检查 Microsoft Word 的 PDF 导出组件")
        for page_file in (source, output):
            try:
                page_file.unlink()
            except OSError:
                pass  # a background scanner may still hold the file; close() retries
        self.arm_idle()
        return result

    def close(self):
        if self.idle:
            self.idle.cancel()
        if self.process:
            try:
                self.process.stdin.close()
            except OSError:
                pass
            try:
                self.process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                self.process.kill()  # only our helper, never an interactive WINWORD
                self.process.wait(timeout=2)
        self.directory.cleanup()


def _drop_worker():
    global _worker
    old, _worker = _worker, None
    if old:
        old.close()


def _release_idle(worker):
    with _LOCK:
        if _worker is worker and worker.idle is threading.current_thread():
            _drop_worker()


def _acquire_worker(compiler):
    global _worker
    if _worker and _worker.process.poll() is not None:
        _drop_worker()
    if _worker is None:
        _worker = _WordWorker(compiler)
    return _worker


def _prewarm(generation):
    global _retry_at
    with _LOCK:
        if generation != _generation or time.monotonic() < _retry_at:
            return
        compiler = _compiler()
        if compiler:
            try:
                _acquire_worker(compiler).arm_idle()
            except (subprocess.SubprocessError, OSError, RuntimeError):
                _retry_at = time.monotonic() + _COOLDOWN_SECONDS
                _drop_worker()


def warm_up():
    """Queue startup only on demand. The first conversion can join an in-flight startup."""
    if os.name == "nt" and not _LOCK.locked() and time.monotonic() >= _retry_at:
        threading.Thread(target=_prewarm, args=(_generation,),
                         name="BioBank-Word-warmup", daemon=True).start()


def shutdown():
    """Close the current private worker and invalidate queued warmups."""
    global _generation
    with _LOCK:
        _generation += 1
        _drop_worker()


def _print(compiler, docx):
    previous = _worker
    worker = _acquire_worker(compiler)
    started = time.monotonic()
    try:
        return worker.print_document(docx)
    except (_SessionEnded, BrokenPipeError):
        # Word can end an idle automation session between poll() and Open.
        # Retry this read-only print once in a new session, only for a fast
        # disconnect during reuse. Timeouts still take the fallback path.
        if previous is not worker or time.monotonic() - started >= 5:
            raise
        _drop_worker()
        return _acquire_worker(compiler).print_document(docx)


def _restore_resampled_images(docx, pdf_bytes):
    """Put a native raster back in its original Word rectangle after Office downsamples it.

    A unique aspect ratio and near-identical thumbnail are both required. Leave cropped,
    transparent and ambiguous graphics to Word. PDF text and placement matrices stay intact.
    """
    import pymupdf
    from PIL import Image, ImageChops, ImageStat

    def thumb(data):
        with Image.open(BytesIO(data)) as image:
            return image.convert("RGB").resize((64, 64), Image.Resampling.BILINEAR)

    with ZipFile(BytesIO(docx)) as package, pymupdf.open(stream=pdf_bytes, filetype="pdf") as pdf:
        candidates = []
        for name in package.namelist():
            if not name.startswith("word/media/") or not name.lower().endswith((".png", ".jpg", ".jpeg")):
                continue
            with package.open(name) as file, Image.open(file) as image:
                if image.mode in ("RGB", "L") and "transparency" not in image.info:
                    candidates.append((name, image.width, image.height))
        if not candidates:
            return pdf_bytes
        changes = {}
        seen = set()
        for page in pdf:
            # Read image dimensions from PDF object headers. get_image_info(xrefs=True)
            # decompresses and hashes every raster even when no replacement is needed.
            for ref, mask, w, h, *_ in page.get_images():
                if not ref or ref in seen:
                    continue
                seen.add(ref)
                if mask or min(w, h) < 50 or pdf.xref_get_key(ref, "Mask")[0] != "null":
                    continue
                matches = [(name, width, height) for name, width, height in candidates
                           if abs(width*h/(height*w) - 1) < .008 and width >= w * .99]
                if len(matches) != 1 or matches[0][1] < w * 1.05:
                    continue
                image = package.read(matches[0][0])
                before, after = thumb(pdf.extract_image(ref)["image"]), thumb(image)
                if max(ImageStat.Stat(ImageChops.difference(before, after)).mean) <= 3:
                    changes[ref] = (page.number, image)
        for ref, (index, image) in changes.items():
            pdf[index].replace_image(ref, stream=image)
        return pdf.tobytes(garbage=3, deflate=True) if changes else pdf_bytes


def convert(docx: bytes) -> bytes:
    """Render one internal DOCX, raising RuntimeError for a safe fallback."""
    global _retry_at
    _check_package(docx)
    with _LOCK:
        compiler = _compiler()
        if compiler is None or time.monotonic() < _retry_at:
            raise RuntimeError("本机 Word 排版服务准备中")
        try:
            data = _print(compiler, docx)
        except (subprocess.SubprocessError, OSError, RuntimeError) as error:
            _retry_at = time.monotonic() + _COOLDOWN_SECONDS
            _drop_worker()
            raise RuntimeError("Microsoft Word 排版调用异常，已切换备用排版引擎") from error
        try:
            return _restore_resampled_images(docx, data)
        except (OSError, RuntimeError, ValueError, KeyError):
            # The validated Office output remains usable for unsupported media formats.
            return data
