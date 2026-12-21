"""Select a training subset for a frozen candidate. The caller owns evaluation.

The policy is a trusted, side-effect-free callable. Its treatment SHA-256 must
cover its code, configuration and seed. The complete candidate source comes
from the platform snapshot. The policy receives no separate task bodies,
verdicts or traces. A selection receipt carries no measurement or score.
"""
from __future__ import annotations

import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import tempfile

from harnessgrad.core import snapshot


def _digest(value):
    data = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(data.encode()).hexdigest()


def _task_ids(value):
    if (not isinstance(value, (list, tuple)) or not value
            or not all(isinstance(tid, str) and tid for tid in value)
            or len(value) != len(set(value))):
        raise ValueError("task IDs must be a nonempty, ordered sequence of unique strings")
    return tuple(value)


def h0_source(point):
    """Classify a driver-admitted H0 for selection and for paired score comparisons."""
    from harnessgrad.provenance import h0_identity, published_h0

    origin = point.get("shared_from") or {}
    kind = origin.get("comparability")
    if kind == "published":
        released = published_h0.point()  # Checks the vendored release SHA-256.
        required = {"revision": published_h0.REVISION, "curve_sha256": published_h0.CURVE_SHA256,
                    "path": published_h0.SOURCE, "trace_archive_sha256": published_h0.TRACES_SHA256,
                    "run_id": released["run_id"]}
        if (any(origin.get(k) != v for k, v in required.items())
                or point["identity"]["harness_sha"] != released["identity"]["harness_sha"]
                or point["sampling"]["task_ids"] != released["sampling"]["task_ids"]
                or point["per_task"] != released["per_task"]):
            raise ValueError("published H0 does not match the admitted release and roster")
        return {"kind": "published_reference", "comparable": False}
    if kind == "content" and h0_identity.has_content_admission(point):
        return {"kind": "content_attested_reference", "comparable": False}
    if kind not in (None, "strict") or point.get("measured_by_platform") is not True or point.get("unmeasured"):
        raise ValueError("H0 has no admitted training observations")
    return {"kind": "shared_measurement" if origin else "measured", "comparable": True}


def score_evidence(point):
    """Attribute native scores without treating missing token usage as an outcome."""
    evidence = {}
    for tid, score in (point.get("per_task") or {}).items():
        if type(score) not in (int, float) or not math.isfinite(score):
            raise ValueError("invalid per-task observation")
        failure = ("harness_failed" if tid in (point.get("harness_failed") or {}) else
                   "startup_failure" if point.get("startup_failure") else None)
        # The platform flags a missing trace or a crash without a final usage block.
        # It can still award partial credit for work a verifier actually observed.
        evidence[tid] = {"score": score, "source": "per_task", "actor_failure": failure,
                         "usable": not failure or score != 0}
    return evidence


def usable_scores(point):
    return {tid: item["score"] for tid, item in score_evidence(point).items() if item["usable"]}


def evidence_digest(run_dir, point):
    """Bind single-trial native evidence to its measured task, source round and score.

    An absent commitment, a repeated trial, a noncanonical file, or a partial
    verdict permits fresh evaluation only. Use only platform-owned run folders.
    """
    number = point["round"]
    scores = point["per_task"]
    if (not scores or set(scores) != set(point["sampling"]["task_ids"]) or point.get("per_task_trials")
            or point.get("harness_failed") or point.get("startup_failure")):
        return None
    digests = {}
    try:
        for folder, suffix in ((f"round{number}_traces", ".jsonl"), (f"verdicts/round-{number}", ".json")):
            root = run_dir / folder
            entries = list(root.rglob("*"))
            if root.is_symlink() or any(p.is_symlink() for p in entries):
                return None
            names = {p.relative_to(root).as_posix() for p in entries if p.is_file()}
            expected = {tid + suffix for tid in scores}
            if suffix == ".jsonl":
                expected.add(".sides.json")
            if names != expected:
                return None
            for name in names:
                raw = (root / name).read_bytes()
                if suffix == ".json":
                    tid = name[:-len(suffix)]
                    verdict = json.loads(raw)
                    if (verdict.get("task_id") != tid or type(verdict.get("round")) is not int
                            or verdict["round"] != number or type(verdict.get("score")) not in (int, float)
                            or verdict["score"] != scores[tid] or "trials" in verdict
                            or verdict.get("invalid") or verdict.get("unmeasured")):
                        return None
                digests[folder + "/" + name] = hashlib.sha256(raw).hexdigest()
    except (OSError, TypeError, ValueError, AttributeError):
        return None
    return _digest(digests)


