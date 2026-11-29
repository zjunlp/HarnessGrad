"""Six training-task selection policies with an injected model provider."""

import random
import re


def summarize_behavior(rows):
    """Reduce decoded trace rows for one measured task to aggregate statistics."""
    steps = commands = nonzero = 0
    tools = set()
    submitted = rejected = nudged = False
    for row in rows:
        if "step" in row:
            try:
                steps = max(steps, int(row["step"]) + 1)
            except (TypeError, ValueError, OverflowError):
                pass
        if "command" in row:
            commands += 1
            nonzero += row.get("exit") not in (0, None)
            words = str(row.get("command") or "").split()
            if words:
                tools.add(words[0])
        nudged |= "finish_nudge" in row
        submitted |= row.get("submitted") is True
        rejected |= "submit_rejected" in row
    return {
        "steps": steps, "commands": commands, "tools": sorted(tools),
        "errors": {"nonzero_exit": nonzero},
        "termination": "submitted" if submitted else "submit_rejected" if rejected else "nudged" if nudged else "unknown",
    }


def _request(arm, pool, target, statements, scores, last_seen, behavior, change):
    dynamic = arm in ("A4", "A6")
    with_behavior = arm in ("A5", "A6")
    budget = {"target": target, "min": 30 if dynamic else target, "max": 70 if dynamic else target}
    tasks = []
    for tid in pool:
        task = {"id": tid, "statement": statements.get(tid, "")[:220]}
        history = scores.get(tid) or []
        if history and history[-1] is not None:
            task["last_score"] = history[-1]
        if (history or with_behavior) and last_seen.get(tid) is not None:
            task["last_round"] = last_seen[tid]
        if with_behavior:
            stats = behavior.get(tid) or {}
            if stats.get("steps") is not None:
                task["steps"] = stats["steps"]
            if stats.get("tools"):
                task["tools"] = stats["tools"][:5]
            if "nonzero_exit" in (stats.get("errors") or {}):
                task["errors"] = {"nonzero_exit": stats["errors"]["nonzero_exit"]}
            if stats.get("termination"):
                task["termination"] = stats["termination"]
        tasks.append(task)
    request = {"tasks": tasks, "budget": budget}
    if with_behavior and change and change.get("files"):
        request["change"] = {"files": [
            {k: f.get(k) for k in ("path", "added", "removed")} for f in change["files"][:4]
        ]}
    return request


def _parse_reply(reply):
    """Structured replies support arbitrary task IDs. Text uses the original line format."""
    if "ids" in reply:
        if not isinstance(reply["ids"], list):
            raise ValueError("ids must be a list")
        declared = reply.get("budget")
        if declared is not None and type(declared) is not int:
            raise ValueError("budget must be an integer")
        return reply["ids"], declared
    raw_ids = []
    declared = None
    for line in reply["text"].splitlines():
        match = re.match(r"\s*N\s*=\s*(\d+)", line)
        if match and declared is None:
            declared = int(match.group(1))
            continue
        raw_ids.extend(re.findall(r"[A-Za-z0-9_.()\-]+/\d+", line))
    return raw_ids, declared


def _correct(raw_ids, target, pool, pad_seed):
    members = set(pool)
    distinct = set()
    ordered = []
    invalid = duplicates = 0
    for tid in raw_ids:
        if not isinstance(tid, str) or tid not in members:
            invalid += 1
        elif tid in distinct:
            duplicates += 1
        else:
            distinct.add(tid)
            ordered.append(tid)
    selected = ordered[:target]
    padding = []
    if selected and len(selected) < target:
        remaining = [tid for tid in pool if tid not in distinct]
        random.Random(pad_seed).shuffle(remaining)
        padding = remaining[:target - len(selected)]
    return selected + padding, {
        "invalid_dropped": invalid, "duplicates_dropped": duplicates,
        "truncated": len(ordered) - len(selected), "padded": len(padding),
    }


class NoUsableIDs(RuntimeError):
    """The provider completed without a valid task ID. Its usage is still available."""

    def __init__(self, usage, message="selector returned no usable ids"):
        super().__init__(message)
        self.usage = usage


def choose_tasks(arm, round_no, pool, *, seed, statements=None, scores=None, last_seen=None,
                 behavior=None, change=None, provider=None, fixed_n=50):
    """Return ordered IDs and a decision receipt for one round on an ordered, unique pool.

    scores maps task IDs to score lists in chronological order. behavior maps IDs to
    aggregates from summarize_behavior. change may contain a files list for the candidate.
    The provider accepts one structured request and returns ids with an optional budget,
    or text in the historical line format. Either response may include usage.
    """
    if arm not in ("A1", "A2", "A3", "A4", "A5", "A6"):
        raise ValueError("unknown selection arm")
    pool = list(pool)
    if len(set(pool)) != len(pool):
        raise ValueError("expected unique pool IDs")
    if type(fixed_n) is not int or fixed_n < 1:
        raise ValueError("fixed_n must be a positive integer")
    round_no = int(round_no)
    round_seed = seed * 1000 + round_no
    receipt = {"arm": arm, "round": round_no}
    if arm in ("A1", "A2"):
        sample_seed = seed if arm == "A1" or round_no == 1 else round_seed
        n = min(fixed_n, len(pool))
        selected = random.Random(sample_seed).sample(pool, n)
        receipt.update(decided_by="random", seed=sample_seed, requested_n=n, executed_n=n,
                       duplicates_dropped=0, truncated=0, padded=0)
        if arm == "A2":
            receipt["paired_with_a1"] = round_no == 1
        return selected, receipt

    if provider is None:
        raise ValueError("model selection requires a provider")
    dynamic = arm in ("A4", "A6")
    target = 50 if dynamic else fixed_n
    request = _request(arm, pool, target, statements or {}, scores or {}, last_seen or {},
                       behavior or {}, change)
    reply = provider(request)
    if not isinstance(reply, dict):
        raise NoUsableIDs({}, "selector response must be a mapping")
    usage = reply.get("usage") or {}
    try:
        raw_ids, declared = _parse_reply(reply)
    except (ValueError, TypeError, KeyError, AttributeError) as exc:
        raise NoUsableIDs(usage, "invalid selector response") from exc
    if dynamic and declared is not None:
        target = max(30, min(70, declared))
    selected, counters = _correct(raw_ids, target, pool, round_seed + 7)
    if not selected:
        raise NoUsableIDs(usage)
    decided = len(selected) - counters["padded"]
    receipt.update(decided_by="model", requested_n=target, executed_n=len(selected),
                   declared_n=declared, model_decided=decided,
                   model_share=round(decided / len(selected), 3), usage=usage, **counters)
    return selected, receipt
