"""Build the RoboCasa365 study tables and charts from the pinned public release."""
import argparse
import csv
import hashlib
import json
from pathlib import Path

from benchmark_charts import svg_bar_chart, svg_chart, svg_train_chart


SITE = Path(__file__).resolve().parents[2]
SLUG = "robocasa365"
REVISION = "66150a0cc31e3ba46bf19e3405f67ce2643d7d69"
MANIFEST_SHA256 = "fb68f6a19b34f4c1d7505219d17e34df41890cb9d5ec436ef34308b8cb0e9473"
ARCHIVE = (
    f"https://huggingface.co/datasets/Xubqpanda/HarnessGrad/tree/{REVISION}/"
    "Experiments/RoboCasa365/qwen3.5-9b_loop/dsh-deepseek-v4.1-flash-1017"
)


def checked_score(row, split, roster):
    outcomes = row["per_task"]
    if (row["split"] != split or set(outcomes) != roster
            or row["n_scored"] != len(roster) or row["n_invalid"] != 0
            or not all(value in (0, 1) for value in outcomes.values())):
        raise ValueError(f"Incomplete or nonbinary {split} score")
    score = sum(outcomes.values()) / len(roster)
    if score != row["score"]:
        raise ValueError(f"{split} average disagrees with the episode outcomes")
    return score


