"""Rank train checkpoints using the selected parent's last observations.

Usage: python -m extras.lightrsi.rank RUN/curve.jsonl
The independent readout never changes the host's search or the native scores.
"""

from __future__ import annotations

import argparse
import json
import math
from fractions import Fraction
from pathlib import Path


def _parent(point, states):
    report = point.get("method_reported") or {}
    candidates = [
        report.get("dgm_parent"),
        report.get("hyper_parent"),
        report.get("meta_harness_parent"),
        (report.get("update_accumulation") or {}).get("parent"),
        (report.get("editor_execution") or {}).get("parent_round"),
        (report.get("ahe_rule") or {}).get("edited_from_round"),
        (report.get("improver_run") or {}).get("selected_parent_round"),
    ]
    refs = [n for n in candidates if n is not None]
    if not refs or any(
        type(n) is not int or n != refs[0] or n not in states for n in refs
    ):
        raise ValueError(f"round {point['round']} lacks an unambiguous measured parent")
    return refs[0]


def rank(curve):
    """Use a fixed graded H0 pool. Skip reused rows and rank only fresh updates."""
    if not curve or not curve[0].get("run_id"):
        raise ValueError("expected a training run starting at H0")
    states, history, eligible = {}, [], {}
    for i, point in enumerate(curve):
        if (
            type(point.get("round")) is not int
            or point["round"] != i
            or point.get("run_id") != curve[0]["run_id"]
            or point.get("side") != "train"
            or point.get("score_kind") != "training"
        ):
            raise ValueError("expected consecutive training rounds of one run")
        if (
            point.get("unmeasured")
            or point.get("reused_from") is not None
            or (i and point.get("shared_from"))
        ):
            if not i:
                raise ValueError("unmeasured H0")
            continue
        if not i and (point.get("shared_from") or {}).get("comparability") not in (
            None,
            "strict",
        ):
            raise ValueError("non-comparable H0")
        if point.get("measured_by_platform") is not True:
            raise ValueError("no platform measurement")
        scores = point["per_task"]
        fresh = set(
            (point.get("round_task_selection") or {}).get("fresh_scored_ids", scores)
        )
        fresh -= set(point.get("invalid") or {}) | set(point.get("cached_tasks") or ())
        if not fresh <= scores.keys():
            raise ValueError("advertised observation is missing")
        parent = _parent(point, states) if i else None
        state = states[parent].copy() if i else {}
        updates = fresh & state.keys() if i else fresh
        for task in updates:
            x = scores[task]
            if type(x) not in (int, float) or not math.isfinite(x) or not 0 <= x <= 1:
                raise ValueError("expected a finite normalized score")
            state[task] = Fraction(str(x)).limit_denominator(10**7)
        if not state:
            raise ValueError("empty graded H0 pool")
        states[i] = state
        estimate = sum(state.values()) / len(state)
        if i and updates:
            eligible[i] = estimate
        history.append(
            {
                "round": i,
                "parent": parent,
                "updated": len(updates),
                "inherited": len(state) - len(updates),
                "estimate": float(estimate),
            }
        )
    if not eligible:
        raise ValueError("no candidate with a fresh observation in the graded H0 pool")
    winner = max(eligible, key=lambda i: (eligible[i], -i))
    return {
        "run_id": curve[0]["run_id"],
        "selected_round": winner,
        "pool_size": len(states[0]),
        "estimate": float(eligible[winner]),
        "history": history,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("curve", type=Path)
    args = parser.parse_args()
    with args.curve.open(encoding="utf-8") as f:
        print(
            json.dumps(rank([json.loads(line) for line in f if line.strip()]), indent=2)
        )


if __name__ == "__main__":
    main()
