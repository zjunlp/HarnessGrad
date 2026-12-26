"""Authored launch ports, persistence and detach lifecycle; no actual driver/model."""
import json
from dataclasses import replace
from email.parser import Parser
from pathlib import Path
import shutil
import tempfile
from types import SimpleNamespace

import pytest

from base_harness.opencode import opencode_runtime
from console import server
from console.common import settings
from console.experiments import baselines, catalogue, custom_methods, launch
from tools import install_harness
from tools.harness_setup import installation_store


def form(**overrides):
    return {'dataset': 'demo', 'harness': 'loop', 'task_model': 'mock', 'rounds': 2,
            'jobs': 1, 'trials': 1, 'sampling': 'all', 'improver': 'authored-cli',
            'improver_model': '', **overrides}


@pytest.fixture
def ready(tmp_path):
    platform = tmp_path / 'platform'; platform.mkdir()
    driver = platform / 'driver.py'; driver.write_text('# never execute')
    runs = tmp_path / 'runs'; runs.mkdir()
    budget = tmp_path / 'budget'; budget.mkdir()
    state = tmp_path / 'state'; state.mkdir()
    paths = launch.LaunchPaths(driver, platform, platform / 'methods', runs, state,
                              state / '.launch', state / '.launch-log.jsonl', budget, True, Path(server.__file__).resolve().parents[1])
    catalog = catalogue.LaunchCatalogue(lambda: [{'name': 'demo'}], lambda: ['loop'],
        lambda: [{'name': 'authored-cli', 'kind': 'cli', 'model': ''},
                 {'name': 'endpoint', 'kind': 'openai', 'model': 'suggested'}],
        lambda: ['mock'], lambda: [])
    store = settings.SettingsStore(tmp_path / 'settings.json', tmp_path / 'legacy.json', {})
    environment = lambda data: launch.build_environment(data, load_settings=store.read)
    validate = lambda data, **kwargs: launch.validate_launch_request(data, paths=paths,
        catalogue=catalog, python_supported=lambda: True,
        sandbox_supported=lambda: SimpleNamespace(ok=True, detail='fixture sandbox'),
        budget_capacity=lambda: 3,
        launch_env=environment, **kwargs)
    plan = launch.InvocationPort(validate,
        lambda data, run_id: launch.build_argv(data, run_id, paths=paths, budget_capacity=lambda: 3),
        environment)
    return SimpleNamespace(paths=paths, catalogue=catalog, store=store, plan=plan)


@pytest.mark.parametrize('name', ['  demo · 首次评测  ', '', '   '])
def test_experiment_name_is_display_only_and_survives_reload(ready, monkeypatch, name):
    run_id = 'console-fixture-123abc'
    expected = name.strip() or 'demo · loop · 123abc'
    calls = []
    code, result = launch.start(form(experiment_name=name), paths=ready.paths, catalogue=ready.catalogue,
        plan=ready.plan, make_run_id=lambda _: run_id, spawn=lambda argv, **kw: calls.append((argv, kw['env'])),
        base_environment={})
    assert code == 202 and result['run_id'] == run_id and result['experiment_name'] == expected
    assert expected not in str(calls)
    monkeypatch.setattr(server, 'RUNS', ready.paths.runs)
    monkeypatch.setattr(server, 'LAUNCH_DIR', ready.paths.launch_dir)
    monkeypatch.setattr(server, 'live_drivers', lambda: {})
    for created in (False, True):
        if created:
            (ready.paths.runs / run_id).mkdir()
        assert server.all_rows(force=True)[0]['experiment_name'] == expected
        assert server.api_run(run_id)['row']['experiment_name'] == expected


@pytest.mark.parametrize('name', [False, None, 'x' * 81, 'line\nbreak', 'bad\x00name'])
def test_invalid_experiment_name_is_rejected_before_spawn(ready, name):
    code, error = ready.plan.validate(form(experiment_name=name))
    assert code == 400 and error['error'] == 'bad-experiment-name'


