r"""Offline regression for the 72-question league PDF, in an isolated local database.

In the app folder run: .\python\python.exe -B -m scripts.verify_bio_pdf
Append --output <new-file.pdf> to save PDF and editable DOCX copies with the 2026 contest scoring rules.
Requires the 2026 example package, Microsoft Word or LibreOffice Writer, and Pandoc.
"""
import argparse
from collections import Counter
from io import BytesIO
import json
from pathlib import Path
import re
import shutil
import sys
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from zipfile import ZipFile

from PIL import Image
import pymupdf


def check_engine_selection(main, check):
    # Native Office and Writer share the editable document. Legacy sheets use TeX.
    options = dict(title="联赛", subtitle="", paper_type="exam", questions_data=[], include_answers=False,
                   show_secret=False, show_notice=False, section_order=None, layout={})
    with (patch.object(shutil, "which", return_value="xelatex"),
          patch.object(main, "compile_tex_to_pdf") as native,
          patch.object(main, "find_office", return_value="soffice"),
          patch.object(main, "render_office_pdf", return_value=(b"Writer PDF", "libreoffice")) as writer):
        native.return_value = (b"Native PDF", "")
        check.assertEqual(main._render_paper_pdf("", [], **options), (b"Writer PDF", "libreoffice", None))
        native.assert_not_called()
        with patch.object(main, "find_office", return_value=None):
            check.assertEqual(main._render_paper_pdf("", [], **options), (b"Native PDF", "xelatex", None))
            native.return_value = (None, "! Undefined control sequence.\\nl.1 \\\\invalidcommand")
            check.assertEqual(main._render_paper_pdf("", [], **options)[2]["kind"], "undefined_command")
        native.return_value = (None, '! Package fontspec Error: The font "Sample" cannot be found.')
        sheet = main._render_paper_pdf("", [], answer_sheet=True, **options)
        check.assertEqual(sheet[2]["kind"], "missing_font")
        writer.side_effect = main.PdfRenderError("转换超时", "检查组件")
        check.assertEqual(main._render_paper_pdf("", [], **options)[2]["kind"], "writer_pdf_error")


def check_pdf(response, package, check):
    check.assertEqual(response.status_code, 200, response.body[:300])
    check.assertEqual(response.media_type, "application/pdf")
    check.assertIn(response.headers["X-PDF-Engine"], ("msword", "libreoffice"))
    with pymupdf.open(stream=response.body, filetype="pdf") as pdf:
        text = "\n".join(page.get_text() for page in pdf)
        numbers = [int(n) for n in re.findall(r"^(\d+)\.\s", text, re.M)]
        check.assertEqual(numbers, list(range(1, 73)))
        for choice in "ABCD":
            check.assertEqual(len(re.findall("^" + choice + "[.．]", text, re.M)), 72)
        check.assertEqual(text.count("题共用材料"), 10)
        check.assertRegex(text, rf"本卷共\s*{len(pdf)}\s*页，\s*72\s*题，满分\s*144\s*分")
        check.assertNotRegex(text, r"一、(?:MTF|逐项判断|材料题组)|[（(]\s*2\s*分\s*[）)]|\\\*")
        # A break between statements is valid. The complete response set must
        # still follow its question across the physical page boundary.
        labels = re.findall(r"^(\d+|[A-D])[.．](?=\s|[^\d])", text, re.M)
        check.assertEqual(labels, [x for n in numbers for x in (str(n), *"ABCD")])
        check_continuous_pages(pdf, check)
        images = Counter((img['width'], img['height']) for page in pdf for img in page.get_image_info())
        expected = Counter()
        for image in package.images.values():
            with Image.open(BytesIO(image.data)) as raster:
                expected[raster.size] += 1
        check.assertEqual(images, expected)
        print(f"整卷通过，{len(pdf)} 页，72 题，288 个判断项，10 处共用材料，{sum(images.values())} 幅原分辨率插图")


