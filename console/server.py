#!/usr/bin/env python3
"""Console configuration, service composition and loopback HTTP startup.

Public functions retain compatibility delegates to their canonical service
owners. Request-time ports carry configured roots, authorization, settings and
process capabilities; query and explanation caches each have one app owner.

Observation reads stored records without inventing missing scores or costs.
Mutations use explicit launch, candidate, workbench, domain and submission APIs.
The listener is restricted to 127.0.0.1. Existing receipt roots are selected by
HG_CONSOLE_RUNS and are never discovered, created or migrated implicitly.

Supported entrypoints: python3 console/server.py and python3 -m console.server.
Arbitrary-name importlib loading is retained for installed and test consumers.
"""

from __future__ import annotations

import argparse
from collections import OrderedDict
import errno
import hashlib
import importlib.metadata
import json
import os
import pathlib
import shutil
import subprocess
import sys
import re
import threading
import time
import urllib.error
import urllib.request
import sysconfig
from http.server import ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

ROOT = pathlib.Path(__file__).resolve().parent
# Direct-file startup and spec-loaded callers share the package import path.
if not __package__:
    sys.path.insert(0, str(ROOT.parent))

from console.common import settings as console_settings
from console.common.path_policy import within
from console.common.serialization import human_bytes, json_safe
from console.experiments import artifact_catalogue, baselines, catalogue, custom_methods, launch, launch_logs, model_services
from console.harness import assistant_drivers, candidate_trial, candidates, snapshot_restore, version_library, version_view, workbench
from console.runs import comparison, explanation, health, run_query, snapshots
from console.runs.record_reader import (
    as_int, as_num, calls_per_task, dir_count, model_in_loop, pool_of, pretty, read_curve, read_json,
    run_row, split_id,
)
from console.submission import controller as submission_controller
from console.web import routes as http_routes, submission as submission_http, transport as http_transport
from harnessgrad.plugins import catalog as plugin_catalog
from harnessgrad.plugins.library import parse_reference as parse_plugin_reference

# Composition binds configured roots and authorization at request time.
_run_queries = run_query.RunQueryService()
_plugin_catalog_refresh = plugin_catalog.OfficialCatalogRefresh()
boot_time = run_query.boot_time
kind_counts = run_query.kind_counts
method_of_run = run_query.method_of_run
_task_of = run_query._task_of
_valid_history_range = run_query._valid_history_range
HISTORY_MAX_ROUNDS = run_query.HISTORY_MAX_ROUNDS
HISTORY_MAX_ROUND_NUMBER = run_query.HISTORY_MAX_ROUND_NUMBER
_round_snapshot_path = snapshots._round_snapshot_path
COVERAGE_EXCLUDED = comparison.COVERAGE_EXCLUDED
COVERAGE_METHODS = comparison.COVERAGE_METHODS
COVERAGE_POOL_SIZES = comparison.COVERAGE_POOL_SIZES
POOLS = comparison.POOLS
_CKPT = comparison._CKPT
_EVAL_EXAM = comparison._EVAL_EXAM
_STAMP = comparison._STAMP
_STUDY = comparison._STUDY
_cell_valid = comparison._cell_valid
_coverage_cell = comparison._coverage_cell
_coverage_verdict = comparison._coverage_verdict
_measure = comparison._measure
_stamp_coverage = comparison._stamp_coverage
pick_study = comparison.pick_study
stamp_of = comparison.stamp_of
study_candidates = comparison.study_candidates

display_base_url = console_settings.display_base_url
SETTINGS_SIDES = console_settings.SETTINGS_SIDES
SETTINGS_ALIASES = console_settings.SETTINGS_ALIASES


def _settings_store():
    from eval.service.web_gateway import validate_proxy_url

    return console_settings.SettingsStore(SETTINGS, LLM_CONFIG, os.environ,
                                          validate_proxy_url=validate_proxy_url)


def _launch_catalogue():
    return catalogue.LaunchCatalogue(adapters, base_harnesses, improvers, task_models, method_catalogue)


def _launch_paths():
    return launch.LaunchPaths(DRIVER, PLATFORM, PLATFORM_ROOT / 'methods', RUNS, STATE_ROOT,
                             LAUNCH_DIR, LAUNCH_LOG, BUDGET_DIR, EXTERNAL_STATE, ROOT.parent, CANDIDATES,
                             STATE_ROOT / 'methods', lambda ref: version_library.resolve(STATE_ROOT, ref))


def _managed_launch(form):
    return isinstance(form, dict) and (form.get('task_source') == 'vllm' or
        (form.get('meta_source') == 'vllm' and not launch._single_measurement(form)))


def _invocation_port(*, preview=False, services=None):
    effective_env = None

    def environment(form):
        # A preview or start owns one configuration snapshot, including the wire
        # used in the installation fingerprint and passed to the driver.
        nonlocal effective_env
        if effective_env is None:
            result = launch_env(form)
            if form.get('task_source') == 'vllm':
                if services is None:
                    raise model_services.ServiceError('Local model service is unavailable.')
                result['HG_AGENT_API_KEY'] = services.credentials(form)
            if form.get('meta_source') == 'vllm' and not launch._single_measurement(form):
                if services is None:
                    raise model_services.EditorServiceError('Local editor service is unavailable.')
                result['HG_METHOD_API_KEY'] = services.editor.credentials(form)
            effective_env = result
        return effective_env

    def validate(form, **kwargs):
        if preview:
            kwargs["preview"] = True
        if _managed_launch(form):
            if problem := launch._field_types(form):
                return problem
            try:
                environment(form)
            except model_services.ServiceError as exc:
                editor = isinstance(exc, model_services.EditorServiceError)
                return 409, {'error': 'editor-service-not-ready' if editor else 'service-not-ready', 'detail': str(exc)}
            return guard_launch(form, resolve_environment=environment, **kwargs)
        if form.get("harness") == "opencode":
            return guard_launch(form, resolve_environment=environment, **kwargs)
        return guard_launch(form, **kwargs)

    return launch.InvocationPort(validate, launch_argv, environment,
                                 lambda form: launch._custom_method(form, _launch_paths()),
                                 lambda form: _installed_harness(
                                     form, environment=environment(form), preview=preview))


def _harness_install_root():
    from tools import install_harness
    custom = os.environ.get("HG_CONSOLE_HARNESS_INSTALL_ROOT")
    return (pathlib.Path(custom).expanduser().resolve() if custom else install_harness.default_root()), bool(custom)


_installation_previews = OrderedDict()
_installation_previews_lock = threading.Lock()


