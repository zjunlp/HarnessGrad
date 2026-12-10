"""Portable component declarations and target Harness loading capabilities."""
from __future__ import annotations

import json
from pathlib import Path
import re
from urllib.parse import urlsplit

from harnessgrad.improvement.contracts import is_relative_path, reject_json_constant, unique_json_object

MANIFEST = 'plugin.json'
SCHEMA = 'harnessgrad.plugin.v1'
CAPABILITIES = 'plugin_capabilities'
NAME = r'[a-z0-9]+(?:-[a-z0-9]+)*'
FORMATS = {
    'skill': {'agent-skills'},
    'tool': {'miniagent-python'},
    'hook': {'miniagent-python'},
    'mcp': {'mcp'},
    'workbench': {'static-html'},
}
DEFAULT_FORMATS = {kind: next(iter(formats)) for kind, formats in FORMATS.items()}
MINIAGENT_HOOKS = {'before_llm', 'after_llm', 'before_tool', 'after_tool', 'before_final'}
MCP_ENV = re.compile(r'[A-Za-z_][A-Za-z0-9_]*')
COMPONENT_NAME = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}')


def decode(raw):
    return json.loads(raw, object_pairs_hook=unique_json_object, parse_constant=reject_json_constant)


def name(value):
    if not isinstance(value, str) or len(value) > 64 or not re.fullmatch(NAME, value):
        raise ValueError('plugin and Skill names must be portable lowercase names')
    return value


def file_path(value):
    if not is_relative_path(value):
        raise ValueError('component paths must be relative POSIX paths')
    return value


def _file(value, files, suffix=None):
    path = file_path(value)
    if path not in files or (suffix is not None and not path.lower().endswith(suffix)):
        raise ValueError(f'plugin component file is missing or has the wrong format: {path}')
    return path


def _string(value):
    return isinstance(value, str) and bool(value.strip()) and not any(c in value for c in '\x00\r\n')


def _string_list(value):
    return isinstance(value, list) and all(_string(item) for item in value)


def _env_name(value):
    return isinstance(value, str) and MCP_ENV.fullmatch(value) is not None


def mcp_config(raw):
    if not isinstance(raw, dict) or ('url' in raw) == ('command' in raw):
        raise ValueError('an MCP server needs exactly one URL or command')
    if 'url' in raw:
        if set(raw) - {'url', 'bearer_token_env_var', 'env_http_headers'} or not _string(raw['url']):
            raise ValueError('invalid HTTP MCP settings')
        url = urlsplit(raw['url'])
        if url.scheme not in ('http', 'https') or not url.hostname or url.username or url.password or url.fragment:
            raise ValueError('MCP URL must be an HTTP(S) endpoint without embedded credentials')
        if 'bearer_token_env_var' in raw and not _env_name(raw['bearer_token_env_var']):
            raise ValueError('MCP bearer token must reference an environment variable')
        headers = raw.get('env_http_headers', {})
        if not isinstance(headers, dict) or any(
                not re.fullmatch(r'[A-Za-z0-9!#$%&\x27*+.^_`|~-]+', key) or not _env_name(value)
                for key, value in headers.items()):
            raise ValueError('MCP headers must reference environment variables')
    else:
        if (set(raw) - {'command', 'args', 'env_vars'}
                or not _string(raw['command']) or any(c in raw['command'] for c in '/\\ ')
                or not _string_list(raw.get('args', []))
                or not _string_list(raw.get('env_vars', []))
                or not all(_env_name(value) for value in raw.get('env_vars', []))):
            raise ValueError('stdio MCP needs a command on PATH, arguments and optional environment names')
    return raw


def _component(raw, files, skill_name):
    if not isinstance(raw, dict):
        raise ValueError('each plugin component must be an object')
    kind = raw.get('kind')
    if not isinstance(kind, str) or kind not in FORMATS:
        raise ValueError('unknown plugin component kind')
    format = raw.get('format', DEFAULT_FORMATS[kind])
    if not isinstance(format, str) or format not in FORMATS[kind]:
        raise ValueError(f'no installer handles this {kind} format')
    component_name = raw.get('name')
    if not isinstance(component_name, str) or not COMPONENT_NAME.fullmatch(component_name):
        raise ValueError('invalid plugin component name')
    result = {'kind': kind, 'format': format, 'name': component_name}

    fields = {
        'skill': {'path'}, 'tool': {'path', 'schema'}, 'hook': {'path', 'events'},
        'mcp': {'config', 'path'}, 'workbench': {'path', 'entrypoint'},
    }[kind]
    if set(raw) - {'kind', 'format', 'name'} - fields:
        raise ValueError(f'unknown field for {kind} component')

    if kind == 'skill':
        path = raw.get('path')
        prefix = '' if path == '.' else file_path(path) + '/'
        entry = prefix + 'SKILL.md'
        if entry not in files or skill_name(files[entry][0]) != component_name:
            raise ValueError('Skill component name must match the SKILL.md name')
        result['path'] = path
    elif kind in ('tool', 'hook'):
        result['path'] = _file(raw.get('path'), files, '.py')
        if kind == 'tool':
            result['schema'] = _file(raw.get('schema'), files, '.json')
            schema = decode(files[result['schema']][0])
            if (not isinstance(schema, dict) or schema.get('name') != component_name
                    or not _string(schema.get('description')) or not isinstance(schema.get('parameters'), dict)
                    or schema['parameters'].get('type') != 'object'):
                raise ValueError('tool needs a function description and an object parameter schema')
        else:
            events = raw.get('events')
            if not _string_list(events) or not events or len(events) != len(set(events)) or set(events) - MINIAGENT_HOOKS:
                raise ValueError('hook must declare distinct MiniAgent lifecycle events')
            result['events'] = events
    elif kind == 'mcp':
        result['config'] = mcp_config(raw.get('config'))
        if 'path' in raw:
            if 'command' not in result['config']:
                raise ValueError('only stdio MCP can name a bundled entrypoint')
            result['path'] = _file(raw['path'], files)
    else:
        directory = file_path(raw.get('path'))
        entry = file_path(raw.get('entrypoint', 'index.html'))
        _file(directory + '/' + entry, files, '.html')
        result.update(path=directory, entrypoint=entry)
    return result


