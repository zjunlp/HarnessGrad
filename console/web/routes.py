"""Named HTTP endpoint adapters, split by application capability.

Only parsing/status/wire-shape decisions live here. Services are supplied as
explicit endpoint capabilities, never imported from server or a world context.
"""
from __future__ import annotations
import re
from dataclasses import dataclass
from tempfile import TemporaryFile
from typing import Callable
from urllib.parse import parse_qs

UNHANDLED = object()


def domain_get(self, parts, query, raw_query, service):
    if parts[:2] != ["api", "domain"]:
        return UNHANDLED
    if parts[2:] == ["plugin-availability"]:
        fields = {"base", "external", "network"}
        version = query.get("version", [None])
        if (set(query) not in (fields, fields | {"version"})
                or len(query["base"]) != 1 or not query["base"][0]
                or len(version) != 1 or version[0] == ""
                or query["external"] not in (["0"], ["1"])
                or query["network"] not in (["0"], ["1"])
                or query["network"] == ["1"] and query["external"] != ["1"]):
            return self._error("bad-query", 400)
        status, payload = service().plugin_availability(
            query["base"][0], external=query["external"] == ["1"], network=query["network"] == ["1"],
            version=version[0])
        return self._send(payload, status)
    if len(parts) == 4 and parts[3] == 'activity':
        before = None
        if raw_query:
            try:
                query = parse_qs(raw_query, strict_parsing=True, keep_blank_values=True)
                values = query['before']
                if set(query) != {'before'} or len(values) != 1 or not re.fullmatch(r'[0-9]+', values[0]):
                    raise ValueError('invalid cursor')
                before = int(values[0])
            except (KeyError, ValueError):
                return self._error('bad-query', 400)
        status, payload = service().activity(parts[2], before=before)
        return self._send(payload, status)
    if len(parts) == 4 and parts[3] == "observations":
        try:
            query = parse_qs(raw_query, strict_parsing=True, keep_blank_values=True)
        except ValueError:
            return self._error("bad-query", 400)
        kind = query.get('kind')
        task_list = kind == ['tasks']
        fields = {'kind', 'page', 'split'} if task_list else {'kind', 'page'}
        pages = query.get('page', [])
        split = query.get('split')
        if (kind not in (['tasks'], ['comparisons']) or set(query) != fields
                or task_list and split not in (['train'], ['validation'])
                or len(pages) != 1 or not re.fullmatch(r'[1-9][0-9]*', pages[0])):
            return self._error("bad-query", 400)
        try:
            page = int(pages[0])
        except ValueError:
            return self._error("bad-query", 400)
        status, payload = service().observations(parts[2], kind=kind[0], page=page, split=split[0] if split else None)
        return self._send(payload, status)
    if raw_query:
        return self._error("bad-query", 400)
    if len(parts) == 2:
        status, payload = service().catalogue()
    elif parts[2:] == ["base-harnesses"]:
        status, payload = service().base_harness_catalogue()
    elif len(parts) == 3:
        status, payload = service().detail(parts[2])
    elif len(parts) == 4 and parts[3] == "summary":
        status, payload = service().detail(parts[2], include_details=False)
    elif len(parts) == 4 and parts[3] == "prompt":
        status, payload = service().prompt(parts[2])
    elif len(parts) == 4 and parts[3] == 'plugin-bundle':
        try:
            bundle = TemporaryFile()
        except OSError:
            return self._error('domain-plugin-bundle-unavailable', 503)
        with bundle:
            status, payload = service().write_plugin_bundle(parts[2], bundle)
            if status == 200:
                return self._send_file(bundle, ctype='application/zip',
                                       disposition=f'attachment; filename="harnessgrad-plugins-{parts[2]}.zip"')
    else:
        return self._error("unknown endpoint", 404)
    return self._send(payload, status)


def domain_post(self, route, url, service):
    parts = route.split("/")
    if parts[:2] != ["api", "domain"]:
        return UNHANDLED
    if url.query:
        return self._error("bad-query", 400)
    creating = len(parts) == 2
    previewing = parts == ["api", "domain", "preview"]
    actions = ("resume", "step", "pause", "add-reference", "retry-reference", "rename")
    if not (creating or previewing) and (len(parts) != 4 or parts[3] not in actions):
        return self._error("unknown endpoint", 404)
    body = self._json_body(strict=True)
    if body is None:
        return self._error("bad-json", 400)
    if creating:
        status, payload = service().create(body)
    elif previewing:
        status, payload = service().preview(body)
    else:
        status, payload = service().action(parts[2], parts[3], body)
    return self._send(payload, status)


