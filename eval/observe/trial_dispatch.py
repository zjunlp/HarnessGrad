"""Observe actor backend dispatch separately from trial planning and reported model calls."""
from contextvars import ContextVar

from eval.observe.tracing import harness_usage_totals

_current = ContextVar("actor_trial_dispatch", default=None)


def enter(row):
    return _current.set(row)


def leave(marker):
    _current.reset(marker)


def mark(status):
    row = _current.get()
    if row is not None:
        row["status"] = status


def whole_reuse(task_count, trials):
    return {"version": 1, "source": "whole_candidate_reuse",
            "tasks": {"dispatched": 0, "not_dispatched": task_count, "unknown": 0},
            "trials": {"dispatched": 0, "not_dispatched": task_count * trials, "unknown": 0},
            "usage": {key: 0 for key in ("input", "output", "calls", "input_reported", "output_reported", "calls_reported")}}


def receipt(outcomes, observed, trials):
    counts = {unit: dict(dispatched=0, not_dispatched=0, unknown=0) for unit in ("tasks", "trials")}
    usage_by_trial = {}
    for tid, outcome in outcomes.items():
        rows = observed.get(tid)
        if rows is None:
            # The scheduler can cancel a queued task. An unobserved replacement
            # executor cannot attest dispatch merely by returning a score.
            known = outcome.get("not_run") or "cached" in outcome
            statuses = ["not_dispatched" if known else "unknown"] * trials
        else:
            statuses = [row.get("status", "unknown") for row in rows]
            statuses.extend(["not_dispatched"] * (trials - len(rows)))
            for number, row in enumerate(rows):
                if row.get("status") == "dispatched":
                    usage_by_trial[(tid, number)] = [row.get("usage")]
        for status in statuses:
            counts["trials"][status] += 1
        status = "dispatched" if "dispatched" in statuses else "unknown" if "unknown" in statuses else "not_dispatched"
        counts["tasks"][status] += 1
    totals = harness_usage_totals(usage_by_trial, trials=1)
    usage = {}
    for key in ("input", "output", "calls"):
        usage[key] = None if counts["trials"]["unknown"] else totals[key]
        usage[key + "_reported"] = totals[key + "_reported"]
    return {"version": 1, "source": "actor_backend_dispatch", **counts, "usage": usage}
