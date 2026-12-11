"""Acceptance and statistical limits for independent validation groups."""
from copy import deepcopy
import itertools
import json

import pytest

from harnessgrad.customization.workflow import acceptance
from test_domain_customization import fixture_questions
from test_domain_plugin_delivery import start_workflow, validation_result


POLICY = {'alpha': .05, 'min_gain': 0, 'hard_floors': {}}


def measurements(rows, scores):
    return {row['id']: [{'status': 'scored', 'score': score}] for row, score in zip(rows, scores)}


@pytest.mark.parametrize('scores,expected_floor', [([1] * 22 + [0, .5], .25), ([1] * 21 + [.5] * 3, .125)])
def test_even_perfect_candidate_is_unreachable_for_historical_small_sets(scores, expected_floor):
    rows = fixture_questions(24); base = measurements(rows, scores)
    original = deepcopy(base)
    capacity = acceptance.reachability(rows, base, trials=1, policy=POLICY)
    comparison = acceptance.compare(rows, base, measurements(rows, [1] * 24), trials=1, policy=POLICY)
    assert capacity['status'] == 'unreachable'
    assert capacity['p_value_lower_bound'] == comparison['p_value'] == expected_floor
    assert not comparison['adopted'] and base == original
    assert 'per_task' not in capacity and not any(row['id'] in json.dumps(capacity) for row in rows)


def test_certificate_survives_all_candidate_scores_and_dependent_variants():
    rows = fixture_questions(4); rows[1]['family'] = rows[0]['family']
    base = measurements(rows, [0, .5, 1, 1])
    cap = acceptance.reachability(rows, base, trials=1, policy=POLICY)
    assert cap['improvable_families'] == 1
    for scores in itertools.product((0, .5, 1), repeat=4):
        result = acceptance.compare(rows, base, measurements(rows, scores), trials=1, policy=POLICY)
        assert result['p_value'] >= cap['p_value_lower_bound'] and not result['adopted']


def test_more_independent_questions_can_restore_evidence_resolution():
    rows = fixture_questions(24); base = measurements(rows, [1] * 19 + [0] * 5)
    cap = acceptance.reachability(rows, base, trials=1, policy=POLICY)
    assert cap['status'] == 'not_ruled_out'
    assert acceptance.compare(rows, base, measurements(rows, [1] * 24), trials=1, policy=POLICY)['adopted']
    duplicate_trials = {key: value * 5 for key, value in measurements(rows, [1] * 22 + [0, .5]).items()}
    assert acceptance.reachability(rows, duplicate_trials, trials=5, policy=POLICY)['status'] == 'unreachable'


def test_score_headroom_and_missing_measurements_are_not_feasibility_claims():
    rows = fixture_questions(2); base = measurements(rows, [1, 1])
    assert 'insufficient_score_headroom' in acceptance.reachability(rows, base, trials=1, policy=POLICY)['reasons']
    with pytest.raises(ValueError, match='incomplete'):
        acceptance.reachability(rows, {}, trials=1, policy=POLICY)


def test_monte_carlo_estimate_cannot_break_proven_lower_bound(monkeypatch):
    class ExtremeDraw:
        def choice(self, values): return -1
    monkeypatch.setattr(acceptance.random, 'Random', lambda *args: ExtremeDraw())
    rows = fixture_questions(28)
    result = acceptance.compare(rows, measurements(rows, [0] + [1] * 27),
        measurements(rows, [1] + [.99] * 27), trials=1, policy=POLICY)
    assert result['method'] == 'paired-family-sign-flip-monte-carlo'
    assert result['p_value'] == .5 and not result['adopted']


