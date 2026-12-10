"""Strict, credential-free configuration and content identities."""
from __future__ import annotations

import hashlib
import json
import math
import re
from pathlib import Path
from urllib.parse import urlsplit

from harnessgrad.improvement.contracts import reject_json_constant, unique_json_object

SCHEMA = 'harnessgrad.domain.v1'
TASK_BRIEF_SOURCE = 'task-brief'
TOOL_ROLES = frozenset({'build', 'verify', 'analyze', 'improve'})
CANDIDATE_FILE_ROLES = frozenset({'improve', 'review_finish'})
WEB_SEARCH_ROLES = frozenset({'build', 'improve'})
CUSTOMIZATION_MODEL_PREFIX = 'HG_CUSTOMIZATION_'
WEB_PROXY_ENV = 'HG_CUSTOMIZATION_WEB_PROXY'
ACTOR_MODEL_PREFIX = CUSTOMIZATION_MODEL_PREFIX + 'ACTOR_'
JUDGE_MODEL_PREFIX = CUSTOMIZATION_MODEL_PREFIX + 'JUDGE_'
JUDGE_REVIEW_MODEL_PREFIX = JUDGE_MODEL_PREFIX + 'REVIEW_'
RUN_MODEL_PREFIXES = {'AGENT': 'HG_AGENT_', 'CUSTOMIZATION': CUSTOMIZATION_MODEL_PREFIX}
_ACTOR_CONNECTION_FIELDS = ('MODEL', 'BASE_URL', 'API_KEY')


class ToolError(ValueError):
    """A tool failure whose message is safe to return to its calling Agent."""


class WorkflowPaused(Exception):
    """The worker stopped at a durable boundary on the user's request."""


def checkpoint_pause(pause_requested):
    if pause_requested is not None and pause_requested():
        raise WorkflowPaused


class ConfigurationFieldError(ValueError):
    """A configuration error that can be reported against a specific input field."""

    def __init__(self, field, code, message):
        super().__init__(message)
        self.field = field
        self.code = code


class UnresolvedReview(ValueError):
    """A valid decision was recorded, but it cannot settle the review."""

    def __init__(self, review, message):
        super().__init__(message)
        self.review = review


class ScoringModelConfigurationError(ValueError):
    """A grader configuration problem that can be shown without its values."""

    def __init__(self, message, *, missing=()):
        super().__init__(message)
        self.missing = tuple(missing)


def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False)


def digest(value):
    return hashlib.sha256(encode(value).encode()).hexdigest()


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8'),
                      object_pairs_hook=unique_json_object, parse_constant=reject_json_constant)


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,95}', value):
        raise ValueError('invalid identifier')
    return value


def number(value, name, *, minimum=0, maximum=None):
    if (isinstance(value, bool) or not isinstance(value, (int, float))
            or not math.isfinite(value) or value < minimum
            or (maximum is not None and value > maximum)):
        raise ValueError(f'invalid {name}')
    return value


def positive_int(value, name):
    if type(value) is not int or value < 1:
        raise ValueError(f'{name} must be a positive integer')
    return value


def text(value, name):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f'{name} must be nonempty text')
    return value


def validate_turn_scoring(rules):
    """Public per-turn scorer settings, never per-question reference material."""
    if not isinstance(rules, list) or not rules:
        raise ValueError('protocol turn_scoring must be a nonempty list')
    fields = {'exact': {'kind', 'case_sensitive'},
              'numeric': {'kind', 'absolute_tolerance', 'relative_tolerance'},
              'rubric': {'kind'}, 'command': {'kind'}}
    for rule in rules:
        if not isinstance(rule, dict) or not isinstance(rule.get('kind'), str):
            raise ValueError('invalid protocol turn scoring constraint')
        kind = rule['kind']
        if kind not in fields or set(rule) != fields[kind]:
            raise ValueError('protocol turn scoring needs explicit scorer settings without references')
        if kind == 'exact' and type(rule['case_sensitive']) is not bool:
            raise ValueError('protocol case_sensitive must be boolean')
        if kind == 'numeric':
            for key in ('absolute_tolerance', 'relative_tolerance'):
                number(rule[key], 'protocol ' + key)


