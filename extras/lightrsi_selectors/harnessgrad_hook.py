"""Connect a six-arm selection policy to HarnessGrad's frozen-candidate callback."""

import os
import re
import subprocess

from .six_arm import NoUsableIDs, choose_tasks


def git_change_summary(repository, parent_sha, candidate_sha):
    """Return aggregate file metadata for these exact Git objects."""
    for revision in (parent_sha, candidate_sha):
        if not isinstance(revision, str) or not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", revision):
            raise ValueError("a frozen Git object ID is required")
    result = subprocess.run(
        ["git", "-C", os.fspath(repository), "diff", "--numstat", "-z", "--no-renames",
         "--no-ext-diff", "--no-textconv", parent_sha, candidate_sha, "--"],
        capture_output=True, check=True,
    )
    files = []
    for record in result.stdout.split(b"\0"):
        if record:
            added, removed, path = record.split(b"\t", 2)
            files.append({"path": os.fsdecode(path),
                          "added": int(added) if added != b"-" else None,
                          "removed": int(removed) if removed != b"-" else None})
    return {"from": parent_sha, "to": candidate_sha, "files": files}


def _source_snapshot(source_parent, method_base, round_no):
    # Only the initial candidate has a single possible predecessor. Later DGM
    # children can share an older parent distinct from the method input round.
    if source_parent["status"] in ("reported_hash_matched", "reported_round_only"):
        return source_parent["snapshot"]
    if source_parent["status"] == "unavailable" and round_no == 1 and method_base["round"] == 0:
        return method_base
    return None


def _history_fields(pool, history, behavior_at, run_id):
    scores, observed_rounds, behavior = {}, {}, {}
    for tid in pool:
        observations = history[tid]
        if observations:
            observed_round, score = observations[-1]
            scores[tid] = [score]
            observed_rounds[tid] = observed_round
            if behavior_at is not None:
                summary = behavior_at(run_id, tid, observed_round)
                if summary is not None:
                    behavior[tid] = summary
    return scores, observed_rounds, behavior


def make_policy(arm, *, seed=0, fixed_n=50, statements=None, choose=None, behavior_at=None,
                repository=None, record=None):
    """Construct the trusted `select` callable exported by a study policy file.

    A study supplies its model, task statements, observation lookup and receipt
    sink. The checkout is only read to compare known Git objects. A missing
    parent is recorded explicitly and provides no change evidence.
    """
    model_arm = arm in ("A3", "A4", "A5", "A6")
    rich = arm in ("A5", "A6")
    if not model_arm and arm not in ("A1", "A2"):
        raise ValueError("unknown selection arm")
    if model_arm and (statements is None or choose is None or record is None):
        raise ValueError("model arms require task statements, a model callback and a selection receipt sink")
    if rich and (repository is None or behavior_at is None):
        raise ValueError("rich selection arms require a Git checkout and a behavior lookup")

    def select(*, round_no, pool, history, history_evidence, h0_source,
               candidate, method_base, source_parent):
        run_id = candidate["run_id"]
        current_sha = candidate["harness_sha"]
        scores, rounds, behavior = {}, {}, {}
        if model_arm:
            scores, rounds, behavior = _history_fields(pool, history, behavior_at if rich else None, run_id)
        parent = _source_snapshot(source_parent, method_base, round_no) if rich else None
        change = None
        if parent is not None:
            change = git_change_summary(repository, parent["harness_sha"], current_sha)
        identity = {"run_id": run_id, "round": round_no, "arm": arm,
                    "candidate_sha": current_sha, "source_parent_status": source_parent["status"],
                    "diff_parent_sha": parent["harness_sha"] if parent is not None else None}
        try:
            selected, receipt = choose_tasks(
                arm, round_no, pool, seed=seed, statements=statements, scores=scores,
                last_seen=rounds, behavior=behavior, change=change, provider=choose, fixed_n=fixed_n)
        except NoUsableIDs as exc:
            record({**identity, "status": "invalid_selection", "usage": exc.usage})
            raise
        if record is not None:
            record({**receipt, **identity, "status": "selected", "selected": list(selected)})
        return selected

    return select
