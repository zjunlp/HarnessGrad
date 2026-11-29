"""Synthetic, offline tests for the method-agnostic evaluation planner."""
from dataclasses import replace
import unittest

from extras.lightrsi.contracts import ContractError, Evidence, StudyResult
from extras.lightrsi.diagnosis import CHECK_EVENT, diagnose
from extras.lightrsi.grouping import group_diagnoses
from extras.lightrsi.overlay import (MeasurementKey, MeasurementReceipt, assess_progress,
                              evaluate_with_overlay, plan_evaluation, plan_study)


class OverlayTests(unittest.TestCase):
    def setUp(self):
        self.key = MeasurementKey('run', 'seed', 'candidate-sha', 'task', 1, 'context-sha')
        self.prior = MeasurementReceipt(self.key, 1, 'receipt-1', True)

    def plan(self, key=None, receipts=None, **kwargs):
        return plan_evaluation(key or self.key, 3, receipts if receipts is not None else [self.prior],
                               mode=kwargs.pop('mode', 'light'), **kwargs)

    def test_same_observation_needs_explicit_host_admission(self):
        self.assertEqual(self.plan().reason, 'host_admission_unavailable')
        decision = self.plan(admit=lambda _: True)
        self.assertEqual((decision.action, decision.source_round, decision.receipt_id),
                         ('reuse', 1, 'receipt-1'))
        self.assertEqual(self.plan(admit=lambda _: False).action, 'measure')

    def test_different_method_shapes_use_the_same_platform_policy(self):
        methods = [
            {'method': 'synthetic-single', 'steps': [{'candidate': 'candidate-sha'}]},
            {'method': 'synthetic-batch', 'steps': [{'candidate': 'candidate-sha'},
                                                     {'candidate': 'new-candidate'}]},
        ]
        actions = []
        for method in methods:
            actions.append([self.plan(key=replace(self.key, candidate=step['candidate']),
                                      admit=lambda _: True).action for step in method['steps']])
        self.assertEqual(actions, [['reuse'], ['reuse', 'measure']])

    def test_dispatch_preserves_host_result_and_never_suppresses_failure(self):
        calls = []
        def measure(key):
            calls.append(('measure', key))
            return {'score': 0.25}
        def reuse(receipt_id):
            calls.append(('reuse', receipt_id))
            return {'score': 0.75}
        decision, result = evaluate_with_overlay(
            self.key, 3, [self.prior], mode='light', fresh=False,
            admit=lambda _: True, measure=measure, reuse=reuse)
        self.assertEqual((decision.action, result, calls),
                         ('reuse', {'score': 0.75}, [('reuse', 'receipt-1')]))
        calls.clear()
        decision, result = evaluate_with_overlay(
            self.key, 3, [self.prior], mode='off', fresh=False,
            admit=lambda _: True, measure=measure, reuse=reuse)
        self.assertEqual((decision.action, result, calls),
                         ('measure', {'score': 0.25}, [('measure', self.key)]))
        def failed(_):
            raise RuntimeError('synthetic failure')
        with self.assertRaisesRegex(RuntimeError, 'synthetic failure'):
            evaluate_with_overlay(self.key, 3, [self.prior], mode='light', fresh=False,
                                  admit=lambda _: True, measure=measure, reuse=failed)

    def test_fresh_and_off_are_authoritative(self):
        self.assertEqual(self.plan(mode='off', admit=lambda _: True).reason, 'overlay_disabled')
        self.assertEqual(self.plan(fresh=True, admit=lambda _: True).reason, 'fresh_requested')

    def test_every_identity_dimension_must_match(self):
        for field, value in [('run_id', 'other'), ('run_seed', 'other'), ('candidate', 'other'),
                             ('task_id', 'other'), ('trials', 2), ('evaluation_context', 'other')]:
            with self.subTest(field=field):
                self.assertEqual(self.plan(key=replace(self.key, **{field: value}),
                                           admit=lambda _: True).action, 'measure')

    def test_incomplete_exam_current_or_future_receipts_cannot_be_reused(self):
        for receipt in [replace(self.prior, complete=False), replace(self.prior, side='exam'),
                        replace(self.prior, source_round=3), replace(self.prior, source_round=4)]:
            with self.subTest(receipt=receipt):
                self.assertEqual(self.plan(receipts=[receipt], admit=lambda _: True).action, 'measure')

    def test_admission_errors_fail_closed_and_older_valid_receipt_can_be_used(self):
        newer = replace(self.prior, source_round=2, receipt_id='newer')
        def admit(receipt):
            if receipt.receipt_id == 'newer':
                raise ValueError('failed admission')
            return True
        decision = self.plan(receipts=[self.prior, newer], admit=admit)
        self.assertEqual((decision.action, decision.receipt_id), ('reuse', 'receipt-1'))

    def test_rejects_invalid_inputs(self):
        for options in [{'mode': 'unknown'}, {'fresh': 1}, {'mode': 'light', 'fresh': 'yes'}]:
            with self.subTest(options=options), self.assertRaises(ContractError):
                self.plan(**options)
        with self.assertRaises(ContractError):
            replace(self.key, trials=True)


