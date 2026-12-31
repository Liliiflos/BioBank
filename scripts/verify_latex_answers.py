r"""Run .\python\python.exe -B -m scripts.verify_latex_answers in the BioBank folder."""

from io import BytesIO
from pathlib import Path
import re
import shutil
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from zipfile import ZipFile

from PIL import Image


def row(qid, form, answer, **fields):
    question = dict(id=qid, question_type=form, content=f"试题正文 {qid}", answer_markdown=answer)
    return {"question": {**question, **fields}, "score": 2}


def run(work):
    with patch("mathbank.data_location.active_path", return_value=work):
        from mathbank import paths
    paths.LOCAL_CONTENT_SOURCES_PATH = work / "content_sources.local.json"
    paths.SYSTEM_GENERATED_DIR = work / "system"
    paths.DATA_BACKUP_DIR = work / "backup"
    paths.SCHEMA_SNAPSHOT_DIR = work / "snapshots"
    paths.EXPORT_PREFLIGHTS_DIR = work / "reports"
    paths.UPLOADS_DIR.mkdir(exist_ok=True)
    from mathbank.export_preflight import preflight_paper_export
    from mathbank.paper_helper import build_latex_document, compile_tex_to_pdf, create_full_bundle_zip_package
    check = TestCase()
    check.assertEqual(paths.DATA_ROOT, work)
    for name in ["key.png", "analysis.png"]:
        Image.new("RGB", (30, 25), "blue").save(paths.UPLOADS_DIR / name)
    rows = [
        row(7, "single_choice", "B\n\n解析：对照记录 25% 与 R&D。"),
        row(8, "mtf", "A T, B T, C F, D F\n\n逐项解析 ![](/static/uploads/analysis.png)"),
        row(9, "detailed_answer", "保留长答 $C_2$，50% 的样本。\n\n![](/static/uploads/key.png)\n\n解析：显微观察。"),
        row(10, "fill_in_blank", ""),
    ]

    def render(items, key=False, explain=False, kind="exam"):
        return build_latex_document("练习卷", "", kind, items, section_order=["mtf", "single_choice"],
                                    answers_only=key, include_explanations=explain, show_secret=False)

    paper = render(rows)
    brief = render(rows, True)
    full = render(rows, True, True)
    check.assertEqual(re.findall(r"% MathBank-Question-ID: (\d+)", paper), ["8", "7", "10", "9"])
    check.assertEqual(re.findall(r"% MathBank-Question-ID: (\d+)", full), ["8", "7", "10", "9"])
    for text in (paper, brief, full):
        check.assertEqual(text.count(r"\end{document}"), 1)
        check.assertEqual(sorted(re.findall(r"\\begin\{(.*?)\}", text)),
                          sorted(re.findall(r"\\end\{(.*?)\}", text)))
    for data in ("答案速查表", "TTFF", "保留长答", "key.png", "analysis.png", "逐项解析", "显微观察"):
        check.assertNotIn(data, paper)
    for key in (brief, full):
        check.assertIn(r"\textbf{题号} & 1 & 2 & 3 & 4", key)
        check.assertIn(r"\textbf{答案} & TTFF & B & 待补充 & 见下文", key)
        check.assertNotIn("试题正文", key)
        check.assertNotIn("A T, B T", key)
        check.assertLess(key.index("答案速查表"), key.index("保留长答"))
        check.assertIn(r"保留长答 $C_2$，50\% 的样本。", key)
        check.assertIn("key.png", key)
    for token in ("逐项解析", "analysis.png", "对照记录", "显微观察"):
        check.assertNotIn(token, brief)
        check.assertIn(token, full)
    check.assertIn(r"25\% 与 R\&D", full)
    check.assertEqual(full.count("TTFF"), 2)
    check.assertEqual(re.findall(r"\\textbf\{(\d+)\. 答案\}", full), ["1", "2", "3", "4"])
    check.assertEqual(re.findall(r"\\textbf\{(\d+)\. 答案\}", brief), ["4"])

    for key, images in [(brief, ["key.png"]), (full, ["key.png", "analysis.png"])]:
        report, paths_used = preflight_paper_export(rows, {"paper": paper, "answers": key},
                                                  target="tex", uploads_dir=paths.UPLOADS_DIR, persist=False)
        check.assertEqual(report["status"], "passed")
        check.assertCountEqual([Path(f).name for f in paths_used], images)
        pdfs = [b"paper", b"key"]
        if shutil.which("xelatex"):
            for i, tex in enumerate([paper, key]):
                pdfs[i], log = compile_tex_to_pdf(tex, paths_used)
                check.assertTrue(pdfs[i] and pdfs[i].startswith(b"%PDF-"), log[-1500:])
        archive = create_full_bundle_zip_package("练习卷", paper, key, paths_used,
                                                 main_pdf_bytes=pdfs[0], ans_pdf_bytes=pdfs[1])
        with ZipFile(BytesIO(archive)) as package:
            check.assertIn("试题正文", package.read("试卷正文.tex").decode())
            check.assertIn("答案速查表", package.read("参考答案.tex").decode())
            check.assertEqual(package.read("试卷正文.pdf"), pdfs[0])
            check.assertEqual(package.read("参考答案.pdf"), pdfs[1])
            check.assertCountEqual([f for f in package.namelist() if f.startswith("images/")],
                                   ["images/" + name for name in images])

    fixed = [row(11, "multi_choice", "AB"), row(12, "fill_in_blank", "50%"), row(13, "detailed_answer", "A&B")]
    for key in (False, True):
        fixed_tex = render(fixed, key, True, "exam_19")
        check.assertEqual(re.findall(r"% MathBank-Question-Number: (\d+)", fixed_tex), ["9", "12", "15"])
        if key:
            check.assertIn(r"\textbf{答案} & AB & 50\% & A\&B", fixed_tex)

    group = dict(id="group-a", material="共用材料")
    shared = [row(31, "single_choice", "C", bio_group=dict(group, position=2)),
              row(32, "multi_choice", "AB", bio_group=dict(group, position=1))]
    check.assertEqual(re.findall(r"% MathBank-Question-ID: (\d+)", render(shared)), ["32", "31"])
    check.assertIn(r"\textbf{答案} & AB & C", render(shared, True))

    official = [
        row(41, "mtf", "正式标准答案为 A F、B T、C N、D F。N 项任意作答均算正确。"),
        row(42, "mtf", "原标准答案：A T，B F，C T，D N。N：表示该选项的任何作答都算正确。"),
        row(43, "single_choice", "标准答案接受任一选项，B 或 D。"),
        row(44, "single_choice", "配套答案将此题列为删除题，计 0 分。"),
    ]
    note = "N 表示该项任意作答均得分。"
    check.assertNotIn(note, brief)
    for explain in (False, True):
        reference = render(official, True, explain)
        check.assertIn(r"\textbf{答案} & FTNF & TFTN & B 或 D & 删除题（0分）", reference)
        check.assertEqual(reference.count(note), 1)
        check.assertLess(reference.index("FTNF"), reference.index(note))
        check.assertEqual(reference.count("FTNF"), 2 if explain else 1)
        if explain:
            check.assertLess(reference.index(note), reference.index("答案与解析"))

    large = render([row(i, "mtf", "FTFT") for i in range(1, 122)], True)
    check.assertEqual(large.count(r"\begin{tabularx}"), 13)
    check.assertEqual(large.count("FTFT"), 121)
    check.assertNotIn("详细答案", large)
    check.assertNotIn("答案与解析", large)
    print("LaTeX answer documents and ZIP tests passed. XeLaTeX:", shutil.which("xelatex") or "skipped")


if __name__ == "__main__":
    with TemporaryDirectory(prefix="biobank-keys-") as temp:
        run(Path(temp))
