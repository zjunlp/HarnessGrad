"""Reviewed, data-only import templates. No model calls or executable adapter code."""
from __future__ import annotations

from copy import deepcopy
import math

from .contracts import digest, text
from .data import assert_scoring_protocol, questions


FIELDS = {'id', 'family', 'category', 'turns'}
_LOCATION_KEYS = FIELDS | {'prompt', 'scoring', 'kind', 'answers', 'case_sensitive',
    'value', 'absolute_tolerance', 'relative_tolerance', 'reference', 'criteria',
    'code', 'cases', 'answer', 'score', 'number', 'text'}


def _bare_constants(expression, path='template', depth=0):
    """Find every unwrapped scalar without echoing source or model-provided text."""
    if depth > 40:
        raise ValueError('import mapping nesting exceeds 40 levels')
    if isinstance(expression, list):
        return [location for index, item in enumerate(expression)
                for location in _bare_constants(item, f'{path}[{index}]', depth + 1)]
    if not isinstance(expression, dict):
        return [path]
    operators = {'field', 'literal', 'record_id', 'number', 'text'} & expression.keys()
    if operators:
        # Field paths, literal contents and record_id's flag are operator data.
        # Malformed operator objects retain evaluate()'s separate validation.
        if len(expression) == 1 and operators <= {'number', 'text'}:
            operator = next(iter(operators))
            return _bare_constants(expression[operator], path + '.' + operator, depth + 1)
        return []
    return [location for index, (key, item) in enumerate(expression.items())
            for location in _bare_constants(item,
                path + '.' + (key if key in _LOCATION_KEYS else f'<object-key-{index}>'), depth + 1)]


def builder_examples(records):
    """Show the exact root evaluated by field paths, with metadata kept separate."""
    return {'source_rows': [deepcopy(record['content']) for record in records],
            'source_record_ids': [record['record_id'] for record in records]}


def evaluate(expression, record, *, depth=0):
    if depth > 40:
        raise ValueError('import mapping nesting exceeds 40 levels')
    if isinstance(expression, list):
        return [evaluate(item, record, depth=depth + 1) for item in expression]
    if not isinstance(expression, dict):
        raise ValueError('mapping constants require an explicit literal expression')
    operators = {'field', 'literal', 'record_id', 'number', 'text'} & expression.keys()
    if not operators:
        return {key: evaluate(value, record, depth=depth + 1) for key, value in expression.items()}
    if len(expression) != 1:
        raise ValueError('mapping operator must be the only expression key')
    operator = next(iter(operators))
    value = expression[operator]
    if operator == 'literal':
        return deepcopy(value)
    if operator == 'record_id':
        if value is not True:
            raise ValueError('record_id expression requires true')
        return record['record_id']
    if operator == 'field':
        if not isinstance(value, list) or not value:
            raise ValueError('field expression requires a nonempty path array')
        result = record['content']
        for part in value:
            if isinstance(result, dict) and isinstance(part, str) and part in result:
                result = result[part]
            elif isinstance(result, list) and type(part) is int and 0 <= part < len(result):
                result = result[part]
            else:
                # Never echo original values into Main's recovery context.
                raise ValueError('mapping field is missing or has incompatible structure')
        return deepcopy(result)
    result = evaluate(value, record, depth=depth + 1)
    if isinstance(result, (bool, dict, list)) or result is None:
        raise ValueError('mapping type conversion requires a scalar string or number')
    if operator == 'text':
        return str(result)
    try:
        result = float(result)
    except (ValueError, TypeError, OverflowError):
        raise ValueError('mapping number conversion failed') from None
    if not math.isfinite(result):
        raise ValueError('mapping number must be finite')
    return result


def _template(plan, known_sources):
    if (not isinstance(plan, dict) or not {'template', 'explanation'} <= set(plan)
            or set(plan) - {'template', 'explanation', 'supporting_sources'}):
        raise ValueError('import plan needs template, explanation and optional supporting_sources')
    text(plan['explanation'], 'mapping explanation')
    supporting = plan.get('supporting_sources', [])
    if (not isinstance(supporting, list) or any(not isinstance(sid, str) for sid in supporting)
            or len(set(supporting)) != len(supporting) or set(supporting) - known_sources):
        raise ValueError('mapping supporting_sources must name distinct supplied source IDs')
    template = plan['template']
    if not isinstance(template, dict) or set(template) != FIELDS:
        raise ValueError('import template must have ONLY id, family, category and turns; '
                         'the program supplies sources/evidence, with supporting_sources outside template')
    unwrapped = _bare_constants(template)
    if unwrapped:
        raise ValueError('mapping constants require an explicit literal expression at: ' +
                         ', '.join(unwrapped) + '. Wrap each scalar as {"literal": value}; '
                         'field path entries and literal contents are already exempt.')
    return template, supporting


def _render(template, supporting, record):
    row = evaluate(template, record)
    row.update(sources=list(dict.fromkeys([record['source_id'], *supporting])),
               evidence=f"Original record {record['record_id']}.")
    return row


