"""Offline controls for domain Agent tool calls and their execution boundaries."""
from __future__ import annotations

import json
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
from types import SimpleNamespace
import venv

import pytest

from eval.service import web_gateway
from harnessgrad.customization.workflow import agents, plugin_delivery, tool_runtime, worker
from harnessgrad.customization.workflow.contracts import read_json
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.orchestration.readiness import sandbox_check
from harnessgrad.plugins import library as plugin_library

from test_domain_customization import fixture_config, fixture_plan, fixture_questions, fixture_scorer_tests
from test_domain_main_repair import Client, ENV
from test_domain_web_research import FunctionCall, HOST, NATIVE_ENV, Response, Script, bind_http, execute_inline, tool
from test_python_harness_store import wheel


COMMAND = "printf '%s\\n' synthetic-measurement"
TOOL_CALL = tool('run_shell', command=COMMAND)
POLICY = {'public_topic': 'Public observation labels', 'allowed_domains': ['docs.example']}


def test_builder_uses_tool_results_and_verifier_can_audit_without_trial(tmp_path, monkeypatch):
    execute_inline(monkeypatch)
    config = fixture_config(tmp_path)
    config['data'] = {'questions': 2, 'validation_fraction': 0.5}
    config['web_research'] = POLICY
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(config)
    calls, runtimes = [], []

    class Tools:
        definitions = ({'name': 'run_shell', 'description': 'Run a command.',
                        'parameters': {'type': 'object'}},)
        research_sources = []

        def __init__(self, run_root, job_directory, role, **options):
            self.web_policy = options['web_policy']
            runtimes.append((run_root, job_directory, role, options))

        def call(self, name, arguments, *, timeout):
            calls.append((name, arguments, timeout))
            return {'stdout': 'synthetic-measurement'}

    questions = {f'scenario-{index}': {key: row[key] for key in ('sources', 'evidence', 'turns')}
                 for index, row in enumerate(fixture_questions(2), start=1)}
    build_client = Script(lambda _: FunctionCall('run_shell', '{bad arguments}'),
                          lambda _: TOOL_CALL, lambda _: {'questions': questions})
    verify_client = Script(lambda context: {'reviews': [
        {'id': row['id'], 'outcome': 'pass', 'family': row['family'],
         'reason': 'The synthetic observation supports this reference.',
         'scorer_tests': fixture_scorer_tests(row)}
        for row in context['questions']
    ]})
    plan_client = Script(fixture_plan)
    invoke = agents.invoke

    def scripted_invoke(role, context, **options):
        client = {'plan_data': plan_client, 'build': build_client, 'verify': verify_client}[role]
        return invoke(role, context, env=ENV, client=client, **options)

    monkeypatch.setattr(tool_runtime, 'ToolRuntime', Tools)
    monkeypatch.setattr(agents, 'invoke', scripted_invoke)
    for _ in range(12):
        state = flow.store.read()
        assert state['error'] is None, state['error']
        if state['stage'] == 'check_scorers' and state['pending'] is None:
            break
        flow.step()
    else:
        pytest.fail('workflow did not consume the question reviews')

    (run_root, job_directory, role, options), (verify_root, verify_job, verify_role, verify_options) = runtimes
    assert run_root == flow.store.root and role == 'build'
    assert options['web_policy'] == POLICY and options['allow_install'] is True
    assert verify_root == run_root and verify_job != job_directory and verify_role == 'verify'
    assert verify_options['web_policy'] is None and verify_options['allow_install'] is True
    (name, arguments, timeout), = calls
    assert (name, arguments) == ('run_shell', {'command': COMMAND})
    assert 0 < timeout <= config['execution']['request_timeout_s']
    first, repaired, final = build_client.calls
    assert first.tools == {'run_shell'}
    assert 'tool_definitions' not in first and first.exchanges == []
    (name, error), = repaired.exchanges
    assert name == 'run_shell' and error.get('error')
    assert final.exchanges[-1] == ('run_shell', {'result': {'stdout': 'synthetic-measurement'}})
    assert len({request['deadline'] for request in build_client.requests}) == 1

    build_result = read_json(job_directory / 'result.json')['output']
    assert build_result['reply'] == {'questions': questions}
    assert build_result['usage']['logical_calls'] == 3
    (verify_input,) = verify_client.calls
    assert verify_input.exchanges == []
    assert verify_input['independent_solutions'] == []
    assert 'synthetic-measurement' not in json.dumps(verify_input)


