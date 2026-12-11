"""Project scored training receipts into feedback for the improvement Agent."""
from __future__ import annotations

from copy import deepcopy
import math

from .contracts import digest, identifier
from .data import public_question


_RECEIPT_FIELDS = ('identity', 'status', 'candidate_sha256', 'question_sha256', 'trial', 'sample', 'score')


def fact(kind, binding, values):
    body = {'kind': kind, 'binding': binding, 'values': values}
    return {'id': 'fact-' + digest(body)[:24], **body}


def training_context(rows, measurements, *, reviews=None):
    """Bind feedback to receipts, projecting executable cases to their public inputs."""
    result = []
    for row in rows:
        executable = 'case' in row
        question = public_question(row) if executable else row
        stored_trials = measurements.get(row['id'], [])
        question_sha256 = digest(row) if stored_trials else None
        trials = []
        for stored in stored_trials:
            withheld = stored.get('operator_text_withheld') or any(
                turn.get('operator_text_withheld') for turn in stored.get('turns', ()))
            record = _training_fact(question, stored, question_sha256, withheld=withheld)
            if withheld:
                trial = {key: stored[key] for key in _RECEIPT_FIELDS}
                trial['operator_text_withheld'] = True
                if 'turns' in record['values']:
                    trial['turns'] = record['values']['turns']
            elif executable:
                trial = {key: stored[key] for key in _RECEIPT_FIELDS}
                trial['outcome'] = record['values']['outcome']
            else:
                trial = deepcopy(stored)
            trial['evidence_id'] = record['id']
            trials.append(trial)
        item = {'question': question, 'trials': trials, 'review': (reviews or {}).get(row['id'])}
        if executable and stored_trials:
            item['question_sha256'] = question_sha256
        result.append(item)
    return result


def _training_fact(question, trial, question_sha256, *, withheld=False):
    if trial.get('status') != 'scored':
        raise ValueError('analysis evidence requires a scored training receipt')
    if trial.get('question_sha256') != question_sha256:
        raise ValueError('analysis training evidence does not match its question')
    binding = {
        'partition': 'train', 'question_id': question['id'],
        'question_sha256': trial['question_sha256'],
        'candidate_sha256': trial['candidate_sha256'],
        'receipt_identity': trial['identity'], 'trial': trial['trial'],
        'sample': trial['sample'],
    }
    values = {'score': trial['score']}
    if 'case' in question:
        binding['public_case_sha256'] = digest(question)
    if withheld:
        values['operator_text_withheld'] = True
        if 'turns' in trial:
            values['turns'] = [_withheld_turn(turn) for turn in trial['turns']]
    elif 'case' in question:
        values['outcome'] = _case_outcome(question['case'], trial['outcome'])
    else:
        # Facts use the paths shown in the training context.
        values['turns'] = [{'score': turn['score'], 'answer': turn['answer'],
                            **({'outcome': turn['outcome']} if 'outcome' in turn else {})}
                           for turn in trial['turns']]
    return fact('training_trial', binding, values)


def _withheld_turn(turn):
    result = {key: turn[key] for key in ('score', 'elapsed_s', 'exit_code')
              if type(turn.get(key)) in (int, float)}
    if turn.get('outcome') in ('missing_submission', 'not_run'):
        result['outcome'] = turn['outcome']
    return result


def _case_outcome(case, outcome):
    """Expose observable output status and named checks to development roles."""
    kind = case['kind']
    if not isinstance(outcome, dict) or outcome.get('kind') != kind:
        raise ValueError('training outcome does not match its executable case')
    source = outcome.get('evidence', {})
    if not isinstance(source, dict):
        raise ValueError('training case evidence must be an object')
    evidence = {}
    for key in ('missing_outputs', 'invalid_outputs', 'present_outputs'):
        paths = source.get(key)
        if isinstance(paths, list):
            evidence[key] = [path for path in case['outputs'] if path in paths]
    if source.get('reason') in ('missing_outputs', 'invalid_outputs', 'requirements_met',
                                'requirements_not_met', 'verification_failed'):
        evidence['reason'] = source['reason']
    checks = source.get('checks')
    if isinstance(checks, list):
        evidence['checks'] = _file_check_results(checks)
    result = {'kind': kind, 'evidence': evidence}
    if type(outcome.get('exit_code')) is int:
        result['exit_code'] = outcome['exit_code']
    elapsed = outcome.get('elapsed_s')
    if type(elapsed) in (int, float) and math.isfinite(elapsed) and elapsed >= 0:
        result['elapsed_s'] = elapsed
    return result


def _file_check_results(checks):
    results = []
    seen = set()
    for check in checks:
        if (not isinstance(check, dict) or set(check) != {'requirement', 'passed'}
                or type(check['passed']) is not bool):
            continue
        try:
            requirement = identifier(check['requirement'])
        except ValueError:
            continue
        if requirement not in seen:
            results.append({'requirement': requirement, 'passed': check['passed']})
            seen.add(requirement)
    return results
