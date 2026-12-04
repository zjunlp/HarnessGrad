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


class UnresolvedReview(ValueError):
    """A valid decision was recorded, but it cannot settle the review."""

    def __init__(self, review, message):
        super().__init__(message)
        self.review = review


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


def validate_main_decision(decision, *, allowed_actions, training_ids=()):
    """Validate control syntax without executing or changing any workflow state."""
    if not isinstance(decision, dict):
        raise ValueError('main decision must be an object')
    action = decision.get('action')
    if not isinstance(action, str) or action not in allowed_actions:
        raise ValueError('main agent requested an unavailable action; choose from allowed_actions')
    text(decision.get('reason'), 'decision reason')
    number(decision.get('confidence'), 'decision confidence', maximum=1)
    permitted = {'action', 'reason', 'objective', 'confidence', 'count', 'urls',
                 'task_ids', 'unresolved', 'attempted', 'finish_response', 'finish_basis', 'role_timeouts'}
    if set(decision) - permitted:
        raise ValueError('main agent attempted an undeclared control change')
    if action in ('finish', 'incomplete'):
        if not isinstance(decision.get('unresolved'), list) or not isinstance(decision.get('attempted'), list):
            raise ValueError('ending requires attempted work and unresolved issues')
        return
    text(decision.get('objective'), 'task objective')
    if action in ('build_train', 'extend_validation'):
        positive_int(decision.get('count'), 'question count')
    if action == 'research':
        urls = decision.get('urls', [])
        if not isinstance(urls, list) or any(not isinstance(url, str) for url in urls):
            raise ValueError('research urls must be a list')
        if urls:
            raise ValueError('declare known source URLs in sources or select discover_sources when allowed')
    if action in ('diagnostic', 'reanalyze') or (action in ('delegate', 'improve', 'retry') and 'task_ids' in decision):
        ids = decision.get('task_ids')
        if (not isinstance(ids, list) or not ids or any(not isinstance(i, str) for i in ids)
                or set(ids) - set(training_ids)):
            raise ValueError('diagnostics and advisory scopes may select only training questions')


def configuration(raw, *, base):
    """Validate the workflow configuration and resolve its declared input paths."""
    allowed = {'schema', 'goal', 'harness', 'sources', 'protocol', 'data', 'execution',
               'acceptance', 'target', 'seed', 'web_research', 'plugins'}
    if not isinstance(raw, dict) or set(raw) - allowed:
        raise ValueError('unknown domain configuration field')
    result = json.loads(encode(raw))
    if result.get('schema') != SCHEMA:
        raise ValueError(f'schema must be {SCHEMA}')
    text(result.get('goal'), 'goal')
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
    ids = set()
    for source in sources:
        if not isinstance(source, dict) or set(source) - {'id', 'path', 'url', 'text', 'title'}:
            raise ValueError('invalid source declaration')
        sid = identifier(source.get('id'))
        if sid in ids or sum(key in source for key in ('path', 'url', 'text')) != 1:
            raise ValueError('sources need unique ids and exactly one path, url or text')
        ids.add(sid)
        if 'path' in source:
            source['path'] = str((Path(base) / text(source['path'], 'source path')).resolve())
        for key in ('url', 'text'):
            if key in source:
                text(source[key], f'source {key}')
    protocol = result.get('protocol')
    required_protocol = {'description', 'external_knowledge', 'network', 'aggregation', 'turn_aggregation'}
    if (not isinstance(protocol, dict) or not required_protocol <= set(protocol)
            or set(protocol) - required_protocol - {'turn_scoring'}):
        raise ValueError('protocol needs description, information permissions and explicit score aggregation')
    if 'turn_scoring' in protocol:
        validate_turn_scoring(protocol['turn_scoring'])
    if protocol['aggregation'] != 'mean_task_score' or protocol['turn_aggregation'] != 'mean':
        raise ValueError('this authored QA adapter supports mean_task_score and mean turn aggregation only')
    text(protocol['description'], 'protocol description')
    if type(protocol['external_knowledge']) is not bool or protocol['network'] not in ('none', 'internet'):
        raise ValueError('invalid protocol permissions')
    if not protocol['external_knowledge'] and protocol['network'] != 'none':
        raise ValueError('closed-book protocol cannot grant internet access')
    if 'web_research' in result:
        from .web_sources import configuration as web_configuration
        result['web_research'] = web_configuration(result['web_research'])
    data = result.get('data')
    if not isinstance(data, dict) or set(data) - {'questions', 'validation_fraction', 'batch_size', 'imports', 'retrieval'}:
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
        if not {'questions', 'validation_fraction'} <= data.keys():
            raise ValueError('development imports need questions and validation_fraction')
        if type(data['questions']) is not int or data['questions'] < 0:
            raise ValueError('questions must be a nonnegative generated-question count')
        purposes = {item['purpose'] for item in declarations}
        if data['questions'] == 0 and 'pool' not in purposes and purposes != {'train', 'validation'}:
            raise ValueError('a missing development partition requires a positive generated-question count')
    elif 'questions' in data:
        positive_int(data['questions'], 'questions')
        if data['questions'] == 1 and 'validation_fraction' not in data:
            raise ValueError('automatic coverage requires at least two questions to plan both splits')
    if 'validation_fraction' in data:
        number(data['validation_fraction'], 'validation_fraction', minimum=0.01, maximum=0.99)
    if 'batch_size' in data:
        positive_int(data['batch_size'], 'batch_size')
    if 'retrieval' in data:
        from .retrieval import configuration as retrieval_configuration
        data['retrieval'] = retrieval_configuration(data['retrieval'])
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


