"""Launch validation, invocation construction, preview and one-shot detached start.

The HTTP composition supplies settings/catalogue and invocation ports. This
module owns only files/handles it creates, never a global driver lifecycle. It
neither retries spawn nor cancels a detached process when a response is lost.
"""
from __future__ import annotations
import json
import math
import os
import pathlib
import platform
import re
import shlex
import subprocess
import sys
import time
from dataclasses import dataclass
from typing import Callable
from console.common.settings import display_base_url, solver_service_url, valid_base_url
from console.experiments import baselines, launch_logs
from harnessgrad.experiment.config import python_method_command


@dataclass(frozen=True)
class LaunchPaths:
    driver: pathlib.Path
    platform: pathlib.Path
    methods_root: pathlib.Path
    runs: pathlib.Path
    state_root: pathlib.Path
    launch_dir: pathlib.Path
    launch_log: pathlib.Path
    budget_dir: pathlib.Path | None
    external_state: bool
    console_parent: pathlib.Path
    candidates_root: pathlib.Path | None = None
    custom_methods_root: pathlib.Path | None = None
    library_resolver: Callable | None = None


@dataclass(frozen=True)
class InvocationPort:
    validate: Callable
    argv: Callable
    environment: Callable
    method_identity: Callable | None = None
    installation: Callable | None = None


class InstallationRefused(ValueError):
    pass


class LaunchEnvironmentRefused(ValueError):
    pass


def _invocation(form, run_id, plan, *, launch=False):
    if plan.installation is None:
        return plan.argv(form, run_id), None
    try:
        selected = plan.installation(form)
    except (OSError, TypeError, ValueError, KeyError) as exc:
        raise InstallationRefused(str(exc)) from exc
    if selected is None:
        return plan.argv(form, run_id), None
    if launch and form.get("installation_sha256") != selected["sha256"]:
        raise InstallationRefused("The installed harness changed or has not been confirmed. Preview it again.")
    return plan.argv(form, run_id, installation=selected), selected


def parse_capacity(value) -> int:
    if not re.fullmatch(r'[1-9][0-9]{0,3}', str(value)):
        raise ValueError('Set HG_CONSOLE_BUDGET_CAPACITY to a positive integer (1..9999).')
    return int(value)


def python_supported() -> bool:
    return sys.version_info >= (3, 12)


def procfs_readable() -> bool:
    """能不能读 /proc —— 与"读到几个 driver"是两个问题。

    `live_drivers_by_run()` 在 /proc 不可读时返回空字典(读接口应该降级而不是 500),但**启动守卫
    不能把"看不见"当成"没有"**:那正好是这份守卫存在的理由。所以这里单独问一次,守卫拿它 fail
    closed。
    """
    try:
        next(iter(pathlib.Path("/proc").iterdir()))
    except (OSError, StopIteration):
        return False
    return True


def live_drivers_by_run() -> dict[str, dict]:
    """在跑的 driver：读 /proc，不 grep ps（`ps` 会截断 cmdline）。"""
    found: dict[str, dict] = {}
    try:
        entries = list(pathlib.Path("/proc").iterdir())
    except OSError:
        return found
    for entry in entries:
        if not entry.name.isdigit():
            continue
        try:
            argv = [a.decode("utf-8", "replace") for a in (entry / "cmdline").read_bytes().split(b"\0") if a]
        except OSError:
            continue
        # **A driver, not a process that mentions one.** `bwrap` re-executes the driver's argv
        # inside the namespace with `/proc/self/fd/N` as its argv[0], and those children were
        # being reported as extra drivers -- measured: one 4-cell sweep produced 80 "live drivers"
        # and a preflight that read like a wall of run ids.
        if not any(a.endswith("driver.py") for a in argv):
            continue
        if not any(a in ("--dataset", "--run-id", "--from-run") for a in argv):
            continue
        run_id = ""
        if "--run-id" in argv:
            i = argv.index("--run-id")
            run_id = argv[i + 1] if i + 1 < len(argv) else ""
        found[run_id or f"pid-{entry.name}"] = {"pid": int(entry.name), "argv": argv[:6]}
    return found


