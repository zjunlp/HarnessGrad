"""Read-only tools for one revision of the browser's discrete tabletop simulator."""
import re

CELL = re.compile(r"^[A-F][1-9]$")
KINDS = {"move", "pick", "place"}
PHASES = {"待规划", "待确认", "已确认", "暂停", "计划已失效", "已送达", "托盘已占用", "无可行路线"}
TOOLS = [
    {
        "name": "embodied_scene",
        "description": "Read the observed simulated scene, or inspect sample box A or B and its evidence ID.",
        "inputSchema": {"type": "object", "properties": {"object_id": {"type": "string", "enum": ["A", "B"]}},
                        "additionalProperties": False},
    },
    {
        "name": "embodied_plan",
        "description": "Check the plan against scene version and active obstacles. Optionally inspect a one-based planned action and its execution receipt.",
        "inputSchema": {"type": "object", "properties": {"step": {"type": "integer", "minimum": 1}},
                        "additionalProperties": False},
    },
]


def cell(value):
    return isinstance(value, str) and bool(CELL.fullmatch(value))


def integer(value, lower=0):
    return type(value) is int and value >= lower


def adjacent(a, b):
    return abs(ord(a[0]) - ord(b[0])) + abs(int(a[1:]) - int(b[1:])) == 1


def validate(context):
    if not isinstance(context, dict) or context.get("schema") != "embodied-review/v1":
        raise ValueError("Expected an embodied-review/v1 snapshot")
    try:
        _validate(context)
    except (KeyError, TypeError, IndexError, AttributeError) as exc:
        raise ValueError("Incomplete tabletop snapshot") from exc


def _validate(c):
    scene = c["scene"]
    if not integer(c["revision"]) or not integer(c["episode"], 1) or not integer(scene["sceneVersion"], 1):
        raise ValueError("Invalid simulation revision")
    prefix = f"EMB:E{c['episode']}:"
    if (scene["id"] != prefix + "SCENE" or not cell(scene["cart"]) or scene["tray"] != "D9" or
            not cell(scene["blocker"]) or scene["fixed"] != ["C5", "E5"] or
            scene["blocker"] in [scene["cart"], scene["tray"], *scene["fixed"]] or
            scene["carrying"] not in (None, "A", "B") or c["phase"] not in PHASES):
        raise ValueError("Invalid observed scene")
    if len(c["boxes"]) != 2 or {box["box"] for box in c["boxes"]} != {"A", "B"} or c["target"] not in ("A", "B"):
        raise ValueError("Expected two known sample boxes and a selected target")
    for box in c["boxes"]:
        if box["id"] != prefix + "BOX-" + box["box"] or not cell(box["cell"]) or box["cell"] == scene["blocker"]:
            raise ValueError("Invalid box evidence")
    if not isinstance(c["evidence"], list) or len(c["evidence"]) > 44:
        raise ValueError("Invalid evidence list")
    ids = [item["id"] for item in c["evidence"]]
    if len(set(ids)) != len(ids) or c["selection"] not in ids or not all(isinstance(i, str) and i.startswith(prefix) for i in ids):
        raise ValueError("Invalid evidence IDs")
    total = c["totalExecuted"]
    if not integer(total) or len(c["receipts"]) != min(40, total):
        raise ValueError("Receipt history mismatch")
    for index, receipt in enumerate(c["receipts"], start=total-len(c["receipts"])+1):
        if (receipt["step"] != index or receipt["id"] != prefix + "STEP-" + str(index) or
                receipt["kind"] not in KINDS or not cell(receipt["from"]) or not cell(receipt["to"])):
            raise ValueError("Invalid recorded simulation action")
    p = c["plan"]
    if p is None:
        return
    if (not isinstance(p["id"], str) or not re.fullmatch(re.escape(prefix) + r"PLAN-[1-9][0-9]*", p["id"]) or
            p["id"] not in ids or not integer(p["sceneVersion"], 1) or p["sceneVersion"] > scene["sceneVersion"] or
            p["target"] not in ("A", "B") or not cell(p["start"]) or not cell(p["blocker"]) or p["blocker"] in [p["start"], scene["tray"], *scene["fixed"]] or
            not integer(p["cursor"]) or not 1 <= len(p["actions"]) <= 110 or p["cursor"] > len(p["actions"])):
        raise ValueError("Invalid plan metadata")
    previous = p["start"]
    carrying = p["startCarrying"]
    if carrying not in (None, p["target"]):
        raise ValueError("Invalid initial load")
    for i, action in enumerate(p["actions"]):
        k, a, b = action["kind"], action["from"], action["to"]
        if k not in KINDS or a != previous or not cell(b) or (k == "move" and not adjacent(a, b)):
            raise ValueError("Invalid plan geometry")
        if k == "move" and b in [p["blocker"], *scene["fixed"]]:
            raise ValueError("Planned path crosses an obstacle present during planning")
        if k in ("pick", "place") and a != b:
            raise ValueError("Gripper operation must occur in place")
        if k == "pick":
            if carrying is not None:
                raise ValueError("Duplicate pick")
            carrying = p["target"]
        elif k == "place":
            if carrying != p["target"] or b != scene["tray"] or i != len(p["actions"])-1:
                raise ValueError("Invalid planned placement")
            carrying = None
        previous = b
    if p["actions"][-1]["kind"] != "place":
        raise ValueError("Plan lacks terminal placement")