def check_continuous_pages(pdf, check):
    """Measure actual occupied height in the A4 body, excluding the footer."""
    margin = 20 * 72 / 25.4
    gaps = []
    for page in pdf:
        bottom = page.rect.height - margin
        words = [w for w in page.get_text("words") if w[1] < bottom]
        figures = [i["bbox"] for i in page.get_image_info()]
        # A short four-option block breaks only between B and C on this fixture.
        leading_text = words and words[0][1] <= margin + 8
        if leading_text:
            check.assertNotRegex(words[0][4], r"^[BD][.．]", f"第 {page.number + 1} 页以孤立判断项开头")
        if gaps and gaps[-1] > 30:
            leading_image = any(box[1] <= margin + 24 and box[3] - box[1] + 24 >= gaps[-1]
                                for box in figures)
            # Compare the actual leading A/B line advances with the preceding
            # gap. Using the next label as the baseline includes line spacing.
            pair_height = 0
            if leading_text and words[0][4] in ("A.", "A．"):
                labels = [w for w in words if abs(w[0] - words[0][0]) < 1 and
                          re.fullmatch(r"[A-D][.．]", w[4])][:3]
                if [w[4][0] for w in labels] == list("ABC") and all(
                        0 < b[1] - a[1] <= 24 for a, b in zip(labels, labels[1:])):
                    pair_height = labels[2][1] - labels[0][1]
            check.assertTrue(leading_image or gaps[-1] <= pair_height,
                             f"第 {page.number} 页尾留白 {gaps[-1]:.1f} pt，后页首对高度 {pair_height:.1f} pt")
        if page.number + 1 < len(pdf):
            gaps.append(bottom - max(box[3] for box in words + figures))
    print(f"正文非末页平均留白 {sum(gaps)/len(gaps):.1f} pt，最大留白 {max(gaps):.1f} pt")


def check_pair(main, database, session, brief, check, output):
    """Check rendered artifacts from the same calls the composer and export center make."""
    import xml.etree.ElementTree as ET

    def read(data, ext):
        if ext == 'pdf':
            with pymupdf.open(stream=data, filetype="pdf") as doc:
                text = "".join(page.get_text() for page in doc)
        else:
            with ZipFile(BytesIO(data)) as doc:
                text = "".join(ET.fromstring(doc.read("word/document.xml")).itertext())
        return "".join(text.split())

    paper = dict(brief, title="导出校验")
    question = session.get(database.Question, paper["questions"][0]["id"])
    original = question.answer_markdown
    try:
        question.answer_markdown = "TFTT\n\n单独解析校验"
        session.flush()
        for explain in [False, True]:
            payload = dict(paper, include_explanations=explain, include_answers=True)
            for ext, export in [('docx', main.export_paper_word), ('pdf', main.export_paper_pdf)]:
                res = export(payload, session)
                check.assertEqual(res.status_code, 200, res.body[:256])
                check.assertEqual(res.media_type, "application/zip")
                with ZipFile(BytesIO(res.body)) as docs:
                    check.assertCountEqual(docs.namelist(), [f"导出校验_{part}.{ext}" for part in ["试题", "答案"]])
                    stem = read(docs.read("导出校验_试题." + ext), ext)
                    key = read(docs.read("导出校验_答案." + ext), ext)
                    if ext == "pdf":
                        preview = main.preview_paper_pdf(dict(payload, preview_answers=True), session)
                        check.assertEqual(preview.body, docs.read("导出校验_答案.pdf"))
                        student = main.preview_paper_pdf(payload, session)
                        check.assertEqual(student.body, docs.read("导出校验_试题.pdf"))
                    check.assertNotIn("答案速查表", stem)
                    check.assertNotIn("单独解析校验", stem)
                    check.assertNotIn("TFTT", stem)
                    check.assertLess(key.index("答案速查表"), key.index("TFTT"))
                    check.assertEqual("单独解析校验" in key, explain)
                    expected = ["TFTT", "FFFT", "FTTT", "TFFF", "TFFT"]
                    check.assertEqual(re.findall(r"[TF]{4}", key), expected * (2 if explain else 1))
                    if output:
                        output.with_suffix(f".{ext}.{int(explain)}.zip").write_bytes(res.body)
    finally:
        question.answer_markdown = original
        session.flush()
    print("Word、PDF 成对下载、速查表和逐题解析内容一致")