def export(source, site):
    manifest_raw = (source / "release-sha256.json").read_bytes()
    if hashlib.sha256(manifest_raw).hexdigest() != MANIFEST_SHA256:
        raise ValueError("Release manifest differs from the pinned study")
    manifest = json.loads(manifest_raw)

    def read(name):
        raw = (source / name).read_bytes()
        if hashlib.sha256(raw).hexdigest() != manifest[name]:
            raise ValueError(f"{name} differs from the release manifest")
        return raw.decode("utf-8")

    family = json.loads(read("family.json"))
    verified = json.loads(read("verified-results.json"))
    split = json.loads(read("split-membership.json"))
    rosters = {key: set(ids) for key, ids in split["splits"].items()}
    rounds = range(family["training_rounds"] + 1)
    methods = []
    dev_scores = {}
    trial_count = 0
    baselines = {}
    for key in ("train", "dev", "test"):
        base_row = json.loads(read(f"shared_baseline/{key}.json"))
        baselines[key] = checked_score(base_row, key, rosters[key])
        base_sha = base_row["identity"]["harness_sha"] if key == "train" else base_row["harness_sha"]
        if base_sha != family["shared_baseline_harness_sha"]:
            raise ValueError(f"Unexpected shared baseline identity on {key}")
        if key == "test":
            trial_count += base_row["actual_execution_trials"]
    if baselines != family["shared_baseline_scores"] or baselines != verified["shared_baseline"]:
        raise ValueError("H0 disagrees with the release summary")

    train_csv = {(row["method"], int(row["round"])): row
                 for row in csv.DictReader(read("training-curves.csv").splitlines())}
    for name in family["methods"]:
        train = [json.loads(line) for line in read(f"{name}/curve.jsonl").splitlines()]
        if [row["round"] for row in train] != list(rounds):
            raise ValueError(f"Incomplete rounds for {name}")
        points = []
        for number, row in enumerate(train):
            train_score = checked_score(row, "train", rosters["train"])
            sha = row["identity"]["harness_sha"]
            csv_row = train_csv[name, number]
            if (sha != csv_row["harness_sha"] or train_score != float(csv_row["score"])
                    or row["measurement_status"] != csv_row["measurement_status"]):
                raise ValueError(f"Training curve mismatch for {name} r{number}")
            dev = json.loads(read(f"{name}/dev/round-{number}.json"))
            dev_score = checked_score(dev, "dev", rosters["dev"])
            if (dev["round"] != number or sha != dev["harness_sha"]
                    or dev_scores.setdefault(sha, dev_score) != dev_score):
                raise ValueError(f"Validation checkpoint mismatch for {name} r{number}")
            if number == 0:
                if (sha != family["shared_baseline_harness_sha"]
                        or (train_score, dev_score) != (baselines["train"], baselines["dev"])):
                    raise ValueError(f"Shared H0 mismatch for {name}")
                continue
            point = {"round": number, "harnessSha": sha, "train": train_score,
                     "eval": {"validation": dev_score}, "measurementStatus": row["measurement_status"]}
            if row["measurement_status"] == "reused":
                previous = row["reused_from"]
                if not 0 <= previous < number or train[previous]["identity"]["harness_sha"] != sha:
                    raise ValueError(f"Invalid reused training checkpoint for {name} r{number}")
                point["reusedFrom"] = previous
            points.append(point)

        selected_round = max(rounds, key=lambda n: dev_scores[train[n]["identity"]["harness_sha"]])
        sha = train[selected_round]["identity"]["harness_sha"]
        test = json.loads(read(f"{name}/test.json"))
        test_score = checked_score(test, "test", rosters["test"])
        selection = {"round": selected_round, "harness_sha": sha, "dev_score": dev_scores[sha],
                     "test_score": test_score}
        if (selection != family["selected"][name] or selection != verified["methods"][name]
                or test["harness_sha"] != sha or test["selected_round"] != selected_round
                or test["test_feedback_used_for_selection"]):
            raise ValueError(f"Frozen selection and test disagree for {name}")
        trials = test["actual_execution_trials"]
        trial_count += trials
        methods.append({"name": name, "rounds": points, "selectedRound": selected_round,
                        "validationScore": dev_scores[sha], "testScore": test_score, "testTrials": trials})

    if (len(dev_scores) != verified["validation_unique_candidates"]
            or trial_count != verified["test_execution_trials"]):
        raise ValueError("Checkpoint or trial count disagrees with the verified result")
    pools = {"train": len(rosters["train"]), "validation": len(rosters["dev"]), "test": len(rosters["test"])}
    reference = {"train": baselines["train"], "validation": baselines["dev"], "test": baselines["test"]}
    data = {
        "slug": SLUG, "revision": REVISION, "archiveUrl": ARCHIVE, "releaseManifestSha256": MANIFEST_SHA256,
        "metric": "episode_success_rate", "pools": pools, "reference": reference,
        "classCounts": {"train": split["class_counts"]["train"], "validation": split["class_counts"]["dev"],
                        "test": split["class_counts"]["test"]},
        "testSeeds": split["test_seeds"], "officialScoreComparable": verified["official_score_comparable"],
        "checkpointCounts": {"validation": len(dev_scores), "test": len(methods) + 1},
        "stacks": [{"id": "dsh-deepseek-v4.1-flash-1017", "baseHarness": "loop-0.2.0",
                    "taskModel": family["task_model"], "metaHarness": "deepseek-harness",
                    "metaModel": family["meta_model_names"][0], "vlaModel": family["vla_model"],
                    "methods": methods}],
    }
    result_path = site / "src/data/results" / f"{SLUG}.json"
    result_path.parent.mkdir(parents=True, exist_ok=True)
    result_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    charts = site / "public/results" / SLUG
    charts.mkdir(parents=True, exist_ok=True)
    plots = {"train": svg_train_chart(data, methods), "validation": svg_chart(data, "validation", methods),
             "test": svg_bar_chart([{"method": m["name"], "score": m["testScore"]} for m in methods],
                                   None, "Test episode success at the validation-selected checkpoint",
                                   note=f"Shared H0: {baselines['test']:.0%}")}
    for pool, svg in plots.items():
        (charts / f"{pool}.svg").write_text(svg, encoding="utf-8")
    print(f"Verified {len(train_csv)} train entries, {len(dev_scores)} validation checkpoints, "
          f"{len(methods) + 1} test checkpoints and {trial_count} test trials.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True, help="local copy of the pinned study directory")
    parser.add_argument("--site", type=Path, default=SITE)
    args = parser.parse_args()
    export(args.source, args.site)