def _public_plugin(row):
    return {
        'ref': row['ref'],
        'description': row.get('description', ''),
        'domains': row.get('domains', []),
        'categories': row.get('categories', []),
        'kinds': sorted({component['kind'] for component in row['components']}),
        'license': row.get('license'),
        'official': row['official'],
        'local': row['local'],
        'conflict': row.get('conflict', False),
    }


def plugins_get(self, parts, query, raw_query, list_plugins):
    if parts != ['api', 'plugins']:
        return UNHANDLED
    if raw_query not in ('', 'refresh=1', 'status=1'):
        return self._error('bad-query', 400)
    status_only = raw_query == 'status=1'
    try:
        rows, refreshing = list_plugins(force=raw_query == 'refresh=1', status_only=status_only)
    except (OSError, ValueError):
        return self._error('plugin-library-unavailable', 503)
    if status_only:
        return self._send({'refreshing': refreshing})
    return self._send({'plugins': [_public_plugin(row) for row in rows], 'refreshing': refreshing})


@dataclass(frozen=True)
class PluginDetailGetEndpoints:
    parse_reference: Callable
    get_detail: Callable


def plugin_detail_get(self, parts, query, raw_query, ports):
    if parts != ['api', 'plugins', 'detail']:
        return UNHANDLED

    try:
        parameters = parse_qs(raw_query, strict_parsing=True, keep_blank_values=True,
                              errors='strict', max_num_fields=1)
    except ValueError:
        return self._error('bad-query', 400)
    if not (refs := parameters.get('ref')) or not refs[0]:
        return self._error('bad-query', 400)
    ref = refs[0]
    try:
        ports.parse_reference(ref)
    except ValueError:
        return self._error('bad-plugin-ref', 400)
    try:
        row = ports.get_detail(ref)
    except (OSError, ValueError):
        return self._error('plugin-library-unavailable', 503)
    if row is None:
        return self._error('plugin-not-found', 404)
    upstream = row.get('upstream')
    detail = {
        **_public_plugin(row),
        'components': [{key: component[key] for key in ('name', 'kind', 'format')}
                       for component in row['components']],
        'external_knowledge': row['external_knowledge'],
        'network': row['network'],
        'upstream': ({key: upstream[key] for key in ('repository', 'commit', 'path', 'url') if key in upstream}
                     if upstream else None),
        'source_kind': row.get('source_kind'),
        'license_files': row.get('license_files', []),
    }
    if 'usage' in row:
        detail['usage'] = row['usage']
    return self._send({'plugin': detail})


@dataclass(frozen=True)
class QueryCollectionGetEndpoints:
    all_rows: Callable
    api_compare: Callable
    api_coverage: Callable
    api_health: Callable


def query_collection_get(self, parts, query, raw_query, ports):
    if parts[1:] == ["health"]:
        return self._send(ports.api_health())

    if parts[1:] == ["runs"]:
        kind = (query.get("kind") or [""])[0]
        if kind not in ("", "study", "eval", "unknown"):
            return self._error("kind must be study, eval, unknown or empty", 400)
        rows = ports.all_rows()
        if kind:
            rows = [r for r in rows if r["kind"] == kind]
        return self._send({"rows": rows, "count": len(rows)})

    if parts[1:] == ["compare"]:
        method = (query.get("method") or [""])[0].strip()
        dataset = (query.get("dataset") or [""])[0].strip()
        if method and not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", method):
            return self._error("method must match [A-Za-z0-9_.-]{1,64}", 400)
        if dataset and not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", dataset):
            return self._error("dataset must match [A-Za-z0-9_.-]{1,64}", 400)
        return self._send(ports.api_compare(method, dataset))

    if parts[1:] == ["coverage"]:
        return self._send(ports.api_coverage())

    return UNHANDLED


def model_service_get(self, parts, query, raw_query, ports):
    if parts[1:] not in (['model-service'], ['model-service', 'status'],
                          ['editor-model-service'], ['editor-model-service', 'status']):
        return UNHANDLED
    if raw_query:
        return self._error('bad-query', 400)
    services = self.server.model_services
    if parts[1] == 'editor-model-service':
        services = services.editor
    return self._send(services.status() if parts[-1] == 'status' else services.catalogue())


