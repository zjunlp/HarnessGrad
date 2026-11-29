"""Offline checks for usage, concurrent reservations, and restored state."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import FrozenInstanceError, replace
from decimal import Decimal
import json
from threading import Barrier
import unittest

from extras.lightrsi.accounting import BudgetExceeded, CostLedger, Usage
from extras.lightrsi.contracts import ContractError


DIMENSIONS = ("rollouts", "input_tokens", "output_tokens", "cost_usd", "seconds")
STAGES = ("study", "diagnosis", "grouping", "proposal", "validation", "reuse")


def usage(**values):
    return replace(Usage.zero(), **values)


def summary_cost(ledger):
    return Decimal(ledger.summary()["known_totals"]["cost_usd"])


class AccountingTests(unittest.TestCase):
    def test_default_unknown_is_distinct_from_explicit_zero(self):
        self.assertEqual(Usage().to_dict(), dict.fromkeys(DIMENSIONS))
        zero = Usage.zero()
        self.assertEqual(zero.to_dict(), {
            "rollouts": 0, "input_tokens": 0, "output_tokens": 0,
            "cost_usd": "0", "seconds": "0",
        })
        self.assertNotEqual(zero, Usage())
        with self.assertRaises(FrozenInstanceError):
            zero.rollouts = 1

    def test_decimal_normalization_and_round_trip(self):
        for value in (1, 1.0, "1.00", Decimal("1")):
            with self.subTest(value=value):
                result = Usage(cost_usd=value, seconds=value)
                self.assertIsInstance(result.cost_usd, Decimal)
                self.assertIsInstance(result.seconds, Decimal)
                self.assertEqual(result.cost_usd, Decimal(1))
                self.assertIsInstance(result.to_dict()["cost_usd"], str)
                self.assertEqual(Usage.from_dict(json.loads(json.dumps(result.to_dict()))), result)
        self.assertEqual(Usage(cost_usd=0.1).cost_usd, Decimal("0.1"))
        self.assertEqual(Usage.from_dict(Usage().to_dict()), Usage())

    def test_decimal_budget_point_one_plus_point_two(self):
        ledger = CostLedger(Usage(cost_usd="0.3"))
        self.assertTrue(ledger.reserve("a", "study", Usage(cost_usd=0.1)))
        self.assertTrue(ledger.reserve("b", "proposal", Usage(cost_usd=0.2)))
        with self.assertRaises(BudgetExceeded):
            ledger.reserve("c", "study", Usage(cost_usd="0.0001"))
        ledger.settle("a", Usage(cost_usd=0.1))
        ledger.settle("b", Usage(cost_usd=0.2))
        self.assertEqual(summary_cost(ledger), Decimal("0.3"))
        self.assertTrue(ledger.reserve("free", "reuse", Usage(cost_usd=0)))
        with self.assertRaises(BudgetExceeded):
            ledger.reserve("c", "study", Usage(cost_usd="0.0001"))

    def test_record_preserves_over_limit_unknown_and_zero_actuals(self):
        ledger = CostLedger(Usage(cost_usd="0.1"))
        ledger.record("historical", "study", Usage(cost_usd="0.2"))
        ledger.record("unknown", "diagnosis", Usage())
        ledger.record("free", "reuse", Usage.zero())
        summary = ledger.summary()
        self.assertIsNone(summary["total"]["cost_usd"])
        self.assertEqual(summary["known_totals"]["cost_usd"], "0.2")
        self.assertEqual(summary["overruns"], {"operations": {}, "limits": ["cost_usd"]})
        self.assertTrue(all(entry["reserved"] is None for entry in ledger.to_dict()["entries"]))
        with self.assertRaises(BudgetExceeded):
            ledger.reserve("new", "study", Usage(cost_usd=0))

    def test_record_replay_conflict_and_separation_from_authorization(self):
        ledger = CostLedger()
        actual = usage(cost_usd="0.2")
        ledger.record("seen", "study", actual)
        ledger.record("seen", "study", actual)
        self.assertEqual(summary_cost(ledger), Decimal("0.2"))
        for stage, other in (("reuse", actual), ("study", Usage.zero())):
            with self.assertRaises(ContractError):
                ledger.record("seen", stage, other)
        with self.assertRaises(ContractError):
            ledger.reserve("seen", "study", actual)
        ledger.reserve("paid", "study", actual)
        with self.assertRaises(ContractError):
            ledger.record("paid", "study", actual)
        ledger.settle("paid", actual)
        with self.assertRaises(ContractError):
            ledger.record("paid", "study", actual)
        self.assertEqual(summary_cost(ledger), Decimal("0.4"))

    def test_each_stage_matches_the_actual_only_global_accounting(self):
        ledger = CostLedger()
        expected = {}
        for index, stage in enumerate(STAGES, 1):
            stage_ledger = CostLedger()
            for target in (ledger, stage_ledger):
                target.record(stage + "-known", stage,
                              usage(rollouts=index, input_tokens=index, output_tokens=index,
                                    cost_usd=str(index), seconds=str(index)))
                target.record(stage + "-partial", stage, Usage(rollouts=index, cost_usd="0.1"))
                target.reserve(stage + "-settle", stage, usage(rollouts=0))
                target.settle(stage + "-settle", usage(rollouts=index))
                target.reserve(stage + "-pending", stage, Usage())
            expected[stage] = stage_ledger.summary()
            expected[stage].pop("by_stage")
        summary = ledger.summary()
        self.assertEqual(summary["by_stage"], expected)
        for name in DIMENSIONS:
            stage_values = [Usage.from_dict(expected[stage]["known_totals"]) for stage in STAGES]
            expected_sum = sum(getattr(item, name) for item in stage_values)
            self.assertEqual(getattr(Usage.from_dict(summary["known_totals"]), name), expected_sum)
            stage_unknown = [operation_id for stage in STAGES
                             for operation_id in expected[stage]["unknown_operations"][name]]
            self.assertEqual(summary["unknown_operations"][name], stage_unknown)
            self.assertEqual(summary["total"][name], None if stage_unknown else summary["known_totals"][name])
        self.assertEqual(summary["total"]["rollouts"], 63)
        self.assertEqual(summary["pending_operations"], [stage + "-pending" for stage in STAGES])
        self.assertEqual(set(summary["overruns"]["operations"]), {stage + "-settle" for stage in STAGES})

    def test_same_id_has_exactly_one_authorization(self):
        ledger = CostLedger(Usage(rollouts=1))
        barrier = Barrier(16)

        def reserve_once(_):
            barrier.wait(timeout=10)
            return ledger.reserve("same", "study", Usage(rollouts=1))

        with ThreadPoolExecutor(max_workers=16) as executor:
            results = list(executor.map(reserve_once, range(16)))
        self.assertEqual(results.count(True), 1)
        self.assertEqual(results.count(False), 15)
        self.assertEqual(len(ledger.to_dict()["entries"]), 1)

    def test_pending_unknown_and_settled_entries_round_trip_without_reauthorization(self):
        ledger = CostLedger(Usage(cost_usd=1))
        ledger.reserve("pending", "validation", Usage(cost_usd="0.5"))
        ledger.reserve("settled", "proposal", Usage(cost_usd="0.4"))
        ledger.settle("settled", Usage(cost_usd="0.2"))
        ledger.record("history", "study", Usage(cost_usd=0))
        snapshot = json.loads(json.dumps(ledger.to_dict()))
        restored = CostLedger.from_dict(snapshot)
        self.assertEqual(restored.to_dict(), snapshot)
        self.assertEqual(restored.summary(), ledger.summary())
        self.assertFalse(restored.reserve("pending", "validation", Usage(cost_usd="0.5")))
        self.assertFalse(restored.reserve("settled", "proposal", Usage(cost_usd="0.4")))
        with self.assertRaises(BudgetExceeded):
            restored.reserve("new", "study", Usage(cost_usd="0.4"))
        restored.settle("pending", Usage(cost_usd="0.4"))
        self.assertEqual(summary_cost(restored), Decimal("0.6"))
        self.assertTrue(restored.reserve("new", "study", Usage(cost_usd="0.4")))
        snapshot["limits"]["cost_usd"] = "999"
        snapshot["entries"][0]["reserved"]["cost_usd"] = "999"
        self.assertEqual(restored.limits.cost_usd, Decimal(1))
        self.assertFalse(restored.reserve("pending", "validation", Usage(cost_usd="0.5")))
