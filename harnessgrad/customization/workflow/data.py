"""Versioned source-backed QA records and deterministic grouped partitions.

These are authored development questions, not an adapter for any named benchmark.
The schema also accepts an explicit task/environment/verifier adapter produced and
independently reviewed by the data roles; evaluator code never enters a candidate.
"""
from __future__ import annotations

import html
import math
from collections import Counter
import re
import unicodedata
import time
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from .contracts import digest, identifier, number, positive_int, text, validate_turn_scoring


def assert_scoring_protocol(rows, protocol):
    """Enforce declared public scorer parameters without rewriting any question."""
    if 'turn_scoring' not in protocol:
        return
    rules = protocol['turn_scoring']
    validate_turn_scoring(rules)
    differences = Counter()
    for row in rows:
        turns = row.get('turns') if isinstance(row, dict) else None
        if not isinstance(turns, list) or len(turns) != len(rules):
            differences[(0, 'turn_count')] += 1
            continue
        for index, (turn, required) in enumerate(zip(turns, rules)):
            observed = turn.get('scoring') if isinstance(turn, dict) else None
            observed = observed if isinstance(observed, dict) else {}
            for key, expected in required.items():
                actual = observed.get(key)
                if type(actual) in (int, float) and type(expected) in (int, float):
                    same = math.isfinite(actual) and actual == expected
                else:
                    same = type(actual) is type(expected) and actual == expected
                if not same:
                    differences[(index + 1, key)] += 1
    if differences:
        # Field names come only from the validated public constraint schema.
        # Do not expose question IDs, answers, model-authored values or prose.
        details = ', '.join(f'turn {index} {key} ({count} records)'
                            for (index, key), count in sorted(differences.items()))
        raise ValueError('question scoring violates fixed protocol: ' + details +
                         '. Use protocol.turn_scoring; examples do not override its settings.')


def load_source(source, *, timeout):
    if 'text' in source:
        content = source['text']
    elif 'path' in source:
        path = Path(source['path'])
        if not path.is_file() or path.is_symlink() or path.stat().st_nlink != 1:
            raise ValueError('source must be an ordinary owned file')
        if path.stat().st_size > 2 * 1024 * 1024:
            raise ValueError('source exceeds 2 MiB; select a document excerpt explicitly')
        content = path.read_text(encoding='utf-8')
    else:
        url = source.get('url', '')
        parts = urlsplit(url)
        if parts.scheme != 'https' or not parts.hostname or parts.username or parts.password:
            raise ValueError('source URL must be public HTTPS without credentials')
        deadline = time.monotonic() + timeout
        with urlopen(Request(url, headers={'User-Agent': 'HarnessGrad-domain/1'}), timeout=timeout) as response:
            chunks, size = [], 0
            while size <= 2 * 1024 * 1024:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError('source request deadline exceeded')
                sock = getattr(getattr(getattr(response, 'fp', None), 'raw', None), '_sock', None)
                if sock is not None:
                    sock.settimeout(remaining)
                chunk = response.read1(min(65536, 2 * 1024 * 1024 + 1 - size))
                if not chunk:
                    break
                chunks.append(chunk)
                size += len(chunk)
            raw = b''.join(chunks)
        if len(raw) > 2 * 1024 * 1024:
            raise ValueError('source exceeds 2 MiB')
        content = raw.decode('utf-8')
        content = re.sub(r'<(script|style)\b[^>]*>.*?</\1>', '', content, flags=re.S | re.I)
        content = html.unescape(re.sub(r'<[^>]+>', ' ', content))
    text(content, 'source content')
    return {'id': identifier(source['id']), 'title': source.get('title', source['id']),
            'text': content, 'sha256': digest(content),
            'origin': source.get('url') or source.get('path') or 'provided text'}


