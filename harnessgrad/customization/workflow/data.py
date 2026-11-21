"""Versioned source-backed QA records and deterministic grouped partitions.

These are authored development questions, not an adapter for any named benchmark.
The schema also accepts an explicit task/environment/verifier adapter produced and
independently reviewed by the data roles; evaluator code never enters a candidate.
"""
from __future__ import annotations

import html
import re
import unicodedata
import time
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from .contracts import digest, identifier, number, positive_int, text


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
        for answer in rule['answers']:
            text(answer, 'answer')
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
            text(criterion, 'criterion')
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
    return normalized(' '.join(turn['prompt'] for turn in row['turns']))


def overlaps(left, right):
    if left['family'] == right['family'] or prompt_key(left) == prompt_key(right):
        return True
    a, b = prompt_key(left), prompt_key(right)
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


def review_result(rows, reply):
    reviews = reply.get('reviews')
    if not isinstance(reviews, list) or len(reviews) != len(rows):
        raise ValueError('verifier must review every assigned question')
    indexed = {item.get('id'): item for item in reviews}
    if len(indexed) != len(rows) or set(indexed) != {row['id'] for row in rows}:
        raise ValueError('verifier returned missing or duplicate question ids')
    accepted = []
    for row in rows:
        review = indexed[row['id']]
        if review.get('verdict') not in ('pass', 'reject', 'uncertain'):
            raise ValueError('invalid question review verdict')
        text(review.get('reason'), 'review reason')
        if review['verdict'] == 'pass':
            family = identifier(review.get('family'))
            turns = []
            for index, turn in enumerate(row['turns']):
                rule = turn['scoring']
                if rule['kind'] == 'command':
                    cases = review.get('scorer_tests', {}).get(str(index))
                    independent = scoring({**rule, 'cases': cases})
                    rule = {**rule, 'cases': rule['cases'] + independent['cases']}
                turns.append({**turn, 'scoring': rule})
            accepted.append({**row, 'family': family, 'turns': turns})
    return accepted