def describe(catalogue, *, load_settings, pools) -> dict:
    """选择器的取值全部来自平台自己，不写死。"""
    names = catalogue.adapters()
    from console.experiments.editor_preflight import cli_models
    improver_rows = [dict(row, models=cli_models(row)) for row in catalogue.improvers() if row.get("kind") == "cli"]
    settings = load_settings()
    task = settings["task"]
    try:
        from harnessgrad.config import current
        agent = current().agent
        task_model = task.get("model") or agent.model or ""
        task_url = task.get("base_url") or agent.base_url or ""
        # Only advertise keys launch_env can actually use; do not claim an
        # ambient driver key is saved while the launcher intentionally clears it.
        task_key_set = bool(task.get("api_key"))
        backend = agent.backend if agent.backend in ("mock", "openai") else "mock"
    except Exception:  # noqa: BLE001 - no configured platform model is not a default
        task_model, task_url, task_key_set, backend = task.get("model", ""), task.get("base_url", ""), bool(task.get("api_key")), "mock"
    if task.get("model") and task.get("model") != "mock":
        backend = "openai"
    return {"datasets": names, "harnesses": catalogue.base_harnesses(),
            "task_models": catalogue.task_models(),
            # Editor harness and model are separate choices in the driver invocation.
            "improvers": improver_rows,
            "meta_models": sorted({row["model"] for row in improver_rows if row["model"]}),
            # Improvement method and editor harness are separate catalogue choices.
            "methods": catalogue.method_catalogue(),
            "pools": list(pools),
            "defaults": {"dataset": "alfworld", "harness": "loop",
                         "task_backend": backend, "task_model": task_model if backend == "openai" else "mock",
                         "task_base_url": display_base_url(task_url), "task_base_url_set": bool(task_url),
                         "task_base_url_redacted": bool(task_url and not display_base_url(task_url)),
                         "task_base_url_reenter": bool(task_url and not display_base_url(task_url) and not task.get("base_url")),
                         "task_api_key_set": task_key_set,
                         "improver": improver_rows[0]["name"] if improver_rows else "",
                         "rounds": 10, "jobs": 12, "trials": 1, "sampling": "all"}}


def _single_measurement(form: dict) -> bool:
    return str(form.get("rounds")) == "0" or str(form.get("method") or "").strip() == "none"


def _candidate_spec(form, paths):
    name = str(form.get('harness') or '')
    version = None
    if name.startswith('library:'):
        if paths.library_resolver is None:
            raise ValueError('version library unavailable')
        target, version = paths.library_resolver(name)
    elif name.startswith('candidate:'):
        name = name.removeprefix('candidate:')
        if not re.fullmatch(r'[A-Za-z0-9._-]{1,48}', name) or name in ('.', '..') or paths.candidates_root is None:
            raise ValueError('invalid candidate name')
        target = paths.candidates_root.resolve(strict=True) / name
        if target.is_symlink() or target.resolve(strict=True) != target or not target.is_dir():
            raise ValueError('candidate is not an ordinary directory')
    else:
        return None
    from harnessgrad.execution.harness_validation import check, source_identity, filesystem_identity
    problems = check(target)
    if problems:
        raise ValueError('candidate manifest or source is invalid')
    sha = source_identity(target)['submission_sha256']
    fs_sha = filesystem_identity(target)['sha256']
    if version and (sha != version['source_sha'] or fs_sha != version['filesystem_sha']):
        raise ValueError('registered Harness changed since capture')
    for field, actual in (('candidate_sha256', sha), ('candidate_filesystem_sha256', fs_sha)):
        expected = form.get(field)
        if expected and expected != actual:
            raise ValueError('candidate changed since preview; preview it again')
    return target, sha, fs_sha


def _custom_method(form, paths):
    name = str(form.get('method') or '')
    if not name.startswith('custom:'):
        return None
    if paths.custom_methods_root is None:
        raise ValueError('custom methods unavailable')
    state = paths.state_root.resolve()
    platform_root = paths.platform.resolve()
    if not paths.external_state or state == platform_root or state in platform_root.parents or platform_root in state.parents:
        raise ValueError('custom methods require a private state root outside the platform checkout')
    from . import custom_methods
    data, digest = custom_methods.read(paths.custom_methods_root, name.removeprefix('custom:'))
    if form.get('custom_method_sha256') and form['custom_method_sha256'] != digest:
        raise ValueError('method changed since preview')
    return data, digest


def _snapshot_filename(method, digest):
    return f"{method.removeprefix('custom:')}.{digest}.py"