def _installed_harness(form, *, environment=None, preview=False):
    from tools import install_harness
    from tools.harness_setup import installation_store
    name = form["harness"]
    if name not in installation_store.MODES:
        return None
    if environment is None:
        environment = launch_env(form)
    root, custom = _harness_install_root()
    mode, version = form.get("harness_mode") or "", form.get("harness_version") or ""
    ambient = dict(os.environ)
    if preview:
        # The launch form only overrides backend, model connection and OpenCode wire.
        # The connection is validated separately and does not select an installation.
        ambient_sha = hashlib.sha256(json.dumps(ambient, sort_keys=True).encode()).digest()
        key = (root, custom, name, mode, version, ambient_sha,
               environment.get("HG_AGENT_BACKEND"), environment.get("HG_AGENT_OPENCODE_WIRE"))
        with _installation_previews_lock:
            previous = _installation_previews.pop(key, None)
            if previous is not None and form.get("installation_sha256") == previous["sha256"]:
                _installation_previews[key] = previous
                return previous

    selected = installation_store.select(root, name, mode, version,
        verified_versions=install_harness.verified_versions, version_key=install_harness._version_key,
        env={**ambient, **environment}, custom_root=custom)
    if preview:
        with _installation_previews_lock:
            _installation_previews[key] = selected
            if len(_installation_previews) > 32:
                _installation_previews.popitem(last=False)
    return selected

CANDIDATE_NAME = candidates.CANDIDATE_NAME
CandidateReadError = candidates.CandidateReadError
valid_workbench_candidate_name = candidates.valid_workbench_candidate_name
_candidate_record_source = candidates._candidate_record_source


def _candidate_store():
    limits = candidates.CandidateLimits(CANDIDATE_FILE_MAX_BYTES, SELECTION_MAX_BYTES,
        SELECTION_MAX_LINES, CANDIDATE_SAVE_MAX_SOURCE_BYTES, CANDIDATE_SAVE_MAX_OVERLAY_BYTES)
    return candidates.CandidateStore(CANDIDATES, BASE_HARNESS, limits=limits,
        ledger=_candidate_ledger_module, fingerprint=_candidate_tree_sha)

ASSISTANT_KINDS = workbench.ASSISTANT_KINDS

_explanation_cache = explanation.ExplainCache()
EXPLAIN_ENV = explanation.EXPLAIN_ENV
EXPLAIN_EVENT_TYPES = explanation.EXPLAIN_EVENT_TYPES
EXPLAIN_LAST_EVENTS = explanation.EXPLAIN_LAST_EVENTS
EXPLAIN_PATCH_BYTES = explanation.EXPLAIN_PATCH_BYTES
EXPLAIN_RANGE_SYSTEM = explanation.EXPLAIN_RANGE_SYSTEM
EXPLAIN_SYSTEM = explanation.EXPLAIN_SYSTEM
EXPLAIN_TIMEOUT_S = explanation.EXPLAIN_TIMEOUT_S
EXPLAIN_ZERO_TASKS = explanation.EXPLAIN_ZERO_TASKS
ExplainNoPatch = explanation.ExplainNoPatch
ExplainUpstream = explanation.ExplainUpstream
_clip = explanation._clip
_compact_event = explanation._compact_event
_explain_cache_key = explanation._explain_cache_key
_parse_explain_reply = explanation._parse_explain_reply
_read_jsonl_tail = explanation._read_jsonl_tail
_redact = explanation._redact
_sha = explanation._sha
explain_prompt = explanation.explain_prompt
explain_range_prompt = explanation.explain_range_prompt


def _explain_inputs():
    limits = explanation.InputLimits(EXPLAIN_PATCH_BYTES, EXPLAIN_ZERO_TASKS,
                                     EXPLAIN_LAST_EVENTS, frozenset(EXPLAIN_EVENT_TYPES))
    return explanation.ExplainInputBuilder(read_curve=read_curve, read_json=read_json,
                                           verdict=_verdict, limits=limits)


def _explain_service():
    return explanation.ExplainService(lookup=find_run, config=explain_config, chat=_chat_completion,
                                      cache_get=_explain_cache_get, cache_put=_explain_cache_put)

_submission_controller = submission_controller.SubmissionController()

MANIFEST_KEYS = artifact_catalogue.MANIFEST_KEYS
_KIND_RE = artifact_catalogue._KIND_RE
_SPLIT_RE = artifact_catalogue._SPLIT_RE
_deviation_items = artifact_catalogue._deviation_items
_size_of = artifact_catalogue._size_of


def _artifacts():
    roots = artifact_catalogue.ArtifactRoots(PLATFORM, BASE_HARNESS, BASE_HARNESSES, DATASETS_DIR)
    limits = artifact_catalogue.TextLimits(METHOD_FILE_BYTES, METHOD_FILE_LINES,
                                          PANEL_FILE_BYTES, PANEL_FILE_LINES)
    return artifact_catalogue.ArtifactCatalogue(roots, limits, skip_dirs=SKIP_DIRS)

def _submission_endpoints():
    return submission_http.SubmissionEndpoints(
        base_environment=os.environ,
        _submission_backend=_submission_backend,
        _submission_reject=_submission_reject,
        load_settings=load_settings,
        submission_env=submission_env,
        submission_form=submission_form,
        submission_length=submission_length,
        submission_origin=submission_origin,
        submission_query=submission_query,
        submission_service=submission_service,
    )


def _evidence_export(manifest):
    if str(ROOT.parent) not in sys.path:
        sys.path.insert(0, str(ROOT.parent))
    from console.runs import evidence_service
    return evidence_service.execute(RUNS, manifest, is_export=True)


def _domain_installed_source(name, environment):
    from tools.harness_setup import installation_store

    for mode in installation_store.MODES.get(name, ()):
        try:
            installation = _installed_harness({"harness": name, "harness_mode": mode}, environment=environment)
            argv = installation["argv"]
            return pathlib.Path(argv[argv.index("--harness-path") + 1])
        except (OSError, TypeError, ValueError, KeyError, IndexError):
            continue
    return None


def _domain_installed_selection(name, version, environment, *, validate=True):
    from tools import install_harness
    from tools.harness_setup import installation_store

    root, _ = _harness_install_root()
    installation = installation_store.read(
        root, name, "fixed", version, approved=version in install_harness.verified_versions(name, "fixed"))
    if not validate:
        return {"path": str(installation.path)}

    from harnessgrad.core.source_tree import identity
    from harnessgrad.customization.workflow.contracts import digest

    runtime = installation.validate({**os.environ, **environment})
    base_sha256 = identity(installation.path)
    binding = [name, version, installation.adapter_version, installation.verified,
               str(installation.path), runtime, base_sha256]
    return {"path": str(installation.path), "version": version, "adapter_version": installation.adapter_version,
            "verified": installation.verified, "sha256": digest(binding), "base_sha256": base_sha256}


def _domain_installation_catalogue(names):
    from tools import install_harness
    from tools.harness_setup import installation_store

    root, _ = _harness_install_root()
    return installation_store.catalogue(root, names, install_harness.verified_versions,
                                        install_harness._version_key, include_adapter_version=True)


