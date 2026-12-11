"""Executable training evidence exposes results without private verifier inputs."""
import json

import pytest

from harnessgrad.customization.workflow import evidence, execution
from harnessgrad.customization.workflow.contracts import digest


def _row(case):
    return {'id': 'case-1', 'category': 'fixture', 'family': 'group-1', 'sources': ['input'],
            'evidence': 'private source review', 'case': case}


def _receipt(row, measured):
    return {'identity': 'fixture-receipt', 'status': 'scored', 'candidate_sha256': 'candidate',
            'question_sha256': digest(row), 'score': 0.0, 'trial': 0, 'sample': 'formal',
            'outcome': {'kind': row['case']['kind'], 'evidence': measured, 'exit_code': 1},
            'private_receipt_data': 'scoring-runtime-private'}


def _training(row, receipt):
    return evidence.training_context([row], {row['id']: [receipt]})


def test_file_case_feedback_is_bound_to_the_public_problem_and_measured_outputs():
    row = _row({'kind': 'files', 'goal': 'Write the requested summary.',
                'inputs': [{'source': 'input', 'path': 'input.csv'}], 'outputs': ['report.csv'],
                'verifier': {'code': 'private-verifier-code', 'reference': 'hidden-reference-values'}})
    receipt = _receipt(row, {'missing_outputs': ['secret.txt', 'report.csv'], 'reason': 'missing_outputs',
                             'raw_private_state': 'raw-verifier-state'})

    training = _training(row, receipt)
    trial = training[0]['trials'][0]
    expected = {'kind': 'files', 'exit_code': 1,
                'evidence': {'missing_outputs': ['report.csv'], 'reason': 'missing_outputs'}}
    assert trial['outcome'] == expected
    combined = json.dumps(training)
    for private in ('private source review', 'private-verifier-code', 'hidden-reference-values',
                    'scoring-runtime-private', 'raw-verifier-state', 'secret.txt'):
        assert private not in combined


def test_file_feedback_projects_named_checks_without_expected_values():
    row = _row({'kind': 'files', 'goal': 'Write the requested summary.', 'inputs': [], 'outputs': ['report.csv'],
                'verifier': {'code': 'private-checker-code', 'reference': {'july': 20, 'august': 24}}})
    receipt = _receipt(row, {
        'reason': 'requirements_not_met', 'present_outputs': ['report.csv'],
        'checks': [{'requirement': 'month-07-temperature', 'passed': False},
                   {'requirement': 'month-08-temperature', 'passed': True},
                   {'requirement': 'private temperature is 20', 'passed': False},
                   {'requirement': 'reference-value', 'passed': True, 'expected': '40'},
                   {'requirement': 'non-boolean', 'passed': 1},
                   {'requirement': 'month-08-temperature', 'passed': False}],
    })
    trial = _training(row, receipt)[0]['trials'][0]
    assert trial['outcome']['evidence'] == {
        'reason': 'requirements_not_met', 'present_outputs': ['report.csv'],
        'checks': [{'requirement': 'month-07-temperature', 'passed': False},
                   {'requirement': 'month-08-temperature', 'passed': True}],
    }


@pytest.mark.parametrize('field', ['answer', 'trace', 'judgment', 'stderr'])
def test_sensitive_turn_retains_receipt_but_withholds_all_original_text(monkeypatch, tmp_path, field):
    sentinel = 'synthetic-route-key-for-offline-check'
    monkeypatch.setenv('HG_AGENT_API_KEY', sentinel)
    raw = {'trace': 'clean trace', 'stderr': 'clean stderr', 'exit_code': 0}
    judgment = {'initial': [{'quote': 'clean judgment'}]}
    submission = {'answer': 'clean answer', 'evidence': {}}
    if field in raw:
        raw[field] = sentinel
    elif field == 'answer':
        submission['answer'] = sentinel
    else:
        judgment['initial'][0]['quote'] = sentinel
    monkeypatch.setattr(execution, 'score_answer', lambda *args, **kwargs: {'score': 1, 'judgment': judgment})
    row = {'id': 'question', 'turns': [{'prompt': 'Question one', 'scoring': {'kind': 'exact'}}]}
    result = execution._score_file_step(row['turns'][0], {}, raw, submission,
                                        execution={}, models={}, scratch=tmp_path, actor_elapsed_s=0.2)
    assert result['operator_text_withheld'] is True
    assert result['answer'] == submission['answer']
    assert result['trace'] == raw['trace']

    # Preserve historical receipts whose flag was only stored on the affected turn.
    receipt = {'identity': 'fixture-receipt', 'status': 'scored', 'candidate_sha256': 'candidate',
               'question_sha256': digest(row), 'score': 0.5, 'trial': 0, 'sample': 'formal',
               'answer': 'unknown raw receipt field', 'turns': [result, {
                   'score': 0, 'answer': 'text from another turn', 'outcome': 'missing_submission'}]}
    snapshot = json.dumps(receipt)
    trial = _training(row, receipt)[0]['trials'][0]
    assert trial['operator_text_withheld'] is True
    assert trial['score'] == 0.5 and trial['trial'] == 0
    assert trial['turns'] == [{'score': 1, 'exit_code': 0, 'elapsed_s': result['elapsed_s']},
                              {'score': 0, 'outcome': 'missing_submission'}]
    projected = json.dumps(trial)
    for withheld in (sentinel, 'clean answer', 'clean judgment', 'clean trace',
                     'text from another turn', 'unknown raw receipt field'):
        assert withheld not in projected
    assert json.dumps(receipt) == snapshot