def build_argv(form: dict, run_id: str, *, paths, budget_capacity, installation=None) -> list[str]:
    """预览与真正起跑**共用这一个函数** —— 否则"预览的命令"和"实际跑的命令"迟早分叉。"""
    jobs = int(form["jobs"])
    single = _single_measurement(form)
    improver = "none" if single else str(form["improver"])
    improver_model = str(form.get("improver_model") or "")
    candidate = _candidate_spec(form, paths)
    if installation:
        source = installation["argv"]
    elif candidate:
        source = ["--harness-path", str(candidate[0]),
                  "--expected-harness-sha256", str(form.get('candidate_sha256') or candidate[1]),
                  "--expected-harness-filesystem-sha256", str(form.get('candidate_filesystem_sha256') or candidate[2])]
    else:
        source = ["--harness", str(form["harness"])]
    method_args = []
    method = str(form.get("method") or "").strip()
    if method and not single:
        script = paths.methods_root / method / "run.py"
        if method.startswith("custom:"):
            digest = form.get("custom_method_sha256") or _custom_method(form, paths)[1]
            script = paths.launch_dir / "method-sources" / run_id / _snapshot_filename(method, digest)
        method_args = ["--method-entrypoint", python_method_command(script)]
    return [sys.executable, str(paths.driver),
            *source,
            "--dataset", str(form["dataset"]),
            "--split", "declared",
            "--side", "train",
            "--sampling", str(form.get("sampling") or "all"),
            "--rounds", "0" if single else str(int(form["rounds"])),
            "--trials", str(int(form["trials"])),
            "--jobs", str(jobs),
            "--fail-on-incomplete",
            *method_args,
            *(['--h0-from', form['baseline_run']] if form.get('baseline_run') else []),
            "--improver", improver,
            *(["--improver-model", improver_model] if improver_model and improver != "none" else []),
            *(["--improver-connection", form["meta_source"]]
              if improver != "none" and form.get("meta_source") in ("api", "url", "vllm") else []),
            "--run-id", run_id,
            "--runs-root", str(paths.runs),
            *(["--work-root", str(paths.state_root / "work")] if paths.external_state else []),
            "--gpu-budget", str(budget_capacity()),
            "--gpu-budget-dir", str(paths.budget_dir)]


def build_environment(form: dict, *, load_settings) -> dict:
    """Build explicit solver/method overrides for the child driver environment."""
    settings = load_settings()
    task = settings["task"]
    backend = str(form.get("task_backend") or ("mock" if form.get("task_model") == "mock" else "openai"))
    env = {"HG_AGENT_BACKEND": backend,
           "HG_AGENT_MODEL": str(form.get("task_model") or ""),
           "HG_AGENT_BASE_URL": "", "HG_AGENT_API_KEY": ""}
    if backend == "openai" and form.get('task_source') in ('url', 'vllm'):
        env['HG_AGENT_BASE_URL'] = solver_service_url(form.get('task_base_url'))
        # Clients require a nonempty key even for an unauthenticated service.
        if form['task_source'] == 'url':
            env['HG_AGENT_API_KEY'] = str(form.get('task_api_key') or 'local-no-auth')
    elif backend == "openai":
        env["HG_AGENT_BASE_URL"] = str(form.get("task_base_url") or task.get("base_url") or "")
        env["HG_AGENT_API_KEY"] = str(form.get("task_api_key") or
            (task.get("api_key") if env["HG_AGENT_BASE_URL"] == str(task.get("base_url") or "") else "") or "")
    if not _single_measurement(form) and form.get('meta_source') in ('api', 'url', 'vllm'):
        url = str(form.get('meta_base_url') or '')
        env['HG_METHOD_BASE_URL'] = solver_service_url(url) if form['meta_source'] != 'api' else url.rstrip('/')
        env['HG_METHOD_MODEL'] = str(form.get('improver_model') or '')
        env['HG_METHOD_API_KEY'] = str(form.get('meta_api_key') or (
            'local-no-auth' if form['meta_source'] == 'url' else ''))
    return env


def new_run_id(form: dict) -> str:
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    tag = re.sub(r"[^A-Za-z0-9]+", "_", str(form["dataset"])) or "run"
    import uuid
    actor = "measurement" if _single_measurement(form) else str(form["improver"])
    return f"console-{stamp}-{tag}-{actor}-{uuid.uuid4().hex[:8]}"


def _experiment_name(form, run_id):
    name = form.get('experiment_name', '').strip()
    if name:
        return name
    harness = form['harness'].removeprefix('candidate:').removeprefix('library:')
    return f"{form['dataset'][:30]} · {harness[:30]} · {run_id[-6:]}"


