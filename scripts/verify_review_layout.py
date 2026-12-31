"""Check actual editions and template metadata in the exported personal documents."""
from io import BytesIO
from unittest import TestCase, main
from zipfile import ZipFile
from docx import Document
from openpyxl import load_workbook

from mathbank import wrong_papers
from scripts import verify_wrong_papers as fixtures


class ReviewLayout(TestCase):
    def setUp(self):
        side = fixtures.WrongPapers()
        self.addCleanup(side.doCleanups)
        side.setUp()
        self.batch = wrong_papers.build_batch(side.details, ["one","two"], numbering="original", keys=side.keys)

    def test_student_copy(self):
        settings = dict(paper_type="exam",title="核对试题",subtitle="专题一",
                        include_explanations=False,include_key=False,show_paper_code=True,show_secret=True,show_notice=False,
                        layout=dict(summary_text="共 {count} 题 · {score} 分",subject_text="动物学",
                                    notice_text="说明行",secret_text="随堂练习",title_bold=True))
        package = wrong_papers.export_zip(self.batch,settings=settings)
        with ZipFile(BytesIO(package)) as files:
            self.assertIsNone(files.testzip())
            self.assertEqual(len(files.namelist()),5)
            self.assertIn("涂卡录入模板.xlsx",files.namelist())
            for name in files.namelist():
                if not name.startswith("试卷/"):
                    continue
                doc = Document(BytesIO(files.read(name)))
                body = "\n".join(p.text for p in doc.paragraphs)
                person = next(p for p in self.batch["papers"] if p["paperCode"] in name)
                count = len(person["items"])
                for phrase in ("随堂练习","核对试题","动物学","专题一",person["paperCode"],f"共 {count} 题 · {count*2} 分"):
                    self.assertIn(phrase,body)
                self.assertNotIn("说明行",body)
                self.assertNotIn("参考答案",body)
                self.assertNotIn("解析核对",body)
                self.assertIn("试卷/",name)

    def test_independent_key_table_and_explanations(self):
        for include in [True,False]:
            settings = dict(include_explanations=include,include_key=not include)
            package = wrong_papers.export_zip(self.batch,student_ids=["one"],settings=settings)
            with ZipFile(BytesIO(package)) as files:
                documents = [n for n in files.namelist() if n.endswith(".docx")]
                self.assertEqual(len(documents),2)
                self.assertEqual("答案/题序与答案.xlsx" in files.namelist(),not include)
                for name in documents:
                    answer = name.startswith("答案/")
                    doc = Document(BytesIO(files.read(name)))
                    body = "\n".join(p.text for p in doc.paragraphs)
                    self.assertEqual("解析核对" in body,answer and include)
                    self.assertEqual("参考答案" in body,answer)
                    self.assertEqual("答案速查表" in body,answer)
                    self.assertNotIn("个人卷号",body)
                    self.assertIn("同名 009",name)
                    for p in self.batch["papers"]:
                        self.assertNotIn(p["paperCode"],name+body)
                    if answer:
                        cells = [cell.text for row in doc.tables[0].rows for cell in row.cells]
                        for value in ("11","13","17","TFFF","FTTT","A"):
                            self.assertIn(value,cells)
                        if include:
                            self.assertIn("TFFF",body)
                            self.assertIn("FTTT",body)
                            self.assertLess(body.index("答案速查表"),body.index("解析核对"))
                    else:
                        self.assertNotIn("TFFF",body)

    def test_reprint_legacy_batch(self):
        original = ["R123456789ABC-001","R123456789ABC-002"]
        for p, old in zip(self.batch["papers"],original):
            p["paperCode"] = old
        codes = sorted(wrong_papers.printable_code(p) for p in self.batch["papers"])
        for show in [False,True]:
            settings = {"show_paper_code":True} if show else {}
            package = wrong_papers.export_zip(self.batch,settings=settings)
            with ZipFile(BytesIO(package)) as files:
                names = [n for n in files.namelist() if n.endswith(".docx")]
                self.assertEqual(len(set(names)),4)
                for name in names:
                    doc = Document(BytesIO(files.read(name)))
                    body = "\n".join(p.text for p in doc.paragraphs)
                    with ZipFile(BytesIO(files.read(name))) as parts:
                        xml = b"".join(parts.read(f) for f in parts.namelist() if f.endswith(".xml"))
                    for old in original:
                        self.assertNotIn(old,body+name)
                        self.assertNotIn(old.encode(),xml)
                    if not show:
                        for code in codes:
                            self.assertNotIn(code.encode(),xml)
                    self.assertEqual("个人卷号" in body,show)
                    self.assertEqual(any(c in name and c in body for c in codes),show)
                    if not show:
                        self.assertFalse(any(c in name+body for c in codes))
                if show:
                    self.assertEqual([n.split("/")[1].split(" ")[0] for n in names[::2]],codes)
                for sheet in ("涂卡录入模板.xlsx","答案/题序与答案.xlsx"):
                    book = load_workbook(BytesIO(files.read(sheet)))
                    self.assertEqual(book.active.column_dimensions["A"].hidden, not show)
                    ids = [cell.value for cell in book.active["A"]][1:]
                    self.assertEqual(list(dict.fromkeys(ids)),codes)
                    book.close()
        self.assertEqual([p["paperCode"] for p in self.batch["papers"]],original)

    def test_snapshot_with_only_machine_key(self):
        self.batch["questions"]["1"].pop("answer_markdown")
        self.batch["questions"]["2"].update(answer_markdown="",key="")
        package = wrong_papers.export_zip(self.batch,student_ids=["one"],
                                         settings=dict(include_explanations=False))
        with ZipFile(BytesIO(package)) as files:
            name = next(n for n in files.namelist() if n.startswith("答案/") and n.endswith(".docx"))
            doc = Document(BytesIO(files.read(name)))
            cells = [cell.text for row in doc.tables[0].rows for cell in row.cells]
            self.assertIn("TFFF",cells)
            self.assertIn("FTTT",cells)

    def test_bad_options(self):
        for settings in [dict(title="X"*201),dict(paper_type="other"),dict(include_explanations="false"),
                         dict(show_secret=2),dict(show_paper_code=1),dict(layout=dict(math_font="invalid"))]:
            with self.assertRaises(ValueError):
                wrong_papers.export_zip(self.batch,settings=settings)
        with self.assertRaises(ValueError):
            wrong_papers.print_preview(self.batch,"outside",{})


if __name__=="__main__":
    main()