def scoring(rule):
    if not isinstance(rule, dict):
        raise ValueError('scoring rule must be an object')
    kind = rule.get('kind')
    fields = {'exact': {'kind', 'answers', 'case_sensitive'},
              'numeric': {'kind', 'value', 'absolute_tolerance', 'relative_tolerance'},
              'rubric': {'kind', 'reference', 'criteria'},
              'command': {'kind', 'code', 'cases'}}
    if kind not in fields or set(rule) != fields[kind]:
        raise ValueError('unsupported or incomplete scoring rule')
    if kind == 'exact':
        if not isinstance(rule['answers'], list) or not rule['answers']:
            raise ValueError('exact scoring needs answer alternatives')
        for index, answer in enumerate(rule['answers']):
            if not isinstance(answer, str) or not answer.strip():
                raise ValueError(f'exact scorer answers[{index}] must be a nonempty string; '
                                 f'got {type(answer).__name__}. answers is a flat list, not a list of answer lists.')
        if type(rule['case_sensitive']) is not bool:
            raise ValueError('case_sensitive must be boolean')
    elif kind == 'numeric':
        number(rule['value'], 'expected value', minimum=-float('inf'))
        for key in ('absolute_tolerance', 'relative_tolerance'):
            number(rule[key], key)
    elif kind == 'rubric':
        text(rule['reference'], 'reference')
        if not isinstance(rule['criteria'], list) or not rule['criteria']:
            raise ValueError('rubric needs criteria')
        for criterion in rule['criteria']:
            if isinstance(criterion, str):
                text(criterion, 'criterion')
            else:
                if not isinstance(criterion, dict) or set(criterion) != {'kind', 'requirement', 'equivalents'}:
                    raise ValueError('structured criterion needs kind, requirement and equivalents')
                if criterion['kind'] not in ('content', 'absence'):
                    raise ValueError('criterion kind must be content or absence')
                text(criterion['requirement'], 'criterion requirement')
                if not isinstance(criterion['equivalents'], list):
                    raise ValueError('criterion equivalents must be a list')
                for equivalent in criterion['equivalents']:
                    text(equivalent, 'acceptable equivalent')
    else:
        text(rule['code'], 'scorer code')
        compile(rule['code'], '<authored-scorer>', 'exec')
        if not isinstance(rule['cases'], list) or len(rule['cases']) < 2:
            raise ValueError('authored scorer needs positive and negative test cases')
        for case in rule['cases']:
            if set(case) != {'answer', 'score'} or not isinstance(case['answer'], str):
                raise ValueError('invalid scorer test case')
            number(case['score'], 'test score', maximum=1)
        if len({case['score'] for case in rule['cases']}) < 2:
            raise ValueError('scorer cases must cover different outcomes')
    return rule


def questions(rows, *, sources=None):
    if not isinstance(rows, list) or not rows:
        raise ValueError('questions must be a nonempty list')
    ids = set()
    for row in rows:
        if not isinstance(row, dict) or set(row) != {
                'id', 'family', 'category', 'turns', 'sources', 'evidence'}:
            raise ValueError('question needs id, family, category, turns, sources and evidence')
        qid = identifier(row['id'])
        if qid in ids:
            raise ValueError('duplicate question id')
        ids.add(qid)
        identifier(row['family'])
        text(row['category'], 'category')
        text(row['evidence'], 'evidence')
        if not isinstance(row['sources'], list) or not row['sources']:
            raise ValueError('question needs sources')
        for source in row['sources']:
            identifier(source)
            if sources is not None and source not in sources:
                raise ValueError('question cites an unknown source')
        if not isinstance(row['turns'], list) or not row['turns']:
            raise ValueError('question needs at least one turn')
        for turn in row['turns']:
            if set(turn) != {'prompt', 'scoring'}:
                raise ValueError('turn needs prompt and private scoring')
            text(turn['prompt'], 'prompt')
            scoring(turn['scoring'])
    return rows


def public_question(row):
    return {key: row[key] for key in ('id', 'category')} | {
        'turns': [{'prompt': turn['prompt']} for turn in row['turns']]}


def normalized(value):
    return ''.join(c for c in unicodedata.normalize('NFKC', value).casefold() if c.isalnum())


def prompt_key(row):
    # Exact duplicates must preserve mathematical operators, case-sensitive
    # literals and dialogue boundaries. Similarity grouping is a separate rule.
    return tuple(turn['prompt'] for turn in row['turns'])


def overlaps(left, right):
    if left['family'] == right['family'] or prompt_key(left) == prompt_key(right):
        return True
    a, b = (normalized(' '.join(turn['prompt'] for turn in row['turns']))
            for row in (left, right))
    # Near-identical wording is grouped even when a builder supplies different IDs.
    def grams(value):
        return {value[i:i + 4] for i in range(max(1, len(value) - 3))}
    ga, gb = grams(a), grams(b)
    return bool(ga and gb and len(ga & gb) / len(ga | gb) >= 0.85)


def connected_groups(rows):
    groups = []
    for row in rows:
        matches = [group for group in groups if any(overlaps(row, old) for old in group)]
        merged = [row]
        for group in matches:
            merged.extend(group)
            groups.remove(group)
        groups.append(merged)
    return groups


def canonical_families(rows):
    """Use the same statistical family for every connected overlap group."""
    result = []
    for group in connected_groups(rows):
        names = {row['family'] for row in group}
        family = next(iter(names)) if len(names) == 1 else 'group-' + digest(sorted(row['id'] for row in group))[:24]
        result.extend({**row, 'family': family} for row in group)
    return result


def partition(rows, *, fraction, seed):
    """Connected families stay together, including duplicate/near-duplicate prompts."""
    groups = connected_groups(canonical_families(rows))
    if len(groups) < 2:
        raise ValueError('need at least two independent question families to split')
    groups.sort(key=lambda group: digest([seed, sorted(row['id'] for row in group)]))
    count = max(1, min(len(groups) - 1, round(len(groups) * fraction)))
    validation = [row for group in groups[:count] for row in group]
    train = [row for group in groups[count:] for row in group]
    return {'train': train, 'validation': validation}