def call(context, name, args):
    validate(context)
    if not isinstance(args, dict):
        raise ValueError("Expected a JSON object for arguments")
    if name == "embodied_scene":
        if set(args) - {"object_id"}:
            raise ValueError("Unknown scene argument")
        if "object_id" in args:
            for box in context["boxes"]:
                if box["box"] == args["object_id"]:
                    return {"observation": box, "sceneVersion": context["scene"]["sceneVersion"],
                            "revision": context["revision"], "source": "tabletop-simulator"}
            raise ValueError("Unknown box ID")
        return {"scene": context["scene"], "boxes": context["boxes"], "target": context["target"],
                "phase": context["phase"], "runMode": context.get("runMode", "手动"), "executedActions": context["totalExecuted"], "source": "tabletop-simulator"}
    if name != "embodied_plan" or set(args) - {"step"}:
        raise ValueError("Unknown tool or plan argument")
    p = context["plan"]
    if p is None:
        raise ValueError("No plan available in this snapshot")
    scene = context["scene"]
    fresh = scene["sceneVersion"] == p["sceneVersion"] and p["target"] == context["target"]
    result = {"planId": p["id"], "sceneId": scene["id"], "plannedSceneVersion": p["sceneVersion"],
              "observedSceneVersion": scene["sceneVersion"], "current": fresh, "phase": context["phase"],
              "target": p["target"], "plannedActions": len(p["actions"]), "executedPlanActions": p["cursor"],
              "remainingActions": len(p["actions"]) - p["cursor"],
              "canStep": fresh and context["phase"] in ("已确认", "暂停") and p["cursor"] < len(p["actions"]),
              "currentObstacleCrossings": [i + 1 for i, a in enumerate(p["actions"])
                                           if i >= p["cursor"] and a["kind"] == "move" and a["to"] == scene["blocker"]]}
    if "step" in args:
        i = args["step"]
        if not integer(i, 1) or i > len(p["actions"]):
            raise ValueError("Planned step outside the action sequence")
        result["plannedAction"] = p["actions"][i - 1]
        result["executed"] = i <= p["cursor"]
        if result["executed"]:
            plan_receipts = [r for r in context["receipts"] if r["planId"] == p["id"]]
            offset = i - 1 - (p["cursor"] - len(plan_receipts))
            result["receipt"] = plan_receipts[offset] if offset >= 0 else None
    return result