def test_worker_does_not_grant_tools_to_independent_trial_from_a_forged_policy(tmp_path, monkeypatch):
    def unexpected_tools(*args, **kwargs):
        pytest.fail('independent trial job created a tool runtime')

    solutions = {'solutions': [{'id': 'question-1', 'answers': ['synthetic solution'],
                                'evidence': 'Synthetic evidence.', 'ambiguities': []}]}
    client = Client([solutions])
    invoke = agents.invoke
    monkeypatch.setattr(tool_runtime, 'ToolRuntime', unexpected_tools)
    monkeypatch.setattr(agents, 'invoke', lambda role, context, **options: invoke(
        role, context, env=NATIVE_ENV, client=client, **options))
    job_directory = tmp_path / 'run' / 'jobs' / 'verify-trial'
    job_directory.mkdir(parents=True)
    result = worker.execute({'kind': 'agent', 'payload': {
        'role': 'verify', 'timeout': 5, 'context': {
            'verify_mode': 'independent_trial', 'sources': [], 'expected_question_count': 1,
            'questions': [{'id': 'question-1', 'turns': [{'prompt': 'Synthetic question.'}]}],
        },
        'tool_policy': {'web_research': POLICY, 'allow_install': True},
    }}, job_directory)

    assert result['reply'] == solutions
    assert result['usage']['logical_calls'] == 1
    (request,) = client.requests
    context = json.loads(request['messages'][1]['content'])
    assert 'tool_definitions' not in context
    assert 'untrusted_tool_history' not in context
    assert 'tools' not in client.requests[0]
    assert 'web_search_options' not in client.requests[0]


def test_improve_reads_adopted_candidate_text_in_pages(tmp_path, monkeypatch):
    run = tmp_path / 'run'
    job = run / 'jobs' / 'edit'
    job.mkdir(parents=True)
    candidate = run / 'versions' / 'baseline'
    candidate.mkdir(parents=True)
    (candidate / 'prompt.md').write_text('海洋数据\n')
    (candidate / '.env').write_text('FIXTURE_SECRET=private')
    (run / 'state.json').write_text('private evaluator state')

    def read(path, **page):
        return lambda _: tool('read_candidate_file', path=path, length=2, **page)

    client = Script(read('prompt.md'), read('prompt.md', offset=2), read('.env'),
                    read(str(run / 'state.json')), lambda _: {'no_change': 'Synthetic check.'})
    invoke = agents.invoke
    monkeypatch.setattr(agents, 'invoke',
                        lambda role, context, **options: invoke(role, context, env=ENV, client=client, **options))
    worker.execute({'kind': 'agent', 'payload': {
        'role': 'improve', 'context': {'candidate_paths': ['prompt.md']}, 'timeout': 10,
        'tool_policy': {'candidate_path': str(candidate)},
    }}, job)
    first, *_, final = client.calls
    assert 'read_candidate_file' in first.tools
    assert all(name == 'read_candidate_file' for name, _ in final.exchanges)
    pages = [exchange for _, exchange in final.exchanges]
    assert [page['result'] for page in pages[:2]] == [
        {'path': 'prompt.md', 'text': '海洋', 'offset': 0, 'next_offset': 2},
        {'path': 'prompt.md', 'text': '数据', 'offset': 2, 'next_offset': 4},
    ]
    assert all(page['error'] == 'choose an exact path from candidate_paths' for page in pages[2:])
    assert 'private evaluator state' not in repr(client.requests) and 'FIXTURE_SECRET' not in repr(client.requests)
    other = tool_runtime.ToolRuntime(run, job, 'build', candidate_path=candidate)
    assert 'read_candidate_file' not in {tool['name'] for tool in other.definitions}