def model_identity(env):
    """Public identity; credentials are never copied into durable run state."""
    roles = ('AGENT', 'METHOD', 'JUDGE') + (('JUDGE_REVIEW',) if any(k.startswith('HG_JUDGE_REVIEW_') for k in env) else ())
    for role in roles:
        url = env.get(f'HG_{role}_BASE_URL', '')
        parts = urlsplit(url)
        if parts.username or parts.password or parts.query or parts.fragment:
            raise ValueError('model endpoint must not embed credentials or query parameters')
    result = {role: {key: env.get(f'HG_{role}_{key}', '')
                     for key in ('MODEL', 'BASE_URL', 'BACKEND')}
              for role in roles}
    for role, settings in result.items():
        prefix = f'HG_{role}_'
        settings['parameters'] = {key[len(prefix):]: value for key, value in sorted(env.items())
                                  if key.startswith(prefix)
                                  and not re.search(r'KEY|SECRET|PASSWORD|CREDENTIAL|(?:^|_)TOKEN$', key)
                                  and key[len(prefix):] not in settings}
    return result


def implementation_identity():
    """Pin the workflow and shared execution/scoring code, never local datasets or dotenv."""
    root = Path(__file__).resolve().parents[3]
    files = set()
    for directory in ('harnessgrad/customization/workflow', 'harnessgrad/execution',
                      'eval/run', 'eval/verification', 'eval/service', 'eval/containers'):
        files.update((root / directory).rglob('*.py'))
    for name in ('methods/endpoint_client.py', 'methods/apply.py', 'methods/source_tree.py',
                 'harnessgrad/core/snapshot.py', 'harnessgrad/core/source_tree.py',
                 'harnessgrad/plugins/library.py', 'harnessgrad/plugins/manifest.py', 'harnessgrad/plugins/catalog.py',
                 'harnessgrad/plugins/local_store.py', 'harnessgrad/plugins/license_files.py',
                 'harnessgrad/plugins/codex_marketplace.py',
                 'harnessgrad/plugins/install.py', 'harnessgrad/plugins/assembly.py', 'harnessgrad/plugins/archive.py',
                 'harnessgrad/improvement/model.py',
                 'harnessgrad/improvement/contracts.py', 'harnessgrad/improvement/stages.py'):
        files.add(root / name)
    return digest({str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest()
                   for path in sorted(files)})
