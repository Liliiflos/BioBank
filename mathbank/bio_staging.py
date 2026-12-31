"""Bounded, one-use scratch files for reviewed source papers.

Keep normalized images and the original JSON out of the long-lived Python heap.
TemporaryFile removes the private spool when closed, including on process exit.
Only data produced by this process is read, never a path supplied by a client.
"""
from collections import OrderedDict
from dataclasses import dataclass
import hashlib
import json
import shutil
import tempfile
from threading import Lock, Timer
from time import monotonic
from uuid import uuid4

from fastapi import HTTPException

from .asset_security import NormalizedImage
from .bio_paper import PaperPackage
from .processing_limits import MIB


@dataclass
class _Entry:
    file: object
    deadline: float
    digest: str
    size: int
    parts: list
    checksum: bytes


class StagedPapers:
    def __init__(self, capacity=12*1024*MIB, limit=2048, ttl=7200):
        self.capacity, self.limit, self.ttl = capacity, limit, ttl
        self.entries = OrderedDict()
        self.lock = Lock()
        self.used = 0
        self.timer = None

    def _remove(self, token):
        entry = self.entries.pop(token)
        self.used -= entry.size
        return entry

    def _prune(self):
        now = monotonic()
        while self.entries and next(iter(self.entries.values())).deadline <= now:
            self._remove(next(iter(self.entries))).file.close()

    def _schedule(self):
        if self.entries and self.timer is None:
            seconds = next(iter(self.entries.values())).deadline - monotonic()
            self.timer = Timer(max(0, seconds), self._expire)
            self.timer.daemon = True
            self.timer.start()

    def _expire(self):
        with self.lock:
            self.timer = None
            self._prune()
            self._schedule()

    def discard(self, tokens):
        with self.lock:
            for token in tokens:
                if token in self.entries:
                    self._remove(token).file.close()

    def keep(self, package, digest, raw):
        # A spool holds the original upload plus validated pixels. A low-space
        # installation can still re-submit the file using the expected digest.
        size = len(raw) + sum(len(image.data) for image in package.images.values())
        if size > self.capacity:
            return None
        f = None
        try:
            if shutil.disk_usage(tempfile.gettempdir()).free < size + 512*MIB:
                return None
            f = tempfile.TemporaryFile(prefix='bb-paper-')
            checksum = hashlib.sha256(raw)
            f.write(raw)
            parts = [len(raw)]
            for key, image in package.images.items():
                f.write(image.data)
                checksum.update(image.data)
                parts.append((key, len(image.data), image.extension, image.media_type, image.width, image.height))
            f.flush()
            with self.lock:
                self._prune()
                while len(self.entries) >= self.limit or self.used + size > self.capacity:
                    self._remove(next(iter(self.entries))).file.close()
                token = 'stage-' + uuid4().hex
                self.entries[token] = _Entry(f, monotonic()+self.ttl, digest, size, parts, checksum.digest())
                self.used += size
                f = None
                self._schedule()
                return token
        except OSError:
            return None
        finally:
            if f is not None:
                f.close()

    def take(self, token, digest):
        with self.lock:
            self._prune()
            if token not in self.entries:
                raise HTTPException(410, "请重新读取试卷文件。")
            if self.entries[token].digest != digest:
                raise HTTPException(409, "试卷已变化，请重新选择文件。")
            entry = self._remove(token)
        with entry.file as f:
            f.seek(0)
            raw = f.read(entry.parts[0])
            checksum = hashlib.sha256(raw)
            images = {}
            for key, length, ext, mime, width, height in entry.parts[1:]:
                data = f.read(length)
                checksum.update(data)
                images[key] = NormalizedImage(data, ext, mime, width, height)
            if checksum.digest() != entry.checksum:
                raise HTTPException(410, "请重新读取试卷文件。")
        return PaperPackage(json.loads(raw), images), raw