def task_shape(value):
    """Normalize explicit task kinds and turn counts without choosing unspecified fields."""
    if not isinstance(value, dict) or not value or set(value) - {'task_kind', 'turn_count'}:
        raise ValueError('task_shape needs task_kind, turn_count or both')
    shape = dict(value)
    kind = shape.get('task_kind')
    if 'task_kind' in shape and kind not in ('text', 'files'):
        raise ValueError('task_shape task_kind must be text or files')
    turns = positive_int(shape['turn_count'], 'task_shape turn_count') if 'turn_count' in shape else None
    if kind == 'files':
        if turns not in (None, 1):
            raise ValueError('file tasks require one turn')
        shape['turn_count'] = 1
    elif turns is not None and turns > 1:
        shape['task_kind'] = 'text'
    return shape


def protocol_task_shape(protocol):
    """Return the task shape fixed by the operator's protocol."""
    declared = task_shape(protocol['task_shape']) if 'task_shape' in protocol else {}
    if 'turn_scoring' not in protocol:
        return declared
    scored = {'task_kind': 'text', 'turn_count': len(protocol['turn_scoring'])}
    if any(value != scored[field] for field, value in declared.items()):
        raise ValueError('protocol.task_shape conflicts with protocol.turn_scoring')
    return scored


def validate_main_decision(decision, *, allowed_actions, training_ids=()):
    """Validate control syntax without executing or changing any workflow state."""
    if not isinstance(decision, dict):
        raise ValueError('main decision must be an object')
    action = decision.get('action')
    if not isinstance(action, str) or action not in allowed_actions:
        raise ValueError('main agent requested an unavailable action; choose from allowed_actions')
    text(decision.get('reason'), 'decision reason')
    number(decision.get('confidence'), 'decision confidence', maximum=1)
    permitted = {'action', 'reason', 'objective', 'confidence', 'count',
                 'task_ids', 'unresolved', 'attempted', 'finish_response', 'finish_basis', 'role_timeouts',
                 'plan_revision', 'scenario_ids', 'scenario_batches', 'job_id', 'source_ids'}
    if set(decision) - permitted:
        raise ValueError('main agent attempted an undeclared control change')
    if ('plan_revision' in decision) != (action == 'revise_plan'):
        raise ValueError('only revise_plan needs plan_revision')
    if ('scenario_batches' in decision) != (action == 'reschedule'):
        raise ValueError('only reschedule needs scenario_batches')
    scoped_actions = ('research_scenarios', 'repair_scenarios', 'recheck_scenarios', 'calibrate_difficulty')
    if action in scoped_actions and 'scenario_ids' not in decision:
        raise ValueError(f'{action} requires scenario_ids')
    if 'scenario_ids' in decision and (action not in ('retry', 'defer_batch', *scoped_actions) or 'task_ids' in decision):
        raise ValueError('scenario_ids is only valid for a scoped scenario action without task_ids')
    if ('source_ids' in decision) != (action == 'retry_references'):
        raise ValueError('only retry_references needs source_ids')
    if 'job_id' in decision and action != 'retry':
        raise ValueError('job_id is only valid for retry')
    if action in ('finish', 'incomplete'):
        if not isinstance(decision.get('unresolved'), list) or not isinstance(decision.get('attempted'), list):
            raise ValueError('ending requires attempted work and unresolved issues')
        return
    text(decision.get('objective'), 'task objective')
    if action in ('build_train', 'extend_validation'):
        positive_int(decision.get('count'), 'question count')
    if action in ('diagnostic', 'reanalyze') or (action in ('delegate', 'improve', 'retry') and 'task_ids' in decision):
        ids = decision.get('task_ids')
        if (not isinstance(ids, list) or not ids or any(not isinstance(i, str) for i in ids)
                or set(ids) - set(training_ids)):
            raise ValueError('diagnostics and advisory scopes may select only training questions')


