"""Validation for explicitly enabled runtime extensions; standard library only."""
from pathlib import Path
import math
import re
import sys


RELAY_ASSET_ROOT = Path('/run/harnessgrad-relay/assets')


def relay_asset_path(name: str) -> Path:
    if not isinstance(name, str) or not re.fullmatch(r'[a-z][a-z0-9_-]{0,63}', name):
        raise ValueError('tool_relay.asset_mounts requires simple asset names')
    return RELAY_ASSET_ROOT / name


def relay_asset_mounts(relay: dict) -> dict[Path, Path]:
    """Resolve declared names to fixed service paths without consulting the host."""
    if 'asset_mounts' not in relay:
        return {}
    if not isinstance(relay.get('python_runtime'), dict):
        raise ValueError('tool_relay.asset_mounts requires a bound Python service')
    assets = relay['asset_mounts']
    if not isinstance(assets, dict) or not assets:
        raise ValueError('tool_relay.asset_mounts requires a nonempty object')
    system = tuple(Path(path) for path in ('/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc'))
    mounts = {}
    for name, value in assets.items():
        target = relay_asset_path(name)
        if not isinstance(value, str) or '\x00' in value:
            raise ValueError('tool_relay.asset_mounts requires absolute source paths')
        path = Path(value)
        if (not path.is_absolute() or value.startswith('//') or '..' in path.parts
                or value != str(path) or any(path.is_relative_to(root) for root in system)):
            raise ValueError('tool_relay.asset_mounts requires normalized absolute asset paths outside system directories')
        mounts[target] = path
    return mounts


def validate_relay_ready_timeout(value) -> None:
    if type(value) not in (int, float) or not 0 < value <= sys.float_info.max:
        raise ValueError("tool_relay.ready_timeout_s must be a positive finite number")


def relay_startup_cache(relay: dict) -> dict | None:
    """Select a disposable XDG cache directory for a bound Python service."""
    if 'startup_cache' not in relay:
        return None
    spec = relay['startup_cache']
    if (not isinstance(relay.get('python_runtime'), dict)
            or not isinstance(spec, dict) or set(spec) != {'directory', 'key'}
            or not isinstance(spec['directory'], str)
            or not re.fullmatch(r'[a-z][a-z0-9_-]{0,63}', spec['directory'])
            or not isinstance(spec['key'], str) or not re.fullmatch(r'[a-f0-9]{64}', spec['key'])):
        raise ValueError('tool_relay.startup_cache requires a bound Python service, '
                         'a cache directory name and a SHA-256 key')
    return spec


def validate_record(spec) -> None:
    if spec is None:
        return
    if not isinstance(spec, dict) or set(spec) - {"path", "max_bytes"}:
        raise ValueError("tool_relay.record requires path and optional max_bytes")
    path = spec.get("path")
    if (not isinstance(path, str) or len(Path(path).parts) != 1
            or path in ("", ".", "..") or Path(path).is_absolute()):
        raise ValueError("tool_relay.record.path must be one relative directory name")
    limit = spec.get("max_bytes", 32 * 1024 * 1024)
    if limit is not None and (type(limit) is not int or limit <= 0):
        raise ValueError("tool_relay.record.max_bytes must be a positive integer or null")


