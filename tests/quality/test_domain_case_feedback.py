"""Executable training evidence exposes results without private verifier inputs."""
from copy import deepcopy
import json

import pytest

from harnessgrad.customization.workflow import evidence, runtime_contract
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
    example = runtime_contract.training_example(training)
    assert example == {'question_id': 'case-1', 'case': training[0]['question']['case'], 'outcome': expected}

    context = {'training': training, 'program_facts': [], 'current_candidate_sha256': 'candidate',
               'evidence_contract': 'references_v2'}
    finding = {'problem': 'Missing deliverable', 'hypothesis': 'The save step is absent', 'confidence': .75,
               'suggestion': 'Write the summary to the requested path', 'evidence_ids': [trial['evidence_id']]}
    checked, = evidence.validate_analysis({'summary': 'Inspect task output', 'findings': [finding]}, context)['findings']
    assert checked['evidence'] == [evidence.training_fact(row, receipt)]
    assert checked['evidence'][0]['values']['outcome'] == expected
    tampered = deepcopy(context)
    tampered['training'][0]['question']['case']['goal'] = 'A different task'
    with pytest.raises(ValueError, match='identity changed'):
        evidence.validate_analysis({'summary': 'Inspect task output', 'findings': [finding]}, tampered)

    combined = json.dumps([training, example, checked])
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