def test_improve_plugin_queries_use_only_the_run_catalog_and_cache_selected_package(tmp_path, monkeypatch):
    library = tmp_path / 'library'

    def imported(name):
        path = tmp_path / name
        path.mkdir()
        (path / 'SKILL.md').write_text(f'---\nname: {name}\ndescription: Fixture skill\n---\nRead notes.txt.\n')
        (path / 'notes.txt').write_text('abcdef')
        return plugin_library.import_package(path, library, publisher='fixture').describe()

    rows = [{**imported(name), 'description': 'Read ocean observations', 'domains': ['ocean'],
             'categories': ['data-access']} for name in ('argo-readings', 'buoy-readings')]
    land = {**imported('station-readings'), 'description': 'Read station observations', 'domains': ['land'],
            'categories': ['data-access']}
    unlisted = imported('outside-catalog')['ref']
    rows[1]['run_draft'] = True
    access = {'catalog': [*rows, land], 'library': str(library), 'offline': True,
              'installable': [row['ref'] for row in rows],
              'assessments': {row['ref']: [] for row in rows}}
    opened = []
    load_package = plugin_delivery.load_package

    def trace_open(root, catalog, ref, **options):
        opened.append(ref)
        return load_package(root, catalog, ref, **options)

    monkeypatch.setattr(plugin_delivery, 'load_package', trace_open)
    run_root = tmp_path / 'run'
    job = run_root / 'jobs' / 'improve'
    job.mkdir(parents=True)
    runtime = tool_runtime.ToolRuntime(run_root, job, 'improve', plugin_access=access)
    assert {'search_plugins', 'read_plugin'} <= {tool['name'] for tool in runtime.definitions}

    filters = {'query': 'OBSERVATIONS', 'domain': 'ocean', 'category': 'data-access', 'kind': 'skill', 'length': 1}
    first = runtime.call('search_plugins', filters, timeout=5)
    assert first['next_offset'] == 1
    second = runtime.call('search_plugins', {**filters, 'offset': first['next_offset']}, timeout=5)
    assert second['next_offset'] is None
    assert {entry['ref'] for page in (first, second) for entry in page['plugins']} == {row['ref'] for row in rows}
    assert first['plugins'][0]['installable'] and first['plugins'][0]['blocked_by'] == []
    assert second['plugins'][0]['run_draft'] and second['plugins'][0]['installable']
    assert second['plugins'][0]['blocked_by'] == []
    assert not opened

    ref = rows[0]['ref']
    listing = runtime.call('read_plugin', {'ref': ref}, timeout=5)
    assert 'notes.txt' in listing['files']
    text = runtime.call('read_plugin', {'ref': ref, 'path': 'notes.txt', 'offset': 2, 'length': 2}, timeout=5)
    assert text['text'] == 'cd' and text['next_offset'] == 4
    with pytest.raises(tool_runtime.ToolError):
        runtime.call('read_plugin', {'ref': unlisted}, timeout=5)
    with pytest.raises(tool_runtime.ToolError):
        runtime.call('read_plugin', {'ref': ref, 'path': '../notes.txt'}, timeout=5)
    assert runtime.call('read_plugin', {'ref': rows[1]['ref']}, timeout=5)['ref'] == rows[1]['ref']
    assert opened == [ref, rows[1]['ref']]


