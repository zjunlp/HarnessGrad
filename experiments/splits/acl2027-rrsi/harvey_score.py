"""Compute pooled Harvey LAB criterion credit for complete curve points."""

import argparse
import json
import math
from pathlib import Path


def pooled(point, split, roster):
    weights = roster["criteria"]
    values = point["per_task"]
    if set(values) != set(roster["split"][split]) or not values:
        raise ValueError("expected exactly one complete split")
    if point.get("sampling", {}).get("dataset") != "harvey_lab" or point.get("n_scored") != len(values):
        raise ValueError("expected a fully measured Harvey LAB point")
    if any(type(v) not in (int, float) or not 0 <= v <= 1 for v in values.values()):
        raise ValueError("invalid task credit")
    return math.fsum(v * weights[k] for k, v in values.items()) / sum(weights[k] for k in values)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("curve", type=Path)
    parser.add_argument("split", choices=("train", "eval"))
    args = parser.parse_args()
    roster = json.loads(
        (Path(__file__).resolve().parents[3] / "data/datasets/harvey_lab/roster.json").read_text()
    )
    for line in args.curve.read_text().splitlines():
        point = json.loads(line)
        print(
            json.dumps(
                {"round": point["round"], "criteria_pass_rate": pooled(point, args.split, roster)}
            )
        )
