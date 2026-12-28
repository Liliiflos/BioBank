"""Migrate matching archived competition papers using reviewed source fingerprints."""
from functools import lru_cache
import hashlib
import json
from pathlib import Path
import zlib

from .bio_difficulty import estimate_difficulty
from .bio_sources import source_and_year
from .question_types import display_answer
from .bio_taxonomy import normalize_bio_topics
from .database import BioQuestionOrigin, BioQuestionTopic, BioSourcePaper, Question


def canonical(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")


def review_key(data):
    # Source aliases and image encoding can change. Materials and question text must agree.
    return hashlib.sha256(canonical([data.get("materials", []), data["questions"]])).hexdigest()


@lru_cache(maxsize=1)
def reviewed():
    return json.loads(Path(__file__).with_name("bio_reviewed_v5.json").read_text("utf-8"))


def upgrade_package(data):
    version = data.get("taxonomy_version")
    if type(version) is not int or version not in (4, 5) or not isinstance(data.get("paper"), dict):
        return False
    paper_id = data["paper"].get("id")
    plan = reviewed().get(paper_id) if isinstance(paper_id, str) else None
    if not plan or review_key(data) != plan.get(f"v{version}_sha256"):
        return False
    for item in data["questions"]:
        labels = [{"id": code, "role": "secondary" if index else "primary"}
                  for index, code in enumerate(plan["assignments"][item["number"]])]
        normalize_bio_topics(labels)
        item["topics"] = labels
        rating = plan.get("ratings", {}).get(item["number"])
        if rating:
            item["difficulty_assessment"] = estimate_difficulty(rating)
            item["difficulty"] = item["difficulty_assessment"]["level"]
    data["taxonomy_version"] = 5
    data["paper"]["source"] = source_and_year(data["paper"]["source"], data["paper"]["year"])[0]
    return True


def upgrade_archives(db):
    """Update the original snapshot, preserving local changes to tasks, tags and ratings."""
    from .bio_paper import MARKDOWN_IMAGE, question_parts

    def text_key(value):
        return MARKDOWN_IMAGE.sub("![图]", value or "").strip()

    updated = 0
    for paper in db.query(BioSourcePaper).filter(BioSourcePaper.id.in_(reviewed().keys())):
        if paper.digest == reviewed()[paper.id].get("current_digest"):
            continue
        data = json.loads(zlib.decompress(paper.package))
        previous = [item["topics"] for item in data["questions"]]
        if not upgrade_package(data):
            continue
        materials = {m["id"]: m["markdown"] for m in data.get("materials", [])}
        origins = db.query(BioQuestionOrigin, Question).join(Question, Question.id == BioQuestionOrigin.question_id
            ).filter(BioQuestionOrigin.paper_id == paper.id).order_by(BioQuestionOrigin.position)
        for origin, question in origins:
            pos = origin.position - 1
            item = data["questions"][pos]
            if item["number"] != origin.number:
                raise ValueError(f"请核对原卷 {paper.id} 题序 {pos + 1}。")
            stem, answer = question_parts(item, material=materials.get(item.get("material_id"), ""))
            # Older imports store a labelled key on the first line.
            saved_answer = display_answer(dict(question_type=question.question_type, content=question.content,
                                               answer_markdown=question.answer_markdown))
            if (question.question_type != item["question_type"] or text_key(question.content) != text_key(stem)
                    or text_key(saved_answer) != text_key(answer)):
                continue
            changed = False
            prior = {(tag["id"], tag["role"]) for tag in previous[pos]}
            current = {(tag.topic_id, tag.role) for tag in question.bio_topics}
            if current == prior and previous[pos] != item["topics"]:
                question.bio_topics[:] = [BioQuestionTopic(**row) for row in normalize_bio_topics(item["topics"])]
                changed = True
            if question.bio_profile and question.bio_profile.difficulty_estimate is None and item.get("difficulty_assessment"):
                rating = estimate_difficulty(item["difficulty_assessment"])
                question.bio_profile.difficulty_estimate = rating
                question.difficulty = rating["level"]
                changed = True
            updated += int(changed)
        blob = canonical(data)
        paper.package = zlib.compress(blob)
        paper.digest = hashlib.sha256(blob).hexdigest()
        paper.source = data["paper"]["source"]
    return updated
