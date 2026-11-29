"""Platform-independent study and diagnostic inputs."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Optional, Tuple


class ContractError(ValueError):
    """A missing or inconsistent input must not become a successful no-op."""


@dataclass(frozen=True)
class Evidence:
    task_id: str
    round_index: int
    score: Optional[float]
    events: Tuple[Dict[str, Any], ...] = ()


@dataclass(frozen=True)
class Diagnosis:
    component: Optional[str]
    mechanism: str
    direction: Optional[str]
    hypothesis: str
    evidence_ids: Tuple[str, ...]
    task_id: str
    round_index: int
    status: str


@dataclass(frozen=True)
class EvidenceGroup:
    group_id: str
    component: str
    mechanism: str
    direction: str
    diagnoses: Tuple[Diagnosis, ...]
    representative_task_ids: Tuple[str, ...]
    protected_task_ids: Tuple[str, ...] = ()
    conflicting_group_ids: Tuple[str, ...] = ()


@dataclass(frozen=True)
class StudyResult:
    round_index: int
    score: Optional[float]
    per_task: Dict[str, float]
    comparison_key: str
    usable: bool
    reason: str = ""
