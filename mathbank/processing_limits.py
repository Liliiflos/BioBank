"""Bounded resource limits, resolved after the application's environment load.

Defaults preserve existing operation. Overrides require a restart and never
disable image decoding, path validation, cancellation or evidence checks.
"""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import asdict, dataclass
import os
import warnings

from mathbank.limit_specs import LIMIT_SPECS, MIB


@dataclass(frozen=True)
class ProcessingLimits:
    image_upload_bytes: int = 128 * MIB
    bio_package_bytes: int = 512 * MIB
    image_pixels: int = 30_000_000
    normalized_image_bytes: int = 128 * MIB
    document_upload_bytes: int = 30 * MIB
    text_source_bytes: int = 5 * MIB
    pdf_pages: int = 80
    document_workers: int = 2
    document_queue: int = 4
    classify_images: int = 4
    classify_image_bytes: int = 4 * MIB
    pdf_ocr_workers: int = 4


def bounded_integer(environment, name, default, minimum, maximum):
    raw = environment.get(name)
    if raw is None:
        return default
    value = raw.strip() if isinstance(raw, str) else ""
    if (1 <= len(value) <= len(str(maximum)) and value.isascii()
            and value.isdecimal() and minimum <= int(value) <= maximum):
        return int(value)
    warnings.warn(f"{name} must be an integer from {minimum} to {maximum}; "
                  f"using default {default}.", RuntimeWarning, stacklevel=3)
    return default


def resolve_processing_limits(environ: Mapping[str, str] | None = None) -> ProcessingLimits:
    environment = os.environ if environ is None else environ
    return ProcessingLimits(**{field: bounded_integer(environment, name, default, low, high) * unit
        for field, (name, default, low, high, unit) in LIMIT_SPECS.items()})


def _configured_limits():
    from mathbank.paths import DATA_ROOT
    settings = DATA_ROOT / "processing.env"
    if not settings.is_file():
        return resolve_processing_limits()
    from dotenv import dotenv_values
    portable = dotenv_values(settings, interpolate=False)
    return resolve_processing_limits({**os.environ, **portable})


LIMITS = _configured_limits()
CLASSIFY_IMAGES = LIMITS.classify_images
CLASSIFY_IMAGE_BYTES = LIMITS.classify_image_bytes


# Sharing archives are streamed to disk. Each JSON document, image, and
# expanded archive retains its own separate validation budget.
LIBRARY_ARCHIVE_BYTES = 2 * 1024**3
LIBRARY_EXPANDED_BYTES = 4 * 1024**3


def public_processing_limits():
    return {**asdict(LIMITS), "library_archive_bytes": LIBRARY_ARCHIVE_BYTES}
