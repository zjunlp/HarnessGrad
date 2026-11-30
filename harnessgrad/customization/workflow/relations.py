"""Private data-publication gate: retrieved neighbors and independent pair review."""
from __future__ import annotations

from pathlib import Path
import uuid

from . import agents, retrieval
from .contracts import UnresolvedReview, digest, read_json, text
from .store import atomic


def validate(reply, context):
    if not isinstance(reply, dict) or set(reply) != {'pairs'} or not isinstance(reply['pairs'], list):
        raise ValueError('relatedness review must return pairs')
    supplied = {pair['id']: pair for pair in context['pairs']}
    seen = set()
    for item in reply['pairs']:
        if not isinstance(item, dict) or set(item) != {'id', 'verdict', 'reason', 'left_quote', 'right_quote'}:
            raise ValueError('pair review needs id, verdict, reason and two quotes')
        if item['id'] not in supplied or item['id'] in seen:
            raise ValueError('pair review has an unknown or repeated id')
        seen.add(item['id'])
        if item['verdict'] not in ('same', 'different', 'uncertain'):
            raise ValueError('pair verdict must be same, different or uncertain')
        text(item['reason'], 'pair review reason')
        for side in ('left', 'right'):
            quote = item[side + '_quote']
            if not isinstance(quote, str) or (item['verdict'] != 'uncertain' and not quote.strip()):
                raise ValueError('resolved pair review needs excerpts from both questions')
            if not any(quote in prompt for prompt in supplied[item['id']][side]):
                raise ValueError('pair evidence is absent from the supplied question')
    if seen != set(supplied):
        raise ValueError('review must cover every assigned pair exactly once')
    return reply


def check(rows, config, *, root, timeout, identity, preferred=(), invoke=None, embed=None, env=None, progress=lambda value: None):
    if len({row['id'] for row in rows}) != len(rows):
        raise ValueError('relatedness input repeats question ids')
    invoke = agents.invoke if invoke is None else invoke
    cfg = retrieval.configuration(config)
    input_sha = digest(rows)
    binding = digest({'input': input_sha, 'config': cfg, 'identity': identity, 'preferred': sorted(preferred)})
    root = Path(root)
    retrieved = retrieval.candidates(rows, cfg, root=root, env=env, embed=embed)
    audit_root = root / binding
    atomic(audit_root / 'retrieval.json', retrieved)
    parents = list(range(len(rows)))

    def find(i):
        while parents[i] != i:
            i = parents[i]
        return i

    def join(i, j):
        parents[find(j)] = find(i)

    def review(pairs, phase):
        outcomes = {}
        size = cfg['review_batch_size']
        for start in range(0, len(pairs), size):
            batch = pairs[start:start + size]
            context = {'pairs': [{'id': f'pair-{offset}',
                         'left': [turn['prompt'] for turn in rows[i]['turns']],
                         'right': [turn['prompt'] for turn in rows[j]['turns']]}
                        for offset, (i, j) in enumerate(batch)]}
            key = digest({'context': context, 'phase': phase, 'binding': binding})
            path = audit_root / (key + '.json')
            if path.exists():
                saved = read_json(path)
                if saved['key'] != key:
                    raise ValueError('relatedness review identity changed')
                output = saved['output']
            else:
                attempt = audit_root / ('attempt-' + uuid.uuid4().hex + '.json')
                atomic(attempt, {'key': key, 'context': context, 'phase': phase, 'status': 'started'})
                try:
                    output = invoke('review_pairs', context, timeout=timeout)
                    validate(output['reply'], context)
                except Exception as exc:
                    atomic(attempt, {'key': key, 'context': context, 'phase': phase, 'status': 'failed',
                                     'error_type': type(exc).__name__, 'repairs': getattr(exc, 'repairs', [])})
                    raise
                saved = {'key': key, 'context': context, 'phase': phase, 'output': output}
                atomic(path, saved)
                atomic(attempt, {**saved, 'status': 'completed'})
            checked = validate(output['reply'], context)
            mapped = {item['id']: item for item in checked['pairs']}
            for offset, pair in enumerate(batch):
                verdict = mapped[f'pair-{offset}']['verdict']
                if verdict == 'uncertain':
                    raise UnresolvedReview('question_relatedness',
                                           'relatedness review is unresolved; publication is blocked')
                outcomes[pair] = verdict
            progress({'phase': phase, 'completed_pairs': min(start + size, len(pairs)), 'total_pairs': len(pairs)})
        return outcomes

    pending = []
    for pair in retrieved['pairs']:
        i, j = pair['left'], pair['right']
        if retrieval.question_text(rows[i]) == retrieval.question_text(rows[j]):
            join(i, j)
        else:
            pending.append((i, j))
    for (i, j), verdict in review(pending, 'candidate_review').items():
        if verdict == 'same':
            join(i, j)
    groups = {}
    for i in range(len(rows)):
        groups.setdefault(find(i), []).append(i)
    preferred = set(preferred)
    membership, duplicates, confirmations = {}, [], []
    for group in groups.values():
        group.sort(key=lambda i: (rows[i]['id'] not in preferred, i))
        representative = group[0]
        for i in group:
            membership[rows[i]['id']] = rows[representative]['id']
        for i in group[1:]:
            duplicates.append({'id': rows[i]['id'], 'representative': rows[representative]['id']})
            if retrieval.question_text(rows[i]) != retrieval.question_text(rows[representative]):
                confirmations.append((representative, i))
    # Every proposed semantic deletion is checked directly against its survivor,
    # in a fresh call without the candidate review's conclusions.
    confirmed = review(confirmations, 'representative_confirmation')
    if any(verdict != 'same' for verdict in confirmed.values()):
        raise UnresolvedReview('question_relatedness',
                               'independent representative review disagreed; publication is blocked')
    result = {'input_sha256': input_sha, 'binding': binding, 'groups': membership,
              'duplicates': duplicates, 'retrieval': retrieved['metadata'],
              'confirmed_pairs': len(confirmations), 'audit_path': str(audit_root)}
    atomic(audit_root / 'result.json', result)
    return result
