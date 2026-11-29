"""Observed usage and process-local reservations, not a platform-wide hard budget."""
from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, MAX_EMAX, MIN_EMIN, localcontext
from threading import RLock
from typing import Any, Dict, Optional

from .contracts import ContractError


_DIMENSIONS = ("rollouts", "input_tokens", "output_tokens", "cost_usd", "seconds")
_INTEGER_DIMENSIONS = _DIMENSIONS[:3]
_DECIMAL_DIMENSIONS = _DIMENSIONS[3:]
_STAGES = ("study", "diagnosis", "grouping", "proposal", "validation", "reuse")


class BudgetExceeded(ContractError):
    """A reservation cannot safely fit the configured, locally known limits."""


@dataclass(frozen=True)
class Usage:
    """Nonnegative usage; None means unknown, including in default instances."""

    rollouts: Optional[int] = None
    input_tokens: Optional[int] = None
    output_tokens: Optional[int] = None
    cost_usd: Optional[Decimal] = None
    seconds: Optional[Decimal] = None

    def __post_init__(self) -> None:
        for name in _INTEGER_DIMENSIONS:
            value = getattr(self, name)
            if value is not None and (type(value) is not int or value < 0):
                raise ContractError("expected a nonnegative integer or None: " + name)
        for name in _DECIMAL_DIMENSIONS:
            value = getattr(self, name)
            if value is None:
                continue
            if type(value) not in (int, float, str, Decimal):
                raise ContractError("expected a decimal number or None: " + name)
            try:
                normalized = value if isinstance(value, Decimal) else Decimal(str(value))
            except (InvalidOperation, ValueError, OverflowError) as exc:
                raise ContractError("invalid decimal: " + name) from exc
            if not normalized.is_finite() or normalized < 0:
                raise ContractError("expected a finite nonnegative decimal: " + name)
            object.__setattr__(self, name, normalized)

    @classmethod
    def zero(cls) -> Usage:
        """Explicitly known zero in every dimension."""
        return cls(0, 0, 0, Decimal(0), Decimal(0))

    def to_dict(self) -> dict:
        """JSON-compatible values; decimals are strings, unknowns are null."""
        return {
            name: str(getattr(self, name))
            if name in _DECIMAL_DIMENSIONS and getattr(self, name) is not None
            else getattr(self, name)
            for name in _DIMENSIONS
        }

    @classmethod
    def from_dict(cls, value: dict) -> Usage:
        _require_fields(value, set(_DIMENSIONS), "usage")
        return cls(**value)


def _require_fields(value: Any, fields: set, label: str) -> None:
    if not isinstance(value, dict) or set(value) != fields:
        raise ContractError(label + " fields do not match schema v1")


def _require_usage(value: Any) -> None:
    if not isinstance(value, Usage):
        raise ContractError("expected Usage")


def _require_operation_id(operation_id: Any) -> None:
    if not isinstance(operation_id, str) or not operation_id.strip():
        raise ContractError("operation_id must be a nonempty string")


def _require_identity(operation_id: Any, stage: Any) -> None:
    _require_operation_id(operation_id)
    if not isinstance(stage, str) or stage not in _STAGES:
        raise ContractError("invalid accounting stage")


def _add(left: Any, right: Any) -> Any:
    """Add finite nonnegative values exactly, independent of decimal precision."""
    if not isinstance(left, Decimal):
        return left + right
    lowest_exponent = min(left.as_tuple().exponent, right.as_tuple().exponent)
    highest_digit = max(left.adjusted(), right.adjusted())
    with localcontext() as context:
        context.prec = max(1, highest_digit - lowest_exponent + 2)
        context.Emax = MAX_EMAX
        context.Emin = MIN_EMIN
        return left + right


@dataclass(frozen=True)
class _Entry:
    operation_id: str
    stage: str
    status: str
    reserved: Optional[Usage]
    actual: Optional[Usage]

    def to_dict(self) -> dict:
        return {
            "operation_id": self.operation_id,
            "stage": self.stage,
            "status": self.status,
            "reserved": None if self.reserved is None else self.reserved.to_dict(),
            "actual": None if self.actual is None else self.actual.to_dict(),
        }