def test_baseline_receipt_gates_manual_improvement(ready):
    paths = ready.paths
    harness = paths.platform / 'base_harness/loop'
    harness.mkdir(parents=True)
    source = harness / 'agent.py'
    source.write_text('pass\n')
    method = paths.methods_root / 'noop'
    method.mkdir(parents=True)
    (method / 'run.py').write_text('pass\n')
    cat = replace(ready.catalogue, method_catalogue=lambda: [{'name': 'noop', 'self_contained': True}])
    validate = lambda form, **kw: launch.validate_launch_request(
        form, paths=paths, catalogue=cat, python_supported=lambda: True, budget_capacity=lambda: 3,
        sandbox_supported=lambda: SimpleNamespace(ok=True), launch_env=ready.plan.environment, **kw)
    plan = replace(ready.plan, validate=validate)
    spawned = []

    def start(request, name):
        return launch.start(request, paths=paths, catalogue=cat, plan=plan, make_run_id=lambda _: name,
                            spawn=lambda argv, **_: spawned.append(argv), base_environment={})

    baseline = 'console-first'
    fields = form(rounds=0, method='none', record_baseline=True, task_backend='openai', task_model='fixture',
                  task_base_url='https://example.invalid/private-route', task_api_key='synthetic-key')
    assert start(dict(fields, experiment_name='评测 A'), baseline)[0] == 202
    assert len(spawned) == 1 and '--h0-from' not in spawned[0]
    assert baselines.result(paths, baseline)['status'] == 'running'
    receipt = (paths.launch_dir / (baseline + '.baseline.json')).read_text()
    assert 'synthetic-key' not in receipt and 'private-route' not in receipt and 'experiment_name' not in receipt

    continuation = dict(fields, rounds=1, method='noop', record_baseline=False, baseline_run=baseline)
    assert start(continuation, 'console-downstream')[0] == 409
    assert start(dict(continuation, method=''), 'console-empty')[0] == 400
    assert start(dict(fields, rounds=1), 'console-wrong-stage')[0] == 400
    assert start(dict(continuation, baseline_run='console-other'), 'console-wrong-id')[0] == 409
    run = paths.runs / baseline
    run.mkdir()
    curve = run / 'curve.jsonl'
    point = dict(round=0, score=0, measured_by_platform=True, sampling={'task_ids': ['a', 'b']},
                 per_task={'a': 0, 'b': 0}, n_scored=2, n_invalid=0, n_timeout=0)
    stamp = paths.launch_dir / (baseline + '.exit.json')
    def finish(code):
        stamp.write_text(json.dumps(dict(schema=1, run_id=baseline, exit_code=code)))
    finish(0)
    for partial in [dict(per_task={'a': 0}, n_scored=1), dict(n_invalid=1), dict(n_timeout=1),
                    dict(measured_by_platform=False), dict(score=None), dict(sampling={'task_ids': ['a', 'a']})]:
        curve.write_text(json.dumps({**point, **partial}))
        result = baselines.result(paths, baseline)
        assert result['status'] == 'incomplete' and start(continuation, 'console-incomplete')[0] == 409
        assert result['score'] is None
        if partial.get('n_scored') == 1:
            assert result['tasks'] == {'a': 0, 'b': None}
    curve.write_text(json.dumps(point))
    finish(1)
    assert baselines.result(paths, baseline)['status'] == 'failed' and start(continuation, 'console-failed')[0] == 409
    finish(0)
    assert baselines.result(paths, baseline)['score'] == 0
    assert baselines.result(paths, baseline)['status'] == 'ready'
    for patch in [dict(task_model='other'), dict(task_base_url='https://example.invalid/other'), dict(trials=2)]:
        changed = dict(continuation, **patch)
        assert launch.preview(dict(changed, task_key_present=True), plan=plan, catalogue=cat,
                              paths=paths)['preflight']['error'] == 'baseline-unavailable'
        assert start(changed, 'console-stale')[0] == 409
    assert len(spawned) == 1
    assert start(dict(continuation, experiment_name='改进 B'), 'console-downstream')[0] == 202
    assert spawned[-1][spawned[-1].index('--h0-from') + 1] == baseline
    source.write_text('# new version\n')
    assert start(continuation, 'console-changed')[0] == 409 and len(spawned) == 2


def test_external_installation_selection_and_preview_binding(ready, tmp_path, monkeypatch):
    root = tmp_path / "store"
    monkeypatch.setattr(installation_store.external_runtime, "identities", lambda *_: {})

    def install(version, instance, *, verified=True, legacy=False):
        release = root / "opencode" / version
        harness = release / installation_store.platform.machine() / instance / "harness"
        harness.mkdir(parents=True)
        (harness / "agent.py").write_text("# authored\n")
        (harness / "harness.json").write_text(json.dumps({
            "name": "opencode", "version": "1", "entrypoint": "agent.py",
            "_opencode_runtime": {"schema": 4, "version": version, "verified": verified},
        }))
        if legacy:
            (harness.parents[1] / "installation.json").write_text(json.dumps({
                "instance": instance,
                "manifest_sha256": installation_store.digest(harness / "harness.json"),
            }))
        else:
            installation_store.publish(root, "opencode", version, "fixed", harness)
        return harness

    older = install("2.4.0", "install-older", legacy=True)
    latest = install("2.4.2", "install-latest")
    experimental = install("2.99.0", "install-experimental", verified=False)
    options = installation_store.catalogue(root, ["opencode"], install_harness.verified_versions,
                                           install_harness._version_key)["opencode"]
    assert options == {"default_mode": "fixed", "modes": {"editable": [], "fixed": [
        {"version": "2.99.0", "verified": False}, {"version": "2.4.2", "verified": True},
        {"version": "2.4.0", "verified": True}]}}

    def resolve(data):
        return installation_store.select(root, data["harness"], data.get("harness_mode"),
            data.get("harness_version"), verified_versions=install_harness.verified_versions,
            version_key=install_harness._version_key, env={}, custom_root=True)

    plan = replace(ready.plan, validate=lambda *_args, **_kw: (200, {}),
                   installation=resolve,
                   argv=lambda data, run_id, **kw: launch.build_argv(
                       data, run_id, paths=ready.paths, budget_capacity=lambda: 3, **kw))
    request = form(harness="opencode", rounds=0)
    missing = launch.preview({**request, "harness_mode": "editable"}, plan=plan, catalogue=ready.catalogue)
    assert not missing["preflight"]["ok"] and missing["argv"] == []
    assert f"harnessgrad harness install opencode --mode editable --install-root {root}" in missing["preflight"]["detail"]
    preview = launch.preview(request, plan=plan, catalogue=ready.catalogue)
    assert preview["preflight"]["ok"] and preview["installation"]["version"] == "2.4.2"
    assert preview["installation"]["mode"] == "fixed"
    assert resolve({**request, "harness_mode": "fixed"})["sha256"] == preview["installation"]["sha256"]
    assert preview["argv"][2:4] == ["--harness-path", str(latest)]
    binding = baselines.binding(request, {"HG_AGENT_BACKEND": "mock", "HG_AGENT_MODEL": "mock"},
                                ready.paths, preview["argv"], preview["installation"])
    assert binding["config"]["harness_mode"] == "fixed"
    explicit = launch.preview({**request, "harness_version": "2.99.0"}, plan=plan, catalogue=ready.catalogue)
    assert explicit["argv"][2:4] == ["--harness-path", str(experimental)]
    assert explicit["installation"]["verified"] is False

    spawned = []
    def start(data):
        return launch.start(data, paths=ready.paths, catalogue=ready.catalogue, plan=plan,
                            make_run_id=lambda _: "external-run", spawn=lambda *args, **_: spawned.append(args),
                            base_environment={})

    assert start(request)[0] == 400 and not spawned
    (latest / "agent.py").write_text("# changed after preview\n")
    request["installation_sha256"] = preview["installation"]["sha256"]
    assert start(request)[0] == 400 and not spawned
    broken = launch.preview({**request, "harness_version": "2.4.2"}, plan=plan, catalogue=ready.catalogue)
    assert "differs from its receipt" in broken["preflight"]["detail"]
    fallback = launch.preview(request, plan=plan, catalogue=ready.catalogue)
    assert fallback["argv"][2:4] == ["--harness-path", str(older)]
    code, body = start({**request, "installation_sha256": fallback["installation"]["sha256"]})
    assert code == 202 and body["argv"][2:4] == ["--harness-path", str(older)] and len(spawned) == 1