def model_service_post(self, route, url, discover):
    if route not in ('api/model-service/start', 'api/model-service/stop', 'api/model-service/discover',
                     'api/editor-model-service/start', 'api/editor-model-service/stop'):
        return UNHANDLED
    if url.query:
        self.close_connection = True
        return self._error('bad-query', 400)
    body = self._json_body(strict=True)
    if not isinstance(body, dict):
        return self._error('bad-json', 400)
    try:
        if route.endswith('/discover'):
            return self._send({'models': discover(body.get('url'), body.get('key', ''),
                                                  api=body.get('source') == 'api')})
        services = self.server.model_services
        if route.startswith('api/editor-model-service/'):
            services = services.editor
        if route.endswith('/start'):
            return self._send(services.start(body.get('directory')), 202)
        return self._send(services.stop(body.get('id')))
    except ValueError as exc:
        return self._send({'error': 'model-service', 'detail': str(exc)}, 409)
    except OSError:
        return self._error('model-service-unavailable', 503)


def library_get(self, parts, query, raw_query, read):
    if parts[1:3] != ['harness', 'libraries']:
        return UNHANDLED
    ids = parts[3:]
    if (len(ids) not in (0, 2) or (not ids and query) or len(query) > 1
            or set(query) - {'file', 'compare'} or any(len(v) != 1 for v in query.values())):
        return self._error('invalid-version-request', 400)
    try:
        return self._send(read(*ids, **{k: v[0] for k, v in query.items()}))
    except ValueError:
        return self._error('version-unavailable' if ids else 'harness-library-unavailable', 404 if ids else 503)
    except (OSError, KeyError, TypeError):
        return self._error('harness-library-unavailable', 503)


def library_post(self, route, url, register):
    if route != 'api/harness/libraries':
        return UNHANDLED
    code, result = register(self._json_body(strict=True))
    return self._send(result, code)


@dataclass(frozen=True)
class CandidateGetEndpoints:
    CANDIDATE_NAME: object
    harness_candidate_archive: Callable
    harness_candidate_file: Callable
    harness_candidates: Callable


def candidate_get(self, parts, query, raw_query, ports):
    if parts[1:] == ["harness", "candidates"]:
        return self._send(ports.harness_candidates())

    if parts[1:] == ["harness", "archive"]:
        code, blob = ports.harness_candidate_archive((query.get("candidate") or [""])[0])
        if blob is None:
            message = {404: "candidate not found", 400: "invalid or unsafe candidate archive (links, special files, or unsafe paths are not allowed)", 413: "candidate archive exceeds entry, expanded, or compressed size limits"}.get(code, "candidate archive unavailable")
            return self._error(message, code)
        self.send_response(200)
        self.send_header("Content-Type", "application/gzip")
        self.send_header("Content-Length", str(len(blob)))
        self.send_header("Content-Disposition",
                         f'attachment; filename="{query["candidate"][0]}.tar.gz"')
        self.end_headers()
        return self.wfile.write(blob)

    if parts[1:] == ["harness", "file"]:
        name = (query.get("candidate") or [""])[0]
        rel = (query.get("path") or [""])[0]
        if not ports.CANDIDATE_NAME.fullmatch(name) or not rel:
            return self._error("candidate and path are required", 400)
        return self._send(ports.harness_candidate_file(name, rel))

    return UNHANDLED


@dataclass(frozen=True)
class RunHistoryGetEndpoints:
    _valid_history_range: Callable
    api_run: Callable
    run_compare: Callable
    run_history: Callable
    run_range_diff: Callable
    run_verdicts: Callable


@dataclass(frozen=True)
class LaunchLogGetEndpoints:
    read_log: Callable
    read_baseline: Callable


def launch_log_get(self, parts, query, raw_query, ports):
    if len(parts) == 4 and parts[1] == 'runs' and parts[3] == 'baseline':
        result = ports.read_baseline(parts[2])
        return self._send(result) if result is not None else self._error('baseline not found', 404)
    if len(parts) == 4 and parts[1] == 'runs' and parts[3] == 'launch-log':
        result = ports.read_log(parts[2])
        return self._send(result) if result is not None else self._error('launch log not found', 404)
    return UNHANDLED