def _history(curve, run_id, round_no, pool):
    """Use H0 as an anchor and fresh training observations thereafter."""
    if len(curve) != round_no:
        raise ValueError("expected the training curve strictly before this round")
    history = {tid: [] for tid in pool}
    observations = {tid: [] for tid in pool}
    for r, point in enumerate(curve):
        if (type(point.get("round")) is not int or point["round"] != r
                or point.get("side") != "train" or point.get("run_id") != run_id):
            raise ValueError("history must be the ordered training curve from this run")
        if r and (point.get("unmeasured") or point.get("measured_by_platform") is not True
                  or point.get("reused_from") is not None or point.get("shared_from")):
            continue
        cached = set(point.get("cached_tasks") or ()) if r else set()
        for tid, item in score_evidence(point).items():
            if tid in history and tid not in cached:
                observations[tid].append({"round": r, **item})
                if item["usable"]:
                    history[tid].append((r, item["score"]))
    return history, observations


def light_settings(args):
    """Keep inactive runs byte-compatible with pre-LightRSI metadata."""
    variant = getattr(args, "lightrsi", None)
    if not variant:
        return None
    return {"variant": variant, "attempts": 3 if variant in ("ua", "both") else 1,
            "missing_h0": getattr(args, "lightrsi_missing_h0", "reject")}


def load_policy(path):
    """Load the same trusted source bytes that are bound in the run metadata."""
    if path is None:
        return None, None
    path = Path(path)
    source = path.read_bytes()
    try:
        program = compile(source, str(path), "exec")
    except SyntaxError as exc:
        raise ValueError("round-task selector cannot be compiled") from exc

    def select(**request):
        # Only execute a policy after the candidate is frozen; no module cache or
        # mutable selection state can change the next choice across a restart.
        namespace = {"__name__": "round_task_policy", "__file__": str(path.resolve())}
        exec(program, namespace)
        callback = namespace.get("select")
        if not callable(callback):
            raise ValueError("round-task selector must define select")
        return callback(**request)

    return hashlib.sha256(source).hexdigest(), select


def _choices(raw, pool):
    if isinstance(raw, dict):
        if set(raw) != {"selected", "strata"}:
            raise ValueError("selection object requires selected and strata")
        strata = raw["strata"]
        if (not isinstance(strata, dict) or set(strata) != set(pool)
                or not all(isinstance(label, str) and label for label in strata.values())):
            raise ValueError("strata must label every eligible training task")
        raw = raw["selected"]
    else:
        strata = {tid: "all" for tid in pool}
    chosen = _task_ids(raw)
    if not set(chosen) <= set(pool):
        raise ValueError("selected IDs outside H0 training pool")
    return list(chosen), dict(strata)


def measurement_summary(receipt, result, h0_point):
    """Report observed and reused scores separately for each declared stratum."""
    selected = set(receipt["selected"])
    outcomes = score_evidence(result or {})
    scored = {tid for tid, item in outcomes.items() if item["usable"]}
    h0_per_task = usable_scores(h0_point)
    reused = set((result or {}).get("cached_tasks") or ())
    if not reused <= scored or not set(outcomes) <= selected:
        raise ValueError("measurement contains scores outside its frozen selection")
    invalid = set((result or {}).get("invalid") or ()) & selected
    strata = {}
    for tid, label in receipt["strata"].items():
        row = strata.setdefault(label, dict(pool=0, selected=0, fresh_scored=0,
                                           reused=0, invalid=0, actor_failure_zero=0, unmeasured=0))
        row["pool"] += 1
        if tid in selected:
            row["selected"] += 1
            if tid in reused:
                row["reused"] += 1
            elif tid in scored:
                row["fresh_scored"] += 1
            elif tid in outcomes:
                row["actor_failure_zero"] += 1
            elif tid in invalid:
                row["invalid"] += 1
            else:
                row["unmeasured"] += 1
    for label, row in strata.items():
        eligible = [tid for tid, group in receipt["strata"].items() if group == label]
        observed = [tid for tid in eligible if tid in scored]
        comparable = receipt["h0_source"]["comparable"]
        anchors = [tid for tid in eligible if tid in h0_per_task] if comparable else []
        paired = [tid for tid in observed if tid in h0_per_task] if comparable else []
        row["h0_usable"] = len(anchors)
        row["paired_observations"] = len(paired)
        row["h0_pool_mean"] = sum(h0_per_task[tid] for tid in anchors) / len(anchors) if anchors else None
        row["observed_mean"] = (sum(result["per_task"][tid] for tid in observed) / len(observed)
                                if observed else None)
        row["h0_matched_mean"] = sum(h0_per_task[tid] for tid in paired) / len(paired) if paired else None
        row["matched_observed_mean"] = (sum(outcomes[tid]["score"] for tid in paired) / len(paired)
                                       if paired else None)
    return {"h0_source": receipt["h0_source"], "selection_sha256": receipt["sha256"], "strata": strata,
            "score_evidence": outcomes, "fresh_scored_ids": sorted(scored - reused), "reused_task_ids": sorted(reused)}


