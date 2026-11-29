"""Localize explicit component-check observations, not causal responsibility."""
import json
from typing import Sequence, Tuple

from .contracts import ContractError, Diagnosis, Evidence

CHECK_EVENT = "lightrsi.component_check"


def diagnose(evidence: Sequence[Evidence]) -> Tuple[Diagnosis, ...]:
    diagnoses = []
    seen_tasks = set()
    rounds = set()
    for item in evidence:
        if item.task_id in seen_tasks:
            raise ContractError("duplicate diagnostic task")
        seen_tasks.add(item.task_id)
        rounds.add(item.round_index)
        observations = {}
        for index, event in enumerate(item.events):
            if event.get("type") != CHECK_EVENT:
                continue
            fields = ("component", "mechanism", "direction", "hypothesis")
            if any(not isinstance(event.get(key), str) or not event[key].strip() for key in fields):
                raise ContractError("component check requires component, mechanism, direction and hypothesis")
            if event.get("outcome") not in ("pass", "fail"):
                raise ContractError("component check outcome must be pass or fail")
            if (("task_id" in event and event["task_id"] != item.task_id)
                    or ("round_index" in event and (type(event["round_index"]) is not int
                        or event["round_index"] != item.round_index))):
                raise ContractError("component check does not match its evidence")
            key = tuple(event[field] for field in fields) + (event["outcome"],)
            reference = json.dumps([item.round_index, item.task_id, index], separators=(",", ":"))
            observations.setdefault(key, []).append(reference)
        for (component, mechanism, direction, hypothesis, outcome), refs in sorted(observations.items()):
            diagnoses.append(Diagnosis(component, mechanism, direction, hypothesis, tuple(refs),
                                       item.task_id, item.round_index,
                                       "suspected" if outcome == "fail" else "observed_pass"))
        if not observations:
            diagnoses.append(Diagnosis(None, "unknown", None,
                                       "No explicit component-check evidence is available", (),
                                       item.task_id, item.round_index, "unlocalized"))
    if len(rounds) > 1:
        raise ContractError("diagnostic evidence mixes candidate rounds")
    return tuple(sorted(diagnoses, key=lambda d: (d.task_id, d.component or "", d.mechanism,
                                                d.direction or "", d.hypothesis, d.status)))
