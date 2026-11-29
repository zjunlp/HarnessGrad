"""Method-agnostic study-evaluation planning. This module does not run methods.

Reuse is an explicit capability supplied by the host. A matching key is necessary,
not sufficient: the host must also re-admit the original measurement receipt.
"""
from dataclasses import dataclass
import math
from typing import Any, Callable, Mapping, Optional, Sequence, Tuple

from .contracts import ContractError, EvidenceGroup, StudyResult


@dataclass(frozen=True)
class MeasurementKey:
    """Opaque identities captured by the host, not inferred from method output."""
    run_id: str
    run_seed: str
    candidate: str
    task_id: str
    trials: int
    evaluation_context: str

    def __post_init__(self):
        for field in ('run_id', 'run_seed', 'candidate', 'task_id', 'evaluation_context'):
            if not isinstance(getattr(self, field), str) or not getattr(self, field):
                raise ContractError('missing measurement identity: ' + field)
        if type(self.trials) is not int or self.trials < 1:
            raise ContractError('invalid trial count')


@dataclass(frozen=True)
class MeasurementReceipt:
    key: MeasurementKey
    source_round: int
    receipt_id: str
    complete: bool
    side: str = 'training'

    def __post_init__(self):
        if not isinstance(self.key, MeasurementKey):
            raise ContractError('invalid measurement key')
        if type(self.source_round) is not int or self.source_round < 0:
            raise ContractError('invalid source round')
        if not isinstance(self.receipt_id, str) or not self.receipt_id:
            raise ContractError('missing receipt identity')
        if type(self.complete) is not bool:
            raise ContractError('invalid receipt completeness')


@dataclass(frozen=True)
class EvaluationDecision:
    action: str
    reason: str
    source_round: Optional[int] = None
    receipt_id: Optional[str] = None


def plan_evaluation(key: MeasurementKey, current_round: int,
                    receipts: Sequence[MeasurementReceipt], *, mode: str,
                    fresh: bool = False,
                    admit: Optional[Callable[[MeasurementReceipt], bool]] = None) -> EvaluationDecision:
    """Select fresh evaluation or a prior receipt without changing the RSI method.

    The caller owns execution, score accounting, run visibility, provenance and
    atomic persistence. `admit` must perform the platform's current admission
    checks; an exception fails closed. This function does not validate a score.
    """
    if not isinstance(key, MeasurementKey):
        raise ContractError('invalid target measurement key')
    if type(current_round) is not int or current_round < 0:
        raise ContractError('invalid current round')
    if mode not in ('off', 'light') or type(fresh) is not bool:
        raise ContractError('invalid overlay configuration')
    if mode == 'off':
        return EvaluationDecision('measure', 'overlay_disabled')
    if fresh:
        return EvaluationDecision('measure', 'fresh_requested')
    if admit is None:
        return EvaluationDecision('measure', 'host_admission_unavailable')
    matches = [r for r in receipts if isinstance(r, MeasurementReceipt)
               and r.key == key and r.side == 'training' and r.complete
               and r.source_round < current_round]
    for receipt in sorted(matches, key=lambda item: item.source_round, reverse=True):
        try:
            admitted = admit(receipt) is True
        except Exception:
            admitted = False
        if admitted:
            return EvaluationDecision('reuse', 'admitted_identical_measurement',
                                      receipt.source_round, receipt.receipt_id)
    return EvaluationDecision('measure', 'no_admitted_measurement')


def evaluate_with_overlay(key: MeasurementKey, current_round: int,
                          receipts: Sequence[MeasurementReceipt], *, mode: str,
                          fresh: bool, admit: Optional[Callable[[MeasurementReceipt], bool]],
                          measure: Callable[[MeasurementKey], Any],
                          reuse: Callable[[str], Any]) -> Tuple[EvaluationDecision, Any]:
    """Dispatch to host callbacks; never manufacture a score or hide host errors.

    The host owns receipt validation and must atomically resolve a reused receipt
    against the same identity at the point of use. This callback interface does
    not itself provide caching, persistence, or an isolation boundary.
    """
    decision = plan_evaluation(key, current_round, receipts, mode=mode, fresh=fresh, admit=admit)
    if decision.action == 'reuse':
        return decision, reuse(decision.receipt_id)
    return decision, measure(key)


@dataclass(frozen=True)
class EvaluationStage:
    name: str
    task_ids: Tuple[str, ...]


@dataclass(frozen=True)
class StudyProgress:
    action: str
    reason: str
    remaining_task_ids: Tuple[str, ...]


def plan_study(task_ids: Sequence[str], groups: Sequence[EvidenceGroup] = (), *,
               target_group_ids: Sequence[str] = ()) -> Tuple[EvaluationStage, ...]:
    if not task_ids or any(not isinstance(task, str) or not task for task in task_ids):
        raise ContractError("study planning requires a nonempty task roster")
    roster = tuple(sorted(task_ids))
    if len(set(roster)) != len(roster):
        raise ContractError("duplicate study task")
    by_id = {group.group_id: group for group in groups}
    if len(by_id) != len(groups):
        raise ContractError("duplicate evidence group")
    targets = set(target_group_ids)
    if not targets <= set(by_id):
        raise ContractError("unknown target evidence group")
    for group in groups:
        referenced = (set(group.representative_task_ids) | set(group.protected_task_ids)
                      | {d.task_id for d in group.diagnoses})
        if not referenced <= set(roster) or not set(group.conflicting_group_ids) <= set(by_id):
            raise ContractError("evidence group references unavailable study evidence")
    if not targets:
        return (EvaluationStage("full", roster),)
    targeted = set()
    guards = set()
    for group_id in sorted(targets):
        group = by_id[group_id]
        targeted.update(group.representative_task_ids)
        guards.update(group.protected_task_ids)
        for other_id in group.conflicting_group_ids:
            other = by_id[other_id]
            guards.update(other.representative_task_ids)
            guards.update(other.protected_task_ids)
    guards -= targeted
    remaining = set(roster) - targeted - guards
    return tuple(EvaluationStage(name, tuple(sorted(tasks)))
                 for name, tasks in (("targeted", targeted), ("regression", guards),
                                     ("remaining", remaining)) if tasks)


def assess_progress(parent: StudyResult, candidate_round: int, observed: Mapping[str, float],
                    comparison_key: str, *, valid: bool) -> StudyProgress:
    """Partial evidence can reject, never accept; full coverage returns to selection."""
    if type(candidate_round) is not int or candidate_round <= parent.round_index:
        raise ContractError("candidate progress must follow its parent")
    if type(valid) is not bool or not isinstance(observed, Mapping):
        raise ContractError("invalid study progress")
    remaining = tuple(sorted(set(parent.per_task) - set(observed)))
    reason = None
    if not parent.usable:
        reason = "incumbent_measurement_unavailable"
    elif not valid:
        reason = "candidate_measurement_unavailable"
    elif parent.comparison_key != comparison_key:
        reason = "measurement_identity_changed"
    elif not set(observed) <= set(parent.per_task):
        reason = "task_roster_changed"
    elif any(type(value) not in (int, float) or not math.isfinite(value) for value in observed.values()):
        reason = "candidate_measurement_unavailable"
    elif any(value < parent.per_task[task] for task, value in observed.items()):
        reason = "observed_task_regression"
    if reason:
        return StudyProgress("reject", reason, remaining)
    return StudyProgress("continue" if remaining else "finalize",
                         "incomplete_study" if remaining else "full_study_requires_selection", remaining)