def _domain_workflow():
    if str(ROOT.parent) not in sys.path:
        sys.path.insert(0, str(ROOT.parent))
    from console.customization.workflow import DomainWorkflow
    return DomainWorkflow(DOMAIN_RUNS, PLATFORM_ROOT, os.environ,
                          installed_source=_domain_installed_source,
                          installed_selection=_domain_installed_selection,
                          installation_catalogue=_domain_installation_catalogue,
                          load_domain_models=load_settings,
                          plugin_catalog_feed=lambda env: _plugin_catalog_refresh.list_plugins(
                              plugin_catalog.library_path(env=env), online=not plugin_catalog.offline_mode(env)))


def _plugin_library():
    from console.customization.workflow import operator_environment

    env = operator_environment(os.environ, platform=PLATFORM_ROOT)
    location = env.get('HG_PLUGIN_LIBRARY')
    path = PLATFORM_ROOT / pathlib.Path(location).expanduser() if location else None
    root = plugin_catalog.library_path(path, env=env)
    return root, env.get('HG_PLUGIN_CATALOG_OFFLINE') != '1'


def _plugins(*, force=False, status_only=False):
    root, online = _plugin_library()
    if status_only:
        return [], _plugin_catalog_refresh.is_refreshing(root)
    return _plugin_catalog_refresh.list_plugins(root, online=online, force=force)


def _plugin_detail(ref):
    root, _ = _plugin_library()
    return plugin_catalog.plugin_detail(root, ref)


def _read_endpoints():
    return (
        (http_routes.model_service_get, None),
        (http_routes.domain_get, _domain_workflow),
        (http_routes.plugins_get, _plugins),
        (http_routes.plugin_detail_get,
         http_routes.PluginDetailGetEndpoints(parse_reference=parse_plugin_reference, get_detail=_plugin_detail)),
        (http_routes.workbench_capabilities_get,
         http_routes.WorkbenchCapabilitiesEndpoints(capabilities=workbench_capabilities)),
        (http_routes.query_collection_get,
         http_routes.QueryCollectionGetEndpoints(all_rows=all_rows, api_compare=api_compare,
                                                 api_coverage=api_coverage, api_health=api_health)),
        (http_routes.library_get, lambda *ids, **options: version_view.read(STATE_ROOT, *ids, **options)),
        (http_routes.candidate_get,
         http_routes.CandidateGetEndpoints(CANDIDATE_NAME=CANDIDATE_NAME,
                                           harness_candidate_archive=harness_candidate_archive,
                                           harness_candidate_file=harness_candidate_file,
                                           harness_candidates=harness_candidates)),
        (http_routes.launch_log_get,
         http_routes.LaunchLogGetEndpoints(read_log=launch_log, read_baseline=baseline_result)),
        (http_routes.run_history_get,
         http_routes.RunHistoryGetEndpoints(_valid_history_range=_valid_history_range, api_run=api_run,
                                            run_compare=run_compare, run_history=run_history,
                                            run_range_diff=run_range_diff, run_verdicts=run_verdicts)),
        (http_routes.round_get,
         http_routes.RoundGetEndpoints(api_file=api_file, api_round=api_round, api_trace=api_trace,
                                       api_traces=api_traces, find_run=find_run, round_exists=round_exists)),
        (http_routes.configuration_get,
         http_routes.ConfigurationGetEndpoints(launch_form=launch_form, settings_for_ui=settings_for_ui,
                                               editor_defaults=editor_defaults, custom_method_template=custom_method_template)),
        (http_routes.artifact_get,
         http_routes.ArtifactGetEndpoints(api_adapters=api_adapters, api_base=api_base,
                                          api_base_file=api_base_file,
                                          api_base_harness_file=api_base_harness_file,
                                          api_base_harnesses=api_base_harnesses, api_method=api_method,
                                          api_method_file=api_method_file, api_methods=api_methods,
                                          api_protocol=api_protocol)),
        (http_routes.method_refusals_get, None),
    )


def _write_endpoints(services=None):
    return (
        (http_routes.model_service_post, model_services.model_ids),
        (http_routes.domain_post, _domain_workflow),
        (http_routes.evidence_post,
         http_routes.EvidencePostEndpoints(evidence_export=_evidence_export)),
        (http_routes.launch_preview_post,
         http_routes.LaunchPreviewPostEndpoints(launch_preview=lambda f: launch_preview(f, services=services)
                                                   if _managed_launch(f) else launch_preview(f))),
        (http_routes.custom_method_post,
         http_routes.CustomMethodPostEndpoints(create=create_custom_method)),
        (http_routes.explain_post,
         http_routes.ExplainPostEndpoints(api_explain=api_explain, api_explain_range=api_explain_range)),
        (http_routes.library_post, lambda body: version_library.register(STATE_ROOT, body, find_run=find_run,
             bases=BASE_HARNESSES, candidates=CANDIDATES, allowed_bases=base_harnesses)),
        (http_routes.candidate_post,
         http_routes.CandidatePostEndpoints(harness_candidate_from_round=harness_candidate_from_round,
                                            harness_candidate_save=harness_candidate_save,
                                            harness_candidate_trial=harness_candidate_trial)),
        (http_routes.workbench_post,
         http_routes.WorkbenchPostEndpoints(valid_workbench_candidate_name=valid_workbench_candidate_name,
                                            read_selection=read_selection, workbench_edit=workbench_edit)),
        (http_routes.settings_post,
         http_routes.SettingsPostEndpoints(SETTINGS_SIDES=SETTINGS_SIDES, domain_model_sides=console_settings.DOMAIN_MODEL_SIDES,
                                          load_settings=load_settings,
                                           probe_endpoint=probe_endpoint, probe_domain_model=probe_domain_model,
                                           save_settings=save_settings,
                                           settings_for_ui=settings_for_ui)),
        (http_routes.launch_start_post,
         http_routes.LaunchStartPostEndpoints(api_launch=lambda f: api_launch(f, services=services)
                                               if _managed_launch(f) else api_launch(f))),
    )


STATIC = ROOT / "static"
# Installed distributions keep mutable state outside the package tree. Editable
# checkouts retain their historical paths unless explicitly configured otherwise.
def _installed_distribution() -> bool:
    """Identify the distribution owning this file, including --user/--target installs."""
    try:
        for dist in importlib.metadata.distributions(path=[str(ROOT.parent)]):
            if (dist.metadata.get("Name", "").lower().replace("_", "-") == "harnessgrad"
                    and any(str(item) == "console/server.py" and
                            pathlib.Path(dist.locate_file(item)).resolve() == pathlib.Path(__file__).resolve()
                            for item in (dist.files or ()))):
                return True
    except (OSError, ValueError):
        pass
    install_dirs = (sysconfig.get_path("purelib"), sysconfig.get_path("platlib"))
    return any(ROOT.resolve().is_relative_to(pathlib.Path(p).resolve()) for p in install_dirs if p)


INSTALLED = _installed_distribution()
EXTERNAL_STATE = INSTALLED or bool(os.environ.get("HG_CONSOLE_STATE_ROOT"))
_state_base = pathlib.Path(os.environ.get("XDG_STATE_HOME") or
                           pathlib.Path.home() / ".local" / "state").expanduser()
