"""Check actual editions and template metadata in the exported personal documents."""
from io import BytesIO
from unittest import TestCase, main
from zipfile import ZipFile
from docx import Document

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
                        include_explanations=False,show_secret=True,show_notice=False,
                        layout=dict(summary_text="共 {count} 题 · {score} 分",subject_text="动物学",
                                    notice_text="说明行",secret_text="随堂练习",title_bold=True))
        package = wrong_papers.export_zip(self.batch,settings=settings)
        with ZipFile(BytesIO(package)) as files:
            self.assertIsNone(files.testzip())
            self.assertEqual(len(files.namelist()),3)
            self.assertIn("涂卡录入模板.xlsx",files.namelist())
            for name in files.namelist():
                if not name.endswith(".docx"):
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
                self.assertEqual(len(documents),2 if include else 1)
                self.assertEqual("答案/题序与答案.xlsx" in files.namelist(),not include)
                for name in documents:
                    doc = Document(BytesIO(files.read(name)))
                    body = "\n".join(p.text for p in doc.paragraphs)
                    self.assertEqual("解析核对" in body,name.startswith("答案/"))
                    self.assertIn(self.batch["papers"][0]["paperCode"],body)
                    self.assertNotIn(self.batch["papers"][1]["paperCode"],body)

    def test_bad_options(self):
        for settings in [dict(title="X"*201),dict(paper_type="other"),dict(include_explanations="false"),
                         dict(show_secret=2),dict(layout=dict(math_font="invalid"))]:
            with self.assertRaises(ValueError):
                wrong_papers.export_zip(self.batch,settings=settings)
        with self.assertRaises(ValueError):
            wrong_papers.print_preview(self.batch,"outside",{})


if __name__=="__main__":
    main()