class CostLedger:
    """Idempotent usage ledger with atomic, in-process check-and-reserve."""

    def __init__(self, limits: Optional[Usage] = None) -> None:
        if limits is not None:
            _require_usage(limits)
        self._limits = Usage() if limits is None else limits
        self._entries: Dict[str, _Entry] = {}
        self._lock = RLock()

    @property
    def limits(self) -> Usage:
        return self._limits

    def reserve(self, operation_id: str, stage: str, upper_bound: Usage) -> bool:
        """Return True only for a new authorization; exact replays return False."""
        _require_identity(operation_id, stage)
        _require_usage(upper_bound)
        with self._lock:
            existing = self._entries.get(operation_id)
            if existing is not None:
                if existing.stage == stage and existing.reserved == upper_bound:
                    return False
                raise ContractError("conflicting operation_id: " + operation_id)
            for name in _DIMENSIONS:
                limit = getattr(self._limits, name)
                if limit is None:
                    continue
                candidate = getattr(upper_bound, name)
                if candidate is None:
                    raise BudgetExceeded("unknown reservation bound: " + name)
                committed = getattr(Usage.zero(), name)
                for entry in self._entries.values():
                    usage = entry.actual if entry.status == "settled" else entry.reserved
                    value = getattr(usage, name)
                    if value is None:
                        raise BudgetExceeded("unknown committed usage: " + name)
                    committed = _add(committed, value)
                if _add(committed, candidate) > limit:
                    raise BudgetExceeded("reservation exceeds limit: " + name)
            self._entries[operation_id] = _Entry(
                operation_id, stage, "reserved", upper_bound, None
            )
            return True

    def settle(self, operation_id: str, actual: Usage) -> None:
        """Persist actual usage even if unknown or above the bound or limits."""
        _require_operation_id(operation_id)
        _require_usage(actual)
        with self._lock:
            entry = self._entries.get(operation_id)
            if entry is None or entry.reserved is None:
                raise ContractError("settle requires a reserved operation_id")
            if entry.status == "settled":
                if entry.actual == actual:
                    return
                raise ContractError("conflicting actual usage: " + operation_id)
            self._entries[operation_id] = _Entry(
                operation_id, entry.stage, "settled", entry.reserved, actual
            )

    def record(self, operation_id: str, stage: str, actual: Usage) -> None:
        """Record already-observed usage; this never authorizes an execution."""
        _require_identity(operation_id, stage)
        _require_usage(actual)
        with self._lock:
            existing = self._entries.get(operation_id)
            if existing is not None:
                if (existing.stage == stage and existing.status == "settled"
                        and existing.reserved is None and existing.actual == actual):
                    return
                raise ContractError("conflicting operation_id: " + operation_id)
            self._entries[operation_id] = _Entry(
                operation_id, stage, "settled", None, actual
            )

    def to_dict(self) -> dict:
        with self._lock:
            return {
                "schema_version": 1,
                "limits": self._limits.to_dict(),
                "entries": [entry.to_dict() for entry in self._entries.values()],
            }

    @classmethod
    def from_dict(cls, value: dict) -> CostLedger:
        """Strictly restore, preserving unknowns, pending work and actual overruns."""
        _require_fields(value, {"schema_version", "limits", "entries"}, "ledger")
        if type(value["schema_version"]) is not int or value["schema_version"] != 1:
            raise ContractError("unsupported accounting schema")
        if not isinstance(value["entries"], list):
            raise ContractError("entries must be a list")
        ledger = cls(Usage.from_dict(value["limits"]))
        fields = {"operation_id", "stage", "status", "reserved", "actual"}
        for raw in value["entries"]:
            _require_fields(raw, fields, "entry")
            operation_id, stage, status = raw["operation_id"], raw["stage"], raw["status"]
            _require_identity(operation_id, stage)
            if not isinstance(status, str) or status not in ("reserved", "settled"):
                raise ContractError("invalid entry status")
            if operation_id in ledger._entries:
                raise ContractError("duplicate operation_id: " + operation_id)
            reserved = None if raw["reserved"] is None else Usage.from_dict(raw["reserved"])
            actual = None if raw["actual"] is None else Usage.from_dict(raw["actual"])
            if status == "reserved" and (reserved is None or actual is not None):
                raise ContractError("reserved entry needs a bound and no actual usage")
            if status == "settled" and actual is None:
                raise ContractError("settled entry needs actual usage")
            if reserved is not None:
                for name in _DIMENSIONS:
                    if getattr(ledger._limits, name) is not None and getattr(reserved, name) is None:
                        raise ContractError("unknown bounded reservation dimension: " + name)
            # Actual overruns must survive restoration without re-running admission.
            ledger._entries[operation_id] = _Entry(operation_id, stage, status, reserved, actual)
        return ledger

    def summary(self) -> dict:
        with self._lock:
            entries = list(self._entries.values())
            result = self._aggregate(entries)
            known = Usage.from_dict(result["known_totals"])
            result["overruns"]["limits"] = [
                name for name in _DIMENSIONS
                if getattr(self._limits, name) is not None
                and getattr(known, name) > getattr(self._limits, name)
            ]
            result["by_stage"] = {
                stage: self._aggregate([entry for entry in entries if entry.stage == stage])
                for stage in _STAGES
            }
            return result

    @staticmethod
    def _known_usage(entries: list) -> Usage:
        zero = Usage.zero()
        values = {name: getattr(zero, name) for name in _DIMENSIONS}
        for entry in entries:
            if entry.status == "settled":
                for name in _DIMENSIONS:
                    value = getattr(entry.actual, name)
                    if value is not None:
                        values[name] = _add(values[name], value)
        return Usage(**values)

    @classmethod
    def _aggregate(cls, entries: list) -> dict:
        known = cls._known_usage(entries)
        unknown = {
            name: [entry.operation_id for entry in entries
                   if entry.status == "settled" and getattr(entry.actual, name) is None]
            for name in _DIMENSIONS
        }
        total = Usage(**{
            name: None if unknown[name] else getattr(known, name) for name in _DIMENSIONS
        })
        operations = {}
        for entry in entries:
            if entry.status == "settled" and entry.reserved is not None:
                exceeded = [
                    name for name in _DIMENSIONS
                    if getattr(entry.actual, name) is not None
                    and getattr(entry.reserved, name) is not None
                    and getattr(entry.actual, name) > getattr(entry.reserved, name)
                ]
                if exceeded:
                    operations[entry.operation_id] = exceeded
        return {
            "total": total.to_dict(),
            "known_totals": known.to_dict(),
            "unknown_operations": unknown,
            "pending_operations": [entry.operation_id for entry in entries if entry.status == "reserved"],
            "overruns": {"operations": operations, "limits": []},
        }
