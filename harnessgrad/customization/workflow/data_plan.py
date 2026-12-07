"""Plan initial development questions by capability, scenario and construction batch."""
from __future__ import annotations

from collections import Counter

from .acceptance import minimum_validation_families
from .contracts import identifier, positive_int, protocol_task_shape, task_shape, text


_BOUND_FIELDS = {'id', 'family', 'category', 'purpose', 'topic', 'difficulty'}
_DRAFT_FIELDS = {'sources', 'evidence', 'source_locations', 'turns', 'case'}
_SCENARIO_FIELDS = {'description', 'purpose'}
_OPTIONAL_SCENARIO_FIELDS = {'task_kind', 'turn_count', 'batch', 'family', 'topic', 'difficulty'}
FAMILY_POLICY = 'planned-dependencies-v1'


def required(data):
    return not data.get('imports')


def _validation_target(total, fraction):
    return max(1, min(total - 1, round(total * fraction)))


def fixed_counts(data):
    """Compute the exact split when the operator fixed both total and fraction."""
    total = data.get('questions')
    if total is None or total < 2 or 'validation_fraction' not in data:
        return None
    validation = _validation_target(total, data['validation_fraction'])
    return {'train': total - validation, 'validation': validation}


def required_validation_families(data, acceptance):
    """Return the floor unless the user's fixed scope makes it unreachable."""
    minimum = minimum_validation_families(acceptance['alpha'])
    if 'questions' in data:
        counts = fixed_counts(data)
        possible = counts['validation'] if counts is not None else data['questions'] - 1
        if possible < minimum:
            return None
    return minimum


def _text_key(value):
    return ' '.join(value.casefold().split())


def _merge_task_shape(preferred, secondary):
    if any(key in secondary and secondary[key] != value for key, value in preferred.items()):
        return preferred
    return secondary | preferred


def _bind_task_shape(reply, protocol, goal, bound):
    declared = protocol_task_shape(protocol)
    pinned = task_shape(bound) if bound else {}
    shape = _merge_task_shape(declared, pinned)
    if 'task_shape' not in reply:
        return shape, None
    proposal = reply['task_shape']
    if not isinstance(proposal, dict) or 'quote' not in proposal:
        raise ValueError('inferred task_shape needs a quote from the goal or protocol description')
    inferred = task_shape({key: value for key, value in proposal.items() if key != 'quote'})
    quote = text(proposal['quote'], 'inferred task_shape quote')
    originals = (goal, protocol.get('description'))
    if not any(isinstance(original, str) and quote in original for original in originals):
        raise ValueError('inferred task_shape quote must appear in the goal or protocol description')
    combined = _merge_task_shape(shape, inferred)
    return combined, quote if combined != shape else None


def _check_task_shape(scenario, shape, *, fixed_scoring):
    required_kind = shape.get('task_kind')
    required_turns = shape.get('turn_count')
    kind = scenario.get('task_kind', required_kind or 'text')
    if kind not in ('text', 'files'):
        raise ValueError('planned task_kind must be text or files')
    if required_kind is not None and kind != required_kind:
        if fixed_scoring:
            raise ValueError('protocol.turn_scoring applies to text QA; file tasks use their own verifier')
        raise ValueError(f'planned task_kind must be {required_kind} to match task_shape')
    turns = positive_int(scenario.get('turn_count', required_turns or 1), 'planned turn_count')
    if kind == 'files' and turns != 1:
        raise ValueError('planned file tasks must have a turn_count of 1')
    if required_turns is not None and turns != required_turns:
        constraint = 'protocol.turn_scoring' if fixed_scoring else 'task_shape'
        raise ValueError(f'planned turn_count must be {required_turns} to match {constraint}')
    scenario.update(task_kind=kind, turn_count=turns)


def _new_scenarios(capabilities, *, start):
    seen_names, scenarios = set(), []
    for capability in capabilities:
        if not isinstance(capability, dict) or set(capability) != {'name', 'scenarios'}:
            raise ValueError('each capability needs a name and scenarios')
        name = text(capability['name'], 'capability name').strip()
        name_key = _text_key(name)
        if name_key in seen_names:
            raise ValueError('capability names must be unique')
        seen_names.add(name_key)
        entries = capability['scenarios']
        if not isinstance(entries, list) or not entries:
            raise ValueError('every capability needs at least one scenario')
        for entry in entries:
            if (not isinstance(entry, dict) or not _SCENARIO_FIELDS <= entry.keys()
                    or entry.keys() - _SCENARIO_FIELDS - _OPTIONAL_SCENARIO_FIELDS):
                raise ValueError('each planned scenario needs a description and purpose, '
                                 'with family, task_kind, turn_count, batch, topic and difficulty as supported fields')
            description = text(entry['description'], 'scenario description').strip()
            purpose = entry['purpose']
            if purpose not in ('train', 'validation'):
                raise ValueError('planned scenarios must be for train or validation')
            scenario = {**entry, 'id': f'scenario-{start + len(scenarios)}',
                        'capability': name, 'description': description}
            if 'topic' in entry:
                scenario['topic'] = ' '.join(text(entry['topic'], 'scenario topic').split())
            scenarios.append(scenario)
    return scenarios