def _field_types(form):
    if not launch_logs.valid_name(form.get('experiment_name', '')):
        return 400, {'error': 'bad-experiment-name', 'detail': 'Use a single line of up to 80 printable characters.'}
    if 'record_baseline' in form and type(form['record_baseline']) is not bool:
        return 400, {'error': 'bad-value', 'detail': 'Invalid baseline evaluation flag.'}
    for field in ('baseline_run', 'dataset', 'harness', 'candidate_sha256', 'candidate_filesystem_sha256', 'custom_method_sha256', 'sampling', 'improver', 'improver_model', 'method',
                  'harness_mode', 'harness_version', 'installation_sha256',
                  'task_source', 'task_service_id', 'task_backend', 'task_model', 'task_base_url', 'meta_base_url',
                  'task_api_key', 'meta_api_key', 'meta_source', 'meta_service_id'):
        if field in form and not isinstance(form[field], str):
            return 400, {"error": "bad-value", "detail": "Invalid launch field type"}
    return None


def _host_capabilities(form, paths, catalogue, python_supported, sandbox_supported):
    # Parallel drivers are coordinated through the shared lease; they are not
    # globally rejected merely because another deployment is running.
    if not python_supported():
        return 400, {"error": "unsupported-python",
                     "detail": (f"当前 Python 是 {sys.version_info.major}.{sys.version_info.minor}，"
                                "HarnessGrad 需要 Python 3.12+")}
    if not paths.driver.is_file():
        return 400, {"error": "no-driver", "detail": f"找不到 driver.py：{paths.driver}"}
    if platform.system() != 'Linux':
        return 400, {"error": "unsupported-platform", "detail":
                     "启动实验需要 Linux 和可用的 bubblewrap；可在 Linux 主机或 Linux 虚拟机上运行 Console。"
                     " Launch requires Linux with bubblewrap; use a Linux host or VM."}
    sandbox = sandbox_supported()
    if not sandbox.ok:
        return 400, {"error": "sandbox-unavailable", "detail": sandbox.detail +
                     " 请安装 bubblewrap 并启用用户命名空间，再重新预检。"
                     " Install bubblewrap and enable user namespaces, then retry."}
    method = str(form.get("method") or "").strip()
    if method.startswith('custom:'):
        try:
            _custom_method(form, paths)
        except (OSError, ValueError):
            return 400, {"error": "custom-method-unavailable", "detail": "方法不存在、不安全或在预览后发生变化；请重新预览。"}
    elif method not in ("", "none"):
        entry = paths.methods_root / method / "run.py"
        available = {str(row.get('name') or '') for row in catalogue.method_catalogue()}
        if (not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', method) or method not in available
                or not entry.is_file() or entry.resolve().parent != (paths.methods_root / method).resolve()):
            return 400, {"error": "unknown-method",
                         "detail": f"methods/{method}/run.py 不存在；可选："
                                   + ", ".join(sorted(available))}
        from harnessgrad.execution.method_runner import _check_method_entrypoint
        problem = _check_method_entrypoint(shlex.split(python_method_command(entry)))
        if problem:
            return 400, {"error": "invalid-method-entrypoint", "detail": problem}
    return None


def _storage_and_budget(paths, budget_capacity):
    if not paths.runs.is_dir() or not os.access(paths.runs, os.W_OK):
        return 400, {"error": "runs-root-not-writable",
                     "detail": f"runs 根目录不存在或不可写：{paths.runs}"}
    if paths.budget_dir is None:
        return 400, {"error": "no-budget-dir",
                     "detail": "Set HG_CONSOLE_BUDGET_DIR to a shared writable directory outside the platform before starting the console."}
    if not paths.budget_dir.is_absolute() or not paths.budget_dir.is_dir() or not os.access(paths.budget_dir, os.W_OK):
        return 400, {"error": "no-budget-dir",
                     "detail": "HG_CONSOLE_BUDGET_DIR must be an existing absolute writable directory."}
    if paths.budget_dir.resolve().is_relative_to(paths.platform.resolve()):
        return 400, {"error": "no-budget-dir", "detail": "HG_CONSOLE_BUDGET_DIR must be outside the platform checkout."}
    try:
        capacity = budget_capacity()
    except ValueError as exc:
        return 400, {"error": "budget-capacity", "detail": str(exc)}
    # Requested jobs is per-run parallelism; capacity is a shared deployment fact.
    if str(paths.console_parent) not in sys.path:
        sys.path.insert(0, str(paths.console_parent))
    from harnessgrad.execution.slots import inspect_capacity, SlotBudgetError
    try:
        inspect_capacity(paths.budget_dir, capacity)
    except SlotBudgetError as exc:
        return 400, {"error": "budget-capacity", "detail": str(exc)}
    return None


