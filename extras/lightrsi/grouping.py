"""Group explicit failure directions; retain guards and unresolved alternatives."""
import hashlib
import json
from typing import Sequence, Tuple

from .contracts import ContractError, Diagnosis, EvidenceGroup


def group_diagnoses(diagnoses: Sequence[Diagnosis], *, representatives_per_group: int = 1
                    ) -> Tuple[EvidenceGroup, ...]:
    if type(representatives_per_group) is not int or representatives_per_group < 1:
        raise ContractError("invalid representative count")
    if len({d.round_index for d in diagnoses}) > 1:
        raise ContractError("groups cannot mix candidate rounds")
    failures = {}
    guards = {}
    for diagnosis in diagnoses:
        if diagnosis.status == "unlocalized":
            continue
        if (diagnosis.status not in ("suspected", "observed_pass")
                or not diagnosis.component or not diagnosis.direction):
            raise ContractError("invalid grouping diagnosis")
        identity = (diagnosis.component, diagnosis.mechanism)
        if diagnosis.status == "observed_pass":
            guards.setdefault(identity, set()).add(diagnosis.task_id)
        else:
            failures.setdefault(identity + (diagnosis.direction,), []).append(diagnosis)
    ids = {key: hashlib.sha256(json.dumps(key, separators=(",", ":")).encode()).hexdigest()
           for key in failures}
    groups = []
    for key, members in sorted(failures.items()):
        members = tuple(sorted(members, key=lambda d: (d.task_id, d.hypothesis, d.evidence_ids)))
        task_ids = sorted({d.task_id for d in members})
        conflicts = tuple(sorted(ids[other] for other in failures
                                 if other[:2] == key[:2] and other != key))
        groups.append(EvidenceGroup(ids[key], *key, members,
                                    tuple(task_ids[:representatives_per_group]),
                                    tuple(sorted(guards.get(key[:2], ()))), conflicts))
    return tuple(groups)