def _construction_batches(scenarios, *, require):
    groups = {}
    for item in scenarios:
        if 'batch' in item:
            position = positive_int(item.pop('batch'), 'scenario batch')
            groups.setdefault(position, []).append(item['id'])
        elif require:
            raise ValueError('each planned scenario needs a positive batch number')
    if groups and sum(len(group) for group in groups.values()) != len(scenarios):
        raise ValueError('each planned scenario needs a batch number when batches are specified')
    return [groups[position] for position in sorted(groups)]


def _families(rows, purposes):
    partitions = {}
    for row in rows:
        family = identifier(row.get('family', row['id']))
        purpose = purposes[row['id']]
        if partitions.setdefault(family, purpose) != purpose:
            raise ValueError(f'family {family} cannot span training and validation')
    return partitions


def _check_validation_families(families, data, acceptance):
    if acceptance is None:
        return
    available = sum(purpose == 'validation' for purpose in families.values())
    minimum = required_validation_families(data, acceptance)
    if minimum is not None and available < minimum:
        raise ValueError(f'question plan needs at least {minimum} independent validation families '
                         f'for acceptance.alpha; received {available}')


def _difficulty_levels(raw):
    if not isinstance(raw, dict) or not raw:
        raise ValueError('difficulty_levels must map level IDs to nonempty definitions')
    return {identifier(level): text(definition, 'difficulty level definition').strip()
            for level, definition in raw.items()}


def _check_difficulty(plan, levels, *, require=False):
    scenarios = plan['scenarios']
    if not levels:
        if require or any('difficulty' in item for item in scenarios):
            raise ValueError('a difficulty plan needs nonempty difficulty_levels')
        return
    for item in scenarios:
        difficulty = item.get('difficulty')
        if not isinstance(difficulty, dict) or set(difficulty) != {'level', 'required_work'}:
            raise ValueError('each planned scenario needs difficulty with level and required_work')
        level = identifier(difficulty['level'])
        if level not in levels:
            raise ValueError('scenario difficulty must name a level from difficulty_levels')
        item['difficulty'] = {'level': level,
                              'required_work': text(difficulty['required_work'], 'scenario required_work').strip()}
    plan['difficulty_levels'] = levels


def difficulty_coverage(plan, *, batches=None):
    """Summarize planned difficulty counts without including any task content."""
    if not plan.get('difficulty_levels'):
        return None
    levels = {item['id']: item['difficulty']['level'] for item in plan['scenarios']}
    if batches is None:
        batches = plan.get('batches', [list(levels)])
    return {
        'by_split': {purpose: dict(Counter(levels[item['id']] for item in plan['scenarios']
                                           if item['purpose'] == purpose))
                     for purpose in ('train', 'validation')},
        'by_batch': [dict(Counter(levels[sid] for sid in batch)) for batch in batches],
    }


def topic_coverage(plan, *, approved):
    """List scenarios by subject and split, independent of difficulty or trial scores."""
    topics = {}
    for item in plan['scenarios']:
        topic = item.get('topic')
        key = _text_key(topic) if topic is not None else None
        coverage = topics.setdefault(key, {'topic': topic})
        split = coverage.setdefault(item['purpose'], {'approved': [], 'pending': []})
        sid = item['id']
        split['approved' if sid in approved else 'pending'].append(sid)
    return list(topics.values())


