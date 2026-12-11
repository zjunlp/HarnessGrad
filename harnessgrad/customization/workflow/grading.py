"""Evidence-bearing rubric judgments, private audit records and independent checks."""
from __future__ import annotations

from pathlib import Path
import time
import uuid

from . import scorers, timeline
from .contracts import UnresolvedReview, checkpoint_pause, digest, read_json, text
from .store import atomic, lock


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


class CalibrationControlIssue(scorers.ControlMismatch):
    """A structurally invalid or reproducibly failing question-side control."""

    def __init__(self, message, *, control=None, code='control_mismatch'):
        super().__init__(message)
        self.control = control
        self.code = code


def run_control(evaluate, *, expected, scratch, identity, control, total, pause_requested,
                mismatch, control_results=None, **fields):
    """Reuse a known control verdict only when its complete private input identity is pinned."""
    checkpoint_pause(pause_requested)
    receipt = None
    if identity is not None:
        binding = digest(identity)
        receipt = Path(scratch) / 'controls' / (binding + '.json')
    with (timeline.tags(control=control, **fields),
          timeline.span('scorer_control', total=total) as event):
        outcome = {'control': control, 'kind': fields['operation'],
                   'task_id': fields['task_id'], 'turn': fields.get('turn')}
        if receipt is not None and receipt.exists():
            saved = read_json(receipt)
            if saved.get('binding') != binding or type(saved.get('matched')) is not bool:
                raise ValueError('invalid saved scorer control receipt')
            matched = saved['matched']
            event['status'] = 'reused'
            if 'actual' in saved:
                outcome['actual'] = saved['actual']
        else:
            try:
                value = evaluate()
            except (ValueError, RuntimeError, OSError) as exc:
                if issue := getattr(exc, 'calibration_issue', None):
                    event['code'] = issue['code']
                # Preserve this safe location if a sandbox scorer fails before
                # it can supply an ordinary verdict or mismatch result.
                exc.control = control
                raise
            matched = value == expected
            outcome['actual'] = value
            if type(value) in (int, float):
                event['score'] = value
            if receipt is not None:
                atomic(receipt, {'binding': binding, 'matched': matched,
                                 'task_id': fields['task_id'], 'turn': fields.get('turn'),
                                 'control': control, 'kind': fields['operation'], 'actual': value})
        if control_results is not None:
            control_results.append({**outcome, 'matched': matched})
        if not matched:
            event['code'] = 'control_mismatch'
            raise mismatch()


def assess(rule, answer, *, question, execution, scratch, judge, identity, pause_requested=None):
    context = {'question': question, 'answer': answer, 'reference': rule['reference'],
               'criteria': rule['criteria'], 'judgment_contract': 'answer_evidence_v1'}
    binding = digest({'context': context, 'execution': execution, 'identity': identity})
    root = Path(scratch) / 'grading' / binding
    root.mkdir(parents=True, exist_ok=True)

    def call(role, filename, *, request=context, receipt_binding=binding):
        checkpoint_pause(pause_requested)
        operation = filename.removesuffix('.json')
        path = root / filename
        criteria = len(request['criteria'])
        with (lock(root / '.assessment.lock'),
              timeline.span('rubric_assessment', role=role, operation=operation, total=criteria,
                            timeout_s=execution['request_timeout_s']) as event):
            if path.exists():
                saved = read_json(path)
                if saved['binding'] != receipt_binding:
                    raise ValueError('judgment cache identity changed')
                validate(saved['output']['reply'], request)
                event.update(status='reused', completed=criteria)
                return saved['output']
            attempt = root / ('attempt-' + uuid.uuid4().hex + '.json')
            started = time.monotonic()
            record = {'role': role, 'binding': receipt_binding, 'context': request}
            atomic(attempt, {**record, 'status': 'started'})
            try:
                if judge is None:
                    from .evaluation.judge import invoke
                    output = invoke(role, request, timeout=execution['request_timeout_s'],
                                    pause_requested=pause_requested)
                else:
                    output = judge(role, request, timeout=execution['request_timeout_s'])
                output = {**output, 'reply': validate(output['reply'], request)}
            except Exception as exc:
                # Detailed model data stays on the evaluator side, never in Main's error.
                record.update(status='failed', error_type=type(exc).__name__, elapsed_s=time.monotonic() - started)
                if 'output' in locals():
                    record['output'] = output
                atomic(attempt, record)
                raise
            atomic(path, {'binding': receipt_binding, 'output': output})
            atomic(attempt, {**record, 'status': 'completed',
                             'output': output, 'elapsed_s': time.monotonic() - started})
            event['completed'] = criteria
            return output

    first = call('judge', 'assessment.json')
    initial = verdicts(first['reply'])
    fraction = execution.get('judge_audit_fraction', 0.1)
    sampled = int(binding[:16], 16) / 2**64 < fraction
    review = None
    if sampled or 'uncertain' in initial:
        # Fresh call receives the same materials, not the first verdict/reason.
        review = call('judge_review', 'review.json')
    resolved = initial[:]
    adjudication = None
    disputed = []
    if review:
        for index, second in enumerate(verdicts(review['reply'])):
            if resolved[index] == 'uncertain':
                resolved[index] = second
            elif second != resolved[index]:
                resolved[index] = 'uncertain'
        disputed = [index for index, verdict in enumerate(resolved) if verdict == 'uncertain']
        if disputed:
            request = {
                **context,
                'build_mode': 'rubric_adjudication',
                'criteria': [context['criteria'][index] for index in disputed],
                'prior_judgments': [
                    {
                        'assessment': {**first['reply']['criteria'][original], 'index': compact},
                        'review': {**review['reply']['criteria'][original], 'index': compact},
                    }
                    for compact, original in enumerate(disputed)
                ],
            }
            adjudication_binding = digest({'assessment_binding': binding, 'indices': disputed, 'context': request})
            adjudication = call('build', 'adjudication.json', request=request, receipt_binding=adjudication_binding)
            for index, verdict in zip(disputed, verdicts(adjudication['reply']), strict=True):
                resolved[index] = verdict
    audit = {'binding': binding, 'identity': identity, 'assessment': first,
             'review': review, 'sampled': sampled, 'resolved_verdicts': resolved,
             'status': 'unresolved' if 'uncertain' in resolved else 'scored'}
    if adjudication:
        audit.update(adjudication=adjudication, adjudicated_indices=disputed)
    atomic(root / 'audit.json', audit)
    if audit['status'] == 'unresolved':
        # Retained valid judgments prevent retries from shopping for a favorable score.
        raise UnresolvedReview('rubric_judgment', 'rubric judgment is unresolved; no score may enter aggregation')
    usages = [o.get('usage') or {} for o in (first, review, adjudication) if o]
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