@pytest.mark.parametrize('role', ['build', 'improve'])
def test_worker_grants_plugin_queries_only_to_improve(tmp_path, monkeypatch, role):
    job = tmp_path / 'run' / 'jobs' / role
    job.mkdir(parents=True)

    def inspect_tools(role, context, *, tools, **options):
        return {item['name'] for item in tools.definitions}

    monkeypatch.setattr(agents, 'invoke', inspect_tools)
    names = worker.execute({'kind': 'agent', 'payload': {
        'role': role, 'timeout': 5, 'context': {},
        'tool_policy': {'plugins': {'catalog': [], 'library': str(tmp_path / 'library'), 'offline': True}},
    }}, job)
    queries = {'search_plugins', 'read_plugin'}
    assert names & queries == (queries if role == 'improve' else set())


@pytest.mark.parametrize(('role', 'failure'), [('build', 'build_timeout'), ('improve', 'tool_deadline')])
def test_tool_finishing_after_role_deadline_does_not_trigger_another_model_request(monkeypatch, role, failure):
    now = [10.0]
    monkeypatch.setattr(agents.time, 'monotonic', lambda: now[0])
    client = Script(lambda _: TOOL_CALL, tick=lambda: now.__setitem__(0, 10.5))

    class SlowTools:
        definitions = ({'name': 'run_shell', 'description': 'Run a command.',
                        'parameters': {'type': 'object'}},)

        def call(self, name, arguments, *, timeout):
            assert timeout == 0.5
            now[0] = 11.01
            return {'stdout': 'too late'}

    with pytest.raises(agents.MainDecisionError) as error:
        agents.invoke(role, {}, timeout=1, env=ENV, client=client, tools=SlowTools())
    assert error.value.diagnostics['failure'] == failure
    assert error.value.usage['logical_calls'] == len(client.requests) == 1


def test_download_tool_publishes_large_files_and_cleans_up_truncated_transfers(tmp_path, monkeypatch):
    run_root = tmp_path / 'run'
    job_directory = run_root / 'jobs' / 'builder'
    job_directory.mkdir(parents=True)
    runtime = tool_runtime.ToolRuntime(run_root, job_directory, 'build', web_policy=POLICY)
    base_url = 'https://docs.example'
    size = 16 * 1024 * 1024 + 1

    class Response:
        code = 200

        def __init__(self, declared, available):
            self.headers = {'Content-Type': 'application/octet-stream', 'Content-Length': str(declared)}
            self.length = declared
            self.available = available

        def assert_origins(self):
            root = run_root / 'research-sources'
            assert all(path.stat().st_size == size for path in root.glob('web-*/complete.bin'))

        def __enter__(self):
            return self

        def __exit__(self, *error):
            self.assert_origins()

        def read1(self, requested):
            self.assert_origins()
            count = min(requested, self.available)
            self.available -= count
            self.length -= count
            return b'\xff' * count

    complete = Response(size, size)
    truncated = Response(65_538, 65_537)
    responses = {f'{base_url}/complete.bin': complete, f'{base_url}/truncated.bin': truncated}
    monkeypatch.setattr(web_gateway, '_public_target', lambda *_args: ('docs.example', 443, '203.0.113.1'))
    monkeypatch.setattr(web_gateway, '_fetch_opener', lambda *_: SimpleNamespace(
        open=lambda request, **_: responses[request.full_url]))

    result = runtime.call('download_file', {'url': f'{base_url}/complete.bin'}, timeout=15)
    source_id = result['source_id']
    assert result == {'filename': 'complete.bin', 'url': f'{base_url}/complete.bin',
                      'content_type': 'application/octet-stream', 'bytes': size,
                      'source_id': source_id, 'path': f'/sources/{source_id}/complete.bin',
                      'network_route': 'direct', 'kind': 'file'}
    original = runtime.sources.original(source_id)
    assert original.stat().st_size == size
    with original.open('rb') as stream:
        assert stream.read(1) == b'\xff'
        stream.seek(-1, 2)
        assert stream.read() == b'\xff'

    def payload_files():
        return {item for item in run_root.rglob('*') if item.is_file() and '.url-locks' not in item.parts}

    files_before = payload_files()
    with pytest.raises(tool_runtime.ToolError):
        runtime.call('download_file', {'url': f'{base_url}/truncated.bin', 'filename': 'truncated.bin'},
                     timeout=15)
    assert truncated.available == 0
    assert payload_files() == files_before


