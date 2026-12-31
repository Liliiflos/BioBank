"""Check the archive-match path and the lazy image handoff on a self-contained paper."""
import base64
import json
from io import BytesIO
from unittest import TestCase, main
from unittest.mock import patch

from PIL import Image

from mathbank import bio_paper
from mathbank.bio_difficulty import DIMENSIONS


class DeferredImages(TestCase):
    def setUp(self):
        with BytesIO() as buffer, Image.new("RGBA", (8, 6), (30, 50, 70, 210)) as image:
            image.save(buffer, format="PNG")
            self.encoded = base64.b64encode(buffer.getvalue()).decode("ascii")
        self.data = {
            "schema": "biobank.paper", "version": 2, "taxonomy_version": bio_paper.taxonomy()["version"],
            "paper": {"id": "test-images", "title": "图表测试", "source": "测试", "year": 2026},
            "questions": [{
                "number": "1", "question_type": "experimental",
                "stem": "![甲](asset:a)", "answer": "![乙](asset:b)", "has_visual": True,
                "topics": [{"id": "7.13.3", "role": "primary"}],
                "difficulty_assessment": {
                    "version": 1, "target": "测试",
                    "dimensions": {key: {"level": 1, "evidence": f"题图直接给出{label}线索。"}
                                   for key, (label, _) in DIMENSIONS.items()},
                },
            }],
            "assets": {"a": self.encoded, "b": self.encoded},
        }

    def parse(self, **kwargs):
        return bio_paper.read_paper_package(json.dumps(self.data).encode(), **kwargs)

    def test_deferred_handoff(self):
        full = self.parse()
        with patch.object(bio_paper, "normalize_raster_image", wraps=bio_paper.normalize_raster_image) as convert:
            with patch.object(base64, "b64decode", side_effect=AssertionError("unexpected decode")):
                partial = self.parse(decode_images=False)
            self.assertEqual(partial.images, {})
            self.assertEqual(partial.data, full.data)
            convert.assert_not_called()
            with patch.object(json, "loads", side_effect=AssertionError("unexpected parse")):
                ready = bio_paper.decode_package_images(partial)
            self.assertIs(ready.data, partial.data)
            self.assertEqual(ready.images, full.images)
            convert.assert_called_once()
            self.assertIs(ready.images["a"], ready.images["b"])

    def test_raster_validation_and_limits(self):
        deferred = self.parse(decode_images=False)
        with patch.object(bio_paper, "MAX_PACKAGE_BYTES", len(bio_paper.decode_package_images(deferred).images["a"].data)):
            with self.assertRaises(ValueError):
                bio_paper.decode_package_images(deferred)
        with patch.object(bio_paper, "MAX_ASSET_BYTES", 1):
            self.assertRaises(ValueError, self.parse, decode_images=False)
        self.data["assets"]["a"] = "YWJj"
        partial = self.parse(decode_images=False)
        self.assertRaises(ValueError, bio_paper.decode_package_images, partial)
        self.assertRaises(ValueError, self.parse)

    def test_envelope_validation(self):
        for malformed in [5, "", "abc?", "+&==", "a===", "YWJj=", "☀️"]:
            self.data["assets"]["b"] = malformed
            self.assertRaises(ValueError, self.parse, decode_images=False)
        self.data["assets"]["b"] = self.encoded
        self.data["questions"][0]["topics"] = []
        self.assertRaises(ValueError, self.parse, decode_images=False)


if __name__ == "__main__":
    main()