STATE_ROOT = pathlib.Path(os.environ.get("HG_CONSOLE_STATE_ROOT") or
                          (_state_base / "harnessgrad" / "console" if INSTALLED else ROOT)).expanduser().resolve()
# The console is portable: its platform is the checkout containing this module.  Runs are
# deliberately external state; operators can bind an existing receipt tree explicitly via
# HG_CONSOLE_RUNS, while a fresh install gets a conventional per-user location (never
# created or populated implicitly).
DEFAULT_RUNS = pathlib.Path.home() / ".local" / "share" / "harnessgrad" / "runs"
RUNS = pathlib.Path(os.environ.get("HG_CONSOLE_RUNS", str(DEFAULT_RUNS)))
DOMAIN_RUNS = pathlib.Path(os.environ.get("HG_CONSOLE_DOMAIN_RUNS") or
                           ((STATE_ROOT if EXTERNAL_STATE else _state_base / "harnessgrad" / "console")
                            / "domain-runs")).expanduser()
PLATFORM_ROOT = ROOT.parent
PLATFORM = pathlib.Path(os.environ.get("HG_CONSOLE_PLATFORM", str(PLATFORM_ROOT)))
SKIP_DIRS = {"__pycache__", ".git", ".state"}
MAX_FILE_BYTES = 400_000
# Method-source display limits; capped reads explicitly report truncation.
METHOD_FILE_BYTES = 120_000
METHOD_FILE_LINES = 2_000
# File-panel display limits are independent of record and candidate read limits.
PANEL_FILE_BYTES = 200_000
PANEL_FILE_LINES = 1_200
BASE_HARNESS = PLATFORM / "base_harness" / "loop"
BASE_HARNESSES = PLATFORM / "base_harness"
DATASETS_DIR = PLATFORM / "data" / "datasets"
LIST_TTL_S = 2.0


# Read-query composition.


def live_drivers() -> dict[str, dict]:
    return run_query.live_drivers()


def all_rows(force: bool = False) -> list[dict]:
    rows = _run_queries.all_rows(RUNS, live_drivers=live_drivers, force=force,
                                 ttl=LIST_TTL_S, clock=time.time)
    extra = launch_logs.orphan_rows(LAUNCH_DIR, {row['id'] for row in rows}, live_drivers())
    return sorted((launch_logs.with_launch_info(row, LAUNCH_DIR) for row in [*rows, *extra]),
                  key=lambda row: row.get('mtime_s') or 0, reverse=True)


def find_run(run_id: str) -> pathlib.Path | None:
    if not re.fullmatch(r"[A-Za-z0-9._-]+", run_id or "") or run_id in (".", ".."):
        return None
    path = RUNS / run_id
    try:
        if path.parent.resolve() != RUNS.resolve() or not path.is_dir():
            return None
    except OSError:
        return None
    return path


# Launch configuration and compatibility delegates.
#: The launcher generates a unique run ID and appends a launch record. Shared
#: resource coordination uses the deployment's shared slot directory.
LAUNCH_DIR = STATE_ROOT / ".launch"
LAUNCH_LOG = STATE_ROOT / ".launch-log.jsonl"
# One explicitly configured external lease directory coordinates direct launches
# and submissions. No machine-specific path is silently selected.
BUDGET_DIR = pathlib.Path(os.environ['HG_CONSOLE_BUDGET_DIR']).expanduser() if os.environ.get('HG_CONSOLE_BUDGET_DIR') else None
# Default to one shared evaluation slot. Explicit settings must still agree
# with every process using the same directory.
BUDGET_CAPACITY = os.environ.get('HG_CONSOLE_BUDGET_CAPACITY', '1')
DRIVER = PLATFORM / "driver.py"


def budget_capacity() -> int:
    return launch.parse_capacity(BUDGET_CAPACITY)


def python_supported() -> bool:
    return launch.python_supported()


def adapters() -> list[dict]:
    rows = catalogue.adapters(PLATFORM)
    # Only the bundled offline fixture publishes a static count here. Do not
    # import a user-supplied dataset or call an adapter to generate a preview.
    if PLATFORM.resolve() == PLATFORM_ROOT.resolve():
        for row in rows:
            if row.get("name") == "demo" and row.get("kind") == "fixture":
                from data.demo import SPLIT
                row["train_count"] = len(SPLIT["train"])
    return rows


def base_harnesses() -> list[str]:
    return catalogue.base_harnesses(PLATFORM)


def task_models() -> list[str]:
    return catalogue.task_models(PLATFORM, load_settings=load_settings)


def improvers() -> list[dict]:
    registry = os.environ.get("HG_IMPROVER_CONFIG")
    return catalogue.improvers(PLATFORM, registry_path=PLATFORM / pathlib.Path(registry).expanduser() if registry else None)


def procfs_readable() -> bool:
    return launch.procfs_readable()


def live_drivers_by_run() -> dict[str, dict]:
    return launch.live_drivers_by_run()


# Legacy endpoint configuration path; settings.py owns loading and redaction.
LLM_CONFIG = STATE_ROOT / ".local" / "llm.json"
# Solver, editor and assistant endpoint roles remain separate.
SETTINGS = STATE_ROOT / ".local" / "settings.json"

# Endpoint aliases and persistence rules belong to settings.py.


def load_settings() -> dict:
    return _settings_store().read()


def save_settings(payload: dict) -> dict:
    return _settings_store().write(payload)


def settings_for_ui() -> dict:
    from console.customization.model_probe import model_status, native_search_status
    from harnessgrad.customization.workflow.contracts import WEB_PROXY_ENV
    from harnessgrad.customization.workflow.research import search_providers, search_settings

    settings = load_settings()
    result = console_settings.redacted(settings)
    try:
        env = _domain_workflow().model_environment(saved_models=settings)
    except (OSError, ValueError):
        env = {}
    if WEB_PROXY_ENV in env:
        result[console_settings.CUSTOMIZATION_WEB_PROXY_SETTING] = {'url': env[WEB_PROXY_ENV]}
    search_setting = console_settings.CUSTOMIZATION_WEB_SEARCH_SETTING
    result[search_setting] = {
        **search_settings(env),
        'source': 'console' if search_setting in settings else 'server',
        'providers': search_providers(),
    }
    result['domain_models'] = model_status(env, settings)
    result['native_search'] = native_search_status(env)
    wire_api = env.get('HG_CUSTOMIZATION_PI_WIRE_API', 'openai-completions')
    if wire_api in console_settings.CUSTOMIZATION_WIRE_APIS:
        result['customization']['wire_api'] = wire_api
    return result


def probe_domain_model(side: str, body: dict) -> tuple[int, dict]:
    from console.customization.model_probe import probe_role

    return probe_role(_domain_workflow(), load_settings(), side, body)


def probe_endpoint(base_url: str, api_key: str) -> dict:
    return console_settings.probe_endpoint(base_url, api_key)

def method_catalogue() -> list[dict]:
    return catalogue.method_catalogue(PLATFORM_ROOT)