def _catalogue_selection(form, catalogue, paths):
    known = {a["name"] for a in catalogue.adapters()}
    if form.get("dataset") not in known:
        return 400, {"error": "unknown-dataset",
                     "detail": f"{form.get('dataset')!r} 不是 KIND=dataset 的适配器"}
    if str(form.get('harness') or '').startswith(('candidate:', 'library:')):
        try:
            _candidate_spec(form, paths)
        except (OSError, ValueError, RuntimeError):
            if form['harness'].startswith('library:'):
                return 400, {"error": "version-unavailable", "detail": "无法核验库中版本，请重新选择求解 Harness。"}
            return 400, {"error": "candidate-unavailable", "detail": "候选不存在、不安全或在预览后发生变化；请重新选择并预览。"}
    elif form.get("harness") not in set(catalogue.base_harnesses()):
        return 400, {"error": "unknown-harness",
                     "detail": f"task-harness {form.get('harness')!r} 不在可启动清单里"}
    return None


def _solver_credentials(form, env, backend, model, preview_key_pending):
    if backend == "openai" and not env["HG_AGENT_BASE_URL"]:
        return 400, {"error": "no-task-url", "detail": "实时 task 模型需要填写 endpoint URL"}
    value = str(env["HG_AGENT_BASE_URL"] or "") if backend == "openai" else ""
    if value and not valid_base_url(value):
        return 400, {"error": "bad-endpoint", "detail": "task_base_url 必须是无凭据、无查询参数的 HTTP(S) endpoint URL"}
    if any(ord(c) < 32 or ord(c) == 127 for c in model):
        return 400, {"error": "bad-task-model", "detail": "task-model 不能包含控制字符"}
    if backend == "openai" and not env["HG_AGENT_API_KEY"] and not preview_key_pending:
        return 400, {"error": "no-task-key", "detail": "实时 task 模型需要 API key；本地服务也请填写其要求的占位 key"}
    return None


def _editor_selection(form, catalogue, preview_meta_key_pending, driver, env):
    if _single_measurement(form):
        return None
    source = form.get("meta_source", "cli")
    if source not in ("cli", "api", "url", "vllm"):
        return 400, {"error": "editor-source", "detail": "Unknown editor connection."}
    if source == "cli" and (form.get("meta_base_url") or form.get("meta_api_key") or preview_meta_key_pending):
        return 400, {"error": "editor-endpoint-removed",
                     "detail": "Configure the provider with the selected CLI Meta-Harness."}
    chosen = form.get("improver")
    method = str(form.get("method") or "").strip()
    control = any(row["name"] == method and row.get("self_contained")
                  for row in catalogue.method_catalogue())
    if source != "cli" and (not method or chosen not in ("codex", "dsh")):
        return 400, {"error": "editor-source", "detail": "Choose Codex or DSH for an editor connection."}
    if chosen == "none" and (control or method.startswith("custom:")):
        return None
    if not any(row["name"] == chosen and row.get("kind") == "cli"
               for row in catalogue.improvers()) or chosen in {"none", "noop", "null"}:
        return 400, {"error": "unknown-improver",
                     "detail": "Choose a declared CLI Meta-Harness for model-driven experiment rounds."}
    model = str(form.get("improver_model") or "")
    if any(ord(c) < 32 or ord(c) == 127 for c in model):
        return 400, {"error": "bad-meta-model", "detail": "meta-model 不能包含控制字符"}
    if source == "cli" and (not method or control):
        return None
    if source != "cli":
        url = form.get("meta_base_url", "")
        key = form.get("meta_api_key", "")
        if not valid_base_url(url) or len(url) > 2048:
            return 400, {"error": "editor-url-invalid", "detail": "Enter a valid editor base URL."}
        if source == "vllm" and (key or preview_meta_key_pending or not env.get('HG_METHOD_API_KEY')):
            return 409, {"error": "editor-service-not-ready", "detail": "Use the running editor service."}
        if ((source == "api" and not key and not preview_meta_key_pending)
                or (key and (not key.isascii() or not key.isprintable() or len(key) > 4096
                             or key != key.strip() or (len(key) >= 8 and (key in url or key in model))))):
            return 400, {"error": "editor-key-invalid", "detail": "Check the editor API key."}
        if not model.strip() or len(model) > 256:
            return 400, {"error": "editor-model-missing", "detail": "Choose an editor model."}
    if chosen in {"codex", "dsh"} and re.search(r"""[\s"'“”‘’\x60\\]|^(-|model=)|://""", model, re.I):
        return 400, {"error": "bad-meta-model", "detail": "Enter only the editor model ID."}
    from console.experiments import editor_preflight
    return editor_preflight.check(chosen, model, driver, override=source != "cli")


