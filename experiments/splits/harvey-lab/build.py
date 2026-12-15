"""Freeze the published RRSI workspace selection for the Harvey LAB study pool."""

import argparse
import json
from pathlib import Path

from data.datasets import harvey_lab
from data.scaffolds import custom_split

REVISION = "be50316e1db05914068a973f322770ef08ed7ba1"
DIGESTS = {
    "train": "89e60abd9e38c1e33c2ddb74e0db1c7b83ed5674aabbd273d4f7f246bc2d422a",
    "eval": "363d8611f02c0874a3568daa081f7692349d71ca3d1d4e22c9ad350b496bdeb5",
}


def partition(source):
    if (
        source["mode"] != "workspace_train_v1"
        or source["meta"]["harvey_lab_commit"] != harvey_lab.REVISION
    ):
        raise ValueError("unexpected workspace selection or Harvey LAB revision")
    sides = {"train": sorted(source["tasks"]["evolve"]), "eval": sorted(source["tasks"]["heldout"])}
    for side, ids in sides.items():
        if custom_split.digest(ids) != DIGESTS[side]:
            raise ValueError(f"unexpected Harvey LAB {side} IDs")
    return sides


def manifest(source):
    sides = partition(source)
    tasks, _ = harvey_lab.load()
    result = {
        "schema": custom_split.SCHEMA,
        "dataset": "harvey_lab",
        "task_ids_sha256": custom_split.digest(custom_split.task_ids(tasks)),
        "task_content_sha256": custom_split.task_content_sha(tasks),
        "official_eval_sha256": custom_split.digest(custom_split.task_ids(tasks)),
        "split_groups_sha256": None,
        "source": "all",
        "recipe": {
            "algorithm": source["mode"],
            "source": f"google-research/rrsi@{REVISION}/domains/workspace/split_workspace.py",
            "harvey_lab_commit": harvey_lab.REVISION,
        },
        "split": sides,
        "excluded": [],
        "claim": custom_split.CLAIM,
    }
    custom_split.validate("harvey_lab", tasks, result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path, help="exported split_workspace.json")
    parser.add_argument("--output-dir", type=Path, default=Path(__file__).resolve().parent)
    parser.add_argument("--check", action="store_true", help="compare without rewriting")
    args = parser.parse_args()
    result = manifest(json.loads(args.source.read_text()))
    text = json.dumps(result, indent=2) + "\n"
    path = args.output_dir / "study.json"
    if args.check:
        if path.read_text() != text:
            raise SystemExit(f"stale manifest: {path}")
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)


if __name__ == "__main__":
    main()