class StudyPolicyTests(unittest.TestCase):
    def setUp(self):
        def check(outcome, direction):
            return {'type': CHECK_EVENT, 'component': 'tools', 'mechanism': 'contract',
                    'direction': direction, 'hypothesis': 'authored fixture', 'outcome': outcome}
        self.roster = ['target-b', 'unknown', 'guard', 'target-a', 'alternative']
        evidence = [Evidence(task, 0, 0.0, (check('fail', 'tighten'),))
                    for task in ('target-a', 'target-b')]
        evidence += [Evidence('guard', 0, 1.0, (check('pass', 'tighten'),)),
                     Evidence('alternative', 0, 0.0, (check('fail', 'loosen'),)),
                     Evidence('unknown', 0, None)]
        self.groups = group_diagnoses(diagnose(evidence))
        self.target = next(g.group_id for g in self.groups if g.direction == 'tighten')
        self.parent = StudyResult(0, 0.5, {'a': 0.0, 'b': 1.0}, 'identity', True)

    def progress(self, observed, **kwargs):
        return assess_progress(self.parent, kwargs.pop('candidate_round', 1), observed,
                               kwargs.pop('comparison_key', 'identity'),
                               valid=kwargs.pop('valid', True))

    def test_target_guard_conflict_and_remaining_cover_every_task_once(self):
        stages = plan_study(self.roster, self.groups, target_group_ids=[self.target])
        self.assertEqual([(s.name, s.task_ids) for s in stages],
                         [('targeted', ('target-a',)),
                          ('regression', ('alternative', 'guard')),
                          ('remaining', ('target-b', 'unknown'))])
        flattened = [task for stage in stages for task in stage.task_ids]
        self.assertEqual(sorted(flattened), sorted(self.roster))
        self.assertEqual(len(flattened), len(set(flattened)))

    def test_no_diagnosed_target_means_full_study(self):
        stage, = plan_study(self.roster, self.groups)
        self.assertEqual((stage.name, stage.task_ids), ('full', tuple(sorted(self.roster))))

    def test_unknown_group_or_task_and_duplicate_roster_fail(self):
        for roster, groups, targets in [([], (), ()), (['a', 'a'], (), ()),
                                        (['a', None], (), ()),
                                        (self.roster, self.groups, ['missing']),
                                        (['other'], self.groups, [self.target]),
                                        (self.roster, self.groups * 2, ())]:
            with self.assertRaises(ContractError):
                plan_study(roster, groups, target_group_ids=targets)

    def test_partial_gain_never_accepts_and_missing_scores_are_not_zero(self):
        progress = self.progress({'a': 1.0})
        self.assertEqual((progress.action, progress.remaining_task_ids), ('continue', ('b',)))
        self.assertEqual(self.progress({}).action, 'continue')
        self.assertEqual(self.progress({'a': 1.0, 'b': 1.0}).action, 'finalize')
        self.assertNotEqual(self.progress({'a': 1.0, 'b': 1.0}).action, 'accept')

    def test_observed_regression_can_reject_before_complete_study(self):
        result = self.progress({'b': 0.0})
        self.assertEqual((result.action, result.reason), ('reject', 'observed_task_regression'))
        self.assertEqual(result.remaining_task_ids, ('a',))

    def test_identity_invalid_and_bad_scores_do_not_advance(self):
        cases = [({'a': 1.0}, {'comparison_key': 'changed'}, 'measurement_identity_changed'),
                 ({'a': 1.0}, {'valid': False}, 'candidate_measurement_unavailable'),
                 ({'other': 1.0}, {}, 'task_roster_changed')]
        cases += [({'a': value}, {}, 'candidate_measurement_unavailable')
                  for value in (True, None, float('nan'), float('inf'))]
        for observed, options, reason in cases:
            with self.subTest(observed=observed, options=options):
                result = self.progress(observed, **options)
                self.assertEqual((result.action, result.reason), ('reject', reason))
        with self.assertRaises(ContractError):
            self.progress({}, candidate_round=0)


if __name__ == '__main__':
    unittest.main()
