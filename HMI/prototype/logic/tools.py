"""Read-only model checking over the expression trees in one teaching snapshot."""
from itertools import product
import re


def tool(name, description, properties, required):
    return {"name": name, "description": description, "inputSchema": {
        "type": "object", "properties": properties, "required": required, "additionalProperties": False}}


TOOLS = [
    tool("logic_check", "Enumerate every boolean assignment and return the first counterexample, if present.", {}, []),
    tool("logic_assignment", "Check all active premises and the conclusion for a cited truth-table row.",
         {"evidence_id": {"type": "string"}}, ["evidence_id"])
]


def evaluate(expr, values, depth=0):
    if depth > 8:
        raise ValueError("Expression nesting exceeds the case limit")
    if isinstance(expr, str) and expr in values:
        return values[expr]
    if isinstance(expr, list) and len(expr) == 2 and expr[0] == "not":
        return not evaluate(expr[1], values, depth + 1)
    if isinstance(expr, list) and len(expr) == 3 and expr[0] == "implies":
        left = evaluate(expr[1], values, depth + 1)
        right = evaluate(expr[2], values, depth + 1)
        return not left or right
    raise ValueError("Unknown atom or connective")


def derive(context):
    atoms = context["atoms"]
    if not isinstance(atoms, list) or not 1 <= len(atoms) <= 4 or any(
        not isinstance(a, str) or not re.fullmatch(r"[A-Z]", a) for a in atoms
    ) or len(set(atoms)) != len(atoms):
        raise ValueError("Expected 1–4 distinct boolean atoms")
    if not isinstance(context["exercise"], str) or not re.fullmatch(r"[a-z]{1,24}", context["exercise"]):
        raise ValueError("Invalid argument ID")
    raw = context["premises"]
    if not isinstance(raw, list) or len(raw) > 8:
        raise ValueError("Too many premises")
    keys = set()
    for h in raw:
        if (not isinstance(h, dict) or not isinstance(h.get("id"), str) or
            not re.fullmatch(r"H[1-8]", h["id"]) or h["id"] in keys or type(h.get("active")) is not bool):
            raise ValueError("Invalid or duplicate premise")
        keys.add(h["id"])
    rows = {}
    for assignment in product((False, True), repeat=len(atoms)):
        values = dict(zip(atoms, assignment))
        premises = {}
        for h in raw:
            value = evaluate(h["expr"], values)
            if h["active"]:
                premises[h["id"]] = value
        admitted = all(premises.values())
        conclusion = evaluate(context["conclusion"], values)
        bits = "".join("1" if b else "0" for b in assignment)
        key = f"LOG:{context['exercise']}:ROW:{bits}"
        rows[key] = {"id": key, "values": values, "activePremises": premises,
                     "allPremisesTrue": admitted, "conclusionTrue": conclusion,
                     "counterexample": admitted and not conclusion}
    return rows


def validate(context):
    try:
        if context.get("schema") != "logic-review/v1" or type(context.get("revision")) is not int or context["revision"] < 0:
            raise ValueError("Invalid logic review snapshot")
        rows = derive(context)
        if context["selection"] not in rows:
            raise ValueError("Selected assignment is absent")
        evidence = context["evidence"]
        if not isinstance(evidence, list) or len(evidence) != len(rows):
            raise ValueError("Incomplete truth table")
        seen = set()
        for item in evidence:
            key = item["id"]
            actual = rows.get(key)
            if key in seen or actual is None:
                raise ValueError("Unknown or duplicate assignment")
            seen.add(key)
            if (not isinstance(item["values"], dict) or set(item["values"]) != set(actual["values"])
                    or any(item["values"][a] is not b for a, b in actual["values"].items())) or any(
                item.get(k) is not actual[k] for k in ("allPremisesTrue", "conclusionTrue", "counterexample")
            ):
                raise ValueError("Displayed truth values disagree with the argument")
        expected = summarize(rows)
        counts = {"total": expected["assignments"], "admitted": expected["admitted"],
                  "counterexamples": expected["counterexamples"]}
        result = context["result"]
        if result.get("verdict") != expected["verdict"] or any(
            type(result.get(k)) is not int or result[k] != count for k, count in counts.items()
        ):
            raise ValueError("Displayed verdict disagrees with the argument")
        return None
    except (KeyError, TypeError, AttributeError) as exc:
        raise ValueError("Incomplete logic review snapshot") from exc


def summarize(rows):
    admitted = [r for r in rows.values() if r["allPremisesTrue"]]
    witnesses = [r for r in admitted if r["counterexample"]]
    return {"verdict": "invalid" if witnesses else "valid" if admitted else "inconsistent",
            "assignments": len(rows), "admitted": len(admitted), "counterexamples": len(witnesses),
            "firstCounterexample": witnesses[0] if witnesses else None}


def call(context, name, args):
    rows = derive(context)
    if name == "logic_assignment" and set(args) == {"evidence_id"}:
        item = rows.get(args["evidence_id"])
        if item is None:
            raise ValueError("Unknown evidence ID in this argument")
        return item
    if name == "logic_check" and not args:
        return summarize(rows)
    raise ValueError("Unknown logic tool or arguments")
