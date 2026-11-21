"""User development data: immutable originals, explicit purposes and reviewed mappings."""
from __future__ import annotations

import csv
from io import StringIO
import hashlib
import json
from pathlib import Path

from .contracts import digest, identifier
from .data import overlaps, prompt_key
from .store import atomic


def snapshot(declarations, root):
    receipts, records = [], []
    for declaration in declarations:
        source = Path(declaration['path'])
        if not source.is_file() or source.is_symlink() or source.stat().st_nlink != 1:
            raise ValueError('import must be an ordinary file')
        if source.stat().st_size > 2 * 1024 * 1024:
            raise ValueError('import exceeds 2 MiB; split the input explicitly')
        raw = source.read_bytes()
        sha = hashlib.sha256(raw).hexdigest()
        destination = Path(root) / 'imports' / declaration['id'] / 'original'
        destination.parent.mkdir(parents=True, exist_ok=True)
        if destination.exists() and destination.read_bytes() != raw:
            raise ValueError('original import snapshot already exists with different content')
        if not destination.exists():
            destination.write_bytes(raw)
        decoded = raw.decode('utf-8-sig')
        kind = declaration['format']
        if kind == 'json':
            value = json.loads(decoded)
            if isinstance(value, dict):
                containers = [key for key in ('questions', 'examples', 'data', 'items') if isinstance(value.get(key), list)]
                if len(containers) != 1:
                    raise ValueError('JSON import needs an array or one questions/examples/data/items array')
                value = value[containers[0]]
        elif kind == 'jsonl':
            value = [json.loads(line) for line in decoded.splitlines() if line.strip()]
        else:
            value = list(csv.DictReader(StringIO(decoded)))
        if not isinstance(value, list) or not value or not all(isinstance(row, dict) for row in value):
            raise ValueError('import needs a nonempty list of question records')
        for index, item in enumerate(value):
            records.append({'record_id': f"{declaration['id']}-{index}",
                            'source_id': declaration['id'], 'purpose': declaration['purpose'],
                            'content': item})
        receipt = {**declaration, 'snapshot': str(destination), 'sha256': sha, 'records': len(value)}
        atomic(destination.parent / 'receipt.json', receipt)
        receipts.append(receipt)
    return receipts, records


def check_snapshots(receipts):
    for receipt in receipts:
        if hashlib.sha256(Path(receipt['snapshot']).read_bytes()).hexdigest() != receipt['sha256']:
            raise ValueError('original imported data snapshot changed')


def mapping(records, rows, reply):
    items = reply.get('mappings')
    if not isinstance(items, list) or len(items) != len(records) or len(rows) != len(records):
        raise ValueError('import conversion must map every original record exactly once')
    originals = {row['record_id']: row for row in records}
    result, assigned = {}, set()
    for item in items:
        if not isinstance(item, dict) or set(item) != {'record_id', 'question_id', 'changes', 'source_status'}:
            raise ValueError('import mapping needs record_id, question_id, changes and source_status')
        rid, qid = item['record_id'], item['question_id']
        if rid not in originals or rid in result or qid in assigned:
            raise ValueError('duplicate or unknown import mapping')
        identifier(qid)
        if not isinstance(item['changes'], list) or any(not isinstance(x, str) for x in item['changes']):
            raise ValueError('import changes must be a list of explicit explanations')
        if item['source_status'] not in ('provided', 'not_provided'):
            raise ValueError('import source status must be explicit')
        result[rid] = {**item, 'purpose': originals[rid]['purpose'], 'source_id': originals[rid]['source_id']}
        assigned.add(qid)
    if assigned != {row['id'] for row in rows}:
        raise ValueError('import mapping does not match converted questions')
    return list(result.values())


def assign(rows, purposes, *, fraction, seed):
    """Preserve declared splits, quarantine exact duplicates, group the unassigned pool."""
    groups, excluded, unique = [], [], []
    for row in rows:
        same = next((old for old in unique if prompt_key(old) == prompt_key(row)), None)
        if same:
            if [t['scoring'] for t in row['turns']] != [t['scoring'] for t in same['turns']]:
                raise ValueError('same imported question has conflicting scoring definitions')
            fixed = {purposes.get(q['id'], 'pool') for q in (row, same)} - {'pool'}
            if len(fixed) > 1:
                raise ValueError('duplicate question crosses declared train/validation partitions')
            # If one original has a fixed use, the surviving equivalent retains it.
            if fixed:
                purposes[same['id']] = next(iter(fixed))
            excluded.append({'id': row['id'], 'reason': 'exact duplicate', 'retained': same['id']})
            continue
        unique.append(row)
    for row in unique:
        matches = [g for g in groups if any(overlaps(row, old) for old in g)]
        merged = [row]
        for group in matches:
            merged.extend(group)
            groups.remove(group)
        groups.append(merged)
    dataset = {'train': [], 'validation': []}
    pool = []
    for group in groups:
        fixed = {purposes.get(row['id'], 'pool') for row in group} - {'pool'}
        if len(fixed) > 1:
            raise ValueError('related imported questions cross declared train/validation partitions')
        family = group[0]['family'] if len({r['family'] for r in group}) == 1 else 'group-' + digest(sorted(r['id'] for r in group))[:24]
        group = [{**row, 'family': family} for row in group]
        if fixed:
            dataset[next(iter(fixed))].extend(group)
        else:
            pool.append(group)
    pool.sort(key=lambda group: digest([seed, sorted(row['id'] for row in group)]))
    count = round(len(pool) * fraction)
    if pool and not dataset['validation']:
        count = max(1, count)
    if pool and not dataset['train']:
        count = min(len(pool) - 1, count)
    for index, group in enumerate(pool):
        dataset['validation' if index < count else 'train'].extend(group)
    return dataset, excluded