def validate_judge(spec, *, allow_trial_seed=False):
    fields = {'model', 'max_calls', 'max_output_tokens', 'timeout_s', 'parameters', 'tools', 'tool_choice',
              'max_retries', 'max_attempts', 'response_max_bytes', 'max_line_bytes', 'reasoning',
              'response_format', 'token_parameter'}
    if allow_trial_seed:
        fields.add('seed_source')
    else:
        fields.update(('model_schedule', 'inline_images'))
    if not isinstance(spec, dict) or set(spec) - fields:
        raise ValueError('judge must be an object containing only supported model-channel fields')
    if not isinstance(spec.get('model'), str) or not spec['model'].strip():
        raise ValueError('judge.model must be nonempty')
    if 'inline_images' in spec and spec['inline_images'] is not True:
        raise ValueError('judge.inline_images must be true or omitted')
    if 'model_schedule' in spec:
        schedule = spec['model_schedule']
        if (not isinstance(schedule, list) or not schedule or len(schedule) != spec.get('max_calls')
                or schedule[0] != spec['model'] or 'reasoning' in spec or 'tools' in spec
                or not all(isinstance(m, str) and m.strip() for m in schedule)):
            raise ValueError('judge.model_schedule must cover every declared call starting with judge.model')
    if spec.get('token_parameter', 'max_tokens') not in ('max_tokens', 'max_completion_tokens'):
        raise ValueError('judge.token_parameter must be max_tokens or max_completion_tokens')
    if 'response_format' in spec:
        response = spec['response_format']
        if (not isinstance(response, dict) or response.get('type') != 'json_schema'
                or set(response) != {'type', 'json_schema'}):
            raise ValueError('judge.response_format requires a json_schema declaration')
        schema = response['json_schema']
        if (not isinstance(schema, dict) or set(schema) != {'name', 'strict', 'schema'}
                or not isinstance(schema['name'], str) or not schema['name']
                or schema['strict'] is not True or not isinstance(schema['schema'], dict)):
            raise ValueError('judge.response_format requires a named strict JSON schema')
        # Reject non-JSON values before the trusted request process starts.
        import json
        json.dumps(response, allow_nan=False)
    if 'reasoning' in spec:
        if spec['reasoning'] != 'disabled':
            raise ValueError('judge.reasoning only supports disabled; omit it to preserve provider defaults')
        from data.scaffolds.model_api import non_reasoning_profile
        non_reasoning_profile(spec['model'])
    for key in ('max_calls', 'max_output_tokens', 'max_attempts', 'response_max_bytes', 'max_line_bytes'):
        value = spec.get(key)
        if value is not None and (type(value) is not int or value <= 0):
            raise ValueError(f'judge.{key} must be a positive integer or null')
    retries = spec.get('max_retries', 0)
    if type(retries) is not int or retries < 0:
        raise ValueError('judge.max_retries must be a nonnegative integer')
    timeout = spec.get('timeout_s')
    if timeout is not None and (type(timeout) not in (int, float) or not math.isfinite(timeout) or timeout <= 0):
        raise ValueError('judge.timeout_s must be positive and finite or null')
    tools = spec.get('tools', [])
    if not isinstance(tools, list) or any(not isinstance(t, dict) or t.get('type') != 'function'
            or not isinstance(t.get('function'), dict) or not isinstance(t['function'].get('name'), str)
            for t in tools):
        raise ValueError('model tools must be declared function schemas')
    if spec.get('tool_choice', 'auto') not in ('auto', 'none', 'required'):
        raise ValueError('tool_choice must be auto, none or required')
    if 'tool_choice' in spec and not tools:
        raise ValueError('tool_choice requires declared tools')
    params = spec.get('parameters', {})
    if not isinstance(params, dict) or set(params) - {'temperature', 'top_p', 'seed'}:
        raise ValueError('judge parameters support temperature, top_p and seed only')
    if 'seed_source' in spec:
        if spec['seed_source'] != 'trial' or 'seed' in params:
            raise ValueError('environment seed_source must be trial and cannot combine with parameters.seed')
    for key, value in params.items():
        if type(value) not in (int, float) or not math.isfinite(value):
            raise ValueError('judge parameters must be finite numbers')
        if key == 'seed' and type(value) is not int:
            raise ValueError('judge seed must be an integer')
        if key == 'temperature' and not 0 <= value <= 2:
            raise ValueError('judge temperature must be between 0 and 2')
        if key == 'top_p' and not 0 < value <= 1:
            raise ValueError('judge top_p must be in (0,1]')


def validate_result(spec):
    if (not isinstance(spec, dict) or not {'version', 'score_range'} <= set(spec)
            or set(spec) - {'version', 'score_range', 'require_exit_zero'} or spec['version'] != 1):
        raise ValueError('result_contract requires version=1 and score_range=[min,max]')
    if 'require_exit_zero' in spec and type(spec['require_exit_zero']) is not bool:
        raise ValueError('result_contract.require_exit_zero must be boolean')
    bounds = spec['score_range']
    if (not isinstance(bounds, list) or len(bounds) != 2
            or any(type(x) not in (int, float) or not math.isfinite(x) for x in bounds)
            or bounds[0] >= bounds[1]):
        raise ValueError('result_contract.score_range must contain two increasing finite numbers')