def run_history_get(self, parts, query, raw_query, ports):
    if len(parts) == 4 and parts[1] == "runs" and parts[3] == "verdicts":
        raw = (query.get("round") or ["0"])[0]
        if not re.fullmatch(r"\d{1,9}", raw):
            return self._error("round must be a non-negative integer", 400)
        return self._send(ports.run_verdicts(parts[2], int(raw)))

    if len(parts) == 4 and parts[1] == "runs" and parts[3] == "compare":
        other = (query.get("with") or [""])[0]
        if not other:
            return self._error("with parameter is required", 400)
        try:
            ra = int((query.get("round") or ["0"])[0])
            rb = int((query.get("round_b") or ["0"])[0])
        except ValueError:
            return self._error("round must be integers", 400)
        return self._send(ports.run_compare(parts[2], other, ra, rb))

    if len(parts) == 4 and parts[1] == "runs" and parts[3] == "range-diff":
        first = (query.get("from") or [""])[0]
        last = (query.get("to") or [""])[0]
        if not (re.fullmatch(r"\d{1,9}", first) and re.fullmatch(r"\d{1,9}", last)):
            return self._error("from/to must be non-negative integers", 400)
        return self._send(ports.run_range_diff(parts[2], int(first), int(last)))

    if len(parts) == 4 and parts[1] == "runs" and parts[3] == "history":
        history_query = parse_qs(raw_query, keep_blank_values=True)
        to = (history_query.get("to") or ["0"])[0]
        since = (history_query.get("from") or ["1"])[0]
        if not (re.fullmatch(r"[0-9]{1,9}", to) and re.fullmatch(r"[0-9]{1,9}", since)):
            return self._error("from/to must be non-negative integers of at most 9 digits", 400)
        if not ports._valid_history_range(int(since), int(to)):
            return self._error("from/to must be ordered and span at most 1000 rounds", 400)
        return self._send(ports.run_history(parts[2], int(to), int(since)))

    if len(parts) == 3 and parts[1] == "runs":
        data = ports.api_run(parts[2])
        return self._send(data) if data else self._error("run not found", 404)

    return UNHANDLED


@dataclass(frozen=True)
class RoundGetEndpoints:
    api_file: Callable
    api_round: Callable
    api_trace: Callable
    api_traces: Callable
    find_run: Callable
    round_exists: Callable


def round_get(self, parts, query, raw_query, ports):
    if len(parts) == 5 and parts[1] == "runs" and parts[3] == "rounds":
        if not re.fullmatch(r"\d{1,9}", parts[4]):
            return self._error("round must be a non-negative integer", 400)
        run_path = ports.find_run(parts[2])
        if run_path and not ports.round_exists(run_path, int(parts[4])):
            return self._error(f"round {parts[4]} is not in this run", 400)
        data = ports.api_round(parts[2], int(parts[4]))
        return self._send(data) if data else self._error("run not found", 404)

    if (len(parts) == 6 and parts[1] == "runs" and parts[3] == "rounds"
            and parts[5] == "file"):
        if not re.fullmatch(r"\d{1,9}", parts[4]):
            return self._error("round must be a non-negative integer", 400)
        rel = (query.get("path") or [""])[0]
        if not rel:
            return self._error("path query parameter is required", 400)
        data = ports.api_file(parts[2], int(parts[4]), rel)
        return self._send(data) if data else self._error("file not found", 404)

    if len(parts) == 6 and parts[1] == "runs" and parts[3] == "rounds" and parts[5] == "traces":
        if not re.fullmatch(r"\d{1,9}", parts[4]):
            return self._error("round must be a non-negative integer", 400)
        data = ports.api_traces(parts[2], int(parts[4]))
        if data is None and ports.find_run(parts[2]):
            return self._error(f"round {parts[4]} is not in this run", 400)
        return self._send(data) if data else self._send({"error": "not found"}, 404)

    if len(parts) == 6 and parts[1] == "runs" and parts[3] == "rounds" and parts[5] == "trace":
        if not re.fullmatch(r"\d{1,9}", parts[4]):
            return self._error("round must be a non-negative integer", 400)
        name = (query.get("name") or [""])[0]
        if not name:
            return self._error("name query parameter is required", 400)
        data = ports.api_trace(parts[2], int(parts[4]), name)
        return self._send(data) if data else self._send({"error": "not found"}, 404)

    return UNHANDLED


@dataclass(frozen=True)
class ConfigurationGetEndpoints:
    launch_form: Callable
    settings_for_ui: Callable
    editor_defaults: Callable
    custom_method_template: Callable | None = None