@pytest.mark.parametrize('name', ['open_url', 'download_file'])
@pytest.mark.parametrize('configured', [False, True], ids=['no-proxy', 'configured-proxy'])
def test_builder_selects_the_customization_proxy_per_request(tmp_path, monkeypatch, name, configured):
    legacy_proxy = 'http://legacy-proxy.example:8080'
    customization_proxy = 'http://customization-proxy.example:8080'
    monkeypatch.setenv('HG_WEB_PROXY', legacy_proxy)
    if configured:
        monkeypatch.setenv('HG_CUSTOMIZATION_WEB_PROXY', customization_proxy)
    else:
        monkeypatch.delenv('HG_CUSTOMIZATION_WEB_PROXY', raising=False)
    url = f'{HOST}/references/reading.html'
    connections = []

    def opener(host, port, address, proxy):
        def open_request(request, *, timeout):
            connections.append((request.full_url, proxy))
            return Response(200, b'<h1>Fixture</h1><p>A published reference.</p>',
                            {'Content-Type': 'text/html; charset=utf-8'})

        return SimpleNamespace(open=open_request)

    monkeypatch.setattr(web_gateway, '_public_target', lambda *_args: ('docs.example', 443, '93.184.216.34'))
    monkeypatch.setattr(web_gateway, '_fetch_opener', opener)
    run = tmp_path / 'run'
    job = run / 'jobs' / 'build'
    job.mkdir(parents=True)
    runtime = tool_runtime.ToolRuntime(run, job, 'build', web_policy=POLICY)
    parameters = next(spec for spec in runtime.definitions if spec['name'] == name)['parameters']
    assert ('use_proxy' in parameters['properties']) == configured
    assert 'use_proxy' not in parameters['required']
    assert customization_proxy not in json.dumps(runtime.definitions)

    direct = runtime.call(name, {'url': url}, timeout=5)
    assert connections == [(url, None)]
    assert runtime.sources.record(direct['source_id'])['web']['network_route'] == 'direct'
    if not configured:
        with pytest.raises(tool_runtime.ToolError):
            runtime.call(name, {'url': url, 'use_proxy': True}, timeout=5)
        assert connections == [(url, None)]
        return

    proxied = runtime.call(name, {'url': url, 'use_proxy': True}, timeout=5)
    assert proxied['source_id'] != direct['source_id']
    assert runtime.call(name, {'url': url, 'use_proxy': False}, timeout=5)['source_id'] == direct['source_id']
    assert runtime.call(name, {'url': url, 'use_proxy': True}, timeout=5)['source_id'] == proxied['source_id']
    with pytest.raises(tool_runtime.ToolError):
        runtime.call(name, {'url': url, 'use_proxy': 'true'}, timeout=5)
    assert connections == [(url, None), (url, customization_proxy)]
    archive = runtime.sources.record(proxied['source_id'])
    assert archive['web']['network_route'] == 'proxy'
    assert customization_proxy not in json.dumps(archive)