def _count_bounds(form):
    for key, lo, hi in (("rounds", 0, 20), ("jobs", 1, 64), ("trials", 1, 3)):
        raw = form.get(key)
        if type(raw) is not int and not (isinstance(raw, str) and re.fullmatch(r'[0-9]{1,9}', raw)):
            return 400, {"error": "bad-value", "detail": f"{key} 必须是整数"}
        value = int(raw)
        if not lo <= value <= hi:
            return 400, {"error": "bad-value", "detail": f"{key} 必须在 {lo}..{hi}"}
    policy = form.get('sampling') or 'all'
    valid = policy in ('all', 'pilot_10pct', 'diagnostic') or bool(re.fullmatch(r'random_[0-9]+', policy))
    if not valid and policy.startswith(('below_', 'above_')):
        try:
            valid = math.isfinite(float(policy.split('_', 1)[1]))
        except ValueError:
            pass
    if not valid:
        return 400, {'error': 'bad-sampling', 'detail': '未知采样策略；可使用 all、pilot_10pct 或 diagnostic。'}
    return None


def validate_launch_request(form: dict, *, paths, catalogue, python_supported, sandbox_supported,
                            budget_capacity, launch_env, preview_key_pending=False,
                            preview_meta_key_pending=False) -> tuple[int, dict]:
    """Validate in the historical fail-closed order, without starting anything."""
    problem = _field_types(form)
    if problem:
        return problem
    if form.get('record_baseline') and (form.get('baseline_run') or str(form.get('rounds')) != '0'):
        return 400, {'error': 'bad-baseline-stage', 'detail': 'Record a baseline with zero improvement rounds.'}
    if form.get('baseline_run') and (_single_measurement(form) or not str(form.get('method') or '').strip()):
        return 400, {'error': 'bad-baseline-stage', 'detail': 'Choose a method and at least one round to improve a baseline.'}
    problem = _count_bounds(form)
    if problem:
        return problem
    problem = _host_capabilities(form, paths, catalogue, python_supported, sandbox_supported)
    if problem:
        return problem
    problem = _storage_and_budget(paths, budget_capacity)
    if problem:
        return problem
    problem = _catalogue_selection(form, catalogue, paths)
    if problem:
        return problem
    backend = str(form.get("task_backend") or ("mock" if form.get("task_model") == "mock" else "openai"))
    source = form.get('task_source')
    if source not in (None, 'api', 'mock', 'url', 'vllm') or (source and (source == 'mock') != (backend == 'mock')):
        return 400, {"error": "bad-task-source", "detail": "Invalid solver model source."}
    if backend not in ("mock", "openai"):
        return 400, {"error": "bad-task-backend", "detail": "task backend 只能是 mock 或 openai"}
    if form.get("harness") == "opencode" and backend == "mock":
        return 400, {"error": "unsupported-task-backend", "detail":
                     "OpenCode 需要实际模型。请选择 openai 并填写模型、端点和密钥。 "
                     "OpenCode needs a live model. Select openai and provide a model, endpoint and API key."}
    model = str(form.get("task_model") or "").strip()
    if backend == "openai" and (not model or model == "mock"):
        return 400, {"error": "no-task-model", "detail": "实时 task 模型需要填写实际模型名（不能是 mock）"}
    if backend == "mock" and model not in ("", "mock"):
        return 400, {"error": "task-backend-mismatch", "detail": "mock backend 只能使用 mock 模型"}
    try:
        env = launch_env(form)
    except LaunchEnvironmentRefused as exc:
        return 400, {"error": "bad-task-wire", "detail": str(exc)}
    problem = _solver_credentials(form, env, backend, model, preview_key_pending)
    if problem:
        return problem
    problem = _editor_selection(form, catalogue, preview_meta_key_pending, paths.driver, env)
    if problem:
        return problem
    return 200, {}