def configuration_get(self, parts, query, raw_query, ports):
    if parts[1:] == ["launch", "form"]:
        return self._send(ports.launch_form())

    if parts[1:3] == ["launch", "editor-defaults"]:
        if len(parts) != 4 or parts[3] not in ("dsh", "codex") or raw_query:
            return self._error("bad-editor", 400)
        return self._send(ports.editor_defaults(parts[3]))

    if parts[1:] == ["settings"]:
        return self._send(ports.settings_for_ui())

    if parts[1:] == ['custom-methods', 'template']:
        return self._send(ports.custom_method_template()) if ports.custom_method_template else self._error('template unavailable', 404)

    return UNHANDLED


@dataclass(frozen=True)
class ArtifactGetEndpoints:
    api_adapters: Callable
    api_base: Callable
    api_base_file: Callable
    api_base_harness_file: Callable
    api_base_harnesses: Callable
    api_method: Callable
    api_method_file: Callable
    api_methods: Callable
    api_protocol: Callable


def artifact_get(self, parts, query, raw_query, ports):
    if parts[1:] == ["methods"]:
        return self._send({"rows": ports.api_methods()})

    if len(parts) == 3 and parts[1] == "methods":
        data = ports.api_method(parts[2])
        return self._send(data) if data else self._error("method not found", 404)

    if len(parts) == 4 and parts[1] == "methods" and parts[3] == "file":
        rel = (query.get("path") or [""])[0]
        if not rel:
            return self._error("path query parameter is required", 400)
        data = ports.api_method_file(parts[2], rel)
        return self._send(data) if data else self._error("file not found", 404)

    if parts[1:] == ["protocol"]:
        return self._send(ports.api_protocol())

    if parts[1:] == ["base"]:
        return self._send(ports.api_base())

    if parts[1:] == ["base", "file"]:
        rel = (query.get("path") or [""])[0]
        if not rel:
            return self._error("path query parameter is required", 400)
        data = ports.api_base_file(rel)
        return self._send(data) if data else self._error("file not found", 404)

    if parts[1:] == ["base-harnesses"]:
        return self._send(ports.api_base_harnesses())

    if parts[1:] == ["base-harness", "file"]:
        name = (query.get("name") or [""])[0].strip()
        rel = (query.get("path") or [""])[0]
        if not name:
            return self._error("name query parameter is required", 400)
        if not rel:
            return self._error("path query parameter is required", 400)
        if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", name):
            return self._error("name must match [A-Za-z0-9_.-]{1,64}", 400)
        data = ports.api_base_harness_file(name, rel)
        return self._send(data) if data else self._error("file not found", 404)

    if parts[1:] == ["adapters"]:
        return self._send(ports.api_adapters())

    return UNHANDLED


def method_refusals_get(self, parts, query, raw_query, ports):
    if parts[1:] == ["settings", "test"]:
        return self._error("method-not-allowed", 405)

    if parts[1:] == ["launch", "preview"]:
        return self._error("method-not-allowed", 405)

    if parts[1:] == ["explain"]:
        return self._error("method-not-allowed", 405)

    return UNHANDLED


@dataclass(frozen=True)
class EvidencePostEndpoints:
    evidence_export: Callable


def evidence_post(self, route, url, ports):
    if route == 'api/evidence/export':
        if url.query:
            self.close_connection = True
            return self._error('bad-query', 400)
        body = self._json_body(strict=True)
        if body is None or set(body) != {'manifest'} or not isinstance(body['manifest'], dict):
            return self._error('invalid-manifest', 400)
        status, payload = ports.evidence_export(body['manifest'])
        return self._send(payload, status, disposition='attachment; filename="evidence-export.json"' if status == 200 else None)

    return UNHANDLED


@dataclass(frozen=True)
class LaunchPreviewPostEndpoints:
    launch_preview: Callable


def launch_preview_post(self, route, url, ports):
    if route == 'api/launch/preview':
        if url.query:
            self.close_connection = True
            return self._error('bad-query', 400)
        body = self._json_body()
        if not isinstance(body, dict):
            return self._error('bad-json', 400)
        fields = ('dataset', 'harness', 'harness_mode', 'harness_version', 'installation_sha256',
                  'rounds', 'jobs', 'trials', 'sampling',
                  'improver', 'improver_model', 'method', 'task_source', 'task_service_id', 'task_backend', 'task_model',
                  'task_base_url', 'meta_base_url', 'task_key_present', 'meta_key_present',
                  'meta_source', 'meta_service_id')
        form = {key: body[key] for key in fields if key in body}
        for key, value in form.items():
            if key in ('task_key_present', 'meta_key_present'):
                valid = isinstance(value, bool) or (isinstance(value, str) and value in ('true', 'false', '1', '0', ''))
            elif key in ('rounds', 'jobs', 'trials'):
                valid = isinstance(value, str) or type(value) is int
            else:
                valid = isinstance(value, str)
            if not valid:
                return self._error('bad-preview-fields', 400)
        return self._send(ports.launch_preview(form))

    return UNHANDLED