def test_legacy_blank_mode_requires_the_identical_installation(ready, monkeypatch):
    ready.paths.launch_dir.mkdir()
    record = {"source": "1" * 64, "installation": "2" * 64, "config": {"harness_mode": ""}}
    baselines.save(ready.paths, "console-legacy", record)
    monkeypatch.setattr(baselines, "_result", lambda *_: {"status": "ready"})
    current = {**record, "config": {"harness_mode": "editable"}}
    baselines.require_compatible(ready.paths, "console-legacy", current)
    with pytest.raises(baselines.BaselineRefused, match="changed"):
        baselines.require_compatible(ready.paths, "console-legacy", {
            **current, "installation": "3" * 64, "config": {"harness_mode": "fixed"},
        })


@pytest.mark.parametrize("version", [None, "1.10.0"])
def test_missing_fixed_mode_does_not_fall_back_to_an_editable_install(tmp_path, version):
    harness = tmp_path / "pi/1.10.0/seed"
    harness.mkdir(parents=True)
    (harness / "harness.json").write_text(json.dumps({
        "name": "pi", "runtime": {"kind": "npm"}, "_pi_runtime": {"version": "1.10.0"},
    }))
    installation_store.publish(tmp_path, "pi", "1.10.0", "editable", harness)
    options = installation_store.catalogue(tmp_path, ["pi"], install_harness.verified_versions,
                                           install_harness._version_key)["pi"]
    assert options == {"default_mode": "fixed", "modes": {
        "fixed": [], "editable": [{"version": "1.10.0", "verified": True}],
    }}
    with pytest.raises(ValueError, match="harnessgrad harness install pi --mode fixed"):
        installation_store.select(tmp_path, "pi", None, version, env={},
            verified_versions=install_harness.verified_versions, version_key=install_harness._version_key)


@pytest.fixture
def old_opencode_npm():
    with tempfile.TemporaryDirectory(prefix="hg-console-opencode-", dir="/var/tmp") as directory:
        root = Path(directory)
        release = root / "opencode/2.4.2"
        instance = release / "install-npm"
        package = instance / "package"
        binary = package / "node_modules" / opencode_runtime.NPM_PACKAGE / "bin/opencode"
        binary.parent.mkdir(parents=True)
        shutil.copyfile("/bin/true", binary)
        binary.chmod(0o755)
        (binary.parent.parent / "package.json").write_text(json.dumps({
            "name": opencode_runtime.NPM_PACKAGE, "version": "2.4.2",
        }))
        lock = package / "package-lock.json"
        lock.write_text("{}\n")
        harness = instance / "harness"
        harness.mkdir()
        (harness / "agent.py").write_text("# authored\n")
        runtime = opencode_runtime.installation(binary)
        manifest = harness / "harness.json"
        manifest.write_text(json.dumps({
            "name": "opencode", "version": "1", "entrypoint": "agent.py",
            "runtime_paths": runtime["runtime_paths"], opencode_runtime.RECORD: runtime,
        }))
        (release / "installation.json").write_text(json.dumps({
            "schema": 1, "version": "2.4.2", "instance": instance.name,
            "manifest_sha256": installation_store.digest(manifest),
            "lock_sha256": installation_store.digest(lock),
        }))
        yield root, harness