def start(form: dict, *, paths, catalogue, plan, make_run_id, spawn, base_environment) -> tuple[int, dict]:
    if not isinstance(form, dict):
        return 400, {'error': 'bad-value', 'detail': 'Launch parameters must be a JSON object.'}
    if str(form.get('harness') or '').startswith(('candidate:', 'library:')):
        if not all(re.fullmatch(r'[0-9a-f]{64}', str(form.get(key) or ''))
                   for key in ('candidate_sha256', 'candidate_filesystem_sha256')):
            return 400, {'error': 'candidate-preview-required', 'detail': '请先预览候选并确认其版本。'}
    if str(form.get('method') or '').startswith('custom:') and not _single_measurement(form):
        if not re.fullmatch(r'[0-9a-f]{64}', str(form.get('custom_method_sha256') or '')):
            return 400, {'error': 'method-preview-required', 'detail': '请先预览方法并确认其版本。'}
    code, err = plan.validate(form)
    if code != 200:
        return code, err
    run_id = make_run_id(form)
    experiment_name = _experiment_name(form, run_id)
    try:
        argv, installation = _invocation(form, run_id, plan, launch=True)
    except InstallationRefused as exc:
        return 400, {'error': 'installation-unavailable', 'detail': str(exc)}
    except (OSError, ValueError, RuntimeError):
        return 400, {'error': 'source-changed', 'detail': '候选或方法不可用；请重新预览。'}
    overrides = plan.environment(form)
    environment = {**base_environment, **overrides}
    baseline_record = None
    if form.get('record_baseline') or form.get('baseline_run'):
        try:
            baseline_record = baselines.binding(form, overrides, paths, argv, installation)
            if form.get('baseline_run'):
                baselines.require_compatible(paths, form['baseline_run'], baseline_record)
        except (OSError, ValueError) as exc:
            return 409, {'error': 'baseline-unavailable', 'detail': str(exc)}
    if str(form.get('method') or '').startswith('custom:') and not _single_measurement(form):
        try:
            data, digest = _custom_method(form, paths)
            if digest != form['custom_method_sha256']:
                raise ValueError('method changed since preview')
            if not re.fullmatch(r'[A-Za-z0-9._-]{1,180}', run_id) or run_id in ('.', '..'):
                raise ValueError('invalid run ID')
            paths.launch_dir.mkdir(parents=True, exist_ok=True)
            root_fd = os.open(paths.launch_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            methods_fd = run_fd = None
            try:
                try:
                    os.mkdir('method-sources', 0o700, dir_fd=root_fd)
                except FileExistsError:
                    pass
                methods_fd = os.open('method-sources', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_fd)
                os.mkdir(run_id, 0o700, dir_fd=methods_fd)
                run_fd = os.open(run_id, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=methods_fd)
                filename = _snapshot_filename(form['method'], digest)
                fd = os.open(filename, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=run_fd)
                with os.fdopen(fd, 'wb') as stream:
                    stream.write(data)
                    stream.flush()
                    os.fsync(stream.fileno())
            finally:
                if run_fd is not None:
                    os.close(run_fd)
                if methods_fd is not None:
                    os.close(methods_fd)
                os.close(root_fd)
        except (OSError, ValueError):
            return 400, {'error': 'custom-method-unavailable', 'detail': '方法版本不可读取或发生变化；请重新预览。'}
    paths.launch_dir.mkdir(parents=True, exist_ok=True)
    log_path = paths.launch_dir / f"{run_id}.log"
    worker = pathlib.Path(__file__).with_name('launch_worker.py')
    try:
        handle = log_path.open("xb")
    except FileExistsError:
        return 409, {'error': 'launch-id-exists', 'detail': '运行标识已存在，请重新启动以获取新标识。'}
    with handle:
        # Keep the display name out of driver arguments and baseline identity.
        with (paths.launch_dir / f"{run_id}.name.json").open("x", encoding="utf-8") as receipt:
            # Persist only the selection needed by the detached worker, never model credentials.
            selection = {key: form.get(key) for key in ('harness', 'dataset', 'method', 'improver', 'baseline_run')}
            selection['rounds'] = 0 if _single_measurement(form) else int(form['rounds'])
            json.dump({"schema": 1, "run_id": run_id, "experiment_name": experiment_name,
                       "versioning": selection}, receipt, ensure_ascii=False)
        if form.get('record_baseline'):
            baselines.save(paths, run_id, baseline_record)
        spawn([sys.executable, str(worker), str(paths.launch_dir), run_id, '--', *argv],
                         stdout=handle, stderr=subprocess.STDOUT,
                         start_new_session=True, cwd=str(paths.platform), env=environment)
    with paths.launch_log.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                                 "run_id": run_id, "argv": argv, "by": "console /launch.html",
                                 "custom_method_sha256": form.get('custom_method_sha256') or None},
                                ensure_ascii=False) + "\n")
    return 202, {"run_id": run_id, "experiment_name": experiment_name, "argv": argv,
                 "log": str(log_path.relative_to(paths.state_root))}