def _checked_plan(scenarios, data, protocol, acceptance, *, purpose, require_families, task_shape, shape_quote):
    counts = {'train': 0, 'validation': 0}
    descriptions = {_text_key(item['description']) for item in scenarios}
    if len(descriptions) != len(scenarios):
        raise ValueError('planned scenarios must have distinct descriptions')
    for item in scenarios:
        _check_task_shape(item, task_shape, fixed_scoring='turn_scoring' in protocol)
        counts[item['purpose']] += 1
    if purpose == 'initial':
        if not all(counts.values()):
            raise ValueError('question plan needs both training and validation scenarios')
    elif purpose not in counts or not counts[purpose] or counts[purpose] != len(scenarios):
        raise ValueError(f'extension plan may contain only {purpose} scenarios')
    total = len(scenarios)
    if 'questions' in data and total != data['questions']:
        raise ValueError(f'question plan must contain exactly {data["questions"]} scenarios')
    if purpose == 'initial' and 'validation_fraction' in data:
        expected = _validation_target(total, data['validation_fraction'])
        if counts['validation'] != expected:
            raise ValueError(f'question plan must assign {expected} of {total} scenarios to validation')
    plan = {'scenarios': scenarios, 'counts': counts}
    if task_shape:
        plan['task_shape'] = task_shape
    if shape_quote is not None:
        plan['task_shape_quote'] = shape_quote
    if require_families or any('family' in item for item in scenarios):
        if any('family' not in item for item in scenarios):
            raise ValueError('each planned scenario needs a family for its shared input or situation')
        plan['family_policy'] = FAMILY_POLICY
    families = _families(scenarios, {item['id']: item['purpose'] for item in scenarios})
    if purpose == 'initial':
        _check_validation_families(families, data, acceptance)
    else:
        plan['purpose'] = purpose
    return plan


def normalize(reply, data, *, purpose='initial', start=1, protocol=None, acceptance=None,
              require_batches=False, require_families=False, require_difficulty=False, goal=None, bound_task_shape=None):
    """Check coverage and bind construction groups to the assigned scenario IDs."""
    capabilities = reply.get('capabilities') if isinstance(reply, dict) and not (
        set(reply) - {'capabilities', 'task_shape', 'difficulty_levels', 'calibration_objective'}) else None
    if not isinstance(capabilities, list) or not capabilities:
        raise ValueError('question plan needs a nonempty capabilities list')
    protocol = protocol or {}
    shape, quote = _bind_task_shape(reply, protocol, goal, bound_task_shape)
    scenarios = _new_scenarios(capabilities, start=start)
    plan = _checked_plan(scenarios, data, protocol, acceptance,
                         purpose=purpose, require_families=require_families, task_shape=shape, shape_quote=quote)
    levels = _difficulty_levels(reply['difficulty_levels']) if 'difficulty_levels' in reply else {}
    _check_difficulty(plan, levels, require=require_difficulty)
    if 'calibration_objective' in reply:
        if purpose != 'initial' or not levels:
            raise ValueError('calibration_objective needs an initial difficulty plan')
        plan['calibration_objective'] = text(reply['calibration_objective'], 'calibration_objective').strip()
    if batches := _construction_batches(scenarios, require=require_batches):
        plan['batches'] = batches
    if purpose != 'initial' or start != 1:
        plan['next_scenario'] = start + len(scenarios)
    return plan


def revise(plan, proposal, data, *, acceptance=None, protocol=None, reviewed_families=None, goal=None):
    """Retain selected scenarios and allocate fresh IDs to additions."""
    required = {'keep_scenarios', 'capabilities'}
    if (not isinstance(proposal, dict) or not required <= proposal.keys()
            or proposal.keys() - required - {'task_shape', 'difficulty_levels'}):
        raise ValueError('plan revision needs keep_scenarios and capabilities')
    keep, additions = proposal['keep_scenarios'], proposal['capabilities']
    if not isinstance(keep, list) or not all(isinstance(value, str) for value in keep):
        raise ValueError('keep_scenarios must list distinct existing scenario IDs')
    keep_ids = set(keep)
    existing = plan['scenarios']
    existing_ids = {item['id'] for item in existing}
    if len(keep_ids) != len(keep) or not keep_ids <= existing_ids:
        raise ValueError('keep_scenarios must list distinct existing scenario IDs')
    if not isinstance(additions, list):
        raise ValueError('plan revision capabilities must be a list')

    next_scenario = plan.get('next_scenario', len(existing) + 1)
    new = _new_scenarios(additions, start=next_scenario)
    original_names = {_text_key(item['capability']): item['capability'] for item in existing}
    for item in new:
        item['capability'] = original_names.get(_text_key(item['capability']), item['capability'])
    kept = [dict(item) for item in existing if item['id'] in keep_ids]
    explicit_families = plan.get('family_policy') == FAMILY_POLICY
    if explicit_families and reviewed_families:
        for item in kept:
            if item['id'] in reviewed_families:
                item['family'] = reviewed_families[item['id']]
    scenarios = kept + new
    protocol = protocol or {}
    if 'task_shape' in proposal:
        override = {} if proposal['task_shape'] is None else {'task_shape': proposal['task_shape']}
        shape, quote = _bind_task_shape(override, protocol, goal, None)
    else:
        shape, _ = _bind_task_shape({}, protocol, None, plan.get('task_shape'))
        quote = plan.get('task_shape_quote')
    revised = _checked_plan(scenarios, data, protocol, acceptance, purpose=plan.get('purpose', 'initial'),
                            require_families=explicit_families, task_shape=shape, shape_quote=quote)
    levels = plan.get('difficulty_levels', {})
    new_levels = _difficulty_levels(proposal['difficulty_levels']) if 'difficulty_levels' in proposal else {}
    if any(level in levels and levels[level] != definition for level, definition in new_levels.items()):
        raise ValueError('plan revision cannot redefine an existing difficulty level')
    _check_difficulty(revised, levels | new_levels)
    if 'calibration_objective' in plan:
        revised['calibration_objective'] = plan['calibration_objective']
    added_batches = _construction_batches(new, require='batches' in plan)
    if 'batches' in plan or added_batches:
        previous = plan.get('batches', [[item['id'] for item in kept]])
        retained = [group for batch in previous if (group := [sid for sid in batch if sid in keep_ids])]
        revised['batches'] = retained + added_batches
    return {**revised, 'next_scenario': next_scenario + len(new)}