def _source_parent(run_dir, curve, reported):
    """Resolve only the individual step's source reference against platform evidence."""
    report = reported if isinstance(reported, dict) else {}
    improver = report.get("improver_run") or {}
    selection = report.get("selection") or {}
    artifact = report.get("artifact") or {}
    if not all(isinstance(item, dict) for item in (improver, selection, artifact)):
        return {"status": "invalid_reference"}
    refs = artifact.get("parent_refs", [])
    if not isinstance(refs, list) or len(refs) > 1:
        return {"status": "ambiguous_reference"}
    refs = refs + ([selection["selected_parent_ref"]] if selection.get("selected_parent_ref") else [])
    rounds = []
    for ref in refs:
        match = re.fullmatch(r"round-([0-9]+)", ref) if isinstance(ref, str) else None
        if not match:
            return {"status": "invalid_reference"}
        rounds.append(int(match[1]))
    if improver.get("selected_parent_round") is not None:
        rounds.append(improver["selected_parent_round"])
    if not rounds:
        return {"status": "unavailable"}
    if any(type(r) is not int or r != rounds[0] or not 0 <= r < len(curve) for r in rounds):
        return {"status": "conflicting_reference"}
    r = rounds[0]
    parent = snapshot.load(snapshot.path_for(run_dir, r))
    if (parent["round"] != r or parent["run_id"] != curve[r]["run_id"]
            or parent["harness_sha"] != curve[r]["identity"]["harness_sha"]):
        raise ValueError("reported source-parent snapshot conflicts with the platform curve")
    hashes = [improver.get(key) for key in ("selected_parent_sha", "patch_base_sha")
              if improver.get(key) not in (None, "", "unknown")]
    if any(value != parent["harness_sha"] for value in hashes):
        return {"status": "conflicting_reference"}
    return {"status": "reported_hash_matched" if hashes else "reported_round_only",
            "snapshot": parent}


