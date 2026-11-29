import unittest

from extras.lightrsi_analysis.controls import aligned_changes, select_probe, stopping_decision


def point(number, scores):
    """Construct a fresh training point with an artificial arithmetic mean."""
    return {"run_id": "synthetic", "round": number, "side": "train", "score_kind": "training",
            "per_task": scores, "score": sum(scores.values()) / len(scores),
            "n_scored": len(scores), "sampling": {"task_ids": list(scores)},
            "measured_by_platform": True}


class AnalysisControlsTests(unittest.TestCase):
    def test_alignment_matches_ids_and_observed_failure_age(self):
        rows = [point(2, {"a": 0.1, "b": 1, "c": 1}),
                point(3, {"b": 1, "a": 1, "c": 0.5, "old": 0}),
                point(4, {"c": 1, "new": 1, "b": 0.5, "a": 0.5})]
        result = aligned_changes(rows)
        self.assertEqual(result["rounds"], [3, 4])
        self.assertEqual(result["paired_count"], 3)
        self.assertEqual(result["changes"], [
            {"task": "a", "before": 1, "after": 0.5, "rounds_since_observed_failure": 2},
            {"task": "b", "before": 1, "after": 0.5, "rounds_since_observed_failure": None},
            {"task": "c", "before": 0.5, "after": 1, "rounds_since_observed_failure": 1}])

    def test_probe_priority_counts_overlaps_and_ties(self):
        before = point(0, {"a": 1, "x": 1, "c": 0.2, "b": 0, "d": 0, "e": 0})
        after = point(1, {"e": 1, "d": 0.5, "b": 0, "c": 0.2, "a": 1, "y": 0})
        result = select_probe(before, after)
        self.assertEqual(result["selected"], ["d", "e", "b", "c", "a"])
        self.assertEqual(result["sources"], {"changed": 2, "sub_full": 2, "stable": 1})
        self.assertEqual((result["paired_count"], result["changed_available"],
                          result["sub_full_available"]), (5, 2, 3))
        self.assertEqual(select_probe(before, after, 1)["selected"], ["d"])
        self.assertEqual(select_probe(before, after, 10)["selected"], result["selected"])
        self.assertEqual(select_probe(before, after, 0)["selected"], [])

    def test_change_tolerance_and_disjoint_rosters(self):
        a, b = point(0, {"x": 0.5}), point(1, {"x": 0.5 + 1e-10})
        self.assertEqual(aligned_changes([a, b])["changes"], [])
        self.assertEqual(select_probe(a, b)["changed_available"], 0)
        other = point(1, {"y": 0})
        self.assertEqual(aligned_changes([a, other])["paired_count"], 0)
        self.assertEqual(select_probe(a, other)["selected"], [])

    def test_exam_and_nonconsecutive_records_refused(self):
        baseline = point(0, {"x": 0})
        for override in ({"side": "eval"}, {"score_kind": "exam"}, {"round": 2},
                         {"round": False}, {"run_id": "another"}, {"per_task": {"x": True}}):
            current = dict(point(1, {"x": 1}), **override)
            with self.subTest(override=override):
                with self.assertRaises(ValueError):
                    aligned_changes([baseline, current])
                with self.assertRaises(ValueError):
                    select_probe(baseline, current)

    def test_new_best_or_first_full_resets_consecutive_rounds(self):
        # A new full task at round 2 changes the reset point despite the tied mean.
        pairs = [(0.5, 0.5), (0.5, 0.5), (0.001, 0.999), (0.5, 0.5),
                 (0.6, 0.6), (0.001, 0.999), (0.5, 0.5), (1, 1)]
        rows = [point(i, {"a": a, "b": b}) for i, (a, b) in enumerate(pairs)]
        self.assertEqual(stopping_decision(rows[:4], ["a", "b"], 2),
                         {"status": "continue", "stop": False, "round": 3,
                          "best_round": 0, "quiet_rounds": 1})
        self.assertEqual(stopping_decision(rows, ["a", "b"], 2),
                         {"status": "stop", "stop": True, "round": 6,
                          "best_round": 4, "quiet_rounds": 2})

    def test_stop_requires_complete_fresh_measurements(self):
        baseline = point(0, {"a": 0, "b": 0})
        valid = point(1, {"a": 0, "b": 0})
        for override in (
            {"score": None}, {"score": float("nan")}, {"score": False},
            {"per_task": {"a": None, "b": 0}}, {"per_task": {"a": 0, "b": -1}},
            {"per_task": {"a": 0}}, {"per_task": {"a": 0, "c": 0}},
            {"sampling": {"task_ids": ["a", "c"]}}, {"sampling": {}},
            {"sampling": {"task_ids": ["a", "a", "b"]}},
            {"invalid": {"a": "invalid"}}, {"n_invalid": 1}, {"unmeasured": True},
            {"n_unmeasured": 1}, {"n_scored": 1}, {"measured_by_platform": False},
            {"reused_from": 0}, {"cached_tasks": ["a"]}, {"shared_from": {"round": 0}},
            {"round": 2}, {"side": "eval"}, {"integrity_status": "unknown"}
        ):
            with self.subTest(override=override):
                decision = stopping_decision([baseline, dict(valid, **override)], ["a", "b"], 1)
                self.assertEqual((decision["status"], decision["stop"]), ("unavailable", False))
        partial = [point(i, {"a": 0}) for i in range(3)]
        self.assertEqual(stopping_decision(partial, ["a", "b"], 1)["status"], "unavailable")
        self.assertEqual(stopping_decision([valid], ["a", "b"], 1)["status"], "unavailable")
        self.assertEqual(stopping_decision([], ["a", "b"], 1)["status"], "unavailable")

    def test_missing_aggregate_cannot_fall_back_to_another_side(self):
        rows = [point(0, {"x": 0}), point(1, {"x": 0})]
        rows[1]["train_score"] = rows[1].pop("score")
        decision = stopping_decision(rows, ["x"], 1)
        self.assertEqual((decision["status"], decision["stop"]), ("unavailable", False))

    def test_invalid_parameters(self):
        row = point(0, {"x": 0})
        with self.assertRaises(ValueError):
            select_probe(row, row, -1)
        with self.assertRaises(ValueError):
            stopping_decision([row], ["x"], False)
        with self.assertRaises(ValueError):
            stopping_decision([row], [])


if __name__ == "__main__":
    unittest.main()


def test_startup_failure_zero_cannot_trigger_convergence():
    rows = [point(n, {"x": 0.0}) for n in range(3)]
    for row in rows:
        row["startup_failure"] = "never started"
        row["harness_failed"] = {"x": "missing trace"}
    assert stopping_decision(rows, ["x"], patience=2)["stop"] is False
