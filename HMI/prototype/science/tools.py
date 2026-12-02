"""Read-only photometry review tools. All numerical results come from the shipped CSV."""
import csv
import io
import math
from pathlib import Path
from statistics import fmean

ROOT = Path(__file__).resolve().parent
with (ROOT / "frames.csv").open(encoding="utf-8", newline="") as handle:
    FRAMES = {
        row["frame"]: {"minute": int(row["minute"]), "target_e": int(row["target_e"]),
                       "reference_e": int(row["reference_e"]), "quality": row["quality"]}
        for row in csv.DictReader(handle)
    }

EXTRAS = ("STEP-READ", "STEP-RATIO", "ART-CURVE", "ART-SUMMARY", "CHECK-FLAGS", "CHECK-COVER")
ALL_IDS = {*("FRAME-" + frame for frame in FRAMES), *EXTRAS}
CSV_COLUMNS = ("used_in", "used_out", "mean_relative_flux_in", "mean_relative_flux_out", "depth_percent")


def reduce_frames(excluded):
    inside, outside, flags = [], [], []
    for frame, row in FRAMES.items():
        if frame in excluded:
            continue
        ratio = row["target_e"] / row["reference_e"]
        group = inside if abs(row["minute"]) <= 25 else outside
        group.append(ratio)
        if row["quality"] != "OK":
            flags.append(frame)
    mean_in = fmean(inside) if inside else None
    mean_out = fmean(outside) if outside else None
    depth = 100 * (1 - mean_in / mean_out) if inside and mean_out else None
    return dict(zip(CSV_COLUMNS, (len(inside), len(outside), mean_in, mean_out, depth))), flags


def validate(context):
    if not isinstance(context, dict) or context.get("schema") != "science-review/v1" or context.get("runId") != "LC-DEMO-01":
        raise ValueError("未知测光运行")
    excluded = context.get("excluded")
    if (not isinstance(excluded, list) or any(type(i) is not str or i not in FRAMES for i in excluded)
            or len(set(excluded)) != len(excluded)):
        raise ValueError("无效的排除清单")
    if (type(context.get("revision")) is not int or context["revision"] < 0
            or not isinstance(context.get("selection"), str) or context["selection"] not in ALL_IDS):
        raise ValueError("无效的修订号或证据选择")
    if "selectedRange" in context:
        group = context["selectedRange"]
        frames = list(FRAMES)
        if (not isinstance(group, list) or len(group) < 2 or len(group) > len(frames)
                or any(not isinstance(frame, str) or frame not in FRAMES for frame in group)
                or group != frames[frames.index(group[0]):frames.index(group[-1]) + 1]
                or context["selection"] not in {"FRAME-" + frame for frame in group}):
            raise ValueError("无效的连续曝光选区")
    items = context.get("evidence")
    if not isinstance(items, list) or len(items) != len(ALL_IDS):
        raise ValueError("缺少工作流证据")
    records = {}
    for item in items:
        if (not isinstance(item, dict) or not isinstance(item.get("id"), str) or item["id"] not in ALL_IDS
                or item["id"] in records or not isinstance(item.get("label"), str)):
            raise ValueError("证据标识无效")
        records[item["id"]] = item
    for frame, row in FRAMES.items():
        entry = records["FRAME-" + frame]
        if any(entry.get(key) != value for key, value in row.items()) or entry.get("adopted") is not (frame not in excluded):
            raise ValueError("原始曝光或采用标记与源表不一致")
    result, flags = reduce_frames(excluded)
    if records["CHECK-FLAGS"].get("remaining") != flags or records["CHECK-FLAGS"].get("passing") is not (not flags):
        raise ValueError("质量检查和曝光表不一致")
    cover = records["CHECK-COVER"]
    if (cover.get("passing") is not (result["depth_percent"] is not None)
            or cover.get("usedIn") != result["used_in"] or cover.get("usedOut") != result["used_out"]):
        raise ValueError("覆盖检查和曝光表不一致")
    curve = records["ART-CURVE"]
    if curve.get("points") != len(FRAMES) or curve.get("excluded") != sorted(excluded):
        raise ValueError("曲线元数据和曝光表不一致")
    if (records["STEP-READ"].get("file") != "frames.csv"
            or records["STEP-READ"].get("rows") != len(FRAMES)
            or records["STEP-RATIO"].get("expression") != "target_e / reference_e"):
        raise ValueError("处理步骤和归算脚本不一致")
    saved = records["ART-SUMMARY"].get("csv")
    if not isinstance(saved, str):
        raise ValueError("缺少汇总 CSV")
    reader = csv.DictReader(io.StringIO(saved))
    table = list(reader)
    if tuple(reader.fieldnames or ()) != CSV_COLUMNS or len(table) != 1:
        raise ValueError("汇总 CSV 结构错误")
    try:
        for key, actual in result.items():
            cell = table[0][key]
            if actual is None:
                if cell != "":
                    raise ValueError
            elif not math.isclose(float(cell), actual, rel_tol=0, abs_tol=0.00000051):
                raise ValueError
    except (TypeError, ValueError):
        raise ValueError("汇总 CSV 数值未通过复算") from None


def spec(name, description, properties, required=()):
    return {"name": name, "description": description,
            "inputSchema": {"type": "object", "properties": properties, "required": list(required),
                            "additionalProperties": False}}


TOOLS = [
    spec("science_evidence", "Inspect a selected exposure, file or workflow receipt by its stable evidence ID.",
         {"evidence_id": {"type": "string", "enum": sorted(ALL_IDS)}}, ["evidence_id"]),
    spec("science_recompute", "Recompute the transit depth percentage and QC from source counts for this frozen review.", {}),
]


def call(context, name, args):
    validate(context)
    if not isinstance(args, dict):
        raise ValueError("工具参数应为对象")
    excluded = context["excluded"]
    if name == "science_recompute" and not args:
        result, flags = reduce_frames(excluded)
        output = {"runId": context["runId"], "revision": context["revision"], "summary": result,
                "remainingFlags": flags, "excluded": excluded,
                "sources": ["ART-SUMMARY", "CHECK-FLAGS"] + ["FRAME-" + f for f in flags + excluded]}
        group = context.get("selectedRange")
        if group:
            restore = all(frame in excluded for frame in group)
            proposed = set(excluded).difference(group) if restore else set(excluded).union(group)
            preview, _ = reduce_frames(proposed)
            output["rangePreview"] = {"operation": "restore" if restore else "exclude",
                                      "sources": ["FRAME-" + frame for frame in group], "summaryIfApplied": preview}
        return output
    if name == "science_evidence" and set(args) == {"evidence_id"}:
        identifier = args["evidence_id"]
        if not isinstance(identifier, str) or identifier not in ALL_IDS:
            raise ValueError("未知证据编号")
        record = next(e for e in context["evidence"] if e["id"] == identifier)
        if identifier.startswith("FRAME-"):
            frame = FRAMES[identifier.removeprefix("FRAME-")]
            record = {**record, "relativeFlux": frame["target_e"] / frame["reference_e"],
                      "window": "in" if abs(frame["minute"]) <= 25 else "out"}
        return {"revision": context["revision"], "evidence": record}
    raise ValueError("未知工具或参数不符")
