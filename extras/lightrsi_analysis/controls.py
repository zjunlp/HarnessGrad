"""Offline comparisons of normalized native training scores from a single run.

Supply ordered native curve points. The caller chooses a run with unchanged scoring
conditions. These functions read in-memory records and return structured results.
"""

CHANGE_TOLERANCE = 1e-9
FULL_SCORE = 0.999


def _score(value):
    return type(value) in (int, float) and 0 <= value <= 1


def _roster(ids):
    if not isinstance(ids, (list, tuple)) or not ids:
        raise ValueError("a nonempty task roster is required")
    if not all(isinstance(key, str) and key for key in ids) or len(set(ids)) != len(ids):
        raise ValueError("task identifiers must be unique nonempty strings")
    return set(ids)


def _scores(point):
    if point.get("side") != "train" or point.get("score_kind") != "training":
        raise ValueError("explicit training-side scores required")
    if point.get("measured_by_platform") is not True or point.get("unmeasured"):
        raise ValueError("unmeasured round")
    if (point.get("reused_from") is not None or point.get("shared_from")
            or point.get("cached_tasks") or point.get("n_cached")):
        raise ValueError("reused measurement")
    if point.get("integrity_status"):
        raise ValueError("round has an integrity flag")
    values = point.get("per_task")
    if not isinstance(values, dict) or not values:
        raise ValueError("missing per-task scores")
    if not all(isinstance(k, str) and k and _score(v) for k, v in values.items()):
        raise ValueError("invalid task identifier or score")
    invalid = point.get("invalid", {})
    if not isinstance(invalid, dict) or invalid.keys() & values.keys():
        raise ValueError("inconsistent invalid-task record")
    failed = point.get("harness_failed") or {}
    if not isinstance(failed, dict):
        raise ValueError("malformed harness failure evidence")
    return {tid: score for tid, score in values.items()
            if score != 0 or not (point.get("startup_failure") or tid in failed)}


def _history(points):
    """Validate the supplied consecutive slice. Its first round may be nonzero."""
    if not points:
        raise ValueError("empty history")
    if not all(isinstance(point, dict) for point in points):
        raise ValueError("expected curve points")
    run = points[0].get("run_id")
    if not isinstance(run, str) or not run:
        raise ValueError("missing run identifier")
    start = points[0].get("round")
    scores = []
    for offset, point in enumerate(points):
        number = point.get("round")
        if type(number) is not int or number < 0 or number != start + offset:
            raise ValueError("round numbers must be consecutive")
        if point.get("run_id") != run:
            raise ValueError("rounds belong to different runs")
        scores.append(_scores(point))
    return scores


def _changed(previous, current):
    return sorted(key for key in previous.keys() & current.keys()
                  if abs(current[key] - previous[key]) > CHANGE_TOLERANCE)


def aligned_changes(points):
    """Describe paired score changes in the last transition of this history slice.

    Failure age counts rounds since the most recent observed sub-full score in
    the supplied earlier points. A null age means none was observed in the slice.
    A transition is descriptive evidence and alone cannot establish edit causality.
    """
    if len(points) < 2:
        raise ValueError("two rounds required")
    history = _history(points)
    previous, current = history[-2:]
    changes = []
    for key in _changed(previous, current):
        age = next((i for i, scores in enumerate(reversed(history[:-1]), start=1)
                    if key in scores and scores[key] < FULL_SCORE), None)
        changes.append({"task": key, "before": previous[key], "after": current[key],
                        "rounds_since_observed_failure": age})
    return {"rounds": [points[-2]["round"], points[-1]["round"]],
            "paired_count": len(previous.keys() & current.keys()), "changes": changes}


def select_probe(previous_point, current_point, count=5):
    """Prioritize changed, then sub-full, then other paired tasks in lexical order."""
    if type(count) is not int or count < 0:
        raise ValueError("count must be a nonnegative integer")
    previous, current = _history([previous_point, current_point])
    paired = sorted(previous.keys() & current.keys())
    changed = _changed(previous, current)
    failing = [key for key in paired if current[key] < FULL_SCORE]
    selected = {}
    sources = {}
    for source, pool in (("changed", changed), ("sub_full", failing), ("stable", paired)):
        before = len(selected)
        for key in pool:
            if len(selected) >= count:
                break
            selected.setdefault(key, source)
        sources[source] = len(selected) - before
    return {"rounds": [previous_point["round"], current_point["round"]],
            "selected": list(selected), "sources": sources, "paired_count": len(paired),
            "changed_available": len(changed), "sub_full_available": len(failing)}


def stopping_decision(points, expected_tasks, patience=3):
    """Find the first qualifying round from baseline on a prespecified fixed roster.

    Use the platform aggregate, whose denominator depends on its scoring policy.
    Missing, reused or incomplete history makes the decision unavailable.
    """
    if type(patience) is not int or patience < 1:
        raise ValueError("patience must be a positive integer")
    expected = _roster(expected_tasks)
    try:
        history = _history(points)
        if points[0]["round"] != 0:
            raise ValueError("baseline round required")
        for point, scores in zip(points, history):
            sampling = point.get("sampling")
            if not isinstance(sampling, dict) or _roster(sampling.get("task_ids")) != expected:
                raise ValueError("planned task roster differs from expected tasks")
            if (scores.keys() != expected or point.get("invalid") or point.get("n_invalid")
                    or point.get("n_unmeasured")):
                raise ValueError("incomplete task measurements")
            count = point.get("n_scored")
            if type(count) is not int or count != len(expected):
                raise ValueError("inconsistent scored task count")
            if not _score(point.get("score")):
                raise ValueError("missing or invalid aggregate score")
    except ValueError as exc:
        return {"status": "unavailable", "stop": False, "reason": str(exc)}

    best = -1
    best_round = 0
    seen_full = set()
    quiet = 0
    for point, scores in zip(points, history):
        full = {key for key, value in scores.items() if value >= FULL_SCORE}
        improved = point["score"] > best
        if improved:
            best, best_round = point["score"], point["round"]
        quiet = 0 if improved or full - seen_full else quiet + 1
        seen_full.update(full)
        if quiet >= patience:
            return {"status": "stop", "stop": True, "round": point["round"],
                    "best_round": best_round, "quiet_rounds": quiet}
    return {"status": "continue", "stop": False, "round": points[-1]["round"],
            "best_round": best_round, "quiet_rounds": quiet}