def parse(files, skill_name):
    if MANIFEST not in files:
        if 'SKILL.md' not in files:
            raise ValueError('provide plugin.json or a skill directory containing SKILL.md')
        plugin = skill_name(files['SKILL.md'][0])
        return plugin, [{'kind': 'skill', 'format': 'agent-skills', 'name': plugin, 'path': '.'}], {}
    raw = decode(files[MANIFEST][0])
    if (not isinstance(raw, dict) or raw.get('schema') != SCHEMA
            or set(raw) - {'schema', 'name', 'description', 'components', 'requirements'}):
        raise ValueError('invalid plugin.json manifest')
    plugin = name(raw.get('name'))
    if 'description' in raw and not _string(raw['description']):
        raise ValueError('plugin description must be nonempty text')
    declared = raw.get('components')
    if not isinstance(declared, list) or not declared:
        raise ValueError('plugin must declare at least one component')
    components = [_component(row, files, skill_name) for row in declared]
    targets = [(row['kind'], row['name'].casefold()) for row in components]
    if len(targets) != len(set(targets)):
        raise ValueError('plugin component names must be unique within each kind')
    requirements = raw.get('requirements', {})
    if (not isinstance(requirements, dict) or set(requirements) - {'external_knowledge', 'network'}
            or any(type(value) is not bool for value in requirements.values())):
        raise ValueError('plugin requirements must declare boolean external_knowledge or network')
    if any(row['kind'] == 'mcp' and 'url' in row['config'] for row in components):
        requirements = {**requirements, 'network': True}
    if requirements.get('network'):
        requirements = {**requirements, 'external_knowledge': True}
    return plugin, components, requirements


def with_requirements(files, skill_name, *, external_knowledge, network):
    """Record extra import-time requirements in the portable package itself."""
    if type(external_knowledge) is not bool or type(network) is not bool:
        raise ValueError('invalid plugin capability requirements')
    if not (external_knowledge or network):
        return files

    plugin, components, inferred = parse(files, skill_name)
    if network and not (external_knowledge or inferred.get('external_knowledge')):
        raise ValueError('network-dependent plugins must also declare external knowledge')
    requested = {'external_knowledge': external_knowledge, 'network': network}
    added = {key: True for key, enabled in requested.items() if enabled and not inferred.get(key)}
    if not added:
        return files

    if MANIFEST in files:
        content, executable = files[MANIFEST]
        document = decode(content)
    else:
        document = {'schema': SCHEMA, 'name': plugin, 'components': components}
        executable = False
    document['requirements'] = {**document.get('requirements', {}), **added}
    content = json.dumps(document, sort_keys=True, separators=(',', ':')).encode()
    return {**files, MANIFEST: (content, executable)}


def capabilities(root):
    manifest = decode((Path(root) / 'harness.json').read_bytes())
    if not isinstance(manifest, dict):
        raise ValueError('harness.json must contain an object')
    raw = manifest.get(CAPABILITIES, {})
    if not isinstance(raw, dict) or set(raw) - FORMATS.keys():
        raise ValueError('invalid Harness plugin_capabilities')
    for kind, spec in raw.items():
        if (not isinstance(spec, dict) or not isinstance(spec.get('format'), str)
                or spec['format'] not in FORMATS[kind]
                or set(spec) - ({'format', 'directory', 'installation'} if kind == 'skill' else {'format'})):
            raise ValueError(f'invalid Harness loading capability for {kind}')
        if kind == 'skill':
            directory = file_path(spec.get('directory'))
            if directory.split('/', 1)[0] in ('plugins', 'harnessgrad-plugins.json', '.git', '.state'):
                raise ValueError('Skill loading directory overlaps reserved Harness paths')
            if 'installation' in spec and spec['installation'] != 'codex-marketplace':
                raise ValueError('unknown Skill installation mode')
    return raw


def missing_capabilities(components, supported):
    return sorted({f"{row['kind']}:{row['format']}" for row in components
                   if supported.get(row['kind'], {}).get('format') != row['format']})