def editor_defaults(editor: str) -> dict:
    """Inspect the host's CLI defaults independently of the solver, without contacting a model."""
    from console.experiments import editor_preflight

    problem = editor_preflight.check(editor, "", DRIVER)
    return {"ok": False, "error": problem[1]["error"]} if problem else {"ok": True}


def launch_form() -> dict:
    from tools import install_harness
    from tools.harness_setup import installation_store
    result = launch.describe(_launch_catalogue(), load_settings=load_settings, pools=POOLS)
    root, _ = _harness_install_root()
    result["installations"] = installation_store.catalogue(
        root, result["harnesses"], install_harness.verified_versions, install_harness._version_key)
    result['candidates'] = [{'name': row['dir']} for row in harness_candidates().get('rows', [])]
    try:
        result['library_versions'] = version_library.launch_choices(STATE_ROOT)
    except (OSError, ValueError, KeyError, TypeError):
        result.update(library_versions=[], library_unavailable=True)
    result['methods'] += [{**row, 'name': 'custom:' + row['name']} for row in
                          custom_methods.list_methods(STATE_ROOT / 'methods')]
    return result


def custom_method_template():
    path = PLATFORM_ROOT / 'examples' / 'method-template' / 'run.py'
    try:
        return {'source': path.read_text(encoding='utf-8')}
    except OSError:
        return {'source': '', 'error': 'template-unavailable'}


def create_custom_method(name, source):
    if launch.platform.system() != 'Linux':
        return 503, {'error': 'unsupported-platform', 'detail':
                     '自定义方法的安全保存与运行需要 Linux；请使用 Linux 主机或虚拟机。'}
    state = STATE_ROOT.resolve()
    platform_root = PLATFORM_ROOT.resolve()
    if not EXTERNAL_STATE or state == platform_root or state in platform_root.parents or platform_root in state.parents:
        return 503, {'error': 'external-state-required', 'detail':
                     '自定义方法需要平台目录以外的私有 HG_CONSOLE_STATE_ROOT；设置后重启 Console。'}
    try:
        digest = custom_methods.create(STATE_ROOT / 'methods', name, source)
    except FileExistsError:
        return 409, {'error': 'method-exists', 'detail': '请使用新名称保存另一个版本。'}
    except (OSError, ValueError, UnicodeError) as error:
        return 400, {'error': 'invalid-method', 'detail': str(error)}
    return 201, {'name': name, 'sha256': digest}


def launch_log(run_id: str):
    return launch_logs.read(run_id, directory=LAUNCH_DIR, environment=os.environ,
                            settings=load_settings())


def launch_argv(form: dict, run_id: str, *, installation=None) -> list[str]:
    if installation is None:
        installation = _installed_harness(form)
    return launch.build_argv(form, run_id, paths=_launch_paths(), budget_capacity=budget_capacity,
                             installation=installation)


def launch_env(form: dict) -> dict:
    env = launch.build_environment(form, load_settings=load_settings)
    if form.get("harness") != "opencode" or env["HG_AGENT_BACKEND"] != "openai":
        return env
    from base_harness.opencode import opencode_runtime
    from harnessgrad.env_file import read_env_file, reviewed_environment_only
    key = "HG_AGENT_OPENCODE_WIRE"
    try:
        source = os.environ
        if key not in source and not reviewed_environment_only():
            source = read_env_file(DRIVER.parent / ".env")
        env[key] = opencode_runtime.execution_wire(source)
    except (OSError, UnicodeError) as exc:
        raise launch.LaunchEnvironmentRefused("Cannot read the driver's .env for the OpenCode model protocol.") from exc
    except ValueError as exc:
        raise launch.LaunchEnvironmentRefused(str(exc)) from exc
    return env


def new_run_id(form: dict) -> str:
    return launch.new_run_id(form)


def guard_launch(form: dict, *, preview_key_pending: bool = False, preview_meta_key_pending: bool = False,
                 resolve_environment=None, preview=False) -> tuple[int, dict]:
    code, fields = launch.validate_launch_request(form, paths=_launch_paths(), catalogue=_launch_catalogue(),
        python_supported=python_supported, sandbox_supported=sandbox_supported,
        budget_capacity=budget_capacity, launch_env=resolve_environment or launch_env,
        preview_key_pending=preview_key_pending, preview_meta_key_pending=preview_meta_key_pending)
    if code == 200:
        code, fields = dataset_runtime_preflight(form["dataset"])
    if code == 200 and form.get("harness") == "loop":
        return _preview_loop_runtime() if preview else loop_runtime_preflight()
    return code, fields


def dataset_runtime_preflight(dataset: str) -> tuple[int, dict]:
    """Inspect declared dependencies without loading tasks, installing or starting a service."""
    from data.scaffolds.registry import execution_runtime_name
    from harnessgrad.datasets import runtime

    try:
        execution = execution_runtime_name(dataset)
        missing = []
        if execution and not runtime.check_execution(execution)["present"]:
            missing.append("execution")
        if runtime.descriptor(dataset) is not None and not runtime.check(dataset)["present"]:
            missing.append("provider")
    except (OSError, SyntaxError, ValueError, RuntimeError):
        return 400, {"error": "dataset-runtime-invalid",
                     "detail": "Cannot verify the dataset runtime declaration. Check the dataset configuration."}
    if missing:
        commands = [f"python tools/prepare_dataset.py --dataset {dataset} --runtime {profile}"
                    for profile in missing]
        return 400, {"error": "dataset-runtime-unavailable", "prepare_commands": commands,
                     "detail": f"Dataset runtime verification failed for {dataset}. Run " + " then ".join(commands)}
    return 200, {}


# Only share the expensive read-only inspection of this server's built-in Loop.
# A launch always revalidates. Configuration, credentials and budgets are per request.
_loop_preview_lock = threading.Lock()
_loop_preview_until = 0.0


def _preview_loop_runtime():
    global _loop_preview_until
    with _loop_preview_lock:
        if time.monotonic() < _loop_preview_until:
            return 200, {}
        code, fields = loop_runtime_preflight()
        if code == 200 and not fields:
            _loop_preview_until = time.monotonic() + 2.0
        return code, fields


# Quickstart can detect an offline installation failure before serving requests.
REQUIRE_PREPARED_LOOP = False


def loop_runtime_preflight():
    from harnessgrad.orchestration.readiness import native_harness_runtime_check
    check = native_harness_runtime_check(PLATFORM / "base_harness" / "loop")
    if check is None or check.ok:
        return 200, {}
    if check.required:
        return 400, {"error": "loop-runtime-invalid", "detail": check.detail}
    if REQUIRE_PREPARED_LOOP:
        return 400, {"error": "loop-runtime-not-ready", "detail": "Loop offline setup failed. Prepare the runtime and retry."}
    if not shutil.which("uv"):
        return 400, {"error": "loop-runtime-unavailable",
                     "detail": "Loop 运行环境尚未准备，且缺少 uv。Install uv and prepare the Loop runtime."}
    return 200, {"warning": "loop-runtime-unprepared"}


def sandbox_supported():
    from harnessgrad.orchestration.readiness import sandbox_check
    return sandbox_check(required=True)


