"""Project the hash-verified ScienceWorld publication into website data and charts."""

import argparse
from functools import lru_cache
import json
import math
from pathlib import Path
import re
import tarfile

from benchmark_charts import svg_bar_chart, svg_chart, svg_train_chart

SLUG = "scienceworld"
POOLS = {"train": 100, "dev": 100, "test": 100}


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


@lru_cache(maxsize=None)
def trace_tokens(path):
    if not path.is_file():
        return None
    totals = [0, 0]
    reported = False
    with tarfile.open(path, "r:gz") as archive:
        for member in archive:
            if not member.isfile() or not member.name.endswith(".jsonl"):
                continue
            usage = None
            # A final trace event reports cumulative usage for this task.
            with archive.extractfile(member) as trace:
                for line in trace:
                    event = json.loads(line)
                    if event.get("usage"):
                        usage = event["usage"]
            if usage is not None:
                reported = True
                totals[0] += usage.get("input_tokens") or 0
                totals[1] += usage.get("output_tokens") or 0
    return totals if reported else None


def task_cost(path, usage):
    if not usage or usage.get("harness_usage_scope") != "complete":
        return None
    tokens = trace_tokens(path)
    if tokens is not None and sum(tokens) == usage.get("harness_tokens"):
        return tokens
    if usage.get("harness_model_calls") == usage.get("harness_tokens") == 0:
        return [0, 0]
    return None


def evaluation(path, method, pool, round_no):
    row = read(path)
    values = row["per_task"].values()
    if (row["method"], row["pool"], row["round"]) != (method, pool, round_no):
        raise ValueError(f"{path}: unexpected evaluation identity")
    if (row["n_scored"] != POOLS[pool] or len(values) != POOLS[pool]
            or not math.isclose(row["score"], math.fsum(values) / POOLS[pool])):
        raise ValueError(f"{path}: incomplete or inconsistent scores")
    return row


def same_score(left, right):
    return math.isclose(left, right, rel_tol=0, abs_tol=1e-12)


def recorded_parent(train, round_no):
    report = train[round_no].get("method_reported") or {}
    improver = report.get("improver_run") or {}
    parent = improver.get("selected_parent_round")
    if parent is None and report.get("valid_parent"):
        # DGM records the sampled parent on each child, including siblings in a batch.
        parent = report.get("dgm_parent")
    if type(parent) is not int or not 0 <= parent < round_no:
        raise ValueError(f"r{round_no}: missing or invalid parent for failed checkpoint")
    expected_sha = improver.get("selected_parent_sha")
    if expected_sha and expected_sha != train[parent]["identity"]["harness_sha"]:
        raise ValueError(f"r{round_no}: parent SHA differs from the curve")
    return parent


