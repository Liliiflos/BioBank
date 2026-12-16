"""Evidence-anchored pre-administration difficulty rubric for BioBank."""

DIFFICULTY_VERSION = 1
DEFAULT_DIFFICULTY_TARGET = "全国中学生生物学联赛备赛者"

# 每一档描述获取完整分数所需完成的任务。
DIMENSIONS = {
    "concept": (
        "学科知识",
        (
            "所需规则和事实均由题目给出，或可直接观察取得。",
            "需调用一个备赛基础事实、概念或常规关系。",
            "需调用一个专门机制，或连接两个分别学过的基本概念。",
            "需调用册内较深的机制、精细约束或专门表征规则，或贯通多个学科层次的机制。",
        ),
    ),
    "reasoning": (
        "推理与论证",
        (
            "直接识别、复述或匹配。",
            "完成一次推断，或按已给规则进行一次常规应用。",
            "完成前后相依的推理链，或依据对照定位一项因果环节。",
            "比较竞争解释及其预测，检验证据边界，或自行确定可区分假设的关键对照。",
        ),
    ),
    "representation": (
        "数据与表征",
        (
            "文字和常规符号足以作答，插图可承担情境说明。",
            "读取一个关键数值、趋势、图例或结构关系。",
            "比较多个数据组、转换相关单位或表示方式，或按规则联读图和表。",
            "协调复杂表征或多项观测，处理尺度、变异、误差或相互冲突的资料。",
        ),
    ),
    "transfer": (
        "情境迁移",
        (
            "知识直接用于练习过的典型情境，或题目给出完整的对应关系。",
            "熟悉模型应用于表面情境有变化的同结构任务。",
            "在新情境中识别适用模型，并重建关键变量或条件的对应关系。",
            "在新的约束下调整模型、缩小适用范围，或为跨层次现象建立解释。",
        ),
    ),
}

LEVELS = (
    ("easy", "简单", 0, 2),
    ("medium", "中等", 3, 5),
    ("hard", "困难", 6, 8),
    ("expert", "极难", 9, 12),
)
LEVEL_IDS = tuple(key for key, _, _, _ in LEVELS)
UNRATED = "unrated"


def difficulty_level_expression():
    from .database import BioQuestionProfile

    return BioQuestionProfile.difficulty_estimate["level"].as_string()


def difficulty_rubric():
    """Expose the same scale to the platform and the external paper cleaner."""
    return {
        "version": DIFFICULTY_VERSION,
        "default_target": DEFAULT_DIFFICULTY_TARGET,
        "dimensions": {key: {"label": label, "anchors": list(anchors)}
                       for key, (label, anchors) in DIMENSIONS.items()},
        "levels": [{"id": key, "label": label, "min_score": lower, "max_score": upper}
                   for key, label, lower, upper in LEVELS],
        "minimum_level_for_dimension_3": "hard",
    }


def estimate_difficulty(raw):
    """Validate evidence and derive the total and estimated level."""
    if not isinstance(raw, dict) or not {"version", "target", "dimensions"} <= raw.keys():
        raise ValueError("难度预估包含 version、target 和 dimensions 三项。")
    if raw.keys() - {"version", "target", "dimensions", "score", "level"}:
        raise ValueError("难度预估字段使用量表定义。")
    if type(raw["version"]) is not int or raw["version"] != DIFFICULTY_VERSION:
        raise ValueError("难度预估使用版本 1。")
    target = raw["target"].strip() if isinstance(raw["target"], str) else ""
    if not 1 <= len(target) <= 100:
        raise ValueError("请填写 1–100 字的难度预估目标群体。")
    dimensions = raw["dimensions"]
    if not isinstance(dimensions, dict) or dimensions.keys() != DIMENSIONS.keys():
        raise ValueError("难度预估包含学科知识、推理与论证、数据与表征、情境迁移四项。")

    normalized = {}
    for key, (label, _) in DIMENSIONS.items():
        entry = dimensions[key]
        if not isinstance(entry, dict) or entry.keys() != {"level", "evidence"}:
            raise ValueError(f"{label}应包含 level 和 evidence。")
        value = entry["level"]
        if type(value) is not int or not 0 <= value <= 3:
            raise ValueError(f"{label}等级使用 0–3 的整数。")
        evidence = entry["evidence"].strip() if isinstance(entry["evidence"], str) else ""
        if not 4 <= len(evidence) <= 600 or len(set(evidence)) < 3 or evidence in {"待补充证据", "暂无数据", "需要复核", "根据题意"}:
            raise ValueError(f"请用 4–600 字描述本题的{label}判定依据。")
        normalized[key] = {"level": value, "evidence": evidence}

    if len({item["evidence"] for item in normalized.values()}) != len(DIMENSIONS):
        raise ValueError("请分别说明学科知识、推理、表征和迁移的判定依据。")
    ratings = [entry["level"] for entry in normalized.values()]
    score = sum(ratings)
    level = next(key for key, _, lower, upper in LEVELS if lower <= score <= upper)
    if max(ratings) == 3 and level in {"easy", "medium"}:
        level = "hard"
    if "score" in raw and (type(raw["score"]) is not int or raw["score"] != score):
        raise ValueError("难度预估总分以四项等级相加的结果为准。")
    if "level" in raw and raw["level"] != level:
        raise ValueError("难度档位以量表规则计算结果为准。")
    return {"version": DIFFICULTY_VERSION, "target": target, "dimensions": normalized,
            "score": score, "level": level}