def run(work, output=None):
    from mathbank import paths
    paths.TEACHING_FILE = work / "teaching.db"
    paths.USER_SETTINGS_FILE = work / "preferences.json"
    paths.METADATA_FILE = work / "custom_metadata.json"
    # Route all generated reports, assets, credentials and question records to this test only.
    paths.DATABASE_FILE = paths.DATABASE_PATH = work / "paper.db"
    paths.SYSTEM_GENERATED_DIR = work / "system"
    paths.DATA_BACKUP_DIR = work / "backup"
    paths.SCHEMA_SNAPSHOT_DIR = work / "snapshots"
    paths.EXPORT_PREFLIGHTS_DIR = work / "reports"
    paths.UPLOADS_DIR = paths.TEST_UPLOADS_DIR = work / "uploads"
    paths.RETAINED_UPLOADS_DIR = work / "retained"
    paths.ENV_FILE = work / ".env"
    with patch.object(sys, "argv", [*sys.argv, "pytest-bio-pdf"]):
        import main
    from mathbank import database
    from mathbank.bio_api import import_package
    from mathbank.bio_paper import read_paper_package

    check = TestCase()
    fixture = paths.PROJECT_ROOT.parent / "examples/chsbo-full/chsbo-2026-full.biobank.json"
    try:
        check.assertEqual(Path(database.engine.url.database), paths.DATABASE_FILE)
        check_engine_selection(main, check)
        package = read_paper_package(fixture.read_bytes())
        with database.SessionLocal() as session:
            import_package(session, package, main.UPLOAD_DIR, main.UPLOAD_DIR_REL, lambda db, q: None)
            rows = session.query(database.BioQuestionOrigin).order_by(database.BioQuestionOrigin.position)
            payload = {"title": package.paper["title"], "paper_type": "exam",
                       "questions": [{"id": row.question_id, "score": row.score} for row in rows]}
            brief = {**payload, "questions": payload["questions"][:5]}
            check.assertIn("150 分钟", package.paper["instructions"])
            payload["layout"] = {
                "summary_text": "本卷共 {pages} 页，{count} 题，满分 {score} 分。考试时间 150 分钟。",
                "notice_text": "请用 2B 铅笔在机读卡上作答。逐项判断，正确涂 T，错误涂 F。全部留空或全涂得 0 分。\n"
                               "每题 4 项。答对 0 或 1 项得 0 分，答对 2 项得 0.2 分，答对 3 项得 1 分，答对 4 项得 2 分。",
            }
            tex = main.build_latex_document(payload["title"], "", "exam",
                                            main._prepare_paper_export_questions(payload["questions"], session),
                                            layout=payload["layout"])
            check.assertNotIn(r"\mathbankbeginquestionbody", tex)
            check.assertNotIn(r"\mathbankneedspace", tex)
            check.assertEqual(tex.count(r"\begin{question}"), 72)
            check.assertEqual(tex.count(r"\end{question}"), 72)
            real_which = shutil.which
            def without_tex(name, *args, **kwargs):
                return None if name == "xelatex" else real_which(name, *args, **kwargs)
            with patch.object(shutil, "which", without_tex):
                with patch.object(main, "find_office", return_value=None):
                    for target in ("paper", "sheet"):
                        response = main.export_paper_pdf(dict(brief, target=target), session)
                        check.assertEqual(response.status_code, 400)
                        check.assertEqual(json.loads(response.body)["diagnostic"]["kind"], "missing_pdf_engine")
                import hashlib
                from mathbank import print_proof
                proof = main.preview_paper(payload, session)
                check.assertEqual(proof.status_code, 200, proof.body[:300])
                proof = json.loads(proof.body)
                with (patch.object(main, "build_latex_document") as tex,
                      patch.object(main, "_render_paper_pdf") as render):
                    repeated = main.preview_paper(payload, session)
                    check.assertEqual(json.loads(repeated.body), proof)
                    separate = main.preview_paper_pdf(dict(payload, include_answers=True), session)
                    check.assertEqual(separate.media_type, "application/pdf")
                    check.assertNotIn("X-Export-Preflight-ID", separate.headers)
                    check.assertEqual(hashlib.sha256(separate.body).hexdigest(), proof["sha256"])
                    tex.assert_not_called()
                    render.assert_not_called()
                # The cache key includes the actual artwork, even when a user
                # replaces an existing asset under its original filename.
                asset = next(path for path in Path(main.UPLOAD_DIR).glob("bio-*") if path.is_file())
                original = asset.read_bytes()
                try:
                    with patch.object(main, "cached_proof", wraps=main.cached_proof) as lookup:
                        main.preview_paper(payload, session)
                        opts = lookup.call_args.args[0]
                    check.assertIsNone(main.cached_proof(dict(opts, title="改题后")))
                    asset.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))
                    check.assertIsNone(main.cached_proof(opts))
                finally:
                    asset.write_bytes(original)
                paper_pdf = main.export_paper_pdf(dict(payload, as_single_pdf=True), session)
                check.assertEqual(proof["sha256"], hashlib.sha256(paper_pdf.body).hexdigest())
                editable = main.export_paper_word(dict(payload, as_single_docx=True), session)
                check.assertEqual(editable.status_code, 200, editable.body[:300])
                check.assertEqual(len(print_proof._cache), 1)
                artifact = next(iter(print_proof._cache.values()))
                check.assertEqual(editable.body, artifact.docx)
                check.assertEqual(proof["page_count"], len(proof["pages"]))
                with ZipFile(BytesIO(editable.body)) as word:
                    xml = word.read("word/document.xml")
                    check.assertIn(f'NUMPAGES </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>{proof["page_count"]}</w:t>'.encode(), xml)
                with pymupdf.open(stream=paper_pdf.body, filetype="pdf") as doc:
                    check.assertEqual(proof["page_count"], len(doc))
                    for page in doc:
                        image = main.preview_paper_page(proof["id"], page.number + 1)
                        check.assertEqual(image.body, page.get_pixmap(matrix=pymupdf.Matrix(2.7, 2.7)).tobytes("png"))
                        check.assertIs(print_proof.page_png(proof["id"], page.number + 1), image.body)
                    compact = main.preview_paper_page(proof["id"], 1, compact=True)
                    check.assertEqual(compact.body, doc[0].get_pixmap(matrix=pymupdf.Matrix(1.9, 1.9)).tobytes("png"))
                    check.assertIs(print_proof.page_png(proof["id"], 1, True), compact.body)
                check.assertIsNone(print_proof.page_png(proof["id"], 0))
                check.assertIsNone(print_proof.page_png(proof["id"], proof["page_count"] + 1))
                check.assertIsNone(print_proof.page_png("expired", 1))
                check.assertEqual(sum(map(len, proof["image_widths"].values())), 30)
                check.assertEqual(sum(map(len, proof["starts"])), 72)
                if proof["engine"] == "msword":
                    from mathbank.word_native import convert
                    reopened = convert(editable.body)
                    with (pymupdf.open(stream=reopened, filetype="pdf") as docx_print,
                          pymupdf.open(stream=paper_pdf.body, filetype="pdf") as downloaded):
                        check.assertEqual(len(docx_print), len(downloaded))
                        for word_page, pdf_page in zip(docx_print, downloaded):
                            check.assertEqual(word_page.get_pixmap().digest, pdf_page.get_pixmap().digest)
                print("预览与导出逐页一致", proof["engine"], proof["page_count"], "页，定位题号", sum(map(len,proof["starts"])))
                check_pdf(paper_pdf, package, check)
                # Word may be downloaded first. Reuse its PDF after checking
                # the resources, without opening the document a second time.
                from mathbank import office_pdf
                other = dict(brief, layout=payload["layout"])
                docx = main.export_paper_word(dict(other, as_single_docx=True), session)
                check.assertEqual(docx.status_code, 200)
                with (patch.object(office_pdf, "_print_document") as render,
                      patch.object(main, "preflight_paper_export", wraps=main.preflight_paper_export) as preflight):
                    small = main.preview_paper(other, session)
                    check.assertEqual(small.status_code, 200, small.body[:200])
                    preflight.assert_called_once()
                    render.assert_not_called()
                print("整卷与页面复用、配图更新和先导出 Word 再预览通过")
                response = main.export_paper_bundle(brief, session)
                check.assertEqual(response.status_code, 200, response.body[:300])
                with ZipFile(BytesIO(response.body)) as archive:
                    for name in ("试卷正文.pdf", "参考答案.pdf"):
                        with pymupdf.open(stream=archive.read(name), filetype="pdf") as pdf:
                            check.assertGreater(len(pdf), 0)
                    check.assertEqual(json.loads(archive.read("export-preflight.json"))["status"], "passed")
                print("排版工具诊断、试卷与答案打包通过")
                check_pair(main, database, session, brief, check, output)
                if output:
                    with output.open("xb") as stream:
                        stream.write(paper_pdf.body)
                    with output.with_suffix(".docx").open("xb") as stream:
                        stream.write(editable.body)
    finally:
        database.engine.dispose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    with TemporaryDirectory(prefix="biobank-pdf-test-") as temp:
        run(Path(temp), parser.parse_args().output)