def test_console_selects_legacy_opencode_npm_only_as_fixed(old_opencode_npm):
    root, harness = old_opencode_npm
    release = harness.parents[1]
    old_v1 = release.with_name("1.19.5")
    shutil.copytree(release, old_v1)
    old_manifest = old_v1 / harness.relative_to(release) / "harness.json"
    fields = json.loads(old_manifest.read_text())
    fields[opencode_runtime.RECORD].update(version="1.19.5", profile="1")
    old_manifest.write_text(json.dumps(fields))
    old_receipt = old_v1 / "installation.json"
    receipt = json.loads(old_receipt.read_text())
    receipt.update(version="1.19.5", manifest_sha256=installation_store.digest(old_manifest))
    old_receipt.write_text(json.dumps(receipt))
    options = installation_store.catalogue(root, ["opencode"], install_harness.verified_versions,
                                           install_harness._version_key)["opencode"]
    assert options == {"default_mode": "fixed", "modes": {
        "editable": [], "fixed": [{"version": "2.4.2", "verified": True}],
    }}

    def select(mode, version):
        return installation_store.select(root, "opencode", mode, version, env={},
            verified_versions=install_harness.verified_versions, version_key=install_harness._version_key)

    for mode in (None, "fixed"):
        for version in (None, "2.4.2"):
            selected = select(mode, version)
            assert selected["argv"][:2] == ["--harness-path", str(harness)]
            assert selected["verified"]
    with pytest.raises(ValueError, match="No usable installation of opencode editable"):
        select("editable", None)
    with pytest.raises(ValueError, match="requires an exact v2 release"):
        select("fixed", "1.19.5")

    lock = harness.parent / "package/package-lock.json"
    lock.write_text("changed lock\n")
    with pytest.raises(ValueError, match="package lock differs from its receipt"):
        select("fixed", "2.4.2")
    lock.write_text("{}\n")
    manifest = harness / "harness.json"
    manifest.write_text(manifest.read_text() + "\n")
    with pytest.raises(ValueError, match="manifest differs from its receipt"):
        select("fixed", "2.4.2")
    (release / "installation.json").write_text("broken receipt")
    with pytest.raises(ValueError, match="Expecting value"):
        select("fixed", "2.4.2")


def test_console_prefers_recorded_and_native_opencode_over_old_npm(old_opencode_npm):
    root, old = old_opencode_npm
    native = old.parents[1] / installation_store.platform.machine()
    current = native / "install-current/harness"
    registered = native / "install-registered/harness"
    for harness in (current, registered):
        shutil.copytree(old, harness)
        manifest = harness / "harness.json"
        fields = json.loads(manifest.read_text())
        fields[opencode_runtime.RECORD] = {"schema": opencode_runtime.RELEASE_SCHEMA, "version": "2.4.2"}
        manifest.write_text(json.dumps(fields))
    receipt = native / "installation.json"
    receipt.write_text(json.dumps({
        "instance": current.parent.name,
        "manifest_sha256": installation_store.digest(current / "harness.json"),
    }))

    def read():
        return installation_store.read(root, "opencode", "fixed", "2.4.2", approved=True)

    assert read().path == current
    receipt.write_text("broken receipt")
    with pytest.raises(ValueError, match="Expecting value"):
        read()
    installation_store.publish(root, "opencode", "2.4.2", "fixed", registered)
    assert read().path == registered


@pytest.fixture
def opencode_console(ready, old_opencode_npm, monkeypatch):
    root, _ = old_opencode_npm
    monkeypatch.setattr(server, "_launch_paths", lambda: ready.paths)
    monkeypatch.setattr(server, "_launch_catalogue", lambda: replace(ready.catalogue, base_harnesses=lambda: ["opencode"]))
    monkeypatch.setattr(server, "_harness_install_root", lambda: (root, True))
    monkeypatch.setattr(server, "DRIVER", ready.paths.driver)
    monkeypatch.setattr(server, "load_settings", ready.store.read)
    monkeypatch.setattr(server, "python_supported", lambda: True)
    monkeypatch.setattr(server, "sandbox_supported", lambda: SimpleNamespace(ok=True))
    monkeypatch.setattr(server, "budget_capacity", lambda: 3)
    monkeypatch.setattr(server, "new_run_id", lambda _: "opencode-launch")
    monkeypatch.delenv("HG_AGENT_OPENCODE_WIRE", raising=False)
    monkeypatch.delenv("HG_REVIEWED_ENVIRONMENT_ONLY", raising=False)
    return ready.paths


@pytest.mark.parametrize("mode", ["fixed", "editable"])
def test_console_rejects_opencode_mock_before_installation_lookup(opencode_console, monkeypatch, mode):
    def unexpected(*args, **kwargs):
        pytest.fail("Unsupported solver configuration reached installation lookup or spawn")

    monkeypatch.setattr(server, "_installed_harness", unexpected)
    monkeypatch.setattr(server.subprocess, "Popen", unexpected)
    request = form(harness="opencode", harness_mode=mode, task_backend="mock", rounds=0)
    preview = server.launch_preview(request)
    assert preview["preflight"]["error"] == "unsupported-task-backend"
    assert preview["argv"] == []
    status, response = server.api_launch(request)
    assert status == 400 and response["error"] == "unsupported-task-backend"
    assert not opencode_console.launch_dir.exists()