def test_bubblewrap_tools_share_packages_within_one_run_and_isolate_workspaces(tmp_path, monkeypatch):
    uv = shutil.which('uv')
    if not uv or not sandbox_check().ok:
        pytest.skip('requires uv and a working Bubblewrap sandbox')

    # Prepare an empty locked project and seed interpreter without PyPI access.
    project = tmp_path / 'tool-project'
    project.mkdir()
    version = f'{sys.version_info.major}.{sys.version_info.minor}'
    (project / '.python-version').write_text(version + '\n')
    (project / 'pyproject.toml').write_text(
        '[project]\nname = "tool-fixture"\nversion = "0.0.0"\n'
        'requires-python = ">=3.12"\ndependencies = []\n[tool.uv]\npackage = false\n')
    python = str(Path(sys.executable).resolve())
    subprocess.run([uv, 'lock', '--project', str(project), '--offline', '--no-config',
                    '--no-python-downloads', '--python', python, '--cache-dir', str(tmp_path / 'uv-cache')],
                   check=True, capture_output=True, timeout=15)
    seed = tmp_path / 'tool-seed'
    venv.EnvBuilder(with_pip=False, symlinks=True).create(seed)
    monkeypatch.setattr(tool_runtime, 'PROJECT', project)
    monkeypatch.setattr(tool_runtime, '_prepared_seed', lambda: seed)
    monkeypatch.setenv('HG_CUSTOMIZATION_API_KEY', 'synthetic-secret-not-for-tools')

    run_root = tmp_path / 'run'
    private = run_root / 'private.txt'

    def runtime(root, job, role, **options):
        directory = root / 'jobs' / job
        directory.mkdir(parents=True)
        return tool_runtime.ToolRuntime(root, directory, role, **options)

    def shell(tools, code):
        response = tools.call('run_shell', {'command': 'python -c ' + shlex.quote(code)}, timeout=15)
        assert response['exit_code'] == 0, response['stderr']
        return response['stdout'].strip()

    builder = runtime(run_root, 'first-batch', 'build', allow_install=True, web_policy=POLICY)
    other_batch = runtime(run_root, 'second-batch', 'build')
    archives = tmp_path / 'downloads' / 'fixture-run'
    archives.mkdir(parents=True)
    (run_root / 'research-sources').symlink_to(archives, target_is_directory=True)
    cited_url = HOST + '/public.bin'
    unrelated = HOST + '/unrelated.bin'
    bind_http(monkeypatch, {
        cited_url: (200, b'Approved input', {'Content-Type': 'application/octet-stream'}),
        unrelated: (200, b'Unrelated input', {'Content-Type': 'application/octet-stream'}),
    })
    cited = builder.call('download_file', {'url': cited_url, 'filename': 'public.bin'}, timeout=15)
    uncited = builder.call('download_file', {'url': unrelated, 'filename': 'unrelated.bin'}, timeout=15)
    assert cited['path'] == f"/sources/{cited['source_id']}/public.bin"
    assert (archives / cited['source_id'] / 'public.bin').read_bytes() == b'Approved input'
    verifier = runtime(run_root, 'verification', 'verify', source_ids=(cited['source_id'],))
    private.write_text('only on the host')
    probe = (
        'import errno, os, sys\nfrom pathlib import Path\n'
        'assert "HG_CUSTOMIZATION_API_KEY" not in os.environ\n'
        f'assert not Path({str(private)!r}).exists()\n'
        'assert sys.prefix != sys.base_prefix\n'
        'environment = Path(sys.prefix)\n'
        'try:\n'
        '    (environment / "sandbox-note.txt").write_text("sandbox fixture")\n'
        'except OSError as error:\n'
        '    assert error.errno == errno.EROFS\n'
        'else:\n'
        '    raise AssertionError("shared environment is writable")\n'
        'print(environment.stat().st_ino)\n'
    )
    first = shell(builder, probe + 'Path("notes.txt").write_text("first batch")\n')
    assert shell(builder, 'from pathlib import Path\nprint(Path("notes.txt").read_text())') == 'first batch'
    size = 128 * 1024 * 1024 + 1
    assert shell(builder, (
        'from pathlib import Path\n'
        'output = Path("analysis.bin")\n'
        'with output.open("wb") as stream:\n'
        f'    stream.truncate({size})\n'
        'print(output.stat().st_size)\n'
        'output.unlink()\n'
    )) == str(size)
    for isolated in (other_batch, verifier):
        assert shell(isolated, probe + 'assert not Path("notes.txt").exists()\n') == first
    assert shell(verifier, (
        'import errno\nfrom pathlib import Path\n'
        f'cited = Path({cited["path"]!r})\n'
        'assert cited.read_bytes() == b"Approved input"\n'
        f'assert not Path({uncited["path"]!r}).exists()\n'
        'try:\n'
        '    cited.write_bytes(b"replace")\n'
        'except OSError as error:\n'
        '    assert error.errno == errno.EROFS\n'
        'else:\n'
        '    raise AssertionError("a shared original could be overwritten")\n')) == ''

    # Give the actual sandboxed installer a synthetic wheelhouse in place of PyPI.
    wheelhouse = wheel(tmp_path / 'wheels').parent
    sandbox = tool_runtime.ToolRuntime._sandbox

    def offline_sandbox(tools, argv, runtime_path, base, deadline, *, network=False, **options):
        if network:
            index = argv.index('--default-index')
            argv = [*argv[:index], '--offline', '--no-index', '--find-links', '/project', *argv[index + 2:]]
            options['project'] = wheelhouse
        return sandbox(tools, argv, runtime_path, base, deadline, network=False, **options)

    monkeypatch.setattr(tool_runtime.ToolRuntime, '_sandbox', offline_sandbox)
    packages = {'packages': ['hg-store-fixture==1.0']}
    assert builder.call('install_packages', packages, timeout=15)['installed'] is True
    imported = 'import hg_store_fixture\nprint(hg_store_fixture.VALUE)\n'
    assert shell(verifier, imported) == '1.0'
    current = run_root / 'tool-environment' / 'current.json'
    published = read_json(current)

    with pytest.raises(tool_runtime.ToolError, match='package installation failed'):
        builder.call('install_packages', {'packages': ['hg-store-fixture==2.0']}, timeout=15)
    assert read_json(current) == published
    assert shell(verifier, imported) == '1.0'

    another_run = runtime(tmp_path / 'another-run', 'first-batch', 'build')
    clean = probe + ('assert not Path("notes.txt").exists()\n'
                     'from importlib.util import find_spec\n'
                     'assert find_spec("hg_store_fixture") is None\n')
    assert shell(another_run, clean) != shell(verifier, probe)