def api_launch(form: dict, *, services=None) -> tuple[int, dict]:
    def start(spawn):
        return launch.start(form, paths=_launch_paths(), catalogue=_launch_catalogue(),
                            plan=_invocation_port(services=services), make_run_id=new_run_id,
                            spawn=spawn, base_environment=os.environ)
    if services is not None and _managed_launch(form):
        with services.lock:
            try:
                return start(lambda *args, **kwargs: services.spawn_run(form, *args, **kwargs))
            except model_services.ServiceError as exc:
                editor = isinstance(exc, model_services.EditorServiceError)
                return 409, {'error': 'editor-service-not-ready' if editor else 'service-not-ready', 'detail': str(exc)}
    return start(subprocess.Popen)


def launch_scope_preview(form: dict, effective_env: dict) -> dict:
    return launch.scope_preview(form, effective_env, catalogue=_launch_catalogue())


def launch_preview(form: dict, *, services=None) -> dict:
    return launch.preview(form, plan=_invocation_port(preview=True, services=services), catalogue=_launch_catalogue(), paths=_launch_paths())


def baseline_result(run_id):
    try:
        return baselines.result(_launch_paths(), run_id)
    except baselines.BaselineRefused:
        return None


def api_health() -> dict:
    live, rows = live_drivers(), all_rows()
    _base, _model, _key, missing = explain_config()
    result = health.describe(live, rows, runs=RUNS, explain_missing=missing,
                             lookup=find_run, read_json=read_json)
    result['quick_customization'] = bool(os.environ.get('HG_PREVIEW_SOCKET'))
    return result


def api_run(run_id: str) -> dict | None:
    result = _run_queries.api_run(run_id, lookup=find_run, live_drivers=live_drivers)
    if result is not None:
        if baselines.recorded(LAUNCH_DIR, run_id):
            result['baseline_evaluation'] = True
        result['row'] = launch_logs.with_launch_info(result['row'], LAUNCH_DIR)
        return result
    row = next((row for row in launch_logs.orphan_rows(LAUNCH_DIR, set(), live_drivers())
                if row['id'] == run_id), None)
    return ({'row': launch_logs.with_launch_info(row, LAUNCH_DIR), 'rounds': [], 'bad_points': 0, 'curve_state': 'missing',
             'curve_errors': 0, 'method': None, 'meta': {}} if row else None)


def api_round(run_id: str, n: int) -> dict | None:
    return _run_queries.api_round(run_id, n, lookup=find_run, skip_dirs=SKIP_DIRS)


def api_file(run_id: str, n: int, rel: str) -> dict | None:
    return _run_queries.api_file(run_id, n, rel, lookup=find_run, max_file_bytes=MAX_FILE_BYTES)


def _verdict(path: pathlib.Path, task_id: str, n: int) -> dict:
    return _run_queries._verdict(path, task_id, n)


def round_exists(path: pathlib.Path, n: int) -> bool:
    return _run_queries.round_exists(path, n)


def api_traces(run_id: str, n: int) -> dict | None:
    return _run_queries.api_traces(run_id, n, lookup=find_run, live_drivers=live_drivers)


def api_trace(run_id: str, n: int, name: str) -> dict | None:
    return _run_queries.api_trace(run_id, n, name, lookup=find_run)


def _method_dir(name: str) -> pathlib.Path | None:
    return _artifacts()._method_dir(name)


def _method_files(d: pathlib.Path) -> list[dict]:
    return _artifacts()._method_files(d)


def _method_row(d: pathlib.Path) -> dict | None:
    return _artifacts()._method_row(d)


def api_methods() -> list[dict]:
    return _artifacts().api_methods()


def api_method(name: str) -> dict | None:
    return _artifacts().api_method(name)


def _read_text_capped(target: pathlib.Path, rel: str,
                      max_bytes: int = METHOD_FILE_BYTES,
                      max_lines: int = METHOD_FILE_LINES) -> dict | None:
    return _artifacts()._read_text_capped(target, rel, max_bytes=max_bytes, max_lines=max_lines)


def api_method_file(name: str, rel: str) -> dict | None:
    return _artifacts().api_method_file(name, rel)


def api_protocol() -> dict:
    return _artifacts().api_protocol()


def api_base() -> dict:
    return _artifacts().api_base()


def api_base_file(rel: str) -> dict | None:
    return _artifacts().api_base_file(rel)


#: `harness.json` 里跟"这是什么起点"有关的字段。其余的（install/backend 的细节）
#: 不是这一步要回答的问题，不搬上屏。


def _base_harnesses_root() -> pathlib.Path:
    return _artifacts()._base_harnesses_root()


def _base_harness_dirs() -> list[pathlib.Path]:
    return _artifacts()._base_harness_dirs()


def _safe_rel_files(root: pathlib.Path) -> list[dict]:
    return _artifacts()._safe_rel_files(root)


def api_base_harnesses() -> dict:
    return _artifacts().api_base_harnesses()


def _base_harness_dir(name: str) -> pathlib.Path | None:
    return _artifacts()._base_harness_dir(name)


def api_base_harness_file(name: str, rel: str) -> dict | None:
    return _artifacts().api_base_harness_file(name, rel)


def api_adapters() -> dict:
    return _artifacts().api_adapters()


# Comparison and coverage compatibility delegates.
def eval_index(rows: list[dict], dataset: str) -> dict:
    return comparison.eval_index(rows, dataset, runs=RUNS)


def api_compare(method: str, dataset: str = "") -> dict:
    return comparison.api_compare(method, dataset, rows=all_rows(), runs=RUNS)


def _coverage_eval_index() -> dict:
    return comparison._coverage_eval_index(runs=RUNS)


def _coverage_rounds(stamp: str, method: str) -> tuple[list[int], str | None, str]:
    return comparison._coverage_rounds(stamp, method, runs=RUNS)


def api_coverage() -> dict:
    return comparison.api_coverage(runs=RUNS)


# Explanation limits/prompts/cache mechanics belong to explanation.py.
EXPLAIN_CACHE_DIR = STATE_ROOT / ".cache" / "explain"


# Candidate storage never edits a measured baseline in place.
CANDIDATES = pathlib.Path(os.environ.get("HG_CONSOLE_CANDIDATES",
                                         (STATE_ROOT / "candidates" if EXTERNAL_STATE else PLATFORM_ROOT / "data" / "candidates")))
# Provenance ledger. Round recovery publishes a new candidate without replacing existing edits.
CANDIDATE_INDEX = CANDIDATES / ".sources.json"


def _candidate_tree_sha(root: pathlib.Path) -> dict[str, str]:
    return candidates._candidate_tree_sha(root)


def _candidate_ledger_module():
    return candidates.load_ledger(ROOT / "harness")


def _candidate_sources() -> dict:
    return _candidate_store().sources()


def _remember_candidate(name: str, run_id: str, round_no: int, via: str,
                        target: pathlib.Path, *, source: str | None = None,
                        from_path: pathlib.Path | None = None) -> bool:
    return _candidate_store().remember(name, run_id, round_no, via, target, source=source, from_path=from_path)


