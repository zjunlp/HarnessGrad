"""Export WTM-Bench figures and tables from its pinned public release."""

import argparse
import csv
import hashlib
import json
import math
from pathlib import Path
from statistics import fmean

from benchmark_charts import svg_bar_chart, svg_chart, svg_train_chart


SITE = Path(__file__).resolve().parents[2]
SLUG = "wtm-bench"
REVISION = "d9154a52ec054adf48fd0dbb202d78510e36bb14"
PREFIX = "Experiments/WTM-Bench/qwen3.5-9b_loop/dsh-deepseek-v4.1-flash-1017"
MANIFEST_SHA256 = "3cb8eba862f68d6533198ce3a66c0636183901e8aca75258b6be37cd87396d61"


def check_mean(record, task_ids):
    scores = record["per_task"]
    assert set(scores) == task_ids
    assert all(0 <= value <= 1 for value in scores.values())
    assert math.isclose(record["score"], fmean(scores.values()), abs_tol=1e-12)


def project(source):
    manifest = (source / "release-sha256.json").read_bytes()
    assert hashlib.sha256(manifest).hexdigest() == MANIFEST_SHA256
    hashes = json.loads(manifest)

    def read(name):
        raw = (source / name).read_bytes()
        assert hashlib.sha256(raw).hexdigest() == hashes[name], name
        return raw.decode()

    def load(name):
        return json.loads(read(name))

    family = load("family.json")
    summary = load("verified-results.json")
    audit = load("audit/final-completion-audit.json")
    winners = load("audit/frozen-winners.json")
    membership = load("split-membership.json")
    tasks = {pool: {row["task_id"] for row in membership if row["split"] == pool}
             for pool in family["split_counts"]}
    assert family["status"] == "complete" and audit["status"] == "verified"
    assert all(len(ids) == 100 for ids in tasks.values()) and len(set.union(*tasks.values())) == 300
    assert audit["workbook_groups_disjoint"] and len(winners) == 7
    assert set(winners) == set(family["methods"]) == set(summary["methods"])
    frozen_audits = {(r["split"], r["sha"]): r for r in audit["evaluations"]}
    inherited = {(r["method"], r["round"]): r for r in load("audit/round-reporting-policy.json")["rounds"]}
    reference = {}
    for pool in tasks:
        base = load(f"shared_baseline/{pool}.json")
        assert base["n_scored"] == 100
        check_mean(base, tasks[pool])
        sha = base["identity"]["harness_sha"] if pool == "train" else base["harness_sha"]
        assert sha == audit["shared_h0"] and base["score"] == summary["shared_h0"][pool]
        reference["validation" if pool == "dev" else pool] = base["score"]

    train = list(csv.DictReader(read("training-curves.csv").splitlines()))
    train_rows = {(row["method"], int(row["round"])): row for row in train}
    assert len(train) == len(train_rows) == 147
    validation_shas = set()
    test_shas = {audit["shared_h0"]}
    methods = []
    for name in sorted(winners):
        rounds = []
        details = [json.loads(line) for line in read(f"{name}/curve.jsonl").splitlines()]
        assert [r["round"] for r in details] == list(range(family["training_rounds"] + 1))
        for record in details:
            n = record["round"]
            row = train_rows[name, n]
            candidate = record["identity"]["harness_sha"]
            assert candidate == row["harness_sha"]
            status = record["measurement_status"]
            assert status == row["measurement_status"] and record["score"] == float(row["score"])
            dev = load(f"{name}/dev/round-{n}.json")
            sha = record.get("effective_harness_sha", candidate)
            assert dev["split"] == "dev" and dev["harness_sha"] == sha
            validation_shas.add(sha)
            check_mean(dev, tasks["dev"])
            audited = frozen_audits["dev", sha]
            assert audited["verified_receipts"] == 100 and audited["score"] == dev["score"]
            point = {"round": n, "train": record["score"], "eval": {"validation": dev["score"]},
                     "harnessSha": sha, "measurementStatus": status}
            if status == "inherited_parent":
                policy = inherited[name, n]
                parent = record["score_source"]["round"]
                assert parent == policy["parent_round"] and details[parent]["identity"]["harness_sha"] == sha
                assert record["measured_score"] is None and dev["measured_score"] is None
                assert record["n_scored"] == dev["n_scored"] == 0
                assert policy["meta_cost_preserved"] and policy["new_task_evaluations"] == 0
                assert details[parent]["score"] == record["score"] == policy["train_score"]
                assert dev["score"] == policy["dev_score"]
                point["inherited"] = {"parentRound": parent, "sourceRound": parent, "candidateSha": candidate}
            else:
                train_tasks = tasks["train"]
                if status == "partial":
                    supplement = audit["hyperagents_r13_supplement"]
                    assert supplement["sha"] == sha and record["n_scored"] == 99
                    train_tasks = train_tasks - supplement["tasks"].keys()
                    point["partialTrain"] = record["n_scored"]
                assert dev["n_scored"] == 100 and record["n_scored"] == len(train_tasks)
                check_mean(record, train_tasks)
            faults = audited["model_faults"]
            if faults:
                assert all(dev["per_task"][task] == 0 for task in faults)
                point["validationTimeouts"] = len(faults)
            if n == 0:
                assert sha == audit["shared_h0"] and point["train"] == reference["train"]
                assert dev["score"] == reference["validation"]
            else:
                rounds.append(point)

        winner = winners[name]
        selected = min(rounds, key=lambda r: (-r["eval"]["validation"], r["round"]))
        test = load(f"{name}/test.json")
        assert test["split"] == "test" and test["n_scored"] == 100
        check_mean(test, tasks["test"])
        assert test["selected_round"] == winner["round"] == selected["round"]
        assert test["harness_sha"] == winner["sha"] == selected["harnessSha"]
        assert summary["methods"][name] == {**winner, "test": test["score"]}
        assert winner["dev"] == selected["eval"]["validation"]
        test_shas.add(test["harness_sha"])
        methods.append({"name": name, "rounds": rounds, "selectedRound": winner["round"],
                        "validationScore": winner["dev"], "testScore": test["score"]})

    assert len(validation_shas) == audit["dev_checkpoints"] == 95
    assert len(test_shas) == audit["test_checkpoints"] == 8
    stack = {"id": "dsh-deepseek-v4.1-flash-1017", "taskModel": family["task_model"],
             "baseHarness": "loop-0.2.0", "metaModel": "deepseek-v4.1-flash-1017",
             "metaHarness": "deepseek-harness", "metaModelAliases": family["meta_model_names"], "methods": methods}
    return {"slug": SLUG, "revision": REVISION, "manifestSha256": MANIFEST_SHA256,
            "archiveUrl": f"https://huggingface.co/datasets/Xubqpanda/HarnessGrad/tree/{REVISION}/{PREFIX}",
            "metric": "mean_values_only_workbook_grade", "reference": reference,
            "checkpointCounts": {"validation": len(validation_shas), "test": len(test_shas)},
            "pools": {pool: 100 for pool in reference}, "stacks": [stack]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True, help="local copy of the pinned release directory")
    parser.add_argument("--site", type=Path, default=SITE)
    args = parser.parse_args()
    data = project(args.source)
    methods = data["stacks"][0]["methods"]
    path = args.site / "src/data/results" / f"{SLUG}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
    charts = args.site / "public/results" / SLUG
    charts.mkdir(parents=True, exist_ok=True)
    plots = {
        "train": svg_train_chart(data, methods),
        "validation": svg_chart(data, "validation", methods),
        "test": svg_bar_chart([{"method": m["name"], "score": m["testScore"]} for m in methods], None,
                              "Test workbook grade at the validation-selected checkpoint",
                              note=f"Shared H0: {data['reference']['test']:.6f}"),
    }
    for pool, svg in plots.items():
        (charts / f"{pool}.svg").write_text(svg, encoding="utf-8")


if __name__ == "__main__":
    main()
