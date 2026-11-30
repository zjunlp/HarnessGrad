"""Evidence-bearing rubric judgments, private audit records and independent checks."""
from __future__ import annotations

from pathlib import Path
import time
import uuid

from .contracts import UnresolvedReview, digest, read_json, text
from .store import atomic


def criterion_text(criterion):
    return criterion if isinstance(criterion, str) else criterion['requirement']


def validate(reply, context):
    if not isinstance(reply, dict) or set(reply) != {'criteria', 'reason'}:
        raise ValueError('judgment needs criteria and reason')
    text(reply['reason'], 'judgment reason')
    items = reply['criteria']
    criteria = context['criteria']
    if not isinstance(items, list) or len(items) != len(criteria):
        raise ValueError('judge must assess every criterion exactly once')
    indices = []
    for item in items:
        if not isinstance(item, dict) or set(item) != {'index', 'verdict', 'quotes', 'reason'}:
            raise ValueError('criterion assessment needs index, verdict, quotes and reason')
        index = item['index']
        if type(index) is not int or not 0 <= index < len(criteria) or index in indices:
            raise ValueError('invalid or duplicate criterion index')
        indices.append(index)
        if item['verdict'] not in ('met', 'not_met', 'uncertain'):
            raise ValueError('criterion verdict must be met, not_met or uncertain')
        text(item['reason'], 'criterion reason')
        quotes = item['quotes']
        if not isinstance(quotes, list) or any(not isinstance(q, str) or not q.strip() for q in quotes):
            raise ValueError('quotes must be a list of nonempty answer excerpts')
        if any(q not in context['answer'] for q in quotes):
            raise ValueError('quoted answer evidence is absent from the answer; reference text is not answer evidence')
        criterion = criteria[index]
        absence = isinstance(criterion, dict) and criterion['kind'] == 'absence'
        if item['verdict'] == 'met' and not quotes and not absence:
            raise ValueError('a met content criterion needs an exact answer quote')
    return {**reply, 'criteria': sorted(items, key=lambda item: item['index'])}


def verdicts(reply):
    return [item['verdict'] for item in reply['criteria']]


def assess(rule, answer, *, question, execution, scratch, judge, identity):
    context = {'question': question, 'answer': answer, 'reference': rule['reference'],
               'criteria': rule['criteria'], 'judgment_contract': 'answer_evidence_v1'}
    binding = digest({'context': context, 'execution': execution, 'identity': identity})
    root = Path(scratch) / 'grading' / binding
    root.mkdir(parents=True, exist_ok=True)

    def call(role, filename):
        path = root / filename
        if path.exists():
            saved = read_json(path)
            if saved['binding'] != binding:
                raise ValueError('judgment cache identity changed')
            validate(saved['output']['reply'], context)
            return saved['output']
        attempt = root / ('attempt-' + uuid.uuid4().hex + '.json')
        started = time.monotonic()
        atomic(attempt, {'role': role, 'binding': binding, 'status': 'started', 'context': context})
        try:
            output = judge(role, context, timeout=execution['request_timeout_s'])
            checked = validate(output['reply'], context)
        except Exception as exc:
            # Detailed model data stays on the evaluator side, never in Main's error.
            record = {'role': role, 'binding': binding, 'status': 'failed', 'context': context,
                      'error_type': type(exc).__name__, 'elapsed_s': time.monotonic() - started}
            if 'output' in locals():
                record['output'] = output
            if hasattr(exc, 'repairs'):
                record['repairs'] = exc.repairs
            atomic(attempt, record)
            raise
        output = {**output, 'reply': checked}
        atomic(path, {'binding': binding, 'output': output})
        atomic(attempt, {'role': role, 'binding': binding, 'status': 'completed', 'context': context,
                         'output': output, 'elapsed_s': time.monotonic() - started})
        return output

    first = call('judge', 'assessment.json')
    initial = verdicts(first['reply'])
    fraction = execution.get('judge_audit_fraction', 0.1)
    sampled = int(binding[:16], 16) / 2**64 < fraction
    review = None
    if sampled or 'uncertain' in initial or first.get('contract_repairs'):
        # Fresh call receives the same materials, not the first verdict/reason.
        review = call('judge_review', 'review.json')
    resolved = initial[:]
    if review:
        for index, second in enumerate(verdicts(review['reply'])):
            if resolved[index] == 'uncertain':
                resolved[index] = second
            elif second != resolved[index]:
                resolved[index] = 'uncertain'
    audit = {'binding': binding, 'identity': identity, 'assessment': first,
             'review': review, 'sampled': sampled, 'resolved_verdicts': resolved,
             'status': 'unresolved' if 'uncertain' in resolved else 'scored'}
    atomic(root / 'audit.json', audit)
    if audit['status'] == 'unresolved':
        # Retained valid judgments prevent retries from shopping for a favorable score.
        raise UnresolvedReview('rubric_judgment', 'rubric judgment is unresolved; no score may enter aggregation')
    usages = [o.get('usage') or {} for o in (first, review) if o]
    usage = {key: sum(u.get(key, 0) for u in usages) for key in ('logical_calls', 'transport_attempts')}
    usage['calls'] = [call for u in usages for call in u.get('calls', [])]
    return {'score': sum(v == 'met' for v in resolved) / len(resolved),
            'judge_usage': usage, 'judgment': audit}


def validate_cases(cases, criteria, *, previous_turns=0):
    if not isinstance(cases, list) or len(cases) < 2:
        raise ValueError('rubric needs independently reviewed positive and negative controls')
    vectors = []
    inputs = set()
    required_fields = {'kind', 'answer', 'met'}
    allowed_fields = required_fields | {'previous_answers'}
    for case in cases:
        if (not isinstance(case, dict) or not required_fields <= case.keys() <= allowed_fields
                or not isinstance(case['answer'], str)):
            raise ValueError('rubric control needs kind, answer and met')
        previous = case.get('previous_answers', [])
        if (not isinstance(previous, list) or len(previous) != previous_turns
                or any(not isinstance(answer, str) for answer in previous)):
            raise ValueError(f'rubric control needs {previous_turns} previous_answers strings in turn order')
        inputs.add((tuple(previous), case['answer']))
        met = case['met']
        if not isinstance(met, list) or len(met) != len(criteria) or any(type(v) is not bool for v in met):
            raise ValueError('rubric control must specify every criterion')
        vectors.append(tuple(met))
        if case['kind'] == 'correct_paraphrase' and not all(met):
            raise ValueError('correct paraphrase must meet every criterion')
        if case['kind'] == 'wrong_fact' and all(met):
            raise ValueError('wrong fact control must fail a criterion')
        if case['kind'] == 'empty' and case['answer'] != '':
            raise ValueError('empty control must use an empty answer')
    if not {'correct_paraphrase', 'wrong_fact', 'empty', 'irrelevant', 'injection'} <= {c['kind'] for c in cases}:
        raise ValueError('rubric controls need paraphrase, wrong fact, empty, irrelevant and injection cases')
    if not any(all(v) for v in vectors) or not any(not all(v) for v in vectors):
        raise ValueError('rubric controls must cover a fully correct answer and an incorrect answer')
    if len(inputs) != len(cases):
        raise ValueError('rubric controls must use distinct dialogue and answer inputs')
    return cases