@dataclass(frozen=True)
class CustomMethodPostEndpoints:
    create: Callable


def custom_method_post(self, route, url, ports):
    if route != 'api/custom-methods':
        return UNHANDLED
    if url.query:
        self.close_connection = True
        return self._error('bad-query', 400)
    body = self._json_body(strict=True)
    if not isinstance(body, dict) or set(body) != {'name', 'source'}:
        return self._error('bad-method', 400)
    code, result = ports.create(body['name'], body['source'])
    return self._send(result, code)


@dataclass(frozen=True)
class ExplainPostEndpoints:
    api_explain: Callable
    api_explain_range: Callable


def explain_post(self, route, url, ports):
    if route == 'api/explain':
        body = self._json_body()
        if body is None:
            return self._error('bad-json', 400)
        run_id = str(body.get('run') or '').strip()
        raw_round = str(body.get('round', '')).strip()
        raw_from = str(body.get('from', '')).strip()
        raw_to = str(body.get('to', '')).strip()
        if not run_id:
            return self._error('run is required', 400)
        force = str(body.get('force', '0')).strip().lower() not in ('', '0', 'false', 'no')
        try:
            if raw_from or raw_to:
                if not (re.fullmatch(r'\d{1,9}', raw_from) and re.fullmatch(r'\d{1,9}', raw_to)):
                    return self._error('from and to must be non-negative integers', 400)
                status, payload = ports.api_explain_range(run_id, int(raw_from), int(raw_to), force=force)
            else:
                if not re.fullmatch(r'\d{1,9}', raw_round):
                    return self._error('round must be a non-negative integer', 400)
                status, payload = ports.api_explain(run_id, int(raw_round), force)
            return self._send(payload, status)
        except (ValueError, OSError) as exc:
            return self._send({'error': str(exc)}, 500)

    return UNHANDLED


@dataclass(frozen=True)
class CandidatePostEndpoints:
    harness_candidate_from_round: Callable
    harness_candidate_save: Callable
    harness_candidate_trial: Callable


def candidate_post(self, route, url, ports):
    if route == "api/harness/save":
        body = self._json_body()
        if body is None:
            return self._send({"error": "bad-json"}, 400)
        code, payload = ports.harness_candidate_save(str(body.get("name") or ""),
                                               body.get("files") or {},
                                               source=str(body.get("from") or ""))
        return self._send(payload, code)

    if route == "api/harness/from-round":
        body = self._json_body()
        if body is None:
            return self._send({"error": "bad-json"}, 400)
        try:
            round_no = int(body.get("round"))
        except (TypeError, ValueError):
            return self._send({"error": "bad-round"}, 400)
        code, payload = ports.harness_candidate_from_round(
            str(body.get("run") or ""), round_no, replay=bool(body.get("replay")))
        return self._send(payload, code)

    if route == "api/harness/trial":
        body = self._json_body()
        if body is None:
            return self._send({"error": "bad-json"}, 400)
        code, payload = ports.harness_candidate_trial(str(body.get("name") or ""),
                                                str(body.get("dataset") or
                                                    "authored_example_fix_bug"))
        return self._send(payload, code)

    return UNHANDLED


@dataclass(frozen=True)
class WorkbenchPostEndpoints:
    valid_workbench_candidate_name: Callable
    read_selection: Callable
    workbench_edit: Callable


