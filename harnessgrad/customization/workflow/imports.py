"""User development data: immutable originals, explicit purposes and reviewed mappings."""
from __future__ import annotations

import csv
from io import StringIO
import hashlib
import json
from pathlib import Path

from harnessgrad.improvement.contracts import reject_json_constant, unique_json_object
from .contracts import digest, encode, identifier
from .data import overlaps, prompt_key
from .store import atomic


def _records(raw, kind):
    decoded = raw.decode('utf-8-sig')
    def read(value):
        result = json.loads(value, object_pairs_hook=unique_json_object,
                            parse_constant=reject_json_constant)
        # JSON exponents such as 1e999 can overflow without parse_constant.
        # Refuse them before any originals or baseline files are published.
        encode(result)
        return result
    if kind == 'json':
        value = read(decoded)
        if isinstance(value, dict):
            containers = [key for key in ('questions', 'examples', 'data', 'items')
                          if isinstance(value.get(key), list)]
            if len(containers) != 1:
                raise ValueError('JSON import needs an array or one questions/examples/data/items array')
            value = value[containers[0]]
    elif kind == 'jsonl':
        value = [read(line) for line in decoded.splitlines() if line.strip()]
    else:
        try:
            reader = csv.DictReader(StringIO(decoded), strict=True)
            fields = reader.fieldnames
            if not fields or any(not name.strip() for name in fields) or len(set(fields)) != len(fields):
                raise ValueError('CSV import needs unique nonempty column names')
            value = list(reader)
        except csv.Error as exc:
            raise ValueError('invalid CSV import') from exc
        if any(None in row or any(cell is None for cell in row.values()) for row in value):
            raise ValueError('CSV record has more or fewer fields than its header')
    if not isinstance(value, list) or not value or not all(isinstance(row, dict) for row in value):
        raise ValueError('import needs a nonempty list of question records')
    return value


def snapshot(declarations, root):
    receipts, records, prepared = [], [], []
    # Validate every file before publishing originals. A malformed later file
    # must not leave a partial initialization that prevents correcting inputs.
    for declaration in declarations:
        source = Path(declaration['path'])
        if not source.is_file() or source.is_symlink() or source.stat().st_nlink != 1:
            raise ValueError('import must be an ordinary file')
        if source.stat().st_size > 2 * 1024 * 1024:
            raise ValueError('import exceeds 2 MiB; split the input explicitly')
        raw = source.read_bytes()
        sha = hashlib.sha256(raw).hexdigest()
        prepared.append((declaration, raw, sha, _records(raw, declaration['format'])))
    for declaration, raw, sha, value in prepared:
        destination = Path(root) / 'imports' / declaration['id'] / 'original'
        destination.parent.mkdir(parents=True, exist_ok=True)
        if destination.exists() and destination.read_bytes() != raw:
            raise ValueError('original import snapshot already exists with different content')
        if not destination.exists():
            destination.write_bytes(raw)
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
        received = len(items) if isinstance(items, list) else 'missing/non-list'
        raise ValueError('import conversion must map every original record exactly once; '
                         f'assigned={len(records)}, questions={len(rows)}, mappings={received}')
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


def assign(rows, purposes, *, fraction, seed, reviewed_groups=None):
    """Preserve declared splits, quarantine exact duplicates, group the unassigned pool."""
    groups, excluded, unique = [], [], []
    for row in rows:
        same = next((old for old in unique if prompt_key(old) == prompt_key(row)), None)
        if same:
            if purposes.get(row['id']) == purposes.get(same['id']) == 'validation':
                # Even conflicting original references are auditable supplied
                # validation records; disagreement is not an execution failure.
                unique.append(row)
                continue
            if [t['scoring'] for t in row['turns']] != [t['scoring'] for t in same['turns']]:
                raise ValueError('same imported question has conflicting scoring definitions')
            fixed = {purposes.get(q['id'], 'pool') for q in (row, same)} - {'pool'}
            if len(fixed) > 1:
                raise ValueError('duplicate question crosses declared train/validation partitions')
            if purposes.get(row['id']) == 'validation':
                # A pool copy must not replace a declared validation record.
                unique.remove(same)
                unique.append(row)
                excluded.append({'id': same['id'], 'reason': 'exact duplicate', 'retained': row['id']})
                continue
            # If one original has a fixed use, the surviving equivalent retains it.
            if fixed:
                purposes[same['id']] = next(iter(fixed))
            excluded.append({'id': row['id'], 'reason': 'exact duplicate', 'retained': same['id']})
            continue
        unique.append(row)
    for row in unique:
        def related(old):
            if reviewed_groups is None:
                return overlaps(row, old)
            # Semantic review may separate fuzzy neighbors, never hard relations.
            return (row['family'] == old['family'] or prompt_key(row) == prompt_key(old)
                    or row['id'] in reviewed_groups and old['id'] in reviewed_groups
                    and reviewed_groups[row['id']] == reviewed_groups[old['id']])
        matches = [g for g in groups if any(related(old) for old in g)]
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
            side = next(iter(fixed))
            for row in group:
                if side == 'validation' and purposes.get(row['id'], 'pool') == 'pool':
                    excluded.append({'id': row['id'], 'reason': 'pool overlaps fixed validation'})
                else:
                    dataset[side].append(row)
        else:
            pool.append(group)
    pool.sort(key=lambda group: digest([seed, sorted(row['id'] for row in group)]))
    if any(purpose == 'validation' for purpose in purposes.values()):
        # The supplied validation set defines the denominator. Unassigned input
        # can augment training, never silently add tasks to fixed validation.
        dataset['train'].extend(row for group in pool for row in group)
        return dataset, excluded
    count = round(len(pool) * fraction)
    if pool and not dataset['validation']:
        count = max(1, count)
    if pool and not dataset['train']:
        count = min(len(pool) - 1, count)
    for index, group in enumerate(pool):
        dataset['validation' if index < count else 'train'].extend(group)
    return dataset, excluded