def validate_improve_reply(reply):
    """Accept the plugin proposal envelope before any candidate is assembled."""
    message = 'Improve can only propose plugin changes or no_change'
    if not isinstance(reply, dict):
        raise ValueError(message)
    if set(reply) == {'no_change'}:
        text(reply['no_change'], 'no_change reason')
        return reply
    if 'plugin_changes' not in reply or set(reply) - {'plugin_changes', 'hypothesis'}:
        raise ValueError(message)
    change = reply['plugin_changes']
    required = {'install', 'remove'}
    if (not isinstance(change, dict) or change.keys() != required
            or any(not isinstance(items, list) for items in change.values())):
        raise ValueError('plugin_changes requires install and remove lists. Save drafts using save_plugin_draft.')
    if any(not isinstance(item, str) for field in required for item in change[field]):
        raise ValueError('plugin install and remove entries must be strings')
    if not any(change.values()):
        raise ValueError('plugin_changes must contain an operation; return no_change otherwise')
    if 'hypothesis' in reply:
        text(reply['hypothesis'], 'plugin hypothesis')
    return reply


def verify_trial_ids(reply, available):
    ids = reply.get('trial_ids')
    if (set(reply) != {'trial_ids'} or not isinstance(ids, list) or not ids
            or any(not isinstance(value, str) for value in ids)
            or len(ids) != len(set(ids)) or set(ids) - set(available)):
        raise ValueError('trial_ids must be the only reply field and list distinct available_trial_ids')
    return ids


def verify_trial_solutions(reply, questions):
    solutions = reply.get('solutions')
    turns = {row['id']: len(row['turns']) for row in questions}
    if (set(reply) != {'solutions'} or not isinstance(solutions, list) or len(solutions) != len(turns)
            or any(not isinstance(row, dict) or not isinstance(row.get('id'), str) for row in solutions)
            or {row['id'] for row in solutions} != set(turns)):
        raise ValueError('independent trial must answer every assigned question exactly once')
    for row in solutions:
        answers = row.get('answers')
        ambiguities = row.get('ambiguities')
        if (set(row) != {'id', 'answers', 'evidence', 'ambiguities'}
                or not isinstance(answers, list) or len(answers) != turns[row['id']]
                or any(not isinstance(answer, str) for answer in answers)
                or not isinstance(row['evidence'], str) or not isinstance(ambiguities, list)
                or any(not isinstance(ambiguity, str) for ambiguity in ambiguities)):
            raise ValueError('independent trial needs a text answer per turn, evidence text and an ambiguities list')
    return solutions


def source_declaration(source, *, base):
    if not isinstance(source, dict) or set(source) - {'id', 'path', 'url', 'text', 'title'}:
        raise ValueError('invalid source declaration')
    identifier(source.get('id'))
    if sum(key in source for key in ('path', 'url', 'text')) != 1:
        raise ValueError('sources need unique ids and exactly one path, url or text')
    result = dict(source)
    if 'path' in result:
        result['path'] = str((Path(base) / text(source['path'], 'source path')).resolve())
    for key in ('url', 'text'):
        if key in result:
            text(result[key], f'source {key}')
    return result


