"""Bind analyst observations to scored training receipts and public aggregates.

This validates structured observations, not the truth of free-form hypotheses.
No individual validation or final-test records enter this interface.
"""
from __future__ import annotations

from copy import deepcopy
import math

from .contracts import digest, number, text


def fact(kind, binding, values):
    body = {'kind': kind, 'binding': binding, 'values': values}
    return {'id': 'fact-' + digest(body)[:24], **body}


def training_context(rows, measurements, *, reviews=None):
    """Add stable evidence IDs without changing stored questions or receipts."""
    result = []
    for row in rows:
        trials = []
        for stored in measurements.get(row['id'], []):
            trial = deepcopy(stored)
            trial['evidence_id'] = training_fact(row, stored)['id']
            trials.append(trial)
        result.append({'question': row, 'trials': trials,
                       'review': (reviews or {}).get(row['id'])})
    return result


def training_fact(row, trial):
    if trial.get('status') != 'scored':
        raise ValueError('analysis evidence requires a scored training receipt')
    if trial.get('question_sha256') != digest(row):
        raise ValueError('analysis training evidence does not match its question')
    return fact('training_trial', {
        'partition': 'train', 'question_id': row['id'],
        'question_sha256': trial['question_sha256'],
        'candidate_sha256': trial['candidate_sha256'],
        'receipt_identity': trial['identity'], 'trial': trial['trial'],
        'sample': trial['sample'],
    }, {'score': trial['score'],
        # Keep the paths shown in the input receipt. A separate answers/turn_scores
        # projection forced analysts to translate visible paths into a hidden schema.
        'turns': [{'score': turn['score'], 'answer': turn['answer']}
                  for turn in trial['turns']]})


def registry(context):
    facts = {}
    for item in context['program_facts']:
        expected = fact(item['kind'], item['binding'], item['values'])
        if expected != item or item['id'] in facts:
            raise ValueError('analysis program fact identity changed or is duplicated')
        facts[item['id']] = item
    for item in context['training']:
        for trial in item['trials']:
            current = training_fact(item['question'], trial)
            if current['id'] != trial['evidence_id']:
                raise ValueError('analysis evidence identity changed')
            if current['binding']['candidate_sha256'] != context['current_candidate_sha256']:
                raise ValueError('analysis training receipt belongs to another candidate')
            facts[current['id']] = current
    return facts


def _value(values, path):
    if not isinstance(path, list) or not path:
        raise ValueError('analysis observation field must be a nonempty path list')
    current = values
    for part in path:
        if isinstance(current, dict) and isinstance(part, str) and part in current:
            current = current[part]
        elif isinstance(current, list) and type(part) is int and 0 <= part < len(current):
            current = current[part]
        else:
            raise ValueError('analysis observation field does not exist in the cited fact')
    return current


def _same(left, right):
    if type(left) in (int, float) and type(right) in (int, float):
        return math.isfinite(left) and math.isfinite(right) and math.isclose(left, right, rel_tol=1e-9, abs_tol=1e-12)
    if type(left) is not type(right):
        return False
    if isinstance(left, list):
        return len(left) == len(right) and all(_same(a, b) for a, b in zip(left, right))
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(_same(left[k], right[k]) for k in left)
    return left == right


def validate_analysis(reply, context):
    text(reply.get('summary'), 'analysis summary')
    findings = reply.get('findings')
    if not isinstance(findings, list):
        raise ValueError('analysis needs findings')
    facts = registry(context)
    checked = []
    errors = []
    for finding_index, finding in enumerate(findings):
        if not isinstance(finding, dict):
            errors.append(f'analysis finding {finding_index} must be an object')
            continue
        try:
            for key in ('problem', 'hypothesis', 'suggestion'):
                text(finding.get(key), 'analysis ' + key)
            number(finding.get('confidence'), 'analysis confidence', maximum=1)
        except ValueError as exc:
            errors.append(f'analysis finding {finding_index}: {exc}')
            continue
        ids = finding.get('evidence_ids')
        if context.get('evidence_contract') == 'references_v2' and 'observations' not in finding:
            if not isinstance(ids, list) or not ids:
                errors.append(f'analysis finding {finding_index} needs nonempty evidence_ids')
                continue
            unknown = [i for i, fid in enumerate(ids) if not isinstance(fid, str) or fid not in facts]
            if unknown:
                errors.append(f'analysis finding {finding_index} cites unknown evidence IDs at indices {unknown}; '
                              'copy program_facts.id or training.trials.evidence_id')
                continue
            checked.append({key: finding[key] for key in ('problem', 'hypothesis', 'confidence', 'suggestion')} |
                           {'evidence_ids': list(dict.fromkeys(ids)),
                            'evidence': [deepcopy(facts[fid]) for fid in dict.fromkeys(ids)]})
            continue
        claims = finding.get('observations')
        if not isinstance(ids, list) or not ids:
            errors.append(f'analysis finding {finding_index} needs nonempty evidence_ids')
        if not isinstance(claims, list) or not claims:
            errors.append(f'analysis finding {finding_index} needs structured observations for its evidence')
        if not isinstance(ids, list) or not ids or not isinstance(claims, list) or not claims:
            continue
        unknown = [index for index, fid in enumerate(ids) if not isinstance(fid, str) or fid not in facts]
        if unknown:
            errors.append(f'analysis finding {finding_index} cites unknown evidence IDs at indices {unknown}; '
                          'copy program_facts.id or training.trials.evidence_id')
        known_ids = {fid for fid in ids if isinstance(fid, str) and fid in facts}
        observations = []
        observed_ids = set()
        for claim_index, claim in enumerate(claims):
            if not isinstance(claim, dict) or set(claim) != {'evidence_id', 'field', 'value'}:
                errors.append(f'analysis finding {finding_index} observation {claim_index} '
                              'needs evidence_id, field and value')
                continue
            fid = claim['evidence_id']
            if not isinstance(fid, str) or fid not in known_ids:
                errors.append(f'analysis finding {finding_index} observation {claim_index} '
                              'must cite a known ID in the finding evidence_ids')
                continue
            observed_ids.add(fid)
            item = facts[fid]
            try:
                actual = _value(item['values'], claim['field'])
            except ValueError:
                # Point to the failed entry, without reflecting arbitrary reply text.
                errors.append(f'analysis finding {finding_index} observation {claim_index} '
                              'field does not exist; use paths within the cited fact values '
                              '(training: score or turns/<index>/answer or score)')
                continue
            if not _same(actual, claim['value']):
                errors.append(f'analysis finding {finding_index} observation {claim_index} '
                              'contradicts the cited program fact: ' + fid)
                continue
            observations.append({'evidence_id': fid, 'kind': item['kind'],
                                 'binding': item['binding'], 'field': claim['field'],
                                 'value': deepcopy(actual)})
        if known_ids != observed_ids:
            errors.append(f'analysis finding {finding_index}: each cited evidence ID needs a checked observation')
        checked.append({key: finding[key] for key in ('problem', 'hypothesis', 'confidence', 'suggestion')} |
                       {'evidence_ids': ids, 'observations': observations})
    if errors:
        # Report every checkable conflict together. Echo only program identities
        # and numeric locations, never arbitrary field names or claimed values.
        # No partial analysis is accepted while any observation is unresolved.
        raise ValueError('; '.join(errors))
    return {'summary': reply['summary'], 'findings': checked,
            'verification': 'Citations bound to program-owned facts; supplied legacy observations checked. '
                            'Narrative and causal hypotheses are model judgments.'}