def select_round(run_dir, *, run_id, round_no, candidate_sha, curve,
                 treatment_sha256, method_base_round, method_reported=None, select=None,
                 missing_h0=None):
    """Return a candidate-bound receipt, replaying a prior decision if present.

    Call after a candidate has been committed and its platform snapshot written.
    Supply the complete prefix of train points and the current committed tree SHA.
    Set select=None on recovery to require an existing decision. A new selection
    calls select with round, frozen snapshot, H0 pool and per-task (round, score)
    observations. The receipt binds exactly these inputs and the treatment digest.
    """
    if type(round_no) is not int or round_no < 1 or not curve:
        raise ValueError("round selection starts after H0")
    if not isinstance(treatment_sha256, str) or not re.fullmatch("[0-9a-f]{64}", treatment_sha256):
        raise ValueError("missing selection treatment SHA-256")
    run_dir = Path(run_dir)
    candidate = snapshot.load(snapshot.path_for(run_dir, round_no))
    if (not isinstance(candidate_sha, str) or not re.fullmatch("[0-9a-f]{40}|[0-9a-f]{64}", candidate_sha)
            or candidate["harness_sha"] != candidate_sha
            or candidate["run_id"] != run_id or candidate["round"] != round_no):
        raise ValueError("frozen candidate identity mismatch")
    if type(method_base_round) is not int or not 0 <= method_base_round < round_no:
        raise ValueError("unknown method input round")
    parent = snapshot.load(snapshot.path_for(run_dir, method_base_round))
    if (parent["round"] != method_base_round or parent["run_id"] != run_id
            or parent["harness_sha"] != curve[method_base_round]["identity"]["harness_sha"]):
        raise ValueError("method input snapshot disagrees with the recorded base tree")
    plan = curve[0]["sampling"]
    pool = _task_ids(plan["task_ids"])
    split = curve[0]["split"]
    if plan["selected_within"] == "train":
        if not set(pool) <= set(split["train"]) or set(pool).intersection(split["eval"]):
            raise ValueError("H0 pool conflicts with the training partition")
    elif (plan["selected_within"] != "all" or split["train"]
          or not set(split["eval"]) <= set(pool)):
        # Splitless train points carry the platform's synthetic empty-train marker.
        raise ValueError("H0 does not identify a training pool")
    anchor = h0_source(curve[0])
    history, history_evidence = _history(curve, run_id, round_no, pool)
    if missing_h0 == "zero":
        # A scheduling prior only. Never change the native point, evidence or score denominator.
        invalid = set(curve[0].get("invalid") or {})
        missing = set(pool) - set(curve[0]["per_task"])
        if not missing <= invalid:
            raise ValueError("H0 tasks without recorded invalid judgments cannot be imputed")
        anchor = {**anchor, "missing_for_selection": sorted(missing)}
        for tid in missing:
            history[tid].insert(0, (0, 0.0))
    source_parent = _source_parent(run_dir, curve, method_reported)
    source = source_parent.get("snapshot") or {}
    binding = {
        "schema": "harnessgrad.round-task-selection.v1", "run_id": run_id,
        "round": round_no, "candidate_sha": candidate_sha, "snapshot_id": candidate["id"],
        "source_parent": {"status": source_parent["status"], "round": source.get("round"),
                          "harness_sha": source.get("harness_sha"), "snapshot_id": source.get("id")},
        "method_base_round": method_base_round, "method_base_sha": parent["harness_sha"],
        "method_base_snapshot_id": parent["id"],
        "h0_source": dict(anchor), "pool_sha256": _digest(pool), "history_sha256": _digest(history_evidence),
        "treatment_sha256": treatment_sha256,
    }
    folder = run_dir / "round_tasks"
    folder.mkdir(mode=0o700, exist_ok=True)
    path = folder / f"round-{round_no}.json"
    with (folder / f"round-{round_no}.lock").open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if path.exists():
            receipt = json.loads(path.read_bytes())
            if not isinstance(receipt, dict):
                raise ValueError("malformed selection receipt")
            checksum = receipt.pop("sha256", None)
            chosen, strata = _choices({"selected": receipt.get("selected"),
                                       "strata": receipt.get("strata")}, pool)
            if checksum != _digest(receipt) or receipt != {**binding, "selected": chosen, "strata": strata}:
                raise ValueError("selection receipt conflicts with candidate, inputs or treatment")
            return {**receipt, "sha256": checksum}
        if select is None:
            raise ValueError("missing selection receipt for recovery")
        chosen, strata = _choices(select(round_no=round_no, candidate=candidate, method_base=parent,
                                         source_parent=source_parent, h0_source=anchor, pool=pool, history=history,
                                         history_evidence=history_evidence), pool)
        receipt = {**binding, "selected": chosen, "strata": strata}
        receipt["sha256"] = _digest(receipt)
        # Readers see either no decision or the entire flushed receipt.
        with tempfile.NamedTemporaryFile(dir=folder, delete=False) as stream:
            tmp = Path(stream.name)
            try:
                stream.write((json.dumps(receipt, sort_keys=True) + "\n").encode())
                stream.flush()
                os.fsync(stream.fileno())
                os.replace(tmp, path)
            finally:
                tmp.unlink(missing_ok=True)
        return receipt


def validate_published(run_dir, curve, treatment_sha256):
    """Re-bind published measurement points to their original selection on resume."""
    for i, point in enumerate(curve[1:], 1):
        if point.get("unmeasured") and point.get("measured_by_platform") is False:
            continue  # Invalid harness; the loop never chose any tasks for it.
        saved = json.loads((run_dir / "round_tasks" / f"round-{i}.json").read_bytes())
        receipt = select_round(run_dir, run_id=point["run_id"], round_no=i,
                               candidate_sha=point["identity"]["harness_sha"], curve=curve[:i],
                               method_base_round=saved["method_base_round"], method_reported=point.get("method_reported"),
                               treatment_sha256=treatment_sha256)
        sampling = point["sampling"]
        if (sampling.get("round_task_selection_sha256") != receipt["sha256"]
                or sampling.get("task_ids") != receipt["selected"]
                or not set(point["per_task"]) <= set(receipt["selected"])):
            raise ValueError("published sampling disagrees with its frozen selection")

        committed = (point.get("round_task_selection") or {}).get("evidence_sha256")
        if committed and evidence_digest(run_dir, point) != committed:
            raise ValueError("published task evidence conflicts with its recorded digest")