def test_console_uses_one_opencode_wire_for_preflight_and_spawn(opencode_console, monkeypatch):
    key = "HG_AGENT_OPENCODE_WIRE"
    dotenv = opencode_console.driver.with_name(".env")
    request = form(harness="opencode", harness_mode="fixed", harness_version="2.4.2", rounds=0,
                   task_backend="openai", task_model="synthetic", task_base_url="http://127.0.0.1:1/v1",
                   task_api_key="fixture-key", task_key_present=True)
    chat = server.launch_preview(request)
    assert chat["preflight"]["ok"] and chat["scope"]["solver"]["wire"] == "chat"

    spawned = []
    monkeypatch.setattr(server.subprocess, "Popen", lambda argv, **kwargs: spawned.append(kwargs["env"]))
    dotenv.write_text(f"{key}=responses\n")
    code, rejection = server.api_launch({**request, "installation_sha256": chat["installation"]["sha256"]})
    assert code == 400 and "Preview it again" in rejection["detail"]
    assert not spawned

    responses = server.launch_preview(request)
    assert responses["preflight"]["ok"] and responses["scope"]["solver"]["wire"] == "responses"
    assert responses["env"][key] == "responses"
    assert "fixture-key" not in json.dumps(responses)
    select = server._installed_harness

    def select_and_change_dotenv(data, *, environment, preview):
        assert not preview
        assert environment[key] == "responses"
        result = select(data, environment=environment)
        dotenv.write_text(f"{key}=chat\n")
        return result

    monkeypatch.setattr(server, "_installed_harness", select_and_change_dotenv)
    code, _ = server.api_launch({**request, "installation_sha256": responses["installation"]["sha256"]})
    assert code == 202 and len(spawned) == 1 and spawned[0][key] == "responses"


def test_console_reuses_confirmed_preview_but_rechecks_installation_on_start(opencode_console, monkeypatch):
    key = "HG_AGENT_OPENCODE_WIRE"
    scans = []
    select = installation_store.select

    def check(*args, **kwargs):
        scans.append((args[2:4], kwargs["env"][key]))
        return select(*args, **kwargs)

    monkeypatch.setattr(installation_store, "select", check)
    monkeypatch.setattr(server.subprocess, "Popen", lambda *a, **kw: pytest.fail("unconfirmed launch"))
    form_data = form(harness="opencode", task_backend="openai", rounds=0,
                     task_model="synthetic", task_base_url="http://127.0.0.1:1/v1",
                     task_api_key="fixture-key", task_key_present=True)
    first = server.launch_preview(form_data)
    assert first["preflight"]["ok"]
    request = {**form_data, "installation_sha256": first["installation"]["sha256"]}
    edited = server.launch_preview({**request, "harness_mode": "fixed", "jobs": 2, "trials": 3})
    assert edited["preflight"]["ok"] and edited["installation"] == first["installation"]
    for flag, number in (("--jobs", "2"), ("--trials", "3")):
        assert edited["argv"][edited["argv"].index(flag) + 1] == number
    assert scans == [(('fixed', ''), 'chat')]

    explicit = server.launch_preview({**request, "harness_version": "2.4.2"})
    assert explicit["installation"] == first["installation"]
    assert scans[-1] == (('fixed', '2.4.2'), 'chat') and len(scans) == 2
    opencode_console.driver.with_name(".env").write_text(f"{key}=responses\n")
    rewired = server.launch_preview(request)
    assert rewired["preflight"]["ok"] and rewired["installation"] != first["installation"]
    assert scans[-1] == (('fixed', ''), 'responses') and len(scans) == 3
    code, error = server.api_launch(request)
    assert code == 400 and error["error"] == "installation-unavailable"
    assert scans[-1] == (('fixed', ''), 'responses') and len(scans) == 4

    repo = Path(rewired["argv"][rewired["argv"].index("--harness-path") + 1])
    (repo / "agent.py").write_text("# changed after preview\n")
    latest_request = {**request, "installation_sha256": rewired["installation"]["sha256"]}
    code, error = server.api_launch(latest_request)
    assert code == 400 and error["error"] == "installation-unavailable"
    assert "Preview it again" in error["detail"]
    assert len(scans) == 5
    refreshed = server.launch_preview(form_data)
    assert refreshed["preflight"]["ok"] and refreshed["installation"] != rewired["installation"]
    assert len(scans) == 6


def test_console_opencode_wire_precedence_and_invalid_value_redaction(opencode_console, monkeypatch):
    key = "HG_AGENT_OPENCODE_WIRE"
    dotenv = opencode_console.driver.with_name(".env")
    request = form(harness="opencode", harness_mode="fixed", task_backend="openai", task_model="synthetic",
                   task_base_url="http://127.0.0.1:1/v1", task_key_present=True, rounds=0)
    dotenv.write_text(f"{key}=responses\n")
    monkeypatch.setenv(key, "chat")
    assert server.launch_env(request)[key] == "chat"
    monkeypatch.delenv(key)
    monkeypatch.setenv("HG_REVIEWED_ENVIRONMENT_ONLY", "1")
    assert server.launch_env(request)[key] == "chat"
    monkeypatch.delenv("HG_REVIEWED_ENVIRONMENT_ONLY")
    dotenv.write_text(f"{key}=synthetic-sensitive-value\n")
    preview = server.launch_preview(request)
    assert preview["preflight"]["error"] == "bad-task-wire"
    assert "synthetic-sensitive-value" not in json.dumps(preview)


