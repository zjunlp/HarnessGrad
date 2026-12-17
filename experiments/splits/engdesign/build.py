"""Verify or rebuild the training-only EngDesign study manifest."""
import argparse
import json
from pathlib import Path

from data.datasets import engdesign
from data.scaffolds import custom_split


def manifest(source):
    ids = sorted(row["id"] for row in source["evolve"])
    if ids != sorted(row["task_id"] for row in engdesign.ROSTER):
        raise ValueError("RRSI evolve IDs differ from the pinned EngDesign roster")
    tasks, _ = engdesign.load()
    digest = custom_split.digest(ids)
    result = {
        "schema": custom_split.SCHEMA,
        "dataset": "engdesign",
        "task_ids_sha256": digest,
        "task_content_sha256": custom_split.task_content_sha(tasks),
        "official_eval_sha256": digest,
        "split_groups_sha256": None,
        "source": "all",
        "recipe": {
            "algorithm": "explicit-roster",
            "source": f"google-research/rrsi@{engdesign.RRSI}/domains/eng/data/split_engd.json#evolve",
        },
        "split": {"train": ids, "eval": []},
        "excluded": [],
        "claim": custom_split.CLAIM,
    }
    custom_split.validate("engdesign", tasks, result, require_nonempty=("train",))
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    path = Path(__file__).with_name("study.json")
    text = json.dumps(manifest(json.loads(args.source.read_text())), indent=2) + "\n"
    if args.check:
        if path.read_text() != text:
            raise SystemExit("EngDesign study manifest differs")
    else:
        path.write_text(text)