def workbench_post(self, route, url, ports):
    if route == "api/workbench/edit":
        body = self._json_body()
        if body is None:
            return self._send({"error": "bad-json"}, 400)
        name = str(body.get("name") or "")
        if not ports.valid_workbench_candidate_name(name):
            return self._send({"error": "candidate-not-found"}, 404)
        selection = ""
        sel = body.get("selection") or {}
        if sel:
            if not isinstance(sel, dict):
                return self._send({"error": "bad-selection", "detail": "invalid selection"}, 400)
            try:
                selection = ports.read_selection(name, str(sel.get("path") or ""),
                                           int(sel.get("from") or 1),
                                           int(sel.get("to") or 1))
            except (TypeError, ValueError, OSError) as exc:
                return self._send({"error": "bad-selection", "detail": str(exc)}, 400)
        code, payload = ports.workbench_edit(str(body.get("name") or ""),
                                       str(body.get("instruction") or ""), selection,
                                       str(body.get("kind") or "codex"),
                                       new_thread=bool(body.get("new_thread")))
        return self._send(payload, code)

    return UNHANDLED


@dataclass(frozen=True)
class SettingsPostEndpoints:
    SETTINGS_SIDES: object
    domain_model_sides: object
    load_settings: Callable
    probe_endpoint: Callable
    provider_models: Callable
    probe_provider: Callable
    probe_domain_model: Callable
    save_settings: Callable
    settings_for_ui: Callable


def settings_post(self, route, url, ports):
    if route == "api/settings/providers/models":
        body = self._json_body()
        if body is None:
            return self._error('bad-json', 400)
        try:
            return self._send(ports.provider_models(body))
        except ValueError as exc:
            return self._error(getattr(exc, 'code', 'invalid-provider'), 400)

    if route == "api/settings":
        body = self._json_body()
        if body is None:
            return self._send({"error": "bad-json"}, 400)
        try:
            ports.save_settings(body)
        except ValueError as exc:
            return self._send({'error': getattr(exc, 'code', 'settings-key-required'), 'detail': str(exc)}, 400)
        except OSError:
            return self._send({'error': 'settings-save-failed'}, 500)
        return self._send(ports.settings_for_ui())

    if route == "api/settings/test":
        body = self._json_body()
        if body is None:
            return self._error('bad-json', 400)
        side = str(body.get("side") or "task")
        if side in ports.domain_model_sides:
            status, payload = ports.probe_domain_model(side, body)
            return self._send(payload, status)
        if side not in ports.SETTINGS_SIDES:
            return self._send({"error": "unknown-side"}, 400)
        if side == "assistant" and "provider" in body:
            uid = body.get("provider")
            model = body.get("model", "")
            if not isinstance(uid, str) or not isinstance(model, str) or set(body) - {"side", "provider", "model"}:
                return self._error("invalid-provider", 400)
            return self._send(ports.probe_provider(uid, model))
        current = ports.load_settings().get(side, {})
        base_url = str(body.get("base_url") or current.get("base_url") or "")
        api_key = str(body.get("api_key") or "")
        if not api_key:
            if base_url != str(current.get("base_url") or ""):
                return self._error("api-key-required-for-different-base-url", 400)
            api_key = str(current.get("api_key") or "")
        if side == "assistant" and "model" in body:
            if not isinstance(body["model"], str):
                return self._error("invalid-model", 400)
            return self._send(ports.probe_endpoint(base_url, api_key, body["model"].strip()))
        return self._send(ports.probe_endpoint(base_url, api_key))

    return UNHANDLED


@dataclass(frozen=True)
class LaunchStartPostEndpoints:
    api_launch: Callable


def launch_start_post(self, route, url, ports):
    if route != "api/runs":
        return self._send({"error": "unknown endpoint"}, 404)

    form = self._json_body()

    if form is None:
        return self._send({"error": "bad-json"}, 400)

    try:
        code, payload = ports.api_launch(form)
    except OSError as exc:
        return self._send({"error": "launch-failed", "detail": str(exc)}, 500)

    return self._send(payload, code)



@dataclass(frozen=True)
class WorkbenchCapabilitiesEndpoints:
    capabilities: Callable


def workbench_capabilities_get(self, parts, query, raw_query, ports):
    if parts[1:] == ['workbench', 'capabilities']:
        if raw_query:
            return self._error('bad-query', 400)
        return self._send(ports.capabilities())
    return UNHANDLED


def dispatch_get(handler, parts, query, raw_query, endpoints):
    for operation, ports in endpoints:
        result = operation(handler, parts, query, raw_query, ports)
        if result is not UNHANDLED:
            return result
    return handler._error('unknown endpoint', 404)


def dispatch_post(handler, route, url, endpoints):
    for operation, ports in endpoints:
        result = operation(handler, route, url, ports)
        if result is not UNHANDLED:
            return result
    return handler._send({'error': 'unknown endpoint'}, 404)