def validate_native_benchmark(spec):
    """Fixed platform dispatch only; never an arbitrary command on the host."""
    import re
    declaration = spec.get('native_benchmark')
    names = {'swe_bench', 'harvey_lab', 'deepswe', 'jobbench', 'swe_bench_pro'}
    if (not isinstance(declaration, dict) or declaration.get('dataset') not in names
            or set(declaration) - {'dataset', 'case_sha256', 'case_path', 'record_path', 'parallel'}
            or not re.fullmatch('[a-f0-9]{64}', str(declaration.get('case_sha256', '')))):
        raise ValueError('native_benchmark requires a supported dataset and private case SHA256')
    name = declaration['dataset']
    if (spec.get('kind') != 'command'
            or any(key in spec for key in ('judge', 'native_runtime', 'container_runtime', 'scorer_bundle'))
            or spec.get('result_contract') != {'version': 1, 'score_range': [0, 1], 'require_exit_zero': True}):
        raise ValueError('native_benchmark requires its fixed command/result contract and no other runtime')
    if name in {'deepswe', 'jobbench', 'swe_bench_pro'}:
        from harnessgrad.datasets.runtime import validate_binding
        selected = validate_binding(spec.get('python_runtime'), 'verifier')
        entry = Path(__file__).resolve().with_name('native_harbor_runtime') / 'harbor_entry.py'
        if (selected['dataset'] != 'native_harbor'
                or spec.get('runtime_paths') != selected['runtime_paths']
                or spec.get('argv') != [selected['python'], '-I', '-B', str(entry)]):
            raise ValueError('native Harbor requires its bound verifier and fixed trusted entrypoint')
    elif spec.get('argv') != ['harnessgrad-native', name] or 'runtime_paths' in spec:
        raise ValueError('native_benchmark requires its fixed command/result contract and no other runtime')
    binding = spec.get('scorer_input')
    if (not isinstance(binding, dict) or not binding.get('task_id')
            or binding.get('sha256') != declaration['case_sha256']):
        raise ValueError('native_benchmark requires a selected private scorer input binding')
    path = binding.get('path')
    if (not isinstance(path, str) or not path or Path(path).is_absolute()
            or any(p in ('', '.', '..') for p in path.split('/')) or '\\' in path):
        raise ValueError('native_benchmark case path must be safe and relative')
    if 'case_path' in declaration and declaration['case_path'] != path:
        raise ValueError('native_benchmark case_path differs from scorer_input')
    expected_record = None if name == 'harvey_lab' else 'swe_episode' if name == 'swe_bench' else 'native_episode'
    if 'record_path' in declaration and declaration['record_path'] != expected_record:
        raise ValueError('native_benchmark record path differs from fixed route')
    if 'parallel' in declaration and (name != 'harvey_lab' or type(declaration['parallel']) is not int or declaration['parallel'] < 1):
        raise ValueError('native_benchmark.parallel is a positive Harvey-only limit')



def validate_trials(spec):
    if (not isinstance(spec, dict) or set(spec) != {'version','metric','trials','ks','seeds'}
            or spec['version'] != 1 or spec['metric'] != 'pass^k'):
        raise ValueError('trial_protocol requires version=1, metric=pass^k, trials, ks and seeds')
    n=spec['trials'];ks=spec['ks'];seeds=spec['seeds']
    if type(n) is not int or n < 1:
        raise ValueError('trial_protocol.trials must be positive')
    if not isinstance(ks,list) or not ks or any(type(k) is not int or not 1<=k<=n for k in ks) or len(set(ks))!=len(ks):
        raise ValueError('trial_protocol.ks must be unique positive integers <= trials')
    if not isinstance(seeds,list) or len(seeds)!=n or any(type(x) not in (str,int) for x in seeds):
        raise ValueError('trial_protocol.seeds must declare one string/integer seed per trial')


def validate_trial_evidence(spec):
    if (not isinstance(spec, dict) or set(spec) != {'version'}
            or type(spec['version']) is not int or spec['version'] != 1):
        raise ValueError('trial_evidence requires exactly version=1')


def validate_model_failure_policy(spec):
    if (not isinstance(spec, dict) or set(spec) != {'version', 'invalidate_on_http_status'}
            or type(spec.get('version')) is not int or spec['version'] != 1):
        raise ValueError('model_failure_policy requires version=1 and explicit invalidate_on_http_status')
    statuses = spec['invalidate_on_http_status']
    if (not isinstance(statuses, list) or not statuses
            or any(type(status) is not int or not 400 <= status <= 599 for status in statuses)
            or len(set(statuses)) != len(statuses)):
        raise ValueError('model_failure_policy.invalidate_on_http_status requires unique HTTP error statuses (400..599)')


def validate_mailbox(spec):
    allowed = {'max_messages', 'max_message_bytes', 'max_calls', 'max_line_bytes'}
    if not isinstance(spec, dict) or set(spec) - allowed:
        raise ValueError('mailbox supports explicit message, byte, call and frame limits')
    for value in spec.values():
        if value is not None and (type(value) is not int or value <= 0):
            raise ValueError('mailbox limits must be positive integers or null')

