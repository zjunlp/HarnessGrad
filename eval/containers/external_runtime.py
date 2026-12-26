"""Trusted external actor admission shared by execution and measurement reuse.

Only platform-owned stdlib providers are imported. Records contain summaries,
never command arguments, credentials, binding paths or installation inventories.
The existing Bun identity format remains readable and reusable.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import stat
from pathlib import Path

from harnessgrad import config
from harnessgrad.paths import main_checkout
from eval.containers import admission_batch, bun_runtime, npm_runtime, openclaw_runtime

ROOT = Path(__file__).resolve().parents[2]
KINDS = frozenset({'bun', 'openclaw', 'codex', 'opencode', 'dsh', 'claude', 'pi', 'oh-my-pi', 'hermes-agent', 'external'})
HERMES_RECORD = '_hermes_runtime'
INSTALLATION_RECORDS = {
    'claude-code': '_claude_runtime',
    'codex': '_codex_runtime',
    'deepseek-harness': '_dsh_runtime',
    'hermes-agent': HERMES_RECORD,
    'oh-my-pi': '_omp_runtime',
    'openclaw': '_openclaw_runtime',
    'opencode': '_opencode_runtime',
    'pi': '_pi_runtime',
}


class RuntimeUnavailable(ValueError):
    pass


def fixed_hermes(manifest):
    record = manifest.get(HERMES_RECORD) if isinstance(manifest, dict) else None
    return isinstance(record, dict) and record.get('schema') == 2


def adapter_name(manifest, repo):
    """Identify a platform adapter from its declaration or legacy installation."""
    if 'external_adapter' in manifest:
        adapter = manifest['external_adapter']
        if not isinstance(adapter, str) or adapter not in INSTALLATION_RECORDS:
            raise RuntimeUnavailable('harness.json field external_adapter must name a platform external adapter')
        return adapter

    for adapter, key in INSTALLATION_RECORDS.items():
        if key in manifest:
            return adapter
    if '_opencode_source' in manifest:
        return 'opencode'

    name = manifest.get('name')
    runtime = manifest.get('runtime')
    if (name == 'opencode' and isinstance(runtime, dict) and runtime.get('kind') == 'bun'
            and runtime.get('source') == 'opencode' and runtime.get('package') == 'opencode'
            and runtime.get('entrypoint') == 'packages/opencode/src/index.ts'):
        return name  # Obsolete OpenCode v1 candidates still need the v2 installation diagnostic.
    if (name == 'hermes-agent' and (repo / 'hermes_runtime.py').is_file()
            and (repo / 'hermes/hermes_cli/main.py').is_file()):
        return name
    if (name == 'deepseek-harness' and (repo / 'dsh_runtime.py').is_file()
            and (repo / 'dsh_farm.tsv').is_file()):
        return name
    return None


def require_prepared(repo, env=None):
    """Refuse a shipped external adapter template before scoring any tasks."""
    repo = Path(repo)
    manifest_path = repo / 'harness.json'
    if not manifest_path.is_file():
        return
    manifest = json.loads(manifest_path.read_text())
    if not isinstance(manifest, dict):
        raise RuntimeUnavailable('Harness manifest must be an object')
    adapter = adapter_name(manifest, repo)
    if adapter is None or INSTALLATION_RECORDS[adapter] in manifest:
        return
    if adapter == 'opencode' and '_opencode_source' in manifest:
        return
    if adapter == 'hermes-agent' and (repo / 'hermes/hermes_cli/main.py').is_file():
        _provider('hermes-agent/hermes_runtime.py').candidate_launch(repo / 'hermes', '')
        return
    if adapter == 'deepseek-harness':
        environment = os.environ if env is None else env
        if any(environment.get(key) for key in ('HG_AGENT_DSH_COMMAND', 'HG_AGENT_DSH', 'HG_AGENT_DSH_ROOT')):
            return  # Explicit diagnostic bindings remain supported.
    raise RuntimeUnavailable(f'{adapter} is not prepared; run harnessgrad harness install {adapter} '
                             'and pass the printed directory to --harness-path')


def require_sandbox(repo):
    path = Path(repo) / 'harness.json'
    if not path.is_file():
        return
    manifest = json.loads(path.read_text())
    if fixed_hermes(manifest):
        raise RuntimeUnavailable('Fixed Hermes requires sandboxed execution')
    if npm_runtime.owns_source(manifest):
        raise RuntimeUnavailable('Pi editable mode requires sandboxed execution')
    runtime = manifest.get('runtime')
    if isinstance(runtime, dict) and runtime.get('kind') == 'bun' and 'installation' in runtime:
        raise RuntimeUnavailable('Managed Bun requires sandboxed execution')


def _provider(relative):
    path = ROOT / 'base_harness' / relative
    spec = importlib.util.spec_from_file_location('_platform_external_' + path.parent.name.replace('-', '_'), path)
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    return helper


def _summary(kind, record, cacheable):
    digest = hashlib.sha256(json.dumps(record, sort_keys=True, separators=(',', ':'),
                                       allow_nan=False).encode()).hexdigest()
    return {'kind': kind, 'schema': 1, 'installation_sha256': digest,
            'complete': bool(cacheable), 'cacheable': bool(cacheable)}


def task_identities(repo):
    """Capture identities and any verified npm mount paths in one pass."""
    paths = []
    return identities(repo, _npm_mount_paths=paths), tuple(paths)


def identities(repo, env=None, *, content=False, _npm_mount_paths=None):
    """Re-admit current installations without running candidate code or building."""
    if repo is None:
        return {}
    repo = Path(repo).resolve()
    environment = dict(os.environ) if env is None else dict(env)
    try:
        path = repo / 'harness.json'
        if not path.exists():
            bun_runtime.admit(repo, environment)
            bun = bun_runtime.identity(repo)
            return {'bun': bun} if bun is not None else {}
        if not path.resolve(strict=True).is_relative_to(repo):
            raise ValueError('Harness manifest must belong to candidate')
        manifest = json.loads(path.read_text())
        if not isinstance(manifest, dict):
            raise ValueError('Harness manifest must be an object')
        adapter = adapter_name(manifest, repo)
        runtime = manifest.get('runtime')
        editable_pi = npm_runtime.owns_source(manifest)
        if editable_pi and (adapter != 'pi' or '_pi_runtime' not in manifest):
            raise ValueError('Pi editable mode requires a prepared installation')
        if (adapter == 'opencode' and isinstance(runtime, dict)
                and runtime.get('kind') == 'bun'
                and ('_opencode_source' not in manifest or '_opencode_runtime' in manifest)):
            raise ValueError('Prepare OpenCode v2 source with harnessgrad harness install opencode')
        values = {}
        bun_runtime.admit(repo, environment)
        bun = bun_runtime.identity(repo)
        if bun is not None:
            values['bun'] = bun
        claw = openclaw_runtime.identity(repo, environment)
        if claw is not None:
            values['openclaw'] = claw
        for kind, key, name, relative in (
                ('codex', '_codex_runtime', 'codex', 'codex/codex_runtime.py'),
                ('opencode', '_opencode_runtime', 'opencode', 'opencode/opencode_runtime.py'),
                ('dsh', '_dsh_runtime', 'deepseek-harness', 'deepseek-harness/dsh_runtime.py'),
                ('claude', '_claude_runtime', 'claude-code', 'claude-code/claude_runtime.py'),
                ('pi', '_pi_runtime', 'pi', 'pi/pi_runtime.py'),
                ('oh-my-pi', '_omp_runtime', 'oh-my-pi', 'oh-my-pi/omp_runtime.py'),
                ('hermes-agent', HERMES_RECORD, 'hermes-agent', 'hermes-agent/hermes_runtime.py')):
            if key in manifest:
                helper = _provider(relative)
                forbidden = (ROOT, main_checkout(ROOT), repo)
                fixed = kind == 'hermes-agent' and fixed_hermes(manifest)
                unverified = isinstance(manifest[key], dict) and manifest[key].get('verified') is False
                if (fixed or unverified) and os.environ.get('HARNESSGRAD_WORK_ROOT'):
                    forbidden += (Path(os.environ['HARNESSGRAD_WORK_ROOT']),)
                if kind == 'pi' and editable_pi:
                    record = npm_runtime.identity(repo, mount_paths=_npm_mount_paths)
                elif kind == 'dsh' and config.current().runtime.batch_runtime_checks:
                    record = admission_batch.resolve(helper, repo, environment, forbidden)
                else:
                    record = helper.resolve(repo, environment, forbidden=forbidden)
                    if kind in ('pi', 'oh-my-pi', 'opencode') and unverified:
                        payload = Path(record['runtime_paths'][0])
                        receipt = payload.parents[1] / helper.UNVERIFIED_RECEIPT
                        if not receipt.is_file() or receipt.resolve() != receipt:
                            raise ValueError(f'Unverified {name} requires an external installation receipt')
                        publication = json.loads(receipt.read_text())
                        if publication.get('instance') != payload.parent.name or publication.get('runtime') != record:
                            raise ValueError(f'Unverified {name} differs from its external installation receipt')
                if fixed:
                    from harnessgrad.execution.python_runtime import python_harness_runtime
                    source = Path(record['runtime_paths'][0])
                    # Older verified snapshots used the lock shipped with the adapter.
                    declaration = (source if unverified or (source / 'harness.json').is_file()
                                   else ROOT / 'base_harness/hermes-agent')
                    python_harness_runtime.admit_external_artifact(
                        repo, declaration, record['artifact'])
                # Completeness belongs to the canonical provider contract.
                # Old receipts without the flag remain diagnostic only.
                complete = record.get('cacheable') is True
                values[kind] = _summary(kind, record, complete)
                if unverified:
                    values[kind]['verified'] = False
                if kind == 'opencode':
                    values[kind]['wire'] = helper.execution_wire(environment)
                if content and complete:
                    values[kind]['content_sha256'] = _content_digest(kind, record)
            elif kind == 'opencode' and adapter == name and '_opencode_source' in manifest:
                if bun is None or 'installation' not in bun['declaration']:
                    raise ValueError('OpenCode editable mode requires a managed Bun installation')
                helper = _provider(relative)
                source = helper.source_identity(repo, manifest)
                values[kind] = _summary(kind, source, True)
                values[kind]['wire'] = helper.execution_wire(environment)
                if source.get('verified') is False:
                    values[kind]['verified'] = False
                if content:
                    values[kind]['content_sha256'] = values[kind]['installation_sha256']
            elif adapter == name and (runtime or {}).get('kind') != 'python':
                values[kind] = {'kind': kind, 'complete': False, 'cacheable': False}
        if (not values and (runtime or {}).get('kind') != 'python'
                and (adapter == 'openclaw' or manifest.get('runtime_paths'))):
            values['external'] = {'kind': 'external', 'complete': False, 'cacheable': False}
        return values
    except (OSError, ValueError, TypeError, KeyError, RuntimeError) as exc:
        raise RuntimeUnavailable(f'External actor runtime admission failed: {exc}') from exc


def _content_digest(kind, record):
    """Fingerprint the admitted command, closure and relative layout."""
    from harnessgrad.provenance.runtime_content import digest
    if kind == 'hermes-agent' and record.get('schema') == 2:
        from harnessgrad.execution.python_runtime.python_artifacts import canonical
        from harnessgrad.provenance.runtime_content import artifact
        value = {k: v for k, v in record.items() if k not in {'argv', 'runtime_paths', 'artifact'}}
        return digest({**value, 'artifact': artifact(record['artifact'], artifact_canonical=canonical)})
    if kind in ('opencode', 'pi', 'oh-my-pi', 'hermes-agent'):
        return digest({k: v for k, v in record.items() if k not in {'argv', 'runtime_paths'}})

    roots = list(dict.fromkeys(Path(path) for path in record['runtime_paths']))

    def location(path):
        for index, root in sorted(enumerate(roots), key=lambda item: -len(item[1].parts)):
            if path.is_relative_to(root):
                return [index, path.relative_to(root).as_posix()]
        raise ValueError('external executable or link is outside the admitted paths')

    def entry(path):
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            target = path.resolve(strict=True)
            identified = location(target)
            link = os.readlink(path)
            payload = ['link', identified, None if Path(link).is_absolute() else link]
        elif stat.S_ISDIR(mode):
            payload = ['directory']
        elif stat.S_ISREG(mode):
            with path.open('rb') as stream:
                payload = ['file', hashlib.file_digest(stream, 'sha256').hexdigest()]
        else:
            raise ValueError('unsupported file in external runtime closure')
        return [location(path), stat.S_IMODE(mode), payload]

    def fail(error):
        raise error

    rows = []
    for root in roots:
        rows.append(entry(root))
        if root.is_dir() and not root.is_symlink():
            for directory, dirs, files in os.walk(root, followlinks=False, onerror=fail):
                dirs[:] = sorted(name for name in dirs if name != '.git')
                rows.extend(entry(Path(directory) / name) for name in sorted([*dirs, *files]))
    preserved = {k: v for k, v in record.items() if k not in {
        'argv', 'runtime_paths', 'root', 'node', 'cli', 'path', 'files', 'inventory',
        'content_inventory', 'farm_targets'}}
    argv = [location(Path(arg)) if Path(arg).is_absolute() else arg for arg in record['argv']]
    farm = [[name, location(Path(path))] for name, path in record.get('farm_targets', [])]
    return digest({'metadata': preserved, 'entries': sorted(rows, key=lambda row: row[0]),
                   'argv': argv, 'farm': farm})


def content_key(current):
    """Require complete evidence for all external actor runtimes."""
    if not cacheable(current):
        raise RuntimeUnavailable('External actor runtime is incomplete or noncacheable')
    projected = {}
    for kind, record in current.items():
        if kind == 'bun':
            projected[kind] = record  # The managed Bun store identity already seals relative contents.
        else:
            if 'content_sha256' not in record:
                raise RuntimeUnavailable('External actor runtime lacks comparable content evidence')
            projected[kind] = {k: v for k, v in record.items() if k != 'installation_sha256'}
    return projected


def cacheable(current):
    return all(value.get('cacheable', True) is True for value in current.values())


def stamp(result, current):
    """Attach admission only to an admitted execution, retaining diagnostics.

    Invalid results may contain useful peer receipts but are not proof that an
    aggregate executed with the expected runtime. Never promote them here.
    """
    if result.get('invalid'):
        return result
    if current:
        actual = result.get('harness_runtime') or {}
        if any(kind in actual and actual[kind] != identity for kind, identity in current.items()):
            raise RuntimeUnavailable('Executed external actor differs from admitted installation')
        result['harness_runtime'] = {**(result.get('harness_runtime') or {}), **current}
        services = result.setdefault('runtime_services', {})
        for kind, identity in current.items():
            services[kind] = {**(services.get(kind) or {}), 'identity': identity}
    return result


def require_current(repo, expected, env=None):
    current = identities(repo, env)
    if current != expected:
        raise RuntimeUnavailable('External actor runtime changed after admission')
    return current


def records(value):
    """Read result/curve/H0 forms without synthesizing missing provenance."""
    if not isinstance(value, dict):
        return []
    environment = value.get('env')
    entries = environment.get('harness_runtime') if isinstance(environment, dict) else None
    if entries is None:
        entries = value.get('harness_runtime')
    if isinstance(entries, dict):
        return [entries]
    return entries if isinstance(entries, list) else []

def require_records(expected, value, *, services=False, reusable=True):
    if reusable and not cacheable(expected):
        raise RuntimeUnavailable('External actor runtime is incomplete or noncacheable; fresh measurement required')
    entries = records(value)
    if services:
        receipts = value.get('runtime_services') or []
        if isinstance(receipts, dict):
            receipts = [receipts]
        if expected and (not receipts or len(receipts) != value.get('n_trials', len(receipts))):
            raise RuntimeUnavailable('External actor trial identity coverage is missing')
        if not isinstance(receipts, list) or any(not isinstance(item, dict) for item in receipts):
            raise RuntimeUnavailable('External actor trial identity receipts are invalid')
        if any(not isinstance(item.get(kind), dict) for item in receipts for kind in KINDS if kind in item):
            raise RuntimeUnavailable('External actor trial identity is invalid')
        entries = [{kind: item[kind].get('identity') for kind in KINDS if kind in item}
                   for item in receipts]
    if expected and not entries:
        raise RuntimeUnavailable('External actor runtime identity is missing from measurement')
    for entry in entries:
        if not isinstance(entry, dict):
            raise RuntimeUnavailable('External actor runtime identity record is invalid')
        actual = {key: item for key, item in entry.items() if key in KINDS}
        if actual != expected:
            raise RuntimeUnavailable('External actor runtime identity is missing or changed')


def admit_reuse(repo, value, *, services=False, env=None, reusable=True):
    current = identities(repo, env)
    require_records(current, value, services=services, reusable=reusable)
    return current


def fields(current):
    return {'harness_runtime': [current]} if current else {}


def admit_checkpoint(run_dir, point, *, fallback=None, env=None):
    """Re-admit retained source for each reused train checkpoint, including H0."""
    if point.get('unmeasured'):
        return {}
    from harnessgrad.execution import candidate_runtime
    from harnessgrad.core import snapshot
    run_dir = Path(run_dir)
    number = point.get('round')
    if type(number) is int and number >= 0 and (
            (run_dir / f'state_after_round{number}').is_dir() or snapshot.path_for(run_dir, number).is_file()):
        with candidate_runtime.checkpoint_source(run_dir, point) as source:
            return admit_reuse(source, point, env=env)
    if fallback is not None:
        return admit_reuse(fallback, point, env=env)
    # Preserve reading/resuming old pure-Python records. An external receipt
    # without retained source cannot prove which installation it originally used.
    if any(any(kind in entry for kind in KINDS) for entry in records(point)):
        raise RuntimeUnavailable('External actor checkpoint source is unavailable')
    return {}