def configuration(raw, *, base):
    """Validate the workflow configuration and resolve its declared input paths."""
    allowed = {'schema', 'goal', 'task_brief_source', 'harness', 'sources', 'protocol', 'data', 'execution',
               'acceptance', 'target', 'seed', 'web_research', 'plugins'}
    if not isinstance(raw, dict) or set(raw) - allowed:
        raise ValueError('unknown domain configuration field')
    result = json.loads(encode(raw))
    if result.get('schema') != SCHEMA:
        raise ValueError(f'schema must be {SCHEMA}')
    text(result.get('goal'), 'goal')
    if 'task_brief_source' in result and type(result['task_brief_source']) is not bool:
        raise ValueError('task_brief_source must be boolean')
    result['harness'] = str((Path(base) / text(result.get('harness'), 'harness')).resolve())
    if 'plugins' in result:
        from harnessgrad.plugins.library import references
        plugins = result['plugins']
        if not isinstance(plugins, dict) or set(plugins) - {'install', 'library', 'available'}:
            raise ValueError('plugins accepts install, available and library')
        references(plugins.get('install', []))
        references(plugins.get('available', []), allow_versions=True)
        if 'library' in plugins:
            plugins['library'] = str((Path(base) / text(plugins['library'], 'plugin library')).resolve())
    sources = result.setdefault('sources', [])
    if not isinstance(sources, list):
        raise ValueError('sources must be a list')
    ids = {TASK_BRIEF_SOURCE} if result.get('task_brief_source') else set()
    for index, source in enumerate(sources):
        declaration = source_declaration(source, base=base)
        sid = declaration['id']
        if sid in ids:
            raise ValueError('sources need unique ids and exactly one path, url or text')
        ids.add(sid)
        sources[index] = declaration
    protocol = result.get('protocol')
    required_protocol = {'external_knowledge', 'network', 'aggregation', 'turn_aggregation'}
    if (not isinstance(protocol, dict) or not required_protocol <= set(protocol)
            or set(protocol) - required_protocol - {'description', 'turn_scoring', 'task_shape'}):
        raise ValueError('protocol needs information permissions and explicit score aggregation')
    if 'turn_scoring' in protocol:
        validate_turn_scoring(protocol['turn_scoring'])
    protocol_task_shape(protocol)
    if protocol['aggregation'] != 'mean_task_score' or protocol['turn_aggregation'] != 'mean':
        raise ValueError('this authored QA adapter supports mean_task_score and mean turn aggregation only')
    if 'description' in protocol:
        text(protocol['description'], 'protocol description')
    if type(protocol['external_knowledge']) is not bool or protocol['network'] not in ('none', 'internet'):
        raise ValueError('invalid protocol permissions')
    if not protocol['external_knowledge'] and protocol['network'] != 'none':
        raise ValueError('closed-book protocol cannot grant internet access')
    from .web_sources import configuration as web_configuration
    result['web_research'] = web_configuration(result.get('web_research', {}))
    data = result.get('data')
    if not isinstance(data, dict) or set(data) - {'questions', 'validation_fraction', 'batch_size', 'imports'}:
        raise ValueError('invalid development data configuration')
    declarations = data.get('imports', [])
    if not isinstance(declarations, list):
        raise ValueError('data imports must be a list')
    import_ids = set(ids)
    for index, declaration in enumerate(declarations):
        if not isinstance(declaration, dict) or set(declaration) - {'id', 'path', 'purpose', 'format'}:
            raise ValueError('invalid development import declaration')
        sid = identifier(declaration.setdefault('id', f'input-{index + 1}'))
        if sid in import_ids:
            raise ValueError('import and document source ids must be unique')
        import_ids.add(sid)
        path = (Path(base) / text(declaration.get('path'), 'import path')).resolve()
        declaration['path'] = str(path)
        declaration.setdefault('format', path.suffix.lower().lstrip('.'))
        declaration.setdefault('purpose', 'pool')
        if declaration['format'] not in ('json', 'jsonl', 'csv'):
            raise ValueError('development import format must be json, jsonl or csv')
        if declaration['purpose'] not in ('train', 'validation', 'pool'):
            raise ValueError('development imports accept train, validation or pool')
    if declarations:
        if type(data.get('questions')) is not int or data['questions'] < 0:
            raise ConfigurationFieldError('data.questions', 'bad-domain-config',
                                          'development imports need a nonnegative generated-question count')
        purposes = {item['purpose'] for item in declarations}
        if 'pool' in purposes and 'validation' not in purposes and 'validation_fraction' not in data:
            raise ConfigurationFieldError('data.validation_fraction', 'domain-pool-validation-share-required',
                                          'splitting an unassigned question pool requires a validation fraction')
        if data['questions'] == 0 and 'pool' not in purposes and purposes != {'train', 'validation'}:
            raise ConfigurationFieldError('data.questions', 'domain-missing-development-partition',
                                          'a missing development partition requires a positive generated-question count')
    elif 'questions' in data and (type(data['questions']) is not int or data['questions'] < 2):
        raise ConfigurationFieldError('data.questions', 'domain-initial-questions-too-low',
                                      'initial generation requires at least two questions for both splits')
    if 'validation_fraction' in data:
        number(data['validation_fraction'], 'validation_fraction', minimum=0.01, maximum=0.99)
    if 'batch_size' in data:
        positive_int(data['batch_size'], 'batch_size')
    execution = result.get('execution')
    required = {'request_timeout_s', 'actor_timeout_s', 'verify_timeout_s', 'trials'}
    if not isinstance(execution, dict) or not required <= set(execution) or set(execution) - required - {'judge_audit_fraction'}:
        raise ValueError('execution needs explicit request, actor, verifier timeouts and trials')
    for name in required:
        positive_int(execution[name], name)
    if 'judge_audit_fraction' in execution:
        number(execution['judge_audit_fraction'], 'judge_audit_fraction', maximum=1)
    acceptance = result.get('acceptance')
    if not isinstance(acceptance, dict) or set(acceptance) - {'alpha', 'min_gain', 'hard_floors'}:
        raise ValueError('invalid acceptance policy')
    number(acceptance.get('alpha'), 'alpha', minimum=0.000001, maximum=0.5)
    number(acceptance.get('min_gain'), 'min_gain', maximum=1)
    floors = acceptance.setdefault('hard_floors', {})
    if not isinstance(floors, dict):
        raise ValueError('hard_floors must map categories to normalized scores')
    for name, value in floors.items():
        text(name, 'floor category')
        number(value, 'hard floor', maximum=1)
    if result.get('target') is not None:
        number(result['target'], 'target', maximum=1)
    result['seed'] = str(result.get('seed', '0'))
    return result