def test_tool_install_keeps_complete_package_inventory(tmp_path, monkeypatch):
    root = tmp_path / 'run'
    job = root / 'jobs' / 'build'
    job.mkdir(parents=True)
    tools = tool_runtime.ToolRuntime(root, job, 'build', allow_install=True)
    previous = tmp_path / 'previous'
    (previous / 'bin').mkdir(parents=True)
    monkeypatch.setattr(tools, '_current', lambda deadline: (previous, Path(sys.base_prefix)))

    count = 4096
    expected_pins = ''.join(f'fixture-{index}==1.0\n' for index in range(count))
    assert len(expected_pins.encode()) > tool_runtime.MAX_OUTPUT_BYTES
    inventory = None

    def sandbox(argv, runtime, base, deadline, *, stdout_file=None, **options):
        nonlocal inventory
        if argv[:3] == ['/uv', 'pip', 'freeze']:
            return tool_runtime._capture(
                [sys.executable, '-c', f'for index in range({count}): print(f"fixture-{{index}}==1.0")'],
                deadline, stdout_file=stdout_file)
        assert argv[:3] == ['/uv', 'pip', 'install']
        assert argv[-1] == 'new-fixture==1.0'
        requirements = Path(argv[argv.index('--requirements') + 1])
        assert requirements.parent == Path('/venv')
        inventory = runtime / requirements.name
        assert inventory.read_text() == expected_pins
        return {'exit_code': 0}

    monkeypatch.setattr(tools, '_sandbox', sandbox)
    assert tools.call('install_packages', {'packages': ['new-fixture==1.0']}, timeout=15)['installed']
    assert inventory is not None and not inventory.exists()