def project(family_dir, revision):
    family = read(family_dir / "family.json")
    coverage = read(family_dir / "coverage.json")
    reference = {pool: family["shared_baseline"][f"{pool}_score"] for pool in POOLS}
    baseline = {
        pool: evaluation(family_dir / "shared_baseline" / f"{pool}.json", "h0", pool, 0)
        for pool in ("dev", "test")
    }
    for pool, row in baseline.items():
        if not same_score(row["score"], reference[pool]):
            raise ValueError(f"{pool}: H0 differs from the release summary")

    methods = []
    for item in coverage:
        method = item["method"]
        folder = family_dir / method
        excluded = {record["round"] for record in item["excluded_train_rounds"]}
        train = [json.loads(line) for line in (folder / "curve.jsonl").read_text(encoding="utf-8").splitlines()
                 if line.strip()]
        if item["training_rounds"] != 15 or [row["round"] for row in train] != list(range(16)):
            raise ValueError(f"{method}: unexpected training round inventory")
        if not same_score(train[0]["score"], reference["train"]):
            raise ValueError(f"{method}: train H0 differs from the release summary")

        dev = {}
        for path in (folder / "dev").glob("round-*.json"):
            round_no = int(path.stem.removeprefix("round-"))
            if not 0 <= round_no < len(train) or round_no in dev:
                raise ValueError(f"{path}: unexpected dev round")
            dev[round_no] = evaluation(path, method, "dev", round_no)
        shared = baseline["dev"]
        if (dev[0]["run_id"], dev[0]["harness_sha"], dev[0]["score"]) != (
            shared["run_id"], shared["harness_sha"], shared["score"]
        ):
            raise ValueError(f"{method}: dev H0 differs from the shared measurement")
        if len({point["harness_sha"] for point in dev.values()}) != item["dev_versions"]:
            raise ValueError(f"{method}: dev checkpoint inventory differs from the release summary")

        selected = item["selected_round"]
        winner = max(dev.values(), key=lambda point: (point["score"], -point["round"]))
        if (winner["round"] != selected or not same_score(winner["score"], item["dev_score"])
                or winner["harness_sha"] != train[selected]["identity"]["harness_sha"]):
            raise ValueError(f"{method}: selected checkpoint differs from the release summary")
        test = evaluation(folder / "eval" / f"round-{selected}-test.json", method, "test", selected)
        if (winner["harness_sha"] != test["harness_sha"]
                or not same_score(test["score"], item["test_score"])):
            raise ValueError(f"{method}: test differs from the selected checkpoint")

        ledger = read(folder / "cost.json")["training_rollouts"]
        if [r["round"] for r in ledger] != list(range(1, 16)):
            raise ValueError(f"{method}: expected fifteen training cost records")
        totals = [sum(r[field] for r in ledger) for field in ("input_tokens", "output_tokens")]
        if totals != [item["input_tokens"], item["output_tokens"]]:
            raise ValueError(f"{method}: inconsistent rollout costs")
        costs = {r["round"]: [r["input_tokens"], r["output_tokens"]] for r in ledger}
        missing = sum(r.get("missing_usage", 0) for r in ledger)
        if missing != item.get("missing_usage", 0):
            raise ValueError(f"{method}: inconsistent usage coverage")
        partial = set(item.get("partial_train_rounds", []))
        rounds = []
        for row in train:
            number = row["round"]
            point = dev.get(number)
            usage = row.get("cost") or {}
            train_mean = row["score"]
            n = len(row["per_task"])
            if number in partial:
                train_mean = math.fsum(row["per_task"].values()) / POOLS["train"]
                if (n != row["n_scored"] or n + len(row["missing_tasks"]) != POOLS["train"]
                        or set(row["missing_tasks"]).intersection(row["per_task"])
                        or not same_score(math.fsum(row["per_task"].values()) / n, row["score"])
                        or not same_score(train_mean, row["analysis_mean"])):
                    raise ValueError(f"{method} r{number}: inconsistent partial score")
            elif number not in excluded and (row["n_scored"] != POOLS["train"]
                    or len(row["per_task"]) != POOLS["train"]
                    or not same_score(row["score"], math.fsum(row["per_task"].values()) / POOLS["train"])):
                raise ValueError(f"{method} r{number}: incomplete or inconsistent train score")
            inherited = None
            if number in excluded and (row.get("n_harness_failed") or row.get("startup_failure")):
                parent = recorded_parent(train, number)
                parent_inheritance = rounds[parent].get("inherited")
                source = parent_inheritance["sourceRound"] if parent_inheritance else parent
                if rounds[source]["train"] is None:
                    raise ValueError(f"{method} r{number}: parent has no verified train score")
                inherited = {"parentRound": parent, "sourceRound": source}

            rounds.append({
                "round": number,
                "train": None if number in excluded else train_mean,
                **({"recordedTrain": row["score"], "scored": n} if number in partial else {}),
                "eval": {"dev": point["score"]} if point else {},
                **({"inherited": inherited} if inherited else {}),
                "trainCost": costs.get(number),
                "missingUsage": ledger[number - 1].get("missing_usage", 0) if number else 0,
                "devCost": task_cost(family_dir / point["traces"], point["usage"]) if point else None,
                "improverCost": [usage.get(key) for key in
                                 ("method_generation_input", "method_cache_read_tokens", "method_generation_output")],
                "sharedImproverCost": row.get("step_index") not in (None, 1),
            })

        methods.append({
            "name": method,
            "rounds": rounds,
            "selectedRound": selected,
            "devScore": winner["score"],
            "testScore": item["test_score"],
            "rolloutTokens": totals,
            "missingUsage": missing,
        })

    if sorted(method["name"] for method in methods) != sorted(family["methods"]):
        raise ValueError("method roster mismatch")
    task = family["task_agent"]
    meta = family["meta_agent"]
    return {
        "slug": SLUG,
        "revision": revision,
        "pools": POOLS,
        "reference": reference,
        "stacks": [{
            "id": family["family"],
            "baseHarness": f"{task['harness'].lower()}@{task['version']}",
            "taskModel": task["model"],
            "metaHarness": meta["harness"],
            "metaModel": meta["model"],
            "methods": methods,
        }],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("family_dir", type=Path)
    parser.add_argument("verified_receipt", type=Path)
    parser.add_argument("site", type=Path, nargs="?", default=Path(__file__).resolve().parents[2])
    args = parser.parse_args()
    receipt = args.verified_receipt.read_text(encoding="utf-8").splitlines()
    match = re.fullmatch(r"https://huggingface.co/datasets/Xubqpanda/HarnessGrad/commit/([a-f0-9]{40})",
                         receipt[0] if receipt else "")
    file_count = sum(p.is_file() for p in args.family_dir.rglob("*") if ".cache" not in p.parts)
    if len(receipt) != 2 or not match or receipt[1] != f"{file_count} files verified by size and hash":
        raise ValueError("Expected a complete, hash-verified ScienceWorld publication receipt")

    export(args.family_dir, match[1], args.site)


def export(family_dir, revision, site):
    data = project(family_dir, revision)
    methods = data["stacks"][0]["methods"]
    test_rows = [{"method": method["name"], "score": method["testScore"]} for method in methods]
    chart_methods = []
    for method in methods:
        rounds = method["rounds"]
        display_rounds = []
        for row in rounds:
            if inherited := row.get("inherited"):
                source = rounds[inherited["sourceRound"]]
                row = {**row, "train": source["train"], "eval": source["eval"]}
            display_rounds.append(row)
        chart_methods.append({**method, "rounds": display_rounds})
    charts = {
        "train": svg_train_chart(data, chart_methods, show_gap_note=False),
        "dev": svg_chart(data, "dev", chart_methods, show_gap_note=False),
        "test": svg_bar_chart(test_rows, None, "ScienceWorld test score per method", percent=True),
    }
    results = site / "src" / "data" / "results"
    charts_dir = site / "public" / "results" / SLUG
    results.mkdir(parents=True, exist_ok=True)
    charts_dir.mkdir(parents=True, exist_ok=True)
    (results / f"{SLUG}.json").write_text(
        json.dumps(data, ensure_ascii=False, allow_nan=False, indent=1) + "\n", encoding="utf-8")
    for pool, chart in charts.items():
        (charts_dir / f"{pool}.svg").write_text(chart, encoding="utf-8")


if __name__ == "__main__":
    main()
