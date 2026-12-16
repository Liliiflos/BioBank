"""Portable import limits used before data directories are resolved."""
MIB = 1024 * 1024

# name, default, minimum, maximum, unit multiplier
LIMIT_SPECS = {
    "image_upload_bytes": ("MATHBANK_MAX_IMAGE_MIB", 128, 1, 512, MIB),
    "bio_package_bytes": ("MATHBANK_MAX_BIO_PACKAGE_MIB", 512, 1, 2048, MIB),
    "image_pixels": ("MATHBANK_MAX_IMAGE_MEGAPIXELS", 30, 1, 120, 1_000_000),
    "normalized_image_bytes": ("MATHBANK_MAX_NORMALIZED_IMAGE_MIB", 128, 1, 512, MIB),
    "document_upload_bytes": ("MATHBANK_MAX_DOCUMENT_MIB", 30, 1, 256, MIB),
    "text_source_bytes": ("MATHBANK_MAX_TEXT_SOURCE_MIB", 5, 1, 32, MIB),
    "pdf_pages": ("MATHBANK_MAX_PDF_PAGES", 80, 1, 500, 1),
    "document_workers": ("MATHBANK_DOCUMENT_WORKERS", 2, 1, 4, 1),
    "document_queue": ("MATHBANK_DOCUMENT_QUEUE", 4, 0, 64, 1),
    "classify_images": ("MATHBANK_CLASSIFY_MAX_IMAGES", 4, 1, 12, 1),
    "classify_image_bytes": ("MATHBANK_CLASSIFY_IMAGE_MIB", 4, 1, 16, MIB),
    "pdf_ocr_workers": ("PDF_OCR_CONCURRENCY", 4, 1, 12, 1),
}
