"""Convert portable Skill and MCP parts of two external package layouts."""
from __future__ import annotations

import json
import re

from . import plugin_manifest as manifest

FOREIGN = {
    '.codex-plugin/plugin.json': 'codex',
    '.claude-plugin/plugin.json': 'claude-code',
}
PLUGIN_ROOTS = ('${CLAUDE_PLUGIN_ROOT}/', '${CODEX_PLUGIN_ROOT}/', '${PLUGIN_ROOT}/')
ENV_REFERENCE = re.compile(r'\$\{([A-Za-z_][A-Za-z0-9_]*)\}')


def _path(path):
    if not isinstance(path, str):
        raise ValueError('foreign component directory must be a string')
    return manifest.file_path(path.removeprefix('./').rstrip('/'))


def _mcp(name, raw):
    if not isinstance(raw, dict):
        raise ValueError('foreign MCP entries must contain objects')
    row = {'kind': 'mcp', 'name': name}
    config = dict(raw)
    transport = config.pop('type', None)
    if ('url' in config and transport not in (None, 'http', 'streamable-http')
            or 'command' in config and transport not in (None, 'stdio')):
        raise ValueError(f'unsupported foreign MCP transport for {name}')
    if 'headers' in config:
        headers = config.pop('headers')
        if not isinstance(headers, dict):
            raise ValueError('foreign MCP headers must be an object')
        inherited = dict(config.get('env_http_headers', {}))
        for key, value in headers.items():
            if not isinstance(value, str) or key in inherited:
                raise ValueError('foreign MCP needs unambiguous header references')
            if key.lower() == 'authorization' and value.startswith('Bearer '):
                token = ENV_REFERENCE.fullmatch(value.removeprefix('Bearer '))
                if token is None or 'bearer_token_env_var' in config:
                    raise ValueError('foreign MCP bearer token must be an environment reference')
                config['bearer_token_env_var'] = token[1]
            else:
                reference = ENV_REFERENCE.fullmatch(value)
                if reference is None:
                    raise ValueError('foreign MCP headers must reference environment variables')
                inherited[key] = reference[1]
        if inherited:
            config['env_http_headers'] = inherited
    if 'env' in config:
        mapping = config.pop('env')
        if not isinstance(mapping, dict) or any(value != '${' + key + '}' for key, value in mapping.items()):
            raise ValueError('foreign MCP env must use same-name environment references')
        existing = config.get('env_vars', [])
        if not isinstance(existing, list):
            raise ValueError('foreign MCP env_vars must be a list')
        config['env_vars'] = list(dict.fromkeys([*existing, *mapping]))
    args = config.get('args', [])
    if 'command' in config and isinstance(args, list) and args and isinstance(args[0], str):
        for root in PLUGIN_ROOTS:
            if args[0].startswith(root):
                row['path'] = manifest.file_path(args[0][len(root):])
                config['args'] = args[1:]
                break
    if isinstance(args, list) and any(isinstance(value, str) and '${' in value
                                      for value in config.get('args', [])):
        raise ValueError('foreign MCP arguments contain an unsupported path or environment reference')
    row['config'] = manifest.mcp_config(config)
    return row


def convert(files, skill_name):
    sources = FOREIGN.keys() & files.keys()
    if manifest.MANIFEST in files or not sources:
        return files, None
    if len(sources) != 1:
        raise ValueError('select an unambiguous foreign plugin format')
    source = next(iter(sources))
    raw = manifest.decode(files[source][0])
    if not isinstance(raw, dict):
        raise ValueError('foreign plugin manifest must be an object')

    if (any(raw.get(field) for field in ('hooks', 'commands', 'agents', 'apps', 'lspServers'))
            or any(path in ('.app.json', '.lsp.json') or path.startswith(('hooks/', 'agents/', 'commands/'))
                   for path in files)):
        raise ValueError('foreign package has host-specific components; convert them explicitly in plugin.json')
    dirs = raw.get('skills', [])
    if isinstance(dirs, str):
        dirs = [dirs]
    if not isinstance(dirs, list):
        raise ValueError('foreign plugin skills must identify directories')
    skill_roots = ['skills', *map(_path, dirs)]
    components = []
    for path, (content, _) in sorted(files.items()):
        if not path.endswith('/SKILL.md'):
            continue
        folder = path.removesuffix('/SKILL.md')
        if any(folder == directory or folder.startswith(directory + '/') for directory in skill_roots):
            components.append({'kind': 'skill', 'name': skill_name(content), 'path': folder})
    if 'SKILL.md' in files:
        components.append({'kind': 'skill', 'name': skill_name(files['SKILL.md'][0]), 'path': '.'})

    declarations = raw.get('mcpServers')
    mcp_path = '.mcp.json' if '.mcp.json' in files else None
    if isinstance(declarations, str):
        mcp_path = _path(declarations)
        declarations = None
    if mcp_path is not None:
        if declarations is not None or mcp_path not in files:
            raise ValueError('foreign MCP configuration is missing or declared twice')
        declarations = manifest.decode(files[mcp_path][0])
        if isinstance(declarations, dict) and 'mcpServers' in declarations:
            declarations = declarations['mcpServers']
    if declarations is not None:
        if not isinstance(declarations, dict):
            raise ValueError('foreign MCP configuration must map names to server settings')
        components.extend(_mcp(name, config) for name, config in sorted(declarations.items()))

    document = {'schema': manifest.SCHEMA, 'name': manifest.name(raw.get('name')), 'components': components}
    if isinstance(raw.get('description'), str) and raw['description'].strip():
        document['description'] = ' '.join(raw['description'].split())
    converted = {name: value for name, value in files.items() if name not in (source, mcp_path)}
    converted[manifest.MANIFEST] = (json.dumps(document, sort_keys=True).encode(), False)
    return converted, FOREIGN[source]