def _candidate_reusable(name: str, run_id: str, round_no: int) -> bool:
    return _candidate_store().reusable(name, run_id, round_no)


# Assistant sessions use their own settings role and explicit per-request thread choice.
ASSISTANT_THREADS = pathlib.Path(os.environ.get(
    "HG_CONSOLE_ASSISTANT_THREADS", (STATE_ROOT / ".local" / "assistant-threads.json" if EXTERNAL_STATE else PLATFORM_ROOT / ".local" / "assistant-threads.json")))


def _threads() -> dict:
    return workbench.ThreadStore(ASSISTANT_THREADS).read()


def _remember_thread(candidate: str, thread: str) -> None:
    workbench.ThreadStore(ASSISTANT_THREADS).remember(candidate, thread)


def _assistant_argv(env: dict, thread: str | None = None) -> list[str]:
    return workbench.assistant_argv(env, thread)


def _snapshot(root: pathlib.Path) -> dict[str, str]:
    return workbench.snapshot(root)


def _resolve_assistant_registry(kind, model):
    # The canonical declaration reader performs no CLI/model probes or builds.
    from harnessgrad.improvers import resolver as improver
    return improver.declared_editor_binding(kind, model_override=model, environment=os.environ)


def _assistant_binding(kind, environment, assistant):
    return assistant_drivers.resolve(kind, environment, assistant, registry_resolver=_resolve_assistant_registry)


def workbench_capabilities():
    return assistant_drivers.capabilities(os.environ, load_settings()['assistant'], binding_resolver=_assistant_binding)


def workbench_edit(name: str, instruction: str, selection: str = "", kind: str = "codex", *, new_thread: bool = False) -> tuple[int, dict]:
    request = workbench.WorkbenchRequest(name, instruction, selection, kind, new_thread)
    service = workbench.WorkbenchService(CANDIDATES, threads=workbench.ThreadStore(ASSISTANT_THREADS),
        load_settings=load_settings, binding_resolver=_assistant_binding, run_process=subprocess.run, snapshot=_snapshot)
    return service.edit(request, environment=os.environ)


SELECTION_MAX_BYTES = 1024 * 1024
SELECTION_MAX_LINES = 10000


def _read_candidate_bytes(name: str, path: str, limit: int, *, require_manifest=False):
    return _candidate_store().read_bytes(name, path, limit, require_manifest=require_manifest)


def read_selection(name: str, path: str, first: int, last: int) -> str:
    return _candidate_store().selection(name, path, first, last)


def harness_candidate_archive(name: str) -> tuple[int, bytes | None]:
    return _candidate_store().archive(name, skip_dirs=SKIP_DIRS)


def run_verdicts(run_id: str, round_no: int) -> dict:
    return _run_queries.run_verdicts(run_id, round_no, lookup=find_run)


def run_compare(run_a: str, run_b: str, round_a: int = 0, round_b: int = 0) -> dict:
    return _run_queries.run_compare(run_a, run_b, round_a, round_b, lookup=find_run)


def run_range_diff(run_id: str, first: int, last: int) -> dict:
    return _run_queries.run_range_diff(run_id, first, last, lookup=find_run)


def run_history(run_id: str, upto: int, since: int = 1) -> dict:
    return _run_queries.run_history(run_id, upto, since, lookup=find_run)


def _snapshot_api():
    return snapshots.load(PLATFORM)


def _check_out_snapshot(snapshot_file, target) -> str | None:
    return snapshot_restore.check_out(snapshot_file, target, api=_snapshot_api())


def _round_module(name):
    return candidates.load_module(ROOT / "harness", name)


def harness_candidate_from_round(run_id: str, round_no: int,
                                 replay: bool = False) -> tuple[int, dict]:
    return candidates.materialize_round(run_id, round_no, replay, root=CANDIDATES,
        lookup=find_run, module_loader=_round_module, fingerprint=_candidate_tree_sha, console_root=ROOT)


CANDIDATE_FILE_MAX_BYTES = 2 * 1024 * 1024


def harness_candidate_file(name: str, rel: str) -> dict:
    return _candidate_store().file(name, rel)


def harness_candidates() -> dict:
    return _candidate_store().list()


CANDIDATE_SAVE_MAX_SOURCE_BYTES = 200 * 1024 * 1024
CANDIDATE_SAVE_MAX_OVERLAY_BYTES = 2 * 1024 * 1024


def harness_candidate_save(name: str, files: dict, from_base: bool = True,
                           source: str = "") -> tuple[int, dict]:
    store = _candidate_store()
    if source.startswith('library:'):
        try:
            # This store is private to the request. Never substitute the default
            # baseline when the requested library version is unavailable.
            store.base_harness = version_library.edit_source(STATE_ROOT, source)
        except (ValueError, KeyError, OSError):
            return 409, {'error': 'version-unavailable', 'detail': 'The library version cannot be verified.'}
        return store.save(name, files, from_base=True)
    return store.save(name, files, from_base, source)


def harness_candidate_trial(name: str, dataset: str, run_id: str = "") -> tuple[int, dict]:
    return candidate_trial.trial(name, dataset, run_id, candidates_root=CANDIDATES,
        platform_root=PLATFORM_ROOT, environment=os.environ, run_driver=subprocess.run, parse_json=read_json_str)


def read_json_str(text: str) -> dict:
    try:
        value = json.loads(text)
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}

def explain_config() -> tuple[str, str, str, list[str]]:
    return explanation.explain_config(os.environ)


def _last_events(path: pathlib.Path, n: int) -> list[dict]:
    return _explain_inputs()._last_events(path, n)


def _zero_tasks(path: pathlib.Path, n: int, point: dict) -> list[dict]:
    return _explain_inputs()._zero_tasks(path, n, point)


def build_explain_inputs(path: pathlib.Path, run_id: str, n: int) -> dict:
    return _explain_inputs().build_explain_inputs(path, run_id, n)


def _chat_completion(base_url: str, model: str, api_key: str, system: str, user: str) -> str:
    return explanation._chat_completion(base_url, model, api_key, system, user, timeout_s=EXPLAIN_TIMEOUT_S)


def _explain_cache_path(key: str) -> pathlib.Path:
    return _explanation_cache.path(key, directory=EXPLAIN_CACHE_DIR)


def _explain_remember(key: str, payload: dict) -> None:
    _explanation_cache.remember(key, payload)


def _explain_cache_get(key: str) -> dict | None:
    return _explanation_cache.get(key, directory=EXPLAIN_CACHE_DIR)


def _explain_cache_put(key: str, payload: dict) -> None:
    _explanation_cache.put(key, payload, directory=EXPLAIN_CACHE_DIR)


#: 区间解释的系统提示。和单轮那条的区别只有一件事：单轮问"这一改动了什么"，
#: 区间问"这段时间的改动在往哪个方向走"，并允许它说"证据不足"。