def _actor_profile(environment):
    profile = {field: environment.get(ACTOR_MODEL_PREFIX + field, '').strip()
               for field in _ACTOR_CONNECTION_FIELDS}
    return profile if any(profile.values()) else {}


def missing_actor_settings(environment):
    """Return missing variable names when an independent actor profile was selected."""
    return [ACTOR_MODEL_PREFIX + field for field, value in _actor_profile(environment).items() if not value]


def actor_environment(environment):
    """Project the customization-only actor profile into the shared actor runtime."""
    env = {name: value for name, value in environment.items() if not name.startswith(ACTOR_MODEL_PREFIX)}
    if profile := _actor_profile(environment):
        env.update({'HG_AGENT_' + field: value for field, value in profile.items()})
        env['HG_AGENT_BACKEND'] = 'openai'
    return env


def _configured_model(env, prefix, *, exclude=''):
    return any(name.startswith(prefix) and (not exclude or not name.startswith(exclude)) and value.strip()
               for name, value in env.items())


def model_prefix(role, env):
    if role == 'judge_review' and _configured_model(env, JUDGE_REVIEW_MODEL_PREFIX):
        return JUDGE_REVIEW_MODEL_PREFIX
    if role in ('judge', 'judge_review') and _configured_model(env, JUDGE_MODEL_PREFIX,
                                                               exclude=JUDGE_REVIEW_MODEL_PREFIX):
        return JUDGE_MODEL_PREFIX
    return CUSTOMIZATION_MODEL_PREFIX


def _model_profile_identity(env, prefix):
    parts = urlsplit(env.get(prefix + 'BASE_URL', ''))
    if parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError('model endpoint must not embed credentials or query parameters')
    settings = {key: env.get(prefix + key, '') for key in ('MODEL', 'BASE_URL', 'BACKEND')}
    nested_prefixes = {CUSTOMIZATION_MODEL_PREFIX: (ACTOR_MODEL_PREFIX, JUDGE_MODEL_PREFIX),
                       JUDGE_MODEL_PREFIX: (JUDGE_REVIEW_MODEL_PREFIX,)}.get(prefix, ())
    settings['parameters'] = {key[len(prefix):]: value for key, value in sorted(env.items())
                              if key.startswith(prefix)
                              and not key.startswith(nested_prefixes)
                              and key not in ('HG_CUSTOMIZATION_DOWNLOAD_DIR', WEB_PROXY_ENV)
                              and not re.search(r'KEY|SECRET|PASSWORD|CREDENTIAL|(?:^|_)TOKEN$', key)
                              and key[len(prefix):] not in settings}
    return settings


