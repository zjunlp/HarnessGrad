"""One Update Accumulation batch. No rollout or parent selection here."""

import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from .trees import delta, digest, require

INSTRUCTIONS = """
## Update Accumulation
The working tree contains the last accepted edits in this batch. Use the
parent's training evidence and earlier outcomes below. Make ONE additional
general repair directly in this tree. Leave it unchanged if there is no
supported repair. Do not submit local tests as harness files.
For an edit, write artifacts/item.json with this schema:
{"behavior_id":"short label",
 "target_check":{"name":"target","code":"Python source"},
 "normal_checks":[{"name":"preserve","code":"Python source"}],
 "cross_boundary_check":null, "needs_environment":false}
Each check is a standalone Python program run at the source root, read-only
and offline, with no evidence directory or credentials. Use assertions on
actual behavior. The target must fail before the edit and pass after it.
Preservation checks must pass on both. An optional interaction check has
the same name/code format and must pass after the edit. Previous accepted
checks must still pass. Mark needs_environment true to close the batch
after local acceptance if further edits should wait for rollout feedback.
Do not repeat a rejected edit. Address its failure or try another repair.
"""


def parse(reply):
    """Decode the editor's separate, frozen check artifact exactly once."""
    data = (reply.get("artifacts") or {}).get("item.json")
    if not isinstance(data, str):
        raise ValueError("missing item.json")
    try:
        item = json.loads(data)
    except (ValueError, RecursionError) as exc:
        raise ValueError("malformed item.json") from exc
    require(isinstance(item, dict), "expected an item object")
    key = item.get("behavior_id")
    require(isinstance(key, str) and key.strip(), "missing behavior_id")
    need = item.get("needs_environment", False)
    require(type(need) is bool, "invalid needs_environment")
    normal = item.get("normal_checks")
    require(isinstance(normal, list) and normal, "missing preservation checks")
    target = item.get("target_check")
    cross = item.get("cross_boundary_check")
    checks = [target, *normal] + ([] if cross is None else [cross])
    for c in checks:
        require(
            isinstance(c, dict)
            and all(
                isinstance(c.get(k), str) and c[k].strip() for k in ("code", "name")
            ),
            "invalid check",
        )
    return key[:96], need, target, normal, checks


def accumulate(*, parent, ask, apply_edits, check, cli, workspace, audit, attempts=3):
    """Return one final native edit sequence relative to the chosen parent."""
    require(type(attempts) is int and 1 <= attempts <= 3, "invalid attempt limit")
    current = Path(parent)
    accepted, retained, history = [], [], []
    batch = {"initial_sha256": digest(current, cli), "attempts": history}
    last = {}
    with TemporaryDirectory(prefix="ua-", dir=workspace) as folder:
        for j in range(1, attempts + 1):
            prompt = INSTRUCTIONS + f"\nAttempt {j} of {attempts}. Earlier outcomes:\n"
            prompt += json.dumps(history, ensure_ascii=True)
            reply = ask(current, prompt, last.get("execution"))
            row = {"attempt": j}
            history.append(row)
            if "execution" in reply:
                row["editor_call"] = reply["execution"]["call"]
            if "no_change" in reply or not reply.get("files"):
                row.update(outcome="no_proposal")
                continue
            try:
                key, close, target, normal, checks = parse(reply)
            except ValueError as exc:
                row.update(outcome="invalid_artifact", why=str(exc))
                continue
            frozen = json.dumps(checks, sort_keys=True).encode()
            row.update(behavior=key, checks_sha256=hashlib.sha256(frozen).hexdigest())
            before = check(current, target)["status"]
            if before != "fail":
                row.update(
                    outcome="no_visible_failure"
                    if before == "pass"
                    else "invalid_target"
                )
                continue
            trial = Path(folder) / f"attempt{j}"
            changed, _, _ = apply_edits(current, trial, reply["files"])
            if not changed or digest(current, cli) == digest(trial, cli):
                row.update(outcome="unusable_edit")
                continue
            failed = []
            for phase, tree, group in (
                ("preserve", current, normal),
                ("new", trial, checks),
                ("retained", trial, retained),
            ):
                for c in group:
                    status = check(tree, c)["status"]
                    if status != "pass":
                        failed.append([phase, c["name"][:96], status])
            if failed:
                row.update(outcome="rejected", failed=failed[:6])
                continue
            last = reply
            current = trial
            retained.extend(checks)
            accepted.append(j)
            row.update(outcome="accepted", needs_environment=close)
            if close:
                break
        failed = [
            c["name"][:96] for c in retained if check(current, c)["status"] != "pass"
        ]
        edits = delta(parent, current, cli) if accepted and not failed else []
        batch.update(
            accepted=accepted,
            submitted=len(accepted) if edits else 0,
            final_failed=failed,
            final_sha256=digest(current, cli),
        )
        audit(batch)
        if not edits:
            return {
                "no_change": "UA final check failed" if failed else "no verified change"
            }
        # Keep the host's declaration / proposal card and the last accepted editor receipt.
        return {
            **last,
            "files": edits,
            "hypothesis": f"UA retained {len(accepted)} edits",
        }
