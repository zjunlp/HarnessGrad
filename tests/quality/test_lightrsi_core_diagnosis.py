"""Authored component checks; none of these fixtures is a measured diagnosis."""
from dataclasses import replace
import json
import unittest

from extras.lightrsi.contracts import ContractError, Evidence
from extras.lightrsi.diagnosis import CHECK_EVENT, diagnose
from extras.lightrsi.grouping import group_diagnoses


def check(outcome="fail", direction="tighten", **fields):
    return {"type": CHECK_EVENT, "component": "tools.search", "mechanism": "argument_contract",
            "direction": direction, "hypothesis": "authored component-check fixture",
            "outcome": outcome, **fields}


class DiagnosisTests(unittest.TestCase):
    def test_score_does_not_determine_component_responsibility(self):
        evidence = (Evidence("low", 2, 0.0, ({"type": "tool_error"},)),
                    Evidence("missing", 2, None), Evidence("high", 2, 1.0, (check(),)))
        by_task = {d.task_id: d for d in diagnose(evidence)}
        self.assertEqual(by_task["high"].status, "suspected")
        for task in ("low", "missing"):
            self.assertEqual(by_task[task].status, "unlocalized")
            self.assertIsNone(by_task[task].component)
        self.assertEqual(evidence[1].score, None)

    def test_repeated_checks_keep_references_without_extra_task_representatives(self):
        evidence = (Evidence("folder/task", 3, 0.0, (check(), check())),)
        diagnostics = diagnose(evidence)
        self.assertEqual(len(diagnostics), 1)
        self.assertEqual([json.loads(ref) for ref in diagnostics[0].evidence_ids],
                         [[3, "folder/task", 0], [3, "folder/task", 1]])
        self.assertEqual(group_diagnoses(diagnostics)[0].representative_task_ids, ("folder/task",))

    def test_explicit_pass_is_an_observation_not_a_confirmed_fix(self):
        diagnostic = diagnose((Evidence("task", 0, 0.0, (check("pass"),)),))[0]
        self.assertEqual(diagnostic.status, "observed_pass")
        self.assertEqual(group_diagnoses((diagnostic,)), ())

    def test_malformed_or_misbound_checks_fail(self):
        for fields in ({"outcome": "unknown"}, {"component": ""}, {"direction": None},
                       {"hypothesis": False}, {"task_id": "wrong"},
                       {"round_index": 1}, {"round_index": False}):
            with self.subTest(fields=fields), self.assertRaises(ContractError):
                diagnose((Evidence("task", 0, 0.0, (check(**fields),)),))

    def test_candidate_rounds_and_duplicate_tasks_cannot_be_mixed(self):
        first = Evidence("a", 0, 0.0, (check(),))
        for second in (replace(first, task_id="b", round_index=1), first):
            with self.assertRaises(ContractError):
                diagnose((first, second))


class GroupingTests(unittest.TestCase):
    def setUp(self):
        self.evidence = (Evidence("b", 0, 0.0, (check(),)),
                         Evidence("a", 0, 0.0, (check(),)),
                         Evidence("guard", 0, 1.0, (check("pass"),)),
                         Evidence("opposite", 0, 0.0, (check(direction="loosen"),)),
                         Evidence("unknown", 0, None))
        self.diagnostics = diagnose(self.evidence)

    def test_same_component_mechanism_direction_forms_one_group(self):
        groups = group_diagnoses(self.diagnostics)
        by_direction = {g.direction: g for g in groups}
        target = by_direction["tighten"]
        self.assertEqual({d.task_id for d in target.diagnoses}, {"a", "b"})
        self.assertEqual(target.representative_task_ids, ("a",))
        self.assertEqual(target.protected_task_ids, ("guard",))
        self.assertEqual(target.conflicting_group_ids, (by_direction["loosen"].group_id,))
        self.assertNotIn("unknown", {d.task_id for g in groups for d in g.diagnoses})

    def test_representative_budget_does_not_discard_full_evidence(self):
        groups = group_diagnoses(self.diagnostics, representatives_per_group=2)
        target = next(g for g in groups if g.direction == "tighten")
        self.assertEqual(target.representative_task_ids, ("a", "b"))
        self.assertEqual(len(target.diagnoses), 2)

    def test_deterministic_under_evidence_order(self):
        self.assertEqual(group_diagnoses(self.diagnostics),
                         group_diagnoses(tuple(reversed(self.diagnostics))))

    def test_different_mechanisms_and_components_are_not_merged(self):
        evidence = (Evidence("a", 0, 0.0, (check(),)),
                    Evidence("b", 0, 0.0, (check(mechanism="termination"),)),
                    Evidence("c", 0, 0.0, (check(component="prompt"),)))
        self.assertEqual(len(group_diagnoses(diagnose(evidence))), 3)

    def test_invalid_budgets_and_mixed_rounds_fail(self):
        for count in (0, -1, True, 1.5):
            with self.assertRaises(ContractError):
                group_diagnoses(self.diagnostics, representatives_per_group=count)
        with self.assertRaises(ContractError):
            group_diagnoses((self.diagnostics[0], replace(self.diagnostics[1], round_index=1)))


if __name__ == "__main__":
    unittest.main()