@pytest.mark.parametrize("name", installation_store.MODES)
def test_unprepared_external_templates_are_refused_before_scoring(name):
    root = Path(__file__).resolve().parents[2] / "base_harness"
    with pytest.raises(installation_store.external_runtime.RuntimeUnavailable, match="--harness-path"):
        installation_store.external_runtime.require_prepared(root / name, {})


def test_settings_owner_preserves_alias_binding_format_and_permissions(tmp_path):
    path = tmp_path / 'settings.json'
    legacy = tmp_path / 'legacy.json'
    legacy.write_text(json.dumps({'base_url': 'http://legacy.invalid/v1', 'api_key': 'legacy-key'}))
    store = settings.SettingsStore(path, legacy, {'HG_CONSOLE_TASK_BASE_URL': 'http://solver.invalid/v1',
                                                 'HG_CONSOLE_TASK_API_KEY': 'task-key'})
    merged = store.write({'chat': {'model': 'editor'}, 'task': {'model': 'solver'}})
    assert merged['meta']['api_key'] == 'legacy-key' and merged['meta']['model'] == 'editor'
    assert merged['task'] == {'base_url': 'http://solver.invalid/v1', 'api_key': 'task-key', 'model': 'solver'}
    # The effective task endpoint includes process defaults. Only the explicit edit belongs on disk.
    saved = {**merged, 'task': {'base_url': '', 'api_key': '', 'model': 'solver'}}
    assert path.read_text() == json.dumps(saved, indent=1) + '\n'
    assert path.stat().st_mode & 0o777 == 0o600
    assert set(json.loads(path.read_text())) == {'task', 'meta', 'assistant'}
    with pytest.raises(ValueError, match='explicit API key'):
        store.write({'task': {'base_url': 'http://other.invalid/v1'}})
    public = settings.redacted(store.read())
    assert 'task-key' not in json.dumps(public) and public['task']['api_key_set']


def test_invalid_field_precedes_capability_storage_and_catalogue(ready, monkeypatch):
    def forbidden(*args, **kwargs):
        pytest.fail('invalid field reached later launch stages')
    code, body = launch.validate_launch_request(form(dataset=1), paths=ready.paths,
        catalogue=SimpleNamespace(adapters=forbidden), python_supported=forbidden,
        sandbox_supported=forbidden, budget_capacity=forbidden, launch_env=forbidden)
    assert code == 400 and body['error'] == 'bad-value'
    ready.paths.driver.unlink()
    code, body = launch.validate_launch_request(form(), paths=ready.paths,
        catalogue=ready.catalogue, python_supported=lambda: False,
        sandbox_supported=forbidden, budget_capacity=forbidden, launch_env=forbidden)
    assert code == 400 and body['error'] == 'unsupported-python'


def test_invalid_sampling_is_refused_before_launch(ready):
    code, body = ready.plan.validate(form(sampling='default'))
    assert code == 400 and body['error'] == 'bad-sampling'
    assert '--fail-on-incomplete' in launch.build_argv(form(), 'fixture', paths=ready.paths,
                                                        budget_capacity=lambda: 3)


def test_method_selection_cannot_escape_the_catalogue(ready):
    target = ready.paths.platform / 'outside'; target.mkdir()
    (target / 'run.py').write_text('print(1)')
    code, body = ready.plan.validate(form(method='../outside'))
    assert code == 400 and body['error'] == 'unknown-method'


def test_failed_sandbox_probe_blocks_launch_before_storage_or_catalogue(ready):
    def forbidden(*args, **kwargs):
        pytest.fail('sandbox failure reached a later launch stage')
    code, body = launch.validate_launch_request(form(), paths=ready.paths,
        catalogue=SimpleNamespace(adapters=forbidden), python_supported=lambda: True,
        sandbox_supported=lambda: SimpleNamespace(ok=False, detail='fixture namespace failed'),
        budget_capacity=forbidden, launch_env=forbidden)
    assert code == 400
    assert body['error'] == 'sandbox-unavailable'
    assert 'fixture namespace failed' in body['detail'] and 'bubblewrap' in body['detail']


def test_non_linux_launch_has_actionable_guidance(ready, monkeypatch):
    monkeypatch.setattr(launch.platform, 'system', lambda: 'Darwin')
    code, body = ready.plan.validate(form())
    assert code == 400 and body['error'] == 'unsupported-platform'
    assert 'Linux' in body['detail'] and 'bubblewrap' in body['detail']


def test_single_measurement_does_not_claim_or_configure_an_editor(ready):
    request = form(method='none', rounds=10, improver='endpoint', improver_model='unused')
    argv = launch.build_argv(request, 'measurement', paths=ready.paths, budget_capacity=lambda: 3)
    assert argv[argv.index('--rounds') + 1] == '0'
    assert argv[argv.index('--improver') + 1] == 'none'
    assert '--improver-model' not in argv
    assert launch.new_run_id(request).split('-')[-2] == 'measurement'
    scope = launch.scope_preview(request, ready.plan.environment(request), catalogue=ready.catalogue)
    assert scope['rounds'] == 0
    assert scope['editor'] == {'method': 'none', 'improver': 'none', 'model': None,
                               'kind': None, 'active': False}