def append_questions(dataset, rows, *, side):
    all_existing = dataset['train'] + dataset['validation']
    ids = {row['id'] for row in all_existing}
    for row in rows:
        if row['id'] in ids:
            raise ValueError('new data reuses an existing question id')
        ids.add(row['id'])
        other = dataset['validation' if side == 'train' else 'train']
        if any(overlaps(row, old) for old in other):
            raise ValueError('new question overlaps the other partition')
    return {**dataset, side: canonical_families(dataset[side] + rows)}


REVIEW_OUTCOMES = {'pass': ('pass', 'none')} | {
    verdict + ':' + issue: (verdict, issue)
    for verdict in ('reject', 'uncertain')
    for issue in ('duplicate', 'reference_error', 'ambiguous', 'unsupported',
                  'scorer_error', 'protocol_mismatch', 'unspecified')}


def normalize_reviews(reply):
    """Expand the reviewer's single chosen outcome, never infer or repair a verdict."""
    if not isinstance(reply, dict) or not isinstance(reply.get('reviews'), list):
        raise ValueError('verifier reply must contain a reviews list')
    reviews = []
    for review in reply['reviews']:
        if isinstance(review, dict) and 'outcome' in review:
            if 'verdict' in review or 'issue' in review:
                raise ValueError('review must choose one outcome, not competing verdict/issue fields')
            outcome = review['outcome']
            if not isinstance(outcome, str) or outcome not in REVIEW_OUTCOMES:
                raise ValueError('invalid review outcome; choose a documented pass or problem outcome')
            verdict, issue = REVIEW_OUTCOMES[outcome]
            review = {k: v for k, v in review.items() if k != 'outcome'} | {'verdict': verdict, 'issue': issue}
        reviews.append(review)
    return {**reply, 'reviews': reviews}


def review_result(rows, reply, *, retain_ids=frozenset()):
    reply = normalize_reviews(reply)
    reviews = reply.get('reviews')
    if not isinstance(reviews, list) or len(reviews) != len(rows):
        received = len(reviews) if isinstance(reviews, list) else 0
        raise ValueError(f'verifier must review every assigned question: expected {len(rows)} reviews, '
                         f'received {received}; return the full current batch, not a sample. '
                         'The questions are already prepared; repair this reply without re-importing data.')
    if any(not isinstance(item, dict) or not isinstance(item.get('id'), str) for item in reviews):
        raise ValueError('verifier reviews must be objects with question ids')
    indexed = {item.get('id'): item for item in reviews}
    assigned = {row['id'] for row in rows}
    if len(indexed) != len(rows) or set(indexed) != assigned:
        raise ValueError('verifier returned missing or duplicate question ids: '
                         f'{len(assigned - set(indexed))} assigned ids missing, '
                         f'{len(set(indexed) - assigned)} unassigned ids, '
                         f'{len(reviews) - len(indexed)} repeated entries in the verifier reply. '
                         'Copy every assigned questions[].id exactly once, not an incident id '
                         'inside the question. The current batch is already prepared; '
                         'repair this review reply without re-importing data.')
    accepted = []
    for row in rows:
        review = indexed[row['id']]
        if review.get('verdict') not in ('pass', 'reject', 'uncertain'):
            raise ValueError('invalid question review verdict')
        if review.get('subject', 'unspecified') not in {
                'question', 'reference', 'conversion', 'scorer', 'independent_solution', 'unspecified'}:
            raise ValueError('invalid question review subject; choose exactly one of question, '
                             'reference, conversion, scorer, independent_solution, unspecified')
        issue = review.get('issue', 'none' if review['verdict'] == 'pass' else 'unspecified')
        allowed_issues = {'none', 'duplicate', 'reference_error', 'ambiguous', 'unsupported',
                          'scorer_error', 'protocol_mismatch', 'unspecified'}
        if issue not in allowed_issues:
            raise ValueError('invalid question review issue')
        if (review['verdict'] == 'pass') != (issue == 'none'):
            raise ValueError('question review verdict/issue conflict: pass requires none; '
                             'reject/uncertain require a problem code. Correct this review, '
                             'not the original question or reference.')
        text(review.get('reason'), 'review reason')
        if review['verdict'] == 'pass' or row['id'] in retain_ids:
            family = row['family'] if row['id'] in retain_ids else identifier(review.get('family'))
            turns = []
            for index, turn in enumerate(row['turns']):
                rule = turn['scoring']
                if rule['kind'] == 'command':
                    cases = review.get('scorer_tests', {}).get(str(index))
                    independent = scoring({**rule, 'cases': cases})
                    rule = {**rule, 'cases': rule['cases'] + independent['cases']}
                if rule['kind'] == 'rubric':
                    from .grading import validate_cases
                    validate_cases(review.get('rubric_tests', {}).get(str(index)), rule['criteria'],
                                   previous_turns=index)
                turns.append({**turn, 'scoring': rule})
            accepted.append({**row, 'family': family, 'turns': turns})
    return accepted
