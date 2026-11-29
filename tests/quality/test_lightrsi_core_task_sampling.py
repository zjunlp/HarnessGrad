import unittest

from extras.lightrsi.task_sampling import bound_mean_change, estimate_mean, plan_sample


class TaskSamplingTests(unittest.TestCase):
    def setUp(self):
        self.tasks = ['t' + str(i) for i in range(12)]
        self.history = [{'round': 0, 'score_kind': 'training',
                         'per_task': {t: int(i < 6) for i, t in enumerate(self.tasks)}}]

    def plan(self, **options):
        return plan_sample(self.tasks, self.history, current_round=1,
                           budget=options.pop('budget', 4), seed=7, **options)

    def test_plan_has_both_success_and_failure_guards_and_repeats(self):
        a = self.plan()
        self.assertEqual(a, self.plan())
        self.assertEqual(len(a.task_ids), 4)
        self.assertEqual(a.allocation, {'stable_full': 2, 'stable_zero': 2})
        self.assertTrue(all(p == 1 / 3 for p in a.inclusion_probabilities.values()))
        self.assertEqual(a, plan_sample(list(reversed(self.tasks)), self.history,
                                      current_round=1, budget=4, seed=7))

    def test_full_budget_is_exact_but_still_not_an_acceptance_rule(self):
        a = self.plan(budget=12)
        result = estimate_mean(a, self.history[0]['per_task'])
        self.assertEqual(result['estimated_mean'], .5)
        self.assertTrue(result['full_coverage'])
        self.assertFalse(result['authorizes_method_acceptance'])

    def test_unobserved_tasks_remain_selectable_with_small_budget(self):
        history = [{'round': 0, 'score_kind': 'training', 'per_task': {'t0': 1, 't1': 0}}]
        a = plan_sample(self.tasks, history, current_round=1, budget=1, seed=1)
        self.assertEqual(a.allocation, {'uniform': 1})
        self.assertEqual(a.inclusion_probabilities[a.task_ids[0]], 1 / 12)

    def test_no_future_heldout_or_invalid_scores(self):
        for bad in ({**self.history[0], 'round': 1},
                    {**self.history[0], 'score_kind': 'exam'},
                    {**self.history[0], 'per_task': {'foreign': 1}},
                    {**self.history[0], 'per_task': {'t0': float('nan')}}):
            with self.assertRaises(ValueError):
                plan_sample(self.tasks, [bad], current_round=1, budget=4, seed=7)

    def test_partial_or_extra_results_refused(self):
        a = self.plan()
        with self.assertRaises(ValueError):
            estimate_mean(a, {a.task_ids[0]: 1})
        with self.assertRaises(ValueError):
            estimate_mean(a, {task: 1 for task in self.tasks})

    def test_bounds_contain_every_possible_binary_completion(self):
        import itertools
        parent = {'a': 1, 'b': 0, 'c': 1, 'd': 0}
        observed = {'a': 1, 'b': 1}
        bounds = bound_mean_change(parent, observed)
        for c, d in itertools.product((0, 1), repeat=2):
            full = {**observed, 'c': c, 'd': d}
            actual = sum(full[t] - parent[t] for t in parent) / len(parent)
            self.assertLessEqual(bounds['lower_delta'], actual)
            self.assertGreaterEqual(bounds['upper_delta'], actual)
        self.assertEqual(bounds['mean_change_signal'], 'unresolved')

    def test_positive_mean_signal_does_not_hide_observed_regression(self):
        bounds = bound_mean_change({'a': 0, 'b': 0, 'c': 1}, {'a': 1, 'b': 1, 'c': 0})
        self.assertEqual(bounds['mean_change_signal'], 'positive')
        self.assertEqual(bounds['observed_regressions'], ['c'])
        self.assertFalse(bounds['authorizes_method_acceptance'])

    def test_bounds_initial_full_and_invalid_observation(self):
        parent = {'a': 1, 'b': 0}
        self.assertEqual(bound_mean_change(parent, {})['mean_change_signal'], 'unresolved')
        result = bound_mean_change(parent, parent)
        self.assertEqual((result['lower_delta'], result['upper_delta']), (0, 0))
        self.assertEqual(result['mean_change_signal'], 'tie')
        with self.assertRaises(ValueError):
            bound_mean_change(parent, {'foreign': 0})


if __name__ == '__main__':
    unittest.main()