def model_identity(env):
    """Credential-free model identities known when the run starts."""
    return {role: _model_profile_identity(env, prefix) for role, prefix in RUN_MODEL_PREFIXES.items()}


def _scoring_prefixes(env):
    prefixes = {'JUDGE': model_prefix('judge', env)}
    review = model_prefix('judge_review', env)
    if review != prefixes['JUDGE']:
        prefixes['JUDGE_REVIEW'] = review
    return prefixes


def scoring_model_identity(env):
    return {role: _model_profile_identity(env, prefix) for role, prefix in _scoring_prefixes(env).items()}


def checked_scoring_models(env, *, timeout):
    """Validate the effective grader profiles before using them for rubric scoring."""
    from methods.endpoint_client import validate_config

    prefixes = _scoring_prefixes(env)
    missing = [prefix + field for prefix in prefixes.values() for field in ('BASE_URL', 'MODEL', 'API_KEY')
               if not env.get(prefix + field, '').strip()]
    if missing:
        raise ScoringModelConfigurationError('Missing scoring model configuration: ' + ', '.join(missing),
                                             missing=missing)
    for prefix in prefixes.values():
        try:
            if not env[prefix + 'MODEL'].isprintable():
                raise ValueError('invalid model name')
            validate_config(base_url=env[prefix + 'BASE_URL'], api_key=env[prefix + 'API_KEY'], timeout=timeout)
        except (ValueError, RuntimeError):
            raise ScoringModelConfigurationError(f'Check the scoring model settings in {prefix}*.') from None
    return scoring_model_identity(env)


def uses_rubric(rows):
    return any(turn['scoring']['kind'] == 'rubric' for row in rows for turn in row.get('turns', ()))


def changed_model_role(state, env):
    """Return a changed pinned role. Credential rotation keeps identities equal."""
    saved = state['models']
    for role, prefix in RUN_MODEL_PREFIXES.items():
        try:
            if saved.get(role) == _model_profile_identity(env, prefix):
                continue
        except ValueError:
            pass
        return role.lower()
    if state.get('scoring_models_locked'):
        judges = {role: saved[role] for role in ('JUDGE', 'JUDGE_REVIEW') if role in saved}
        try:
            if scoring_model_identity(env) == judges:
                return None
        except ValueError:
            pass
        return 'judge'
    return None


def model_change_message(role):
    label = {'agent': 'task', 'customization': 'workflow', 'judge': 'scoring'}[role]
    return f'The {label} model or endpoint changed. Restore the original configuration to resume this run.'


def implementation_identity():
    """Pin the workflow and shared execution/scoring code, never local datasets or dotenv."""
    root = Path(__file__).resolve().parents[3]
    files = set()
    for directory in ('harnessgrad/customization/workflow', 'harnessgrad/execution',
                      'eval/run', 'eval/verification', 'eval/service', 'eval/containers'):
        files.update((root / directory).rglob('*.py'))
    for name in ('methods/endpoint_client.py',
                 'harnessgrad/core/snapshot.py', 'harnessgrad/core/source_tree.py',
                 'harnessgrad/plugins/library.py', 'harnessgrad/plugins/manifest.py', 'harnessgrad/plugins/catalog.py',
                 'harnessgrad/plugins/local_store.py', 'harnessgrad/plugins/license_files.py',
                 'harnessgrad/plugins/codex_marketplace.py',
                 'harnessgrad/plugins/install.py', 'harnessgrad/plugins/assembly.py', 'harnessgrad/plugins/archive.py',
                 'harnessgrad/improvement/model.py', 'harnessgrad/improvement/contracts.py'):
        files.add(root / name)
    return digest({str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest()
                   for path in sorted(files)})
