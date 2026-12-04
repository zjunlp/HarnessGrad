"""Plan initial development questions by capability and independent scenario."""
from __future__ import annotations

from .contracts import text
from .imports import assign


def required(data):
    return not data.get('imports') and ('questions' not in data or 'validation_fraction' not in data)


def normalize(reply, data):
    """Turn the proposed scenarios into a plan with stable IDs and checked counts."""
    capabilities = reply.get('capabilities') if isinstance(reply, dict) and set(reply) == {'capabilities'} else None
    if not isinstance(capabilities, list) or not capabilities:
        raise ValueError('question plan needs a nonempty capabilities list')
    counts = {'train': 0, 'validation': 0}
    seen_names, seen_descriptions, scenarios = set(), set(), []
    for capability in capabilities:
        if not isinstance(capability, dict) or set(capability) != {'name', 'scenarios'}:
            raise ValueError('each capability needs a name and scenarios')
        name = text(capability['name'], 'capability name').strip()
        name_key = ' '.join(name.casefold().split())
        if name_key in seen_names:
            raise ValueError('capability names must be unique')
        seen_names.add(name_key)
        entries = capability['scenarios']
        if not isinstance(entries, list) or not entries:
            raise ValueError('every capability needs at least one scenario')
        for entry in entries:
            if not isinstance(entry, dict) or set(entry) != {'description', 'purpose'}:
                raise ValueError('each planned scenario needs a description and purpose')
            description = text(entry['description'], 'scenario description').strip()
            description_key = ' '.join(description.casefold().split())
            if description_key in seen_descriptions:
                raise ValueError('planned scenarios must have distinct descriptions')
            seen_descriptions.add(description_key)
            purpose = entry['purpose']
            if purpose not in ('train', 'validation'):
                raise ValueError('planned scenarios must be for train or validation')
            scenarios.append({'id': f'scenario-{len(scenarios) + 1}', 'capability': name,
                              'description': description, 'purpose': purpose})
            counts[purpose] += 1
    if not all(counts.values()):
        raise ValueError('question plan needs both training and validation scenarios')
    total = len(scenarios)
    if 'questions' in data and total != data['questions']:
        raise ValueError(f'question plan must contain exactly {data["questions"]} scenarios')
    if 'validation_fraction' in data:
        expected = max(1, min(total - 1, round(total * data['validation_fraction'])))
        if counts['validation'] != expected:
            raise ValueError(f'question plan must assign {expected} of {total} scenarios to validation')
    return {'scenarios': scenarios, 'counts': counts}


def check_draft(rows, scenarios):
    """Bind the draft batch to the planned scenarios and capability labels."""
    expected = {item['id']: item['capability'] for item in scenarios}
    actual = {row['id']: row['category'] for row in rows}
    if len(rows) != len(expected) or actual.keys() != expected.keys():
        raise ValueError('questions must cover every planned scenario ID exactly once')
    if actual != expected:
        raise ValueError('question categories must match their planned capability names')


def partition(rows, plan, *, reviewed_groups, seed):
    """Apply planned assignments to the independently reviewed questions."""
    purposes = {item['id']: item['purpose'] for item in plan['scenarios']}
    if len(rows) != len(purposes) or {row['id'] for row in rows} != purposes.keys():
        raise ValueError('coverage plan incomplete after review or deduplication')
    dataset, excluded = assign(
        rows, purposes, fraction=plan['counts']['validation'] / len(rows),
        seed=seed, reviewed_groups=reviewed_groups)
    families = {row['family'] for side in dataset.values() for row in side}
    if excluded or len(families) != len(purposes):
        raise ValueError('coverage plan requires independent question scenarios')
    return dataset