@pytest.mark.parametrize('mode', [{'method': 'none', 'rounds': 10}, {'rounds': 0}])
def test_single_measurement_ignores_stale_editor_configuration(ready, mode):
    request = form(improver='endpoint', improver_model='unused',
                   meta_base_url='http://editor.invalid/v1', meta_api_key='unused-key', **mode)
    calls = []
    code, result = launch.start(request, paths=ready.paths, catalogue=ready.catalogue,
        plan=ready.plan, make_run_id=lambda data: 'measurement',
        spawn=lambda argv, **kwargs: calls.append((argv, kwargs)), base_environment={})
    assert code == 202 and len(calls) == 1
    assert calls[0][0][calls[0][0].index('--improver') + 1] == 'none'
    assert not any(key.startswith('HG_METHOD_') for key in calls[0][1]['env'])
    assert 'HG_IMPROVER_CONFIG' not in calls[0][1]['env']
    assert list(ready.paths.launch_dir.glob('*.improvers.json')) == []


def test_candidate_preview_binds_both_identities_and_refuses_changes(ready, tmp_path):
    root = tmp_path / 'candidates'; candidate = root / 'mine'; candidate.mkdir(parents=True)
    (candidate / 'harness.json').write_text(json.dumps({'name': 'mine', 'version': '1', 'entrypoint': 'agent.py'}))
    (candidate / 'agent.py').write_text('print("hello")\n')
    paths = replace(ready.paths, candidates_root=root)
    request = form(harness='candidate:mine', method='none', rounds=0)
    argv = launch.build_argv(request, 'candidate-run', paths=paths, budget_capacity=lambda: 3)
    assert argv[argv.index('--harness-path') + 1] == str(candidate)
    assert '--harness' not in argv
    for flag, key in (('--expected-harness-sha256', 'candidate_sha256'),
                      ('--expected-harness-filesystem-sha256', 'candidate_filesystem_sha256')):
        request[key] = argv[argv.index(flag) + 1]
    assert launch._candidate_spec(request, paths)[1] == request['candidate_sha256']
    (candidate / 'agent.py').write_text('print("changed")\n')
    with pytest.raises(ValueError, match='changed since preview'):
        launch._candidate_spec(request, paths)
    assert launch._catalogue_selection(request, ready.catalogue, paths)[1]['error'] == 'candidate-unavailable'


def test_candidate_start_requires_reviewed_identity(ready):
    code, body = launch.start(form(harness='candidate:mine'), paths=ready.paths,
        catalogue=ready.catalogue, plan=ready.plan, make_run_id=lambda _: 'x',
        spawn=lambda *args, **kwargs: pytest.fail('must not spawn'), base_environment={})
    assert code == 400 and body['error'] == 'candidate-preview-required'


def test_launch_does_not_append_to_an_existing_launch_log(ready):
    ready.paths.launch_dir.mkdir()
    old = ready.paths.launch_dir / 'collision.log'; old.write_text('old evidence')
    code, body = launch.start(form(), paths=ready.paths, catalogue=ready.catalogue,
        plan=ready.plan, make_run_id=lambda _: 'collision',
        spawn=lambda *args, **kwargs: pytest.fail('must not spawn'), base_environment={})
    assert code == 409 and body['error'] == 'launch-id-exists'
    assert old.read_text() == 'old evidence'


def test_custom_method_is_copied_into_a_dedicated_run_directory(ready, tmp_path):
    methods = tmp_path / 'methods'
    source = 'print("hello")\n'
    digest = custom_methods.create(methods, 'my_method', source)
    paths = replace(ready.paths, custom_methods_root=methods)
    request = form(method='custom:my_method', rounds=2, custom_method_sha256=digest)
    plan = launch.InvocationPort(lambda data: (200, {}),
        lambda data, run_id: launch.build_argv(data, run_id, paths=paths, budget_capacity=lambda: 3),
        ready.plan.environment)
    calls = []
    code, result = launch.start(request, paths=paths, catalogue=ready.catalogue, plan=plan,
        make_run_id=lambda _: 'console-test', spawn=lambda argv, **kw: calls.append(argv), base_environment={})
    assert code == 202 and len(calls) == 1
    staged = paths.launch_dir / 'method-sources/console-test' / f'my_method.{digest}.py'
    assert staged.read_text() == source
    assert list(staged.parent.iterdir()) == [staged]
    assert str(staged) in result['argv'][result['argv'].index('--method-entrypoint') + 1]
    (methods / 'my_method.py').write_text('print("changed")')
    assert staged.read_text() == source
    assert launch._host_capabilities(request, paths, ready.catalogue, lambda: True,
        lambda: SimpleNamespace(ok=True)) [1]['error'] == 'custom-method-unavailable'


def test_preview_and_budget_preflight_are_read_only_and_do_not_probe(ready, monkeypatch, tmp_path):
    def forbidden(*args, **kwargs):
        pytest.fail('preview attempted spawn or endpoint probe')
    monkeypatch.setattr(launch.subprocess, 'Popen', forbidden)
    monkeypatch.setattr(settings.urllib.request, 'build_opener', forbidden)
    before = {str(p.relative_to(tmp_path)): p.read_bytes() for p in tmp_path.rglob('*') if p.is_file()}
    payload = launch.preview(form(), plan=ready.plan, catalogue=ready.catalogue)
    after = {str(p.relative_to(tmp_path)): p.read_bytes() for p in tmp_path.rglob('*') if p.is_file()}
    assert payload['preflight'] == {'ok': True, 'status': 200}
    assert payload['scope']['task_count'] is None
    assert before == after and not ready.paths.launch_dir.exists()
    assert list(ready.paths.budget_dir.iterdir()) == []
    assert list(ready.paths.runs.iterdir()) == []


