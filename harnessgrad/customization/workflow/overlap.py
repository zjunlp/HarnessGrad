"""Semantic review of fuzzy import groups, without answers or declared split labels."""
from .contracts import digest, text
from .data import connected_groups, prompt_key


def strong(left, right):
    return left['family'] == right['family'] or prompt_key(left) == prompt_key(right)


def components(rows):
    """Character similarity proposes groups; it cannot establish shared case identity."""
    result = []
    for group in connected_groups(rows):
        # If exact prompts / declared families already connect the entire group,
        # no model may split that deterministic relationship.
        reached = {group[0]['id']}
        while True:
            more = {row['id'] for row in group if any(
                old['id'] in reached and strong(row, old) for old in group)}
            if more <= reached:
                break
            reached |= more
        if len(reached) != len(group):
            result.append(group)
    return result


def context(groups):
    families = {}; counter = 0; result = []
    for index, group in enumerate(groups):
        questions = []
        for row in group:
            counter += 1
            family = families.setdefault(row['family'], f'family-{len(families) + 1}')
            questions.append({'id': f'question-{counter}', 'family': family,
                              'turns': [{'prompt': turn['prompt']} for turn in row['turns']]})
        result.append({'id': f'component-{index + 1}', 'questions': questions})
    return {'components': result}


def review(groups, reply):
    if not isinstance(reply, dict) or set(reply) != {'verdict', 'reason', 'components'}:
        raise ValueError('relatedness review needs verdict, reason and components')
    text(reply['reason'], 'relatedness reason')
    if reply['verdict'] != 'pass':
        raise ValueError('independent relatedness review is unresolved')
    decisions = reply['components']
    if not isinstance(decisions, list) or len(decisions) != len(groups):
        raise ValueError('relatedness review must cover every assigned component')
    public = context(groups)['components']; by_id = {}
    for item in decisions:
        if (not isinstance(item, dict) or set(item) != {'id', 'groups'}
                or not isinstance(item['id'], str) or item['id'] in by_id):
            raise ValueError('invalid or duplicate relatedness component')
        by_id[item['id']] = item['groups']
    if set(by_id) != {item['id'] for item in public}:
        raise ValueError('relatedness review names an unassigned component')
    membership = {}
    for group, exposed in zip(groups, public):
        original = {item['id']: row for item, row in zip(exposed['questions'], group)}
        assigned = {}; assigned_case = {}; proposed = by_id[exposed['id']]
        if not isinstance(proposed, list) or not proposed:
            raise ValueError('relatedness component needs nonempty case groups')
        for case_index, case in enumerate(proposed):
            if not isinstance(case, dict) or set(case) != {'ids', 'reason'}:
                raise ValueError('relatedness case group needs ids and reason')
            text(case['reason'], 'case grouping reason')
            ids = case['ids']
            if (not isinstance(ids, list) or not ids or any(
                    not isinstance(qid, str) or qid not in original or qid in assigned for qid in ids)
                    or len(set(ids)) != len(ids)):
                raise ValueError('relatedness groups contain duplicate or unassigned questions')
            rows = [original[qid] for qid in ids]
            family = rows[0]['family'] if len({row['family'] for row in rows}) == 1 else (
                'review-group-' + digest(sorted(row['id'] for row in rows))[:24])
            assigned.update({qid: family for qid in ids})
            assigned_case.update({qid: case_index for qid in ids})
        if set(assigned) != set(original):
            raise ValueError('relatedness groups omit assigned questions')
        for left in original:
            for right in original:
                if strong(original[left], original[right]) and assigned_case[left] != assigned_case[right]:
                    raise ValueError('relatedness review cannot split exact duplicates or declared families')
        membership.update({original[qid]['id']: family for qid, family in assigned.items()})
    return membership
