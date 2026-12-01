"""Materialize versioned OpenCode resources into its native per-task config root.

The native binary remains independently pinned. These resources use OpenCode's
own instructions/config, agent, command, skill, plugin and tool discovery paths.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import shutil

DIRECTORIES = frozenset({'agent', 'agents', 'command', 'commands', 'skill', 'skills',
                         'plugin', 'plugins', 'tool', 'tools', 'servers', 'instructions', 'prompts'})
DEPENDENCY_FILES = frozenset({'package.json','package-lock.json'})
PROTECTED = frozenset({'model', 'small_model', 'provider', 'providers', 'enabled_providers',
                      'disabled_providers', 'autoupdate', 'share', 'username'})


def _files(root: Path):
    if root.is_symlink():
        raise ValueError('OpenCode extension root must not be a symlink')
    if not root.exists():
        return []
    result=[]
    for p in sorted(root.rglob('*')):
        if p.is_symlink() or not p.resolve().is_relative_to(root.resolve()):
            raise ValueError('OpenCode extension resources must be owned files without symlinks')
        if p.is_file():
            result.append(p)
        elif not p.is_dir():
            raise ValueError('OpenCode extension resources must be regular files')
    return result


def _config(path: Path) -> dict:
    if not path.exists() and not path.is_symlink():
        return {}
    if path.is_symlink() or not path.is_file():
        raise ValueError('OpenCode resource config must be an owned JSON file')
    result=json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(result, dict):
        raise ValueError('OpenCode resource config must be a JSON object')
    conflict=PROTECTED & result.keys()
    if conflict:
        raise ValueError('OpenCode resource config cannot replace platform identity: '+', '.join(sorted(conflict)))
    for key in ('agent', 'agents', 'command', 'commands'):
        entries=result.get(key,{})
        if not isinstance(entries,dict):
            raise ValueError('OpenCode agent configuration must be an object')
        for name,value in entries.items():
            if not isinstance(value,dict):
                raise ValueError('OpenCode agent configuration must be an object')
            if any(k in value for k in ('model','variant','steps','maxSteps')):
                raise ValueError('OpenCode resource agents cannot replace platform model or step budget')
    return result


def prepare(source: Path, config_root: Path, config: dict, profile: str, *, version: str | None = None) -> dict:
    """Return the effective config and a digest manifest after native staging.

    This is called after task-local state creation, before native OpenCode starts.
    Config resources are candidate-owned; credentials/model/limits come from the
    separately pinned platform config, which is merged last by OpenCode itself.
    """
    source=source.resolve()
    extension=source/'.opencode'
    files=_files(extension)
    for p in files:
        rel=p.relative_to(extension)
        if rel.parts[0] not in DIRECTORIES and str(rel) not in DEPENDENCY_FILES:
            raise ValueError('Unsupported OpenCode resource under .opencode: '+str(rel))
        if rel.parts[0] in ('agent','agents','command','commands') and p.suffix=='.md':
            text=p.read_text(encoding='utf-8')
            if text.startswith('---'):
                import re
                match=re.match(r'\A---[ \t]*\r?\n(.*?)\r?\n---(?:[ \t]*\r?\n|$)',text,re.S)
                if match is None:
                    raise ValueError('OpenCode agent/command frontmatter must be a complete YAML document')
                try:
                    import yaml
                except ImportError as exc:
                    raise ValueError('PyYAML is required to validate OpenCode agent/command frontmatter before execution') from exc
                try:
                    head=yaml.safe_load(match.group(1))
                except yaml.YAMLError as exc:
                    raise ValueError('OpenCode resource frontmatter is invalid YAML') from exc
                if head is not None and not isinstance(head,dict):
                    raise ValueError('OpenCode resource frontmatter must be a YAML mapping')
                if set(head or {}) & {'model','variant','steps','maxSteps'}:
                    raise ValueError('OpenCode resource agent cannot replace platform model or step budget')
    metadata={p.name:p for p in files if p.parent==extension and p.name in DEPENDENCY_FILES}
    if metadata and set(metadata)!=DEPENDENCY_FILES:
        raise ValueError('OpenCode plugin dependencies require package.json and package-lock.json together')
    if metadata:
        package=json.loads(metadata['package.json'].read_text(encoding='utf-8'))
        lock=json.loads(metadata['package-lock.json'].read_text(encoding='utf-8'))
        if not isinstance(package,dict) or not isinstance(lock,dict) or lock.get('lockfileVersion') not in (2,3):
            raise ValueError('OpenCode plugin dependencies require a complete npm v2/v3 lock')
        if not isinstance(lock.get('packages'),dict):
            raise ValueError('OpenCode plugin dependency lock packages must be an object')
        locked=lock['packages'].get('')
        if not isinstance(locked,dict):
            raise ValueError('OpenCode plugin dependency lock is missing its root package')
        for field in ('dependencies','devDependencies','optionalDependencies','peerDependencies'):
            if not isinstance(package.get(field,{}),dict) or not isinstance(locked.get(field,{}),dict):
                raise ValueError('OpenCode plugin dependency declarations must be objects')
            if package.get(field,{})!=locked.get(field,{}):
                raise ValueError('OpenCode plugin package and lock dependency declarations differ')
        if package.get('scripts'):
            raise ValueError('OpenCode plugin dependency lifecycle scripts must be prepared separately')
        for name,declared_version in {**package.get('dependencies',{}),**package.get('devDependencies',{})}.items():
            item=lock.get('packages',{}).get('node_modules/'+name)
            if not isinstance(item,dict) or not isinstance(item.get('version'),str) or not item.get('integrity'):
                raise ValueError('OpenCode plugin dependency is missing a locked version and integrity: '+name)
        if profile=='1' and '@opencode-ai/plugin' not in package.get('dependencies',{}):
            raise ValueError('OpenCode v1 plugin dependencies must pin @opencode-ai/plugin explicitly')
    tun=_config(source/'opencode.json')
    if version=='2.4.1' and tun.get('lsp') not in (None,False,{}):
        raise ValueError('OpenCode 2.4.1 LSP resource execution is not qualified; use native 1.19.5 for LSP experiments')
    if profile=='2' and any(p.relative_to(extension).parts[0] in ('tool','tools') for p in files):
        raise ValueError('OpenCode v2 custom tools must be registered by its native plugin tool.transform API')
    config_root.mkdir(parents=True,exist_ok=True)
    manifest={}
    for p in files:
        rel=p.relative_to(extension);dest=config_root/rel
        dest.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(p,dest)
        dest.chmod(p.stat().st_mode & 0o777)
        manifest[str(Path('.opencode')/rel)]=hashlib.sha256(p.read_bytes()).hexdigest()
    instruction=source/'AGENTS.md'
    if instruction.exists() or instruction.is_symlink():
        if instruction.is_symlink() or not instruction.is_file():
            raise ValueError('OpenCode AGENTS.md must be an owned file')
        dest=config_root/'AGENTS.md';shutil.copyfile(instruction,dest)
        instructions=tun.setdefault('instructions',[])
        if not isinstance(instructions,list) or not all(isinstance(x,str) for x in instructions):
            raise ValueError('OpenCode instructions must be a list of paths')
        # v2 reads the config-root AGENTS.md as ambient instructions itself.
        if profile == '1':
            instructions.insert(0,str(dest))
        manifest['AGENTS.md']=hashlib.sha256(instruction.read_bytes()).hexdigest()
    if 'instructions' in tun:
        if not isinstance(tun['instructions'],list) or not all(isinstance(x,str) for x in tun['instructions']):
            raise ValueError('OpenCode instructions must be a list of paths')
        paths=[]
        for entry in tun['instructions']:
            if entry.startswith(('https://','http://')):
                paths.append(entry);continue
            value=Path(entry)
            if value.is_absolute():
                if not value.resolve().is_relative_to(config_root.resolve()):
                    raise ValueError('OpenCode instructions must belong to candidate resources')
                paths.append(str(value));continue
            if '..' in value.parts:
                raise ValueError('OpenCode instructions cannot escape candidate resources')
            value=Path(*value.parts[1:]) if value.parts[:1]==('.opencode',) else value
            paths.append(str(config_root/value))
        tun['instructions']=paths
    # Native config loaders resolve plugin paths from the declaring config file.
    # The copied root preserves the normal directory shape for local extensions.
    for key in ('mcp','lsp'):
        entries=tun.get(key,{})
        if key == 'mcp' and isinstance(entries,dict) and isinstance(entries.get('servers'),dict):
            entries=entries['servers']
        if isinstance(entries,dict):
            for entry in entries.values():
                if isinstance(entry,dict) and isinstance(entry.get('command'),list):
                    def relocate(argument):
                        if not isinstance(argument,str) or argument.startswith('-'):
                            return argument
                        relative=Path(argument)
                        if relative.is_absolute() or '..' in relative.parts:
                            return argument
                        if relative.parts[:1]==('.opencode',):
                            relative=Path(*relative.parts[1:])
                        if (extension/relative).is_file():
                            return str(config_root/relative)
                        return argument
                    entry['command']=[relocate(x) for x in entry['command']]
                    if isinstance(entry.get('cwd'),str):
                        value=entry['cwd'];relative=Path(value)
                        if value not in ('.','./') and not relative.is_absolute() and '..' not in relative.parts:
                            relative=Path(*relative.parts[1:]) if relative.parts[:1]==('.opencode',) else relative
                            if (extension/relative).is_dir():entry['cwd']=str(config_root/relative)
    if (source/'opencode.json').exists():
        manifest['opencode.json']=hashlib.sha256((source/'opencode.json').read_bytes()).hexdigest()
    # Loading a versioned config from the native config directory handles native
    # agent/command/plugin rules; OPENCODE_CONFIG_CONTENT remains the final model
    # and budget overlay. Shared host/project config discovery stays disabled.
    path=config_root/'opencode.json'
    if tun or files:
        path.write_text(json.dumps(tun,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    # Task resources are inputs, not an npm project. Pure local JS plugins/tools
    # can load without fetching dependencies. Keep native OpenCode from trying
    # to install packages into each fresh task profile at startup.
    (config_root/'.gitignore').write_text('node_modules\n',encoding='utf-8')
    if not metadata:
        for directory in sorted([p for p in config_root.rglob('*') if p.is_dir()],reverse=True):
            directory.chmod(0o555)
        config_root.chmod(0o555)
    effective=dict(config)
    selected=tun.get('default_agent','build')
    if not isinstance(selected,str) or not selected.strip():
        raise ValueError('OpenCode default_agent must name a native primary agent')
    if selected!='build':
        key='agent' if profile=='1' else 'agents'
        agents=dict(effective.get(key,{}))
        agents[selected]={'steps':agents.get('build',{}).get('steps',12)}
        effective[key]=agents
    return {'config':effective,'files':manifest,'native_config':str(path) if path.exists() else None,
            'profile':profile,'native_dependency_install':bool(metadata),'selected_agent':selected,'scope':'candidate resources; native discovery; platform model/budget overlay'}