def test_small_alpha_is_attainable_with_exact_sign_flips():
    policy = {**POLICY, 'alpha': .00001}
    rows = fixture_questions(17)
    baseline = measurements(rows, [0] * len(rows))
    improved = measurements(rows, [1] * len(rows))
    capacity = acceptance.reachability(rows, baseline, trials=1, policy=policy)
    comparison = acceptance.compare(rows, baseline, improved, trials=1, policy=policy)
    assert capacity['status'] == 'not_ruled_out'
    assert capacity['monte_carlo_draws'] == 99_999
    assert comparison['method'] == 'paired-family-sign-flip-exact'
    assert comparison['p_value'] == comparison['p_value_resolution'] == 2 ** -17
    assert comparison['monte_carlo_draws'] == 0 and comparison['adopted']


def test_monte_carlo_precision_follows_alpha(monkeypatch):
    class ExtremeDraw:
        calls = 0

        def choice(self, values):
            self.calls += 1
            return -1

    rng = ExtremeDraw()
    monkeypatch.setattr(acceptance.random, 'Random', lambda seed: rng)
    policy = {**POLICY, 'alpha': .0000095}
    rows = fixture_questions(34)
    baseline = measurements(rows, [0] * len(rows))
    improved = measurements(rows, [1] * len(rows))
    capacity = acceptance.reachability(rows, baseline, trials=1, policy=policy)
    result = acceptance.compare(rows, baseline, improved, trials=1, policy=policy)
    assert capacity['status'] == 'not_ruled_out'
    assert result['method'] == 'paired-family-sign-flip-monte-carlo'
    assert result['monte_carlo_draws'] == capacity['monte_carlo_draws'] == 105_263
    assert rng.calls == 105_263 * len(rows)
    assert result['p_value'] == result['p_value_resolution'] == capacity['monte_carlo_resolution']
    assert result['p_value'] <= policy['alpha'] and result['adopted']


def test_exact_sign_flip_matches_weighted_family_enumeration():
    rows = fixture_questions(6)
    rows[1]['family'] = rows[0]['family']
    baseline = measurements(rows, [0, .125, .625, .375, .25, .75])
    improved = measurements(rows, [.125, .625, .375, .5, .5, .25])
    differences = [.625, -.25, .125, .25, -.5]
    totals = [sum(sign * value for sign, value in zip(signs, differences, strict=True))
              for signs in itertools.product((-1, 1), repeat=len(differences))]
    expected = sum(total >= sum(differences) for total in totals) / len(totals)
    result = acceptance.compare(rows, baseline, improved, trials=1, policy=POLICY)
    assert result['method'] == 'paired-family-sign-flip-exact'
    assert result['p_value'] == expected


@pytest.mark.usefixtures('offline_pi_runtime')
def test_no_change_report_does_not_reopen_rejected_finish_review(tmp_path, monkeypatch):
    flow, state = start_workflow(tmp_path, {'library': str(tmp_path / 'library')})
    evaluation = flow.jobs.ops.evaluation
    baseline = validation_result(flow, state, state['current'], state['validation_measurements'])
    evaluation.commit(state, {'kind': 'validate', 'id': 'baseline'},
                      {'current': state['current'], 'measurement': baseline})
    flow.store.save(state)
    launched = []
    monkeypatch.setattr(flow.jobs, 'launch', launched.append)
    tools = flow.jobs.ops.tools({'id': 'main'}, 'main', tmp_path, set())
    finish = tools['request_finish'].handler
    review = finish({'reason': 'No known changes remain.'})['review']
    with flow.change() as state:
        state['work'][review['id']].update(
            status='completed', result={'verdict': 'reject', 'reason': 'Try another plugin.'})
        state['work']['no-change'] = {
            'kind': 'improve', 'status': 'completed', 'result': {'jobs': []},
        }
    repeat = finish({'reason': 'No plugin change proposed.'})['review']
    assert repeat['id'] == review['id'] and repeat['result']['verdict'] == 'reject'
    assert launched == [review['id']]

    with flow.change() as state:
        state['sources'].append({'id': 'new-reference', 'sha256': 'e' * 64})
    renewed = finish({'reason': 'Reconsider after reviewing the new evidence.'})['review']
    assert renewed['id'] != review['id']
    assert launched == [review['id'], renewed['id']]