def validate_workers(workers):
    import re
    if not isinstance(workers,list) or not 2<=len(workers)<=8:
        raise ValueError('workers must contain 2 to 8 fixed peers')
    names=set()
    for w in workers:
        if not isinstance(w,dict) or set(w)-{'id','goal','files','env','artifacts','artifact_max_bytes','model_route','timeout_s'}:
            raise ValueError('worker supports id, goal, files, env, artifacts, artifact_max_bytes, model_route, timeout_s')
        name=w.get('id')
        if not isinstance(name,str) or not re.fullmatch(r'[a-z][a-z0-9_-]{0,31}',name) or name in names:
            raise ValueError('workers require unique simple IDs')
        names.add(name)
        if not isinstance(w.get('goal'),str) or not w['goal']:
            raise ValueError('worker goal must be nonempty')
        if not isinstance(w.get('env', {}), dict):
            raise ValueError('worker env must be an object')
        if w.get('env', {}).get('backend') == 'observed-v1':
            validate_container_runtime(w['env'])
        if w.get('timeout_s') is not None and (type(w['timeout_s']) not in (int, float) or not math.isfinite(w['timeout_s']) or w['timeout_s'] <= 0):
            raise ValueError('worker timeout must be positive and finite')
        limit = w.get('artifact_max_bytes', 16 << 20)
        if limit is not None and (type(limit) is not int or limit <= 0):
            raise ValueError('worker artifact_max_bytes must be positive or null')
        route = w.get('model_route', {})
        route_fields = {'max_connections', 'request_max_bytes', 'response_max_bytes', 'header_timeout_s'}
        if not isinstance(route, dict) or set(route) - route_fields:
            raise ValueError('worker model_route has unsupported limits')
        for key, value in route.items():
            if value is None:
                continue
            types = (int, float) if key == 'header_timeout_s' else (int,)
            if type(value) not in types or not math.isfinite(value) or value <= 0:
                raise ValueError('worker model_route limits must be positive and finite or null')
        paths=w.get('artifacts')
        if not isinstance(paths,list) or not paths or len(paths)>32:
            raise ValueError('workers require 1 to 32 artifact paths')
        for path in paths:
            if (not isinstance(path,str) or not Path(path).parts or Path(path).is_absolute()
                    or '..' in Path(path).parts or path=='.'):
                raise ValueError('worker artifacts must be safe relative paths')


def validate_container_runtime(spec):
    allowed = {'kind', 'backend', 'image', 'workdir', 'image_workspace', 'cpus',
               'memory_mb', 'pids', 'filesystems', 'network', 'agent_timeout_s', 'verify_timeout_s', 'python'}
    if (not isinstance(spec, dict) or set(spec) - allowed or spec.get('kind') != 'exec'
            or spec.get('backend') != 'observed-v1'):
        raise ValueError('observed worker requires kind=exec, backend=observed-v1 and supported fields')
    if spec.get('network', 'none') != 'none':
        raise ValueError('observed containers require network=none')
    import re
    from pathlib import PurePosixPath
    if not isinstance(spec.get('image'), str) or not re.fullmatch(r'(?:[^@]+@)?sha256:[a-fA-F0-9]{64}', spec['image']):
        raise ValueError('observed container image must be an explicit local digest')
    work = spec.get('workdir', '/workspace')
    if (not isinstance(work, str) or str(PurePosixPath(work)) != work
            or not work.startswith('/') or work.count('/') != 1 or work in
            ('/', '/tmp', '/dev', '/proc', '/sys', '/run', '/usr', '/bin', '/etc', '/lib', '/sbin')):
        raise ValueError('observed workdir must be a separate top-level directory, e.g. /workspace')
    python = spec.get('python', '/usr/local/bin/python3')
    if not isinstance(python, str) or not python.startswith('/') or '..' in PurePosixPath(python).parts:
        raise ValueError('container python must be an absolute image interpreter path')
    source = spec.get('image_workspace')
    if source is not None and (not isinstance(source, str) or not source.startswith('/')
                               or '..' in PurePosixPath(source).parts or source == '/'):
        raise ValueError('image_workspace must be an absolute image directory other than /')
    fs = spec.get('filesystems')
    if not isinstance(fs, dict) or work not in fs or set(fs) - {work, '/tmp', '/dev', '/dev/shm'}:
        raise ValueError('filesystems must declare workdir and optionally /tmp, /dev, /dev/shm quotas')
    for row in fs.values():
        if (not isinstance(row, dict) or set(row) != {'bytes', 'inodes'}
                or any(type(v) is not int or v <= 0 for v in row.values())
                or row['bytes'] % 4096):
            raise ValueError('filesystem needs positive bytes (page aligned) and inodes')
    cpu = spec.get('cpus', 2)
    if type(cpu) not in (int, float) or not math.isfinite(cpu) or cpu < 0.01 or cpu * 1000 != int(cpu * 1000):
        raise ValueError('cpus must be positive in whole millicores')
    for key, default in [('memory_mb', 4096), ('pids', 1024)]:
        if key == 'pids' and key in spec and spec[key] is None:
            continue
        if type(spec.get(key, default)) is not int or spec.get(key, default) <= 0:
            raise ValueError(key + ' must be positive')
    for key in ('agent_timeout_s', 'verify_timeout_s'):
        if spec.get(key) is not None and (type(spec[key]) not in (int, float) or not math.isfinite(spec[key]) or spec[key] <= 0):
            raise ValueError(key + ' must be positive and finite')
    return work
