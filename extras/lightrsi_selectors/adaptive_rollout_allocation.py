"""Adaptive Rollout Allocation. Pass this file to --round-task-selector.

HarnessGrad hashes the whole policy on admission and replay. Only native train
history is used. Each task must have exactly one usable initial observation.
"""
from __future__ import annotations

import math
from functools import lru_cache

# Select ceil(N/2) tasks, reserving ceil(K/2) for rotation. Use --output
# to freeze different budgets, including a zero-rotation ablation.
TASKS = None
ROTATION = None
GRID_MIN, GRID_MAX, GRID_POINTS = -5.0, 5.0, 201
HORIZON = 3
COST_WEIGHT = .20
TAU2 = .25


def posterior_variance_schedule(v0, tau2, horizon):
    v = [float(v0)]
    for _ in range(int(horizon)):
        v.append(1.0 / (1.0 / v[-1] + 1.0 / float(tau2)))
    return v


def transition_variances(v0, tau2, horizon):
    v = posterior_variance_schedule(v0, tau2, horizon)
    return [v[n] * v[n] / (v[n] + float(tau2)) for n in range(int(horizon))]


def _grid():
    step = (GRID_MAX - GRID_MIN) / (GRID_POINTS - 1)
    return [GRID_MIN + i * step for i in range(GRID_POINTS)]


def _expect_shifted(arr, sigma, grid):
    h = grid[1] - grid[0]
    if sigma <= 1e-12:
        return list(arr)
    half = max(3, int(math.ceil(5.0 * sigma / h)))
    kernel = [math.exp(-0.5 * ((m * h) / sigma) ** 2) for m in range(-half, half + 1)]
    total = sum(kernel)
    kernel = [k / total for k in kernel]
    n = len(arr)
    out = [0.0] * n
    for i in range(n):
        acc = 0.0
        for mi, m in enumerate(range(-half, half + 1)):
            j = i + m
            if j < 0:
                j = 0
            elif j >= n:
                j = n - 1
            acc += arr[j] * kernel[mi]
        out[i] = acc
    return out


def _root_where_expect_equals(arr, value, grid):
    if arr[0] >= value:
        return grid[0]
    if arr[-1] < value:
        return grid[-1]
    for i in range(1, len(arr)):
        if arr[i] >= value:
            lo, hi = arr[i - 1], arr[i]
            if hi == lo:
                return grid[i]
            frac = (value - lo) / (hi - lo)
            return grid[i - 1] + frac * (grid[i] - grid[i - 1])
    return grid[-1]


def gittins_roots(cost, v0, tau2, horizon, grid=None):
    if cost <= 0:
        raise ValueError("cost must be > 0")
    h = int(horizon)
    if h < 1:
        raise ValueError("horizon must be >= 1")
    grid = grid or _grid()
    sig2 = transition_variances(v0, tau2, h)
    W = [max(d, 0.0) for d in grid]
    roots = [0.0] * h
    for n in range(h - 1, -1, -1):
        A = _expect_shifted(W, math.sqrt(sig2[n]), grid)
        roots[n] = _root_where_expect_equals(A, cost, grid)
        W = [max(0.0, a - cost) for a in A]
    return roots


def gaussian_from_bernoulli(successes, failures, a0=1.0, b0=1.0):
    a = a0 + float(successes)
    b = b0 + float(failures)
    mean = a / (a + b)
    var = a * b / ((a + b) ** 2 * (a + b + 1.0))
    return mean, var, int(round(successes + failures))


@lru_cache(maxsize=8192)
def _threshold(variance):
    return gittins_roots(COST_WEIGHT, variance, TAU2, HORIZON)[0]


def _score(value):
    if type(value) not in (float, int) or not 0 <= value <= 1:
        raise ValueError("expected a finite training score in [0,1]")
    return float(value)


def posterior(values):
    # Sequential accumulation is stable across Python versions using different sums.
    wins = losses = 0.0
    for value in values:
        score = _score(value)
        wins += score
        losses += 1.0 - score
    return gaussian_from_bernoulli(wins, losses)


def budget(size, tasks=None, rotation=None):
    if type(size) is not int or size < 1:
        raise ValueError("empty training pool")
    k = (size + 1) // 2 if tasks is None else tasks
    if type(k) is not int or not 1 <= k <= size:
        raise ValueError("expected 1 <= tasks <= training pool size")
    quota = (k + 1) // 2 if rotation is None else rotation
    if type(quota) is not int or not 0 <= quota <= k:
        raise ValueError("expected 0 <= rotation <= tasks")
    return k, quota


def select(*, round_no, pool, history, h0_source=None, **_):
    """Choose K0 by recency, then K-K0 by a fresh stage-zero Gittins index."""
    if type(round_no) is not int or round_no < 1:
        raise ValueError("selection starts after H0")
    if h0_source is not None and h0_source.get("comparable") is not True:
        raise ValueError("Table 1 requires a measured H0 or a strictly shared measurement")
    if set(history) != set(pool) or len(pool) != len(set(pool)):
        raise ValueError("expected exactly the H0 training pool")
    k, quota = budget(len(pool), TASKS, ROTATION)
    last_seen, index = {}, {}
    for tid in pool:
        visits = history[tid]
        if not visits or visits[0][0] != 0:
            raise ValueError("every training task needs its measured H0 score")
        previous = -1
        for r, _score_value in visits:
            if type(r) is not int or not previous < r < round_no:
                raise ValueError("expected strictly earlier, ordered observations")
            previous = r
        last_seen[tid] = previous
        mean, var, _count = posterior(value for _, value in visits)
        index[tid] = mean - _threshold(var)

    rotated = sorted(pool, key=lambda t: (last_seen[t], t))[:quota]
    others = set(pool).difference(rotated)
    ranked = sorted(others, key=lambda t: (-index[t], t))[: k - quota]
    strata = dict.fromkeys(pool, "unselected")
    strata.update(dict.fromkeys(rotated, "rotation"))
    strata.update(dict.fromkeys(ranked, "gittins"))
    return {"selected": rotated + ranked, "strata": strata}


def _configure():
    import argparse
    import re
    from hashlib import sha256
    from pathlib import Path

    parser = argparse.ArgumentParser(description="Freeze a standalone fixed-budget selector.")
    parser.add_argument("--tasks", type=int, required=True)
    parser.add_argument("--rotation", type=int, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    budget(args.tasks, args.tasks, args.rotation)
    code = Path(__file__).read_text(encoding="utf-8")
    for key, value in (("TASKS", args.tasks), ("ROTATION", args.rotation)):
        code, n = re.subn(rf"^{key} = (None|[0-9]+)$", f"{key} = {value}", code, flags=re.MULTILINE)
        if n != 1:
            parser.error("unrecognized policy template")
    data = code.encode("utf-8")
    if args.output.exists():
        if (
            args.output.is_symlink()
            or not args.output.is_file()
            or args.output.read_bytes() != data
        ):
            parser.error("output exists with different contents, choose a new path")
    else:
        with args.output.open("xb") as out:
            out.write(data)
    print(sha256(data).hexdigest(), args.output)


if __name__ == "__main__":
    _configure()
