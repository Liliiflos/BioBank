# BioBank

[简体中文](README.md)

BioBank is a local Windows question bank for biology competitions. It imports validated paper JSON prepared by the accompanying external cleaner. Search by discipline, concept, assessment role, question type, difficulty, source, or year. Select questions into a basket to assemble an editable paper.

Launch `启动题库系统.bat` and choose the sample JSON under the cleaner's examples to try the import flow. BioBank records single choice, multiple choice, multiple true/false (MTF), fill-in, written-response and experimental questions. A complete experiment, including all its subparts, is one indivisible item. A single experiment can form a paper. Markdown, LaTeX formulas, tables and raster figures are supported.

The source-paper archive preserves the original numbering, score, sequence and shared material. Select a full material group or individual subquestions. The importer records visual material, estimated difficulty evidence and duplicate candidates. Browse the catalog by discipline, section and topic. The v5 catalog contains 856 topics in 132 sections and 12 disciplines. Compare papers by question count or points, drill down to individual items and export the comparison as CSV. Each topic has a single catalog path. Each question has one primary topic and up to three secondary topics. Download an editable Word copy or a Markdown archive with its figures. Pandoc provides native Word equations, and the paper builder supports local LaTeX and PDF export.

Choose or exclude individual sources and add all matching pages in one step. The paper builder can sample at random or apply subject, section and difficulty quotas simultaneously. A replacement preserves the current slot and score. Edit the bank record directly from the preview to update the paper. The rubric stores four scores and their supporting evidence. Biostatistics topics in sections 12.9 and 12.10 serve as secondary topics only.

See the [project report](docs/项目改造报告.md) and the [biology taxonomy report](docs/生物竞赛知识点处理报告.md). BioBank is based on [MathBank](https://github.com/JudgePeach/math-question-bank) and uses its [license](LICENSE).