def scope_preview(form: dict, effective_env: dict, *, catalogue) -> dict:
    """Describe requested scope without loading datasets or contacting model endpoints."""
    single = _single_measurement(form)
    editor_name = "none" if single else form.get("improver")
    selected = next((row for row in catalogue.improvers()
                     if row.get("name") == editor_name and row.get("kind") == "cli"), {})
    kind = selected.get("kind")
    default_model = None if form.get("meta_source", "cli") != "cli" else selected.get("model")
    model = (form.get("improver_model") or default_model or None) if selected else None
    wire = effective_env.get("HG_AGENT_OPENCODE_WIRE")
    task_count = None
    if form.get("dataset") == "demo" and (form.get("sampling") or "all") == "all":
        task_count = next((row.get("train_count") for row in catalogue.adapters()
                           if row.get("name") == "demo" and row.get("kind") == "fixture"), None)
    return {
        "dataset": form.get("dataset"), "side": "train", "split": "declared",
        "sampling": form.get("sampling") or "all", "task_count": task_count,
        "rounds": 0 if single else form.get("rounds"), "trials_per_task": form.get("trials"),
        "jobs": form.get("jobs"),
        "solver": {"backend": effective_env.get("HG_AGENT_BACKEND"),
                   "model": effective_env.get("HG_AGENT_MODEL") or None,
                   **({"wire": wire} if wire else {})},
        "editor": {"method": form.get("method") or "none", "improver": editor_name,
                   "model": model, "kind": kind,
                   "active": False if editor_name == "none" else None},
        # Dataset-specific model use and CLI improver connections are resolved at runtime.
        "environment": None, "judge": None,
    }


def preview(form: dict, *, plan, catalogue, paths=None) -> dict:
    """Preview without receiving credentials in the URL; POST revalidates actual keys."""
    form = {k: v for k, v in form.items() if k not in ("task_api_key", "meta_api_key")}
    code, err = plan.validate(form,
        preview_key_pending=form.get("task_key_present") in (True, "true", "1"),
        preview_meta_key_pending=form.get("meta_key_present") in (True, "true", "1"))
    argv, installation, effective_env = [], None, {}
    if err.get("error") not in ("unsupported-task-backend", "bad-task-wire"):
        try:
            effective_env = plan.environment(form)
            argv, installation = _invocation(form, "rsi10-<UTC>-<dataset>-<improver>-train", plan)
            if code == 200 and form.get('baseline_run'):
                current = baselines.binding(form, effective_env, paths, argv, installation)
                baselines.require_compatible(paths, form['baseline_run'], current)
        except baselines.BaselineRefused as exc:
            code, err = 409, {'error': 'baseline-unavailable', 'detail': str(exc)}
        except LaunchEnvironmentRefused as exc:
            if code == 200:
                code, err = 400, {"error": "bad-task-wire", "detail": str(exc)}
        except InstallationRefused as exc:
            if code == 200:
                code, err = 400, {"error": "installation-unavailable", "detail": str(exc)}
        except (KeyError, TypeError, ValueError, OverflowError, OSError, RuntimeError):
            if code == 200:
                code, err = 400, {"error": "bad-value", "detail": "运行参数不完整或格式不正确"}
    shown_env = {key: ("***" if "KEY" in key else display_base_url(value) if key.endswith("BASE_URL") else value)
                 for key, value in effective_env.items()}
    form = dict(form)
    for field in ("task_base_url", "meta_base_url"):
        if field in form:
            value = str(form[field] or "")
            form[field] = display_base_url(value)
            form[field + "_set"] = bool(value)
            form[field + "_redacted"] = bool(value and not form[field])
    result = {
        "argv": argv,
        "env": shown_env,
        "form": form,
        "preflight": {"ok": code == 200, "status": code, **err},
        "scope": scope_preview(form, effective_env, catalogue=catalogue),
    }
    if installation:
        result["installation"] = {key: installation[key] for key in ("version", "mode", "verified", "sha256")}
    if code == 200 and str(form.get('method') or '').startswith('custom:') and plan.method_identity:
        try:
            custom = plan.method_identity(form)
            result['custom_method_sha256'] = custom[1]
        except (AttributeError, OSError, ValueError):
            pass
    return result