def test_catalogue_projects_only_declared_cli_and_prioritizes_its_default(ready):
    registry = ready.paths.state_root / "registry.json"
    registry.write_text(json.dumps({"default": "dsh", "improvers": {
        "custom-cli": {"kind": "cli"}, "direct": {"kind": "openai"},
        "dsh": {"kind": "cli", "model": "deepseek-flash"}}}))
    rows = catalogue.improvers(ready.paths.platform, registry_path=registry)
    assert [row["name"] for row in rows] == ["dsh", "custom-cli"]
    assert rows[0]["model"] == "deepseek-flash"


def test_none_is_limited_to_self_contained_methods_and_measurements(ready):
    for name, kind in (("dgm", "published"), ("noop", "control")):
        path = ready.paths.methods_root / name
        path.mkdir(parents=True)
        (path / "run.py").write_text("pass")
        (path / "method.json").write_text(json.dumps({"kind": kind}))
    actual = replace(ready.catalogue, method_catalogue=lambda: catalogue.method_catalogue(ready.paths.platform))
    options = dict(paths=ready.paths, catalogue=actual, python_supported=lambda: True,
                   sandbox_supported=lambda: SimpleNamespace(ok=True), budget_capacity=lambda: 1,
                   launch_env=ready.plan.environment)
    assert launch.validate_launch_request(form(method="dgm", improver="none"), **options)[0] == 400
    request = form(method="noop", improver="none")
    assert launch.validate_launch_request(request, **options) == (200, {})
    argv = launch.build_argv(request, "control", paths=ready.paths, budget_capacity=lambda: 1)
    import shlex
    import sys
    assert shlex.split(argv[argv.index("--method-entrypoint") + 1]) == [
        sys.executable, str(ready.paths.methods_root / "noop/run.py")]


def test_endpoint_selection_cannot_spawn_or_create_override(ready):
    code, error = launch.start(form(improver="endpoint"), paths=ready.paths,
        catalogue=ready.catalogue, plan=ready.plan, make_run_id=lambda data: "bad",
        spawn=lambda *args, **kw: pytest.fail("endpoint editor must not spawn"), base_environment={})
    assert code == 400 and error["error"] == "unknown-improver"
    assert not ready.paths.launch_dir.exists()


def test_declared_cli_and_model_reach_spawn(ready):
    calls = []
    def spawn(argv, **kwargs):
        assert not kwargs['stdout'].closed and kwargs['start_new_session'] is True
        calls.append((argv, kwargs))
        return SimpleNamespace(pid=123)
    code, result = launch.start(form(improver="authored-cli", improver_model="chosen"),
        paths=ready.paths, catalogue=ready.catalogue, plan=ready.plan,
        make_run_id=lambda data: "authored", spawn=spawn, base_environment={"PATH": "/usr/bin:/bin"})
    assert code == 202 and len(calls) == 1
    argv, options = calls[0]
    assert options["stdout"].closed
    assert argv[argv.index("--improver") + 1] == "authored-cli"
    assert argv[argv.index("--improver-model") + 1] == "chosen"
    assert "HG_METHOD_API_KEY" not in options["env"] and "HG_IMPROVER_CONFIG" not in options["env"]
    assert json.loads(ready.paths.launch_log.read_text())['argv'] == result['argv']
    assert argv[argv.index('--') + 1:] == result['argv']


def test_lost_http_response_does_not_retry_or_kill_detached_launch(ready, monkeypatch):
    calls = []
    class Detached:
        def terminate(self):
            pytest.fail('response cancellation terminated a detached task')
        kill = terminate
    process = Detached()
    def spawn(argv, **kwargs):
        calls.append(argv)
        return process
    for name, value in {'DRIVER': ready.paths.driver, 'PLATFORM': ready.paths.platform,
        'PLATFORM_ROOT': ready.paths.platform, 'RUNS': ready.paths.runs,
        'STATE_ROOT': ready.paths.state_root, 'LAUNCH_DIR': ready.paths.launch_dir,
        'LAUNCH_LOG': ready.paths.launch_log, 'BUDGET_DIR': ready.paths.budget_dir,
        'BUDGET_CAPACITY': '3', 'SETTINGS': ready.store.path, 'LLM_CONFIG': ready.store.legacy_path}.items():
        monkeypatch.setattr(server, name, value)
    monkeypatch.setattr(server, 'guard_launch', ready.plan.validate)
    monkeypatch.setattr(server, 'new_run_id', lambda data: 'detached')
    monkeypatch.setattr(server, 'improvers', ready.catalogue.improvers)
    monkeypatch.setattr(server.subprocess, 'Popen', spawn)
    handler = object.__new__(server.Handler)
    handler.path = '/api/runs'
    handler._api_guard = lambda: True
    handler.headers = Parser().parsestr("Content-Type: application/json\nContent-Length: 2\n")
    handler._json_body = lambda: form()
    def cancelled(*args, **kwargs):
        raise BrokenPipeError('authored client disconnected')
    handler._send = cancelled
    with pytest.raises(BrokenPipeError):
        handler.do_POST()
    assert len(calls) == 1
    assert len(ready.paths.launch_log.read_text().splitlines()) == 1
    assert (ready.paths.launch_dir / 'detached.log').is_file()