def validate_source(records, plan, *, allowed_sources=(), protocol=None):
    """Check the whole source while retaining only the converted question IDs."""
    from itertools import chain

    records = iter(records)
    first = next(records, None)
    if first is None:
        raise ValueError('import source has no original records')
    known_sources = {first['source_id']} | set(allowed_sources)
    template, supporting = _template(plan, known_sources)
    ids = set()
    for record in chain((first,), records):
        row = _render(template, supporting, record)
        questions([row], sources=known_sources)
        assert_scoring_protocol([row], protocol if protocol is not None else {})
        if row['id'] in ids:
            raise ValueError('duplicate question id')
        ids.add(row['id'])


def convert(records, plan, *, allowed_sources=(), protocol=None):
    known_sources = {record['source_id'] for record in records} | set(allowed_sources)
    template, supporting = _template(plan, known_sources)
    rows, mappings = [], []
    plan_change = 'Deterministic conversion using mapping ' + digest(plan)
    for record in records:
        row = _render(template, supporting, record)
        row['evidence'] = f"Original record {record['record_id']}; content SHA256 {digest(record['content'])}."
        rows.append(row)
        mappings.append({'record_id': record['record_id'], 'question_id': row['id'],
                         'purpose': record['purpose'], 'source_id': record['source_id'],
                         'changes': [plan_change],
                         'source_status': 'not_provided'})
    questions(rows, sources=known_sources)
    assert_scoring_protocol(rows, protocol if protocol is not None else {})
    return rows, mappings


def examples(records, count):
    """Spread conversion examples across the source; this never runs the Harness."""
    count = min(count, len(records))
    if count == 1:
        return records[:1]
    return [records[index * (len(records) - 1) // (count - 1)] for index in range(count)]


def _equal_values(left, right):
    """Exact JSON values, allowing equivalent integer/decimal number notation."""
    if type(left) in (int, float) and type(right) in (int, float):
        return (left == right and (type(left) is int or math.isfinite(left))
                and (type(right) is int or math.isfinite(right)))
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(_equal_values(left[k], right[k]) for k in left)
    if isinstance(left, list):
        return len(left) == len(right) and all(_equal_values(a, b) for a, b in zip(left, right))
    return left == right


def review_diagnostics(plan, records, reply, *, allowed_sources=(), protocol=None):
    """Safe counts for dispatch; never expose example text, answers or review prose."""
    rows, _ = convert(records, plan, allowed_sources=allowed_sources, protocol=protocol)
    actual = {record['record_id']: {key: row[key] for key in FIELDS}
              for record, row in zip(records, rows)}
    reply = reply if isinstance(reply, dict) else {}
    checks = reply.get('checks')
    checks = checks if isinstance(checks, list) else []
    matched, mismatched, seen = set(), set(), set()
    invalid = 0
    for check in checks:
        rid = check.get('record_id') if isinstance(check, dict) else None
        if not isinstance(rid, str) or rid not in actual or rid in seen:
            invalid += 1
            continue
        seen.add(rid)
        (matched if _equal_values(check.get('expected'), actual[rid]) else mismatched).add(rid)
    verdict = reply.get('verdict')
    return {'verdict': verdict if verdict in ('pass', 'reject', 'uncertain') else 'invalid',
            'assigned_examples': len(records), 'matching_examples': len(matched),
            'mismatching_examples': len(mismatched), 'missing_examples': len(actual.keys() - seen),
            'invalid_or_duplicate_checks': invalid}


def review(plan, records, reply, *, allowed_sources=(), protocol=None):
    """The independent reviewer must supply expected converted fields for every example."""
    if not isinstance(reply, dict) or set(reply) != {'verdict', 'reason', 'checks'}:
        raise ValueError('mapping review needs verdict, reason and checks')
    text(reply['reason'], 'mapping review reason')
    if reply['verdict'] not in ('pass', 'reject', 'uncertain'):
        raise ValueError('invalid mapping review verdict')
    if reply['verdict'] != 'pass':
        raise ValueError('independent mapping review did not approve the proposed mapping')
    checks = reply['checks']
    if not isinstance(checks, list) or len(checks) != len(records):
        raise ValueError('mapping review must check every assigned example')
    expected = {}
    for item in checks:
        if not isinstance(item, dict) or set(item) != {'record_id', 'expected'}:
            raise ValueError('mapping check needs record_id and expected fields')
        rid = item['record_id']
        if not isinstance(rid, str) or rid in expected:
            raise ValueError('mapping review repeated a record')
        expected[rid] = item['expected']
    if set(expected) != {record['record_id'] for record in records}:
        raise ValueError('mapping review returned unknown or missing records: checks[].record_id '
                         'must copy original_examples[].record_id from required_record_ids; '
                         'source content.id belongs only inside expected.id')
    rows, _ = convert(records, plan, allowed_sources=allowed_sources, protocol=protocol)
    for record, row in zip(records, rows):
        if not _equal_values(expected[record['record_id']], {key: row[key] for key in FIELDS}):
            raise ValueError('mapping output disagrees with independently expected fields')


def assert_faithful(records, plan, actual, *, allowed_sources=(), protocol=None):
    expected, _ = convert(records, plan, allowed_sources=allowed_sources, protocol=protocol)
    if digest(actual) != digest(expected):
        raise ValueError('converted records changed after mapping approval')