def _bind_draft(draft, scenario):
    if not isinstance(draft, dict):
        raise ValueError('question must be an object')
    fields = draft.keys()
    if fields & _BOUND_FIELDS:
        raise ValueError('omit id, family, category, purpose, topic and difficulty because the program assigns scenario metadata')
    if fields - _DRAFT_FIELDS:
        raise ValueError('question may only contain sources, evidence, source_locations, and turns or case')
    if 'evidence' not in fields:
        raise ValueError('question needs evidence')
    if len(fields & {'turns', 'case'}) != 1:
        raise ValueError('question needs exactly one of turns or case')
    if scenario.get('task_kind', 'text') == 'files':
        case = draft.get('case')
        if not isinstance(case, dict) or case.get('kind') != 'files':
            raise ValueError('planned file task requires a case with kind files')
    else:
        turns = draft.get('turns')
        count = scenario.get('turn_count', 1)
        if not isinstance(turns, list) or len(turns) != count:
            raise ValueError(f'planned text task requires a turns list with exactly {count} entries')
    sid = scenario['id']
    row = {**draft, 'id': sid, 'family': scenario.get('family', sid), 'category': scenario['capability']}
    locations = draft.get('source_locations')
    if isinstance(locations, dict):
        # A lone selector represents the same citation as a single-item list.
        row['source_locations'] = {
            source_id: [selectors] if isinstance(selectors, dict) else selectors
            for source_id, selectors in locations.items()
        }
    if 'sources' not in row:
        cited = list(row.get('source_locations', {}))
        inputs = row.get('case', {}).get('inputs', [])
        cited.extend(entry['source'] for entry in inputs)
        row['sources'] = list(dict.fromkeys(cited))
    return row


def bind_drafts(reply, scenarios, *, validate):
    """Validate assigned drafts individually and return accepted rows and repair messages."""
    drafts = reply.get('questions') if isinstance(reply, dict) else None
    if not isinstance(drafts, dict):
        return {}, {item['id']: 'questions must be an object keyed by the assigned scenario IDs'
                    for item in scenarios}
    accepted, issues = {}, {}
    for scenario in scenarios:
        sid = scenario['id']
        if sid not in drafts:
            issues[sid] = 'add this assigned scenario ID to questions'
            continue
        try:
            row = _bind_draft(drafts[sid], scenario)
            validate(row)
        except ValueError as exc:
            issues[sid] = str(exc) or 'question does not match the required schema'
        except SyntaxError as exc:
            issues[sid] = f'question scorer contains invalid Python at line {exc.lineno}'
        except OSError:
            issues[sid] = 'could not read the cited source snapshot'
        except (AttributeError, KeyError, TypeError):
            field = 'turns' if 'turns' in drafts[sid] else 'case'
            issues[sid] = f'question contains an invalid field in {field}'
        else:
            accepted[sid] = row
    return accepted, issues


def partition(rows, plan, *, acceptance=None, constraints=None):
    """Apply planned assignments to the independently reviewed questions."""
    purposes = {item['id']: item['purpose'] for item in plan['scenarios']}
    if len(rows) != len(purposes) or {row['id'] for row in rows} != purposes.keys():
        raise ValueError('coverage plan incomplete after review')
    families = _families(rows, purposes)
    if plan.get('purpose', 'initial') == 'initial':
        _check_validation_families(families, constraints or {}, acceptance)
    dataset = {'train': [], 'validation': []}
    for row in rows:
        dataset[purposes[row['id']]].append(row)
    return dataset
