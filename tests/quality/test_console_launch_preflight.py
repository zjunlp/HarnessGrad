"""实验启动弹窗必须在真正起跑前显示服务端守卫的结论。"""
from __future__ import annotations

import importlib.util
from pathlib import Path
from types import SimpleNamespace


ROOT = Path(__file__).resolve().parents[2]


def _console():
    spec = importlib.util.spec_from_file_location(
        "console_launch_server", ROOT / "console" / "server.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _form(**overrides):
    form = {
        "dataset": "demo",
        "harness": "loop",
        # 2026-10-22: the launch form asks for the task model explicitly, because the driver takes
        # it as `HG_AGENT_MODEL` on the process and the console used to inherit whatever the
        # server had. `mock` is always offered and needs no endpoint.
        "task_model": "mock",
        "rounds": 2,
        "jobs": 1,
        "trials": 1,
        "sampling": "all",
        "improver": "authored-cli",
        "improver_model": "",
    }
    form.update(overrides)
    return form


def _prepare(module, monkeypatch, budget_dir: Path):
    root = budget_dir.parent
    driver = root / "driver.py"
    driver.write_text("# fixture\n", encoding="utf-8")
    runs = root / "runs"
    runs.mkdir(exist_ok=True)
    monkeypatch.setattr(module, "BUDGET_DIR", budget_dir)
    monkeypatch.setattr(module, "BUDGET_CAPACITY", "3")
    monkeypatch.setattr(module, "DRIVER", driver)
    monkeypatch.setattr(module, "RUNS", runs)
    monkeypatch.setattr(module, "python_supported", lambda: True)
    monkeypatch.setattr(module, "sandbox_supported", lambda: SimpleNamespace(ok=True, detail="fixture"))
    monkeypatch.setattr(module, "loop_runtime_preflight", lambda: (200, {}))
    monkeypatch.setattr(module, "live_drivers_by_run", lambda: {})
    monkeypatch.setattr(module, "adapters", lambda: [{"name": "demo"}])
    monkeypatch.setattr(module, "base_harnesses", lambda: ["loop"])
    monkeypatch.setattr(module, "improvers", lambda: [{"name": "authored-cli", "kind": "cli", "model": ""}])


def test_preview_surfaces_environment_guard_without_launching(tmp_path, monkeypatch):
    module = _console()
    missing_budget = tmp_path / "missing-budget"
    _prepare(module, monkeypatch, missing_budget)

    payload = module.launch_preview(_form())

    assert payload["argv"], "有效表单仍应展示命令预览"
    assert payload["preflight"] == {
        "ok": False,
        "status": 400,
        "error": "no-budget-dir",
        "detail": "HG_CONSOLE_BUDGET_DIR must be an existing absolute writable directory.",
    }


def test_missing_or_in_checkout_budget_is_refused(tmp_path, monkeypatch):
    module = _console()
    budget = tmp_path / 'budget'
    budget.mkdir()
    _prepare(module, monkeypatch, budget)
    monkeypatch.setattr(module, 'BUDGET_DIR', None)
    assert module.guard_launch(_form())[1]['error'] == 'no-budget-dir'
    monkeypatch.setattr(module, 'BUDGET_DIR', module.PLATFORM)
    assert module.guard_launch(_form())[1]['error'] == 'no-budget-dir'


def test_console_defaults_to_one_shared_slot_unless_configured(monkeypatch):
    monkeypatch.delenv("HG_CONSOLE_BUDGET_CAPACITY", raising=False)
    assert _console().budget_capacity() == 1
    monkeypatch.setenv("HG_CONSOLE_BUDGET_CAPACITY", "4")
    assert _console().budget_capacity() == 4


def test_shared_budget_capacity_is_independent_of_jobs(tmp_path, monkeypatch):
    module = _console()
    budget = tmp_path / 'budget'
    budget.mkdir()
    _prepare(module, monkeypatch, budget)
    form = _form(jobs=4)
    argv = module.launch_argv(form, 'synthetic')
    assert argv[argv.index('--jobs') + 1] == '4'
    assert argv[argv.index('--gpu-budget') + 1] == '3'
    (budget / 'capacity').write_text('2\n')
    assert module.guard_launch(form)[1]['error'] == 'budget-capacity'
    assert (budget / 'capacity').read_text() == '2\n'


def test_preview_is_ready_only_when_the_real_guard_passes(tmp_path, monkeypatch):
    module = _console()
    budget = tmp_path / "budget"
    budget.mkdir()
    _prepare(module, monkeypatch, budget)

    payload = module.launch_preview(_form())

    assert payload["preflight"] == {"ok": True, "status": 200}
    assert "--dataset" in payload["argv"]
    assert "demo" in payload["argv"]


def test_missing_execution_runtime_blocks_preview_and_start_without_loading_data(tmp_path, monkeypatch):
    from harnessgrad.datasets import runtime
    module = _console()
    budget = tmp_path / "budget"
    budget.mkdir()
    _prepare(module, monkeypatch, budget)
    store = tmp_path / "missing-runtimes"
    monkeypatch.setenv("HG_DATASET_RUNTIME_ROOT", str(store))
    monkeypatch.setattr(module, "adapters", lambda: [{"name": "alfworld"}, {"name": "scienceworld"}])
    for name in ("alfworld", "scienceworld"):
        form = _form(dataset=name, rounds=0, improver="none")
        failure = module.launch_preview(form)["preflight"]
        assert not failure["ok"] and failure["error"] == "dataset-runtime-unavailable"
        assert failure["prepare_commands"] == [f"python tools/prepare_dataset.py --dataset {name} --runtime execution"]
        assert str(store) not in str(failure)
        with monkeypatch.context() as ready:
            ready.setattr(runtime, "check_execution", lambda name: {"present": True})
            assert module.launch_preview(form)["preflight"]["ok"]
        # The environment changed after the last preview. Refuse before allocating a run.
        code, problem = module.api_launch(form)
        assert code == 400 and problem["error"] == failure["error"]
    assert not store.exists() and not list(module.RUNS.iterdir())


def test_dataset_runtime_checks_aliased_execution_and_provider(monkeypatch):
    from data.scaffolds import registry
    from harnessgrad.datasets import runtime
    module = _console()
    monkeypatch.setattr(registry, "execution_runtime_name", lambda name: "shared")
    monkeypatch.setattr(runtime, "descriptor", lambda name: {"dataset": name})
    monkeypatch.setattr(runtime, "check_execution", lambda name: {"present": name != "shared"})
    monkeypatch.setattr(runtime, "check", lambda name: {"present": name != "fixture"})
    _, problem = module.dataset_runtime_preflight("fixture")
    assert problem["prepare_commands"] == [
        "python tools/prepare_dataset.py --dataset fixture --runtime execution",
        "python tools/prepare_dataset.py --dataset fixture --runtime provider",
    ]
    def invalid(name):
        raise ValueError("private path")
    monkeypatch.setattr(runtime, "descriptor", invalid)
    _, problem = module.dataset_runtime_preflight("fixture")
    assert problem["error"] == "dataset-runtime-invalid" and "private path" not in str(problem)


def test_loop_preflight_reports_missing_and_invalid_publications(monkeypatch):
    from harnessgrad.orchestration import readiness
    module = _console()
    def check(required, ok):
        monkeypatch.setattr(readiness, "native_harness_runtime_check",
                            lambda path: readiness.Check("loop-runtime", required, ok, "fixture detail"))
        return module.loop_runtime_preflight()
    monkeypatch.setattr(module.shutil, "which", lambda tool: None)
    assert check(False, False)[1]["error"] == "loop-runtime-unavailable"
    monkeypatch.setattr(module.shutil, "which", lambda tool: "/fixture/uv")
    assert check(False, False) == (200, {"warning": "loop-runtime-unprepared"})
    assert check(True, False) == (400, {"error": "loop-runtime-invalid", "detail": "fixture detail"})
    assert check(False, True) == (200, {})
    monkeypatch.setattr(module, "REQUIRE_PREPARED_LOOP", True)
    assert check(False, False)[1]["error"] == "loop-runtime-not-ready"
    assert check(False, True) == (200, {})


def test_preview_rejects_invalid_numbers_without_a_broken_argv(tmp_path, monkeypatch):
    module = _console()
    budget = tmp_path / "budget"
    budget.mkdir()
    _prepare(module, monkeypatch, budget)

    payload = module.launch_preview(_form(rounds="not-a-number"))

    assert payload["argv"] == []
    assert payload["preflight"]["ok"] is False
    assert payload["preflight"]["error"] == "bad-value"
    assert "rounds 必须是整数" in payload["preflight"]["detail"]


def test_driver_probe_is_empty_when_proc_is_unavailable(monkeypatch):
    module = _console()

    def unavailable(_path):
        raise FileNotFoundError("no procfs")

    monkeypatch.setattr(module.pathlib.Path, "iterdir", unavailable)
    # The reading side degrades: health and the run list show no live driver rather than 500.
    assert module.live_drivers_by_run() == {}
    assert module.procfs_readable() is False


def test_unrelated_driver_does_not_override_shared_capacity(tmp_path, monkeypatch):
    module = _console()
    budget = tmp_path / "budget"
    budget.mkdir()
    _prepare(module, monkeypatch, budget)
    monkeypatch.setattr(module, 'procfs_readable', lambda: False)
    monkeypatch.setattr(module, 'live_drivers_by_run', lambda: {'other': {'pid': 123}})
    assert module.guard_launch(_form()) == (200, {})
    monkeypatch.setattr(module, 'BUDGET_CAPACITY', '')
    assert module.guard_launch(_form())[1]['error'] == 'budget-capacity'


def test_preview_reports_an_unsupported_python_before_launch(tmp_path, monkeypatch):
    module = _console()
    budget = tmp_path / "budget"
    budget.mkdir()
    _prepare(module, monkeypatch, budget)
    monkeypatch.setattr(module, "python_supported", lambda: False)

    payload = module.launch_preview(_form())

    assert payload["preflight"]["ok"] is False
    assert payload["preflight"]["error"] == "unsupported-python"
    assert "Python 3.12+" in payload["preflight"]["detail"]


# ------------------------------------------- 设置：两个 endpoint，key 不出服务端 ---

def test_settings_round_trip_keeps_the_stored_key(tmp_path, monkeypatch):
    """表单留空 = 不修改。否则只改模型名也会把已存的 key 擦掉。"""
    module = _console()
    monkeypatch.setattr(module, "SETTINGS", tmp_path / "settings.json")

    module.save_settings({"task": {"base_url": "http://127.0.0.1:8002/v1",
                                   "model": "qwen3.5-9b-local", "api_key": "sk-task"}})
    # 第二次只改模型，key 留空
    module.save_settings({"task": {"model": "qwen3.5-9b-local-v2", "api_key": ""}})

    stored = module.load_settings()["task"]
    assert stored["api_key"] == "sk-task", "空白字段把 key 擦掉了"
    assert stored["model"] == "qwen3.5-9b-local-v2"
    assert stored["base_url"] == "http://127.0.0.1:8002/v1", "空白字段把 base_url 擦掉了"


def test_the_ui_view_never_carries_the_key(tmp_path, monkeypatch):
    """页面只该知道「有没有配」，不该知道值。"""
    module = _console()
    monkeypatch.setattr(module, "SETTINGS", tmp_path / "settings.json")
    # 这一侧在 2026-11-02 从 `chat` 改名成 `meta`（那一类其实是"Meta-Agent / 对话用的
    # 端点"）：写入仍然接受旧名字（`SETTINGS_ALIASES`），UI 只看新名字。先按旧名字写一份，
    # 证明别名落到了新分节上，再按新名字断言"页面只该知道有没有配，不该知道值"。
    module.save_settings({"chat": {"base_url": "https://example.invalid/v1",
                                   "model": "x", "api_key": "sk-secret-value"}})
    view = module.settings_for_ui()
    assert "chat" not in view
    assert "api_key" not in view["meta"]
    assert view["meta"]["api_key_set"] is True
    assert "sk-secret-value" not in repr(view)


def test_the_task_model_list_follows_the_configured_endpoint(tmp_path, monkeypatch):
    module = _console()
    monkeypatch.setattr(module, "SETTINGS", tmp_path / "settings.json")
    module.save_settings({"task": {"model": "served-model-name"}})
    listed = module.task_models()
    assert "served-model-name" in listed
    assert "mock" in listed, "demo 不需要 endpoint，必须始终可选"


def test_preview_shares_only_loop_inspection_and_launch_always_rechecks(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    module = _console()
    budget = tmp_path / 'budget'
    budget.mkdir()
    _prepare(module, monkeypatch, budget)
    checks = []

    def inspect_loop():
        checks.append(1)
        return 200, {}

    monkeypatch.setattr(module, 'loop_runtime_preflight', inspect_loop)
    with ThreadPoolExecutor(max_workers=5) as clients:
        results = list(clients.map(lambda _: module.launch_preview(_form()), range(5)))
    assert all(result['preflight']['ok'] for result in results)
    assert len(checks) == 1
    assert not module.launch_preview(_form(jobs=0))['preflight']['ok']
    monkeypatch.setattr(module, 'loop_runtime_preflight', lambda: (400, {'error': 'changed'}))
    assert module.guard_launch(_form())[1] == {'error': 'changed'}
    monkeypatch.setattr(module, '_loop_preview_until', 0)
    assert module.launch_preview(_form())['preflight']['error'] == 'changed'
    monkeypatch.setattr(module, 'loop_runtime_preflight', lambda: (200, {}))
    assert module.launch_preview(_form())['preflight']['ok']


def test_quickstart_creates_only_private_defaults_and_respects_shared_budget(tmp_path, monkeypatch):
    import os
    from console import quickstart
    monkeypatch.setenv('XDG_STATE_HOME', str(tmp_path))
    for key in ('HG_CONSOLE_RUNS', 'HG_CONSOLE_STATE_ROOT', 'HG_CONSOLE_BUDGET_DIR'):
        monkeypatch.delenv(key, raising=False)
    quickstart.configure()
    for key in ('HG_CONSOLE_RUNS', 'HG_CONSOLE_STATE_ROOT', 'HG_CONSOLE_BUDGET_DIR'):
        path = Path(os.environ[key])
        assert path.is_relative_to(tmp_path) and path.is_dir()
        assert path.stat().st_mode & 0o077 == 0
    explicit = tmp_path / 'operator'
    monkeypatch.setenv('HG_CONSOLE_BUDGET_DIR', str(explicit))
    quickstart.configure()
    assert os.environ['HG_CONSOLE_BUDGET_DIR'] == str(explicit)
    assert not explicit.exists()