def build_explain_range_inputs(path: pathlib.Path, run_id: str, first: int, last: int) -> dict:
    return _explain_inputs().build_explain_range_inputs(path, run_id, first, last)


def api_explain_range(run_id: str, first: int, last: int, force: bool = False) -> tuple[int, dict]:
    return _explain_service().range(run_id, first, last, force,
        build_explain_range_inputs=build_explain_range_inputs, explain_range_prompt=explain_range_prompt)


def api_explain(run_id: str, n: int, force: bool = False) -> tuple[int, dict]:
    return _explain_service().round(run_id, n, force, read_curve=read_curve,
        build_explain_inputs=build_explain_inputs, explain_prompt=explain_prompt)


def _submission_backend():
    """Load the adjacent service for both standalone CLI and importlib tests."""
    if str(ROOT.parent) not in sys.path:
        sys.path.insert(0, str(ROOT.parent))
    from console.submission import service
    return service


def _submission_reject(code, detail, field=None):
    _submission_backend()._reject(code, detail, field)


def submission_origin(headers, *, port: int) -> None:
    return submission_controller.origin(headers, port=port, reject=_submission_reject)


def submission_length(headers) -> int:
    return submission_controller.length(headers, reject=_submission_reject)


def submission_form(headers, body: bytes) -> tuple[bytes, dict]:
    return submission_controller.form(headers, body, reject=_submission_reject, length=submission_length)


def submission_query(query: dict, *, for_log: bool = False) -> dict:
    return submission_controller.query(query, for_log=for_log, reject=_submission_reject)


def submission_service(httpd):
    paths = submission_controller.SubmissionPaths(PLATFORM, RUNS, BUDGET_DIR)
    return _submission_controller.service(httpd, backend=_submission_backend(), environment=os.environ,
        paths=paths, budget_capacity=budget_capacity,
        liveness=lambda: (procfs_readable(), live_drivers_by_run()), env_resolver=submission_env)


def submission_env(scenario_name, *, settings=None, base_env=None):
    return submission_controller.resolve_environment(scenario_name, platform=PLATFORM,
        backend=_submission_backend(), load_settings=load_settings, environment=os.environ,
        settings=settings, base_env=base_env)


# Thin HTTP composition.
class Handler(http_transport.HttpTransport):
    def _static(self, path: str) -> None:
        return http_transport.static(self, path, root=STATIC)

    def _submission_error(self, exc) -> None:
        return submission_http.error(self, exc, ports=_submission_endpoints())

    def _submission_get(self, parts, query) -> None:
        return submission_http.get(self, parts, query, ports=_submission_endpoints())

    def _submission_post(self) -> None:
        return submission_http.post(self, ports=_submission_endpoints())

    def do_DELETE(self) -> None:
        return submission_http.delete(self, ports=_submission_endpoints())

    def do_GET(self) -> None:
        url = urlparse(self.path)
        parts = [unquote(p) for p in url.path.strip('/').split('/') if p]
        query = parse_qs(url.query)
        if not self._api_guard():
            return
        if parts[:2] == ['api', 'submissions'] or parts == ['api', 'scenarios']:
            return self._submission_get(parts, parse_qs(url.query, keep_blank_values=True))
        if not parts or parts[0] != 'api':
            return self._static(url.path)
        if parts[:2] == ['api', 'preview']:
            from console.customization.preview import dispatch
            return dispatch(self, url.path, url.query)
        if parts == ['api', 'evidence', 'catalog']:
            if url.query:
                return self._error('bad-query', 400)
            if str(ROOT.parent) not in sys.path:
                sys.path.insert(0, str(ROOT.parent))
            from console.runs import evidence_service
            status, payload = evidence_service.execute(RUNS)
            return self._send(payload, status)
        try:
            return http_routes.dispatch_get(self, parts, query, url.query, _read_endpoints())
        except (ValueError, OSError) as exc:
            return self._send({'error': str(exc)}, 500)

    def do_POST(self) -> None:
        url = urlparse(self.path)
        route = url.path.strip('/')
        parts = [unquote(p) for p in url.path.strip('/').split('/') if p]
        if parts and parts[0] == 'api' and not self._api_guard():
            return
        if route == 'api/harness/import':
            return submission_http.import_candidate(self, url, candidates_root=CANDIDATES, ports=_submission_endpoints())
        if route == 'api/submissions':
            if url.query:
                self.close_connection = True
                return self._submission_error(_submission_backend().SubmissionRejected([
                    {'code': 'bad-query', 'detail': 'upload does not accept query fields'}]))
            return self._submission_post()
        if not http_transport.post_framing(self):
            return
        if parts[:2] == ['api', 'preview']:
            from console.customization.preview import dispatch
            return dispatch(self, url.path, url.query)
        server = getattr(self, 'server', None)
        return http_routes.dispatch_post(self, route, url, _write_endpoints(getattr(server, 'model_services', None)))


class ConsoleServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, *args, **kwargs):
        self._console_close_lock = threading.Lock()
        self._console_closed = False
        self.model_services = model_services.ModelServices(STATE_ROOT, os.environ)
        super().__init__(*args, **kwargs)

    def server_close(self):
        with self._console_close_lock:
            if self._console_closed:
                return
            self._console_closed = True
            try:
                self.model_services.close()
                _submission_controller.close(self)
            finally:
                super().server_close()


def main() -> int:
    import signal
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=4460)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()
    # ConsoleServer uses AF_INET; keep its listener on one explicit loopback
    # address, never a wildcard or an externally reachable interface.
    if args.host != '127.0.0.1':
        raise SystemExit('console requires --host 127.0.0.1')
    if not RUNS.is_dir():
        raise SystemExit(
            f"runs root not found: {RUNS} (set HG_CONSOLE_RUNS or provide an existing "
            "receipt directory; the default is not created automatically)"
        )
    preview_parent = os.environ.pop("HG_PREVIEW_PARENT_PID", None)
    if preview_parent:
        # Only the Linux quick-customization launcher owns this child. Arm
        # PR_SET_PDEATHSIG before binding, then close the parent-exit race.
        import ctypes
        if ctypes.CDLL(None).prctl(1, signal.SIGTERM, 0, 0, 0) or os.getppid() != int(preview_parent):
            raise SystemExit("preview launcher unavailable")
    try:
        httpd = ConsoleServer((args.host, args.port), Handler)
    except OSError as exc:
        if exc.errno != errno.EADDRINUSE:
            raise
        raise SystemExit(f"Port {args.port} is already in use. Choose a free port with --port.") from None
    # Route normal service-manager shutdown through server_close(), just like Ctrl+C.
    previous_term = signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        if os.environ.get('HG_CONSOLE_SUBMISSIONS_ROOT'):
            submission_service(httpd).start()
        page = '/launch.html' if BUDGET_DIR else '/'
        print(f"hg-console on http://{args.host}:{httpd.server_port}{page}  (runs={RUNS})", flush=True)
        if preview_parent:
            os.write(3, b"1")
            os.close(3)
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        signal.signal(signal.SIGTERM, previous_term)
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
