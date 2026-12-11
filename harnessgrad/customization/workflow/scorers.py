"""Private reusable scoring scripts registered by the data builder."""

from .contracts import digest, identifier, text


class ControlMismatch(ValueError):
    """A published-style answer or artifact received the wrong control score."""


def register(existing, definitions):
    """Register new definitions without changing any previously referenced code."""
    if not isinstance(definitions, dict):
        raise ValueError('scorers must map IDs to script definitions')
    catalog = dict(existing)
    for scorer_id, definition in definitions.items():
        identifier(scorer_id)
        if (not isinstance(definition, dict) or set(definition) != {'kind', 'code'}
                or definition['kind'] not in ('text', 'files')):
            raise ValueError('shared scorer must have kind text or files and Python code')
        if scorer_id in catalog:
            if definition != catalog[scorer_id]:
                raise ValueError(f'shared scorer {scorer_id} cannot change; use a new ID for corrected code')
            continue
        script = text(definition['code'], 'shared scorer code')
        try:
            compile(script, '<shared-scorer>', 'exec')
        except SyntaxError as exc:
            raise ValueError(f'shared scorer {scorer_id} has invalid Python syntax at line {exc.lineno}') from exc
        catalog[scorer_id] = dict(definition)
    return catalog


def _definition(catalog, scorer_id, kind):
    identifier(scorer_id)
    definition = (catalog or {}).get(scorer_id)
    if definition is None:
        raise ValueError(f'unknown shared scorer {scorer_id}')
    if definition['kind'] != kind:
        raise ValueError(f'shared scorer {scorer_id} must have kind {kind} for this task')
    return definition


def code(catalog, scorer_id, kind):
    return _definition(catalog, scorer_id, kind)['code']


def bind_text(rule, catalog):
    """Resolve shared text code for the private scoring path."""
    if 'scorer' not in rule:
        return rule
    return {'kind': 'command', 'code': code(catalog, rule['scorer'], 'text'), 'params': rule['params']}


def used(rows, catalog):
    """Select the registered definitions referenced by the given tasks."""
    selected = {}
    for row in rows:
        kind = 'files' if 'case' in row else 'text'
        rules = ([row['case']['verifier']] if kind == 'files' else
                 [turn['scoring'] for turn in row['turns']])
        for rule in rules:
            if 'scorer' in rule:
                scorer_id = rule['scorer']
                selected[scorer_id] = _definition(catalog, scorer_id, kind)
    return selected


def snapshot(rows, catalog, versions):
    """Keep only the private definitions and versions required by these rows."""
    selected = used(rows, catalog)
    if not selected:
        return {}
    # A saved catalog may predate explicit registration receipts.
    selected_versions = {name: versions.get(name) or digest(definition)
                         for name, definition in selected.items()}
    return {'scorers': selected, 'scorer_versions': selected_versions}


def validation_snapshot(state, rows):
    """Build the validation archive payload and its stable version digest."""
    definitions = snapshot(rows, state.get('scorers', {}), state.get('scorer_versions', {}))
    archive = {'questions': rows, **definitions}
    return archive, digest(archive if definitions else rows)
