"""Durable job scheduling and Pi sessions."""
from contextlib import ExitStack
from pathlib import Path
import tempfile
import threading
import time
import uuid

from .. import timeline
from ..agents.pi import PiSession
from ..agents.roles import COMMON, INSTRUCTIONS
from ..contracts import TERMINAL_STAGES, ToolError, WorkflowPaused, checkpoint_pause, digest, encode, text
from ..pi_activity import PiActivity
from ..research.config import active_native_search
from ..research.worker import run as research_job
from ..store import atomic
from ..tools import ModelRoute, SessionGateway, Tool, request_cancelled
from ..web_sources import configured_web_proxy
from .operations import Operations

AGENT_JOBS = {'build', 'verify', 'solve', 'improve', 'finish'}
RESEARCH_JOBS = {'search', 'fetch', 'reference'}
BUSY = {'queued', 'running'}
RESULT_READY = {'completed', 'failed'}
STAGE = {'build': 'build', 'verify': 'verify', 'solve': 'verify_trial', 'improve': 'edit',
         'finish': 'review_finish', 'train': 'train', 'validate': 'validate_current',
         'compare': 'validate_candidate', 'assemble': 'apply_plugin_proposal',
         'reference': 'sources', 'review': 'check_scorers'}


def _job_activity(entry, result=None):
    """Compact timeline fields, without assignments, answers or raw outputs."""
    kind = entry['kind']
    inputs = entry.get('inputs') or {}
    fields = {'operation': kind, 'retry_of': entry.get('retry_of')}
    if kind in ('solve', 'review'):
        fields['task_id'] = inputs.get('case_id')
    elif kind == 'verify' and isinstance(inputs.get('cases'), dict):
        fields['scenario_ids'] = list(inputs['cases'])
    elif kind == 'fetch':
        fields['route'] = 'proxy' if inputs.get('use_proxy') else 'direct'
    elif kind == 'search' and isinstance(inputs.get('search_service'), dict):
        fields['provider'] = inputs['search_service'].get('provider')
    elif kind == 'reference' and isinstance(inputs.get('source'), dict):
        fields['source_id'] = inputs['source'].get('id')
    if not isinstance(result, dict):
        return fields
    if kind == 'review':
        fields['failed'] = result.get('failed_checks')
    elif kind == 'search' and isinstance(result.get('results'), list):
        fields['result_count'] = len(result['results'])
    elif kind == 'fetch':
        fields.update(source_id=result.get('source_id'), bytes_received=result.get('bytes'))
    elif kind in ('train', 'validate'):
        fields.update(score=result.get('score'), count=result.get('count'))
    elif kind == 'compare' and isinstance(result.get('adopted'), bool):
        fields.update(verdict='adopted' if result['adopted'] else 'not_adopted', attempt=result.get('attempt'))
    return fields


class Jobs:
    def __init__(self, flow):
        self.flow = flow
        self.threads = {}
        self.ops = Operations(flow, self)
        self.handed_off = {}

    def queue(self, state, kind, inputs, *, parent, retry=False, request_key=None):
        # A new creative assignment can legitimately repeat the exact wording.
        # Stable submissions and explicit request keys instead replay a receipt.
        if request_key is not None:
            operation = digest([parent, kind, 'request', text(request_key, 'idempotency_key')])
        else:
            round_id = state.get('last_candidate_decision') if kind == 'improve' else None
            operation = digest([parent, kind, inputs, round_id])
        work = state['work']
        previous = state['operations'].get(operation)
        if previous:
            prior = work[previous]
            if request_key is not None and prior['inputs'] != inputs:
                raise ToolError('this idempotency_key was used for a different assignment')
            repeat = kind in ('build', 'improve') and request_key is None and prior['status'] == 'completed'
            retry_failed = retry and prior['status'] == 'failed'
            refresh = retry and kind == 'reference' and prior['status'] not in BUSY
            if not (repeat or retry_failed or refresh):
                return prior
        self.ops.check_job(state, kind, inputs)
        jid = uuid.uuid4().hex
        entry = {'id': jid, 'parent': parent, 'kind': kind, 'inputs': inputs, 'status': 'queued',
                 'session': jid, 'created_at': time.time()}
        if previous and retry_failed:
            entry['retry_of'] = previous
        work[jid] = entry
        state['operations'][operation] = jid
        return entry

    def submit(self, kind, inputs, *, parent, retry=False, request_key=None):
        with self.flow.change() as state:
            self.require_active(state)
            entry = self.queue(state, kind, inputs, parent=parent, retry=retry, request_key=request_key)
        if entry['status'] == 'queued':
            self.launch(entry['id'])
        return self.public(entry)

    def require_active(self, state):
        checkpoint_pause(self.flow.paused)
        if state['stage'] in TERMINAL_STAGES:
            raise ToolError('the run has reached a stopping point')

    @staticmethod
    def public(entry):
        return {key: entry[key] for key in ('id', 'kind', 'status', 'result', 'error') if key in entry}

    def launch(self, job_id):
        with self.flow.changed:
            if job_id in self.threads or self.flow.paused():
                return
            thread = threading.Thread(target=self._execute, args=(job_id,), name='customization-' + job_id)
            self.threads[job_id] = thread
            thread.start()

    def load_reference(self, job_id):
        """Load this operator request without resuming the paused job tree."""
        self._execute(job_id, intervention=True)

    def _execute(self, job_id, *, intervention=False):
        flow = self.flow
        cancelled = (lambda: False) if intervention else flow.paused
        try:
            with flow.change() as state:
                entry = state['work'][job_id]
                if intervention and (entry['kind'] != 'reference' or entry['parent'] is not None):
                    raise ValueError('only an explicit reference can run during a pause')
                if (entry['status'] != 'queued' or cancelled()
                        or (not intervention and state['stage'] in TERMINAL_STAGES)):
                    return
                entry.update(status='running', started_at=time.time())
                atomic(flow.root / 'jobs' / job_id / 'started.json', {'at': entry['started_at']})
                if not intervention and (stage := STAGE.get(entry['kind'])):
                    state.update(stage=stage, pending={'id': job_id, 'kind': entry['kind']}, awaiting=stage)
            kind = entry['kind']
            with timeline.bind(flow.root / 'jobs' / job_id, env=flow.env, role=kind):
                timeline.record('job', 'started', started_at=entry['started_at'], **_job_activity(entry))
                checkpoint_pause(cancelled)
                if kind in AGENT_JOBS:
                    result = self.agent(entry, kind)
                elif kind in RESEARCH_JOBS:
                    result = self._research(entry, cancelled)
                else:
                    result = self.ops.run(state, entry)
                with flow.change() as state:
                    if state['work'][job_id]['status'] == 'superseded':
                        return
                    public = self.ops.commit(state, entry, result)
                    state['work'][job_id].update(status='completed', result=public, finished_at=time.time())
                    if (state.get('pending') or {}).get('id') == job_id:
                        state['pending'] = None
                    flow.store.event(state, 'pi_job_completed', job=job_id, operation=kind)
                timeline.record('job', 'completed', elapsed_s=time.time() - entry['started_at'],
                                **_job_activity(entry, public))
        except Exception as exc:
            status = 'paused' if isinstance(exc, WorkflowPaused) else 'failed'
            error = flow.safe_error(exc)
            with flow.change() as state:
                current = state['work'][job_id]
                if current['status'] == 'superseded':
                    return
                current.update(status=status, finished_at=time.time())
                if (state.get('pending') or {}).get('id') == job_id:
                    state['pending'] = None
                if status == 'failed':
                    current['error'] = error
                    if current['kind'] == 'reference':
                        sid = current['inputs']['source']['id']
                        state['source_failures'] = [row for row in state['source_failures'] if row['id'] != sid]
                        state['source_failures'].append({'id': sid, 'error': error})
                flow.store.event(state, 'pi_job_' + status, job=job_id, operation=current['kind'])
            with timeline.bind(flow.root / 'jobs' / job_id, env=flow.env, role=current['kind']):
                started_at = current.get('started_at')
                elapsed_s = None if started_at is None else current['finished_at'] - started_at
                timeline.record('job', status, elapsed_s=elapsed_s, error_type=type(exc).__name__,
                                **_job_activity(current))
        finally:
            with flow.changed:
                self.threads.pop(job_id, None)
                flow.changed.notify_all()

    def _research(self, entry, cancelled):
        flow = self.flow
        config = flow.store.read()['config']
        policy = dict(config['web_research'])
        if proxy := configured_web_proxy(flow.env):
            policy['proxy'] = proxy
        result = research_job(entry['kind'], entry['inputs'], run_root=flow.root, env=flow.env,
                              timeout=config['execution']['request_timeout_s'], policy=policy,
                              cancelled=cancelled, job_id=entry['id'])
        if entry['kind'] == 'reference':
            return {'source': result, 'result': {'source_id': result['id'], 'title': result['title']}}
        return result

    def join(self):
        while True:
            with self.flow.changed:
                remaining = list(self.threads.values())
            if not remaining:
                return
            for thread in remaining:
                thread.join(0.2)

    def children(self, parent, state=None):
        if state is None:
            state = self.flow.store.read()
        return [row for row in state['work'].values()
                if row['status'] != 'superseded' and
                (row['parent'] == parent or (parent == 'main' and row['parent'] is None))]

    def results(self, ids, *, parent):
        state = self.flow.store.read()
        rows = []
        for job_id in ids:
            row = state['work'].get(job_id)
            if row is None or (row['parent'] != parent and not (parent == 'main' and row['parent'] is None)):
                raise ToolError('this session cannot read the requested job')
            rows.append(self.ops.expose(self.public(row), row, parent))
        # The host can have sent a result which Pi has not consumed yet. These
        # IDs become durable acknowledgments only once Pi settles the turn.
        with self.flow.changed:
            self.handed_off.setdefault(parent, set()).update(
                row['id'] for row in rows if row['status'] in RESULT_READY)
        return rows

    def wait_jobs(self, ids, *, parent, wait_s=None):
        if not isinstance(ids, list) or not ids or any(not isinstance(jid, str) for jid in ids):
            raise ToolError('provide one or more job IDs')
        deadline = time.monotonic() + wait_s if wait_s is not None else None
        while True:
            checkpoint_pause(lambda: self.flow.paused() or request_cancelled())
            output = self.results(ids, parent=parent)
            remaining = deadline - time.monotonic() if deadline is not None else None
            if any(entry['status'] not in BUSY for entry in output) or (remaining is not None and remaining <= 0):
                return {'jobs': output}
            with self.flow.changed:
                self.flow.changed.wait(min(0.2, remaining) if remaining is not None else 0.2)

    def _start_turn(self, pi, entry, state, assignment, visible, *, activity=None):
        jid, session = entry['id'], entry['session']
        previous = state.get('pi_sessions', {}).get(jid)
        continuing = previous and previous['id'] == session
        observed = set(previous['received']) if continuing else set()
        children = self.children(jid, state)
        with self.flow.changed:
            self.handed_off[jid] = set()
        if continuing:
            pending = [row['id'] for row in children
                       if row['status'] in RESULT_READY and row['id'] not in observed]
            summary = {'pending_jobs': [row['id'] for row in children if row['status'] in BUSY],
                       'completed_jobs': self.results(pending, parent=jid), 'sources': sorted(visible)}
            if jid == 'main':
                summary.update(adopted=state['current']['sha256'], candidate=(state.get('candidate') or {}).get('job'),
                               recovery_note=state.get('recovery_note'))
            message = 'Continue the interrupted work in this session. Resume summary:\n' + encode(summary)
        else:
            message = assignment
            if jid == 'main':
                # The first main assignment already carries the direct child receipts.
                observed.update(row['id'] for row in children if row['status'] in RESULT_READY)
        checkpoint_pause(self.flow.paused)
        if activity is not None:
            activity.prompt(pi, message)
        else:
            pi.prompt(message)
        if not continuing:
            with self.flow.change() as current:
                current.setdefault('pi_sessions', {})[jid] = {'id': session, 'received': []}
        return observed

    def _acknowledge_turn(self, jid, observed):
        with self.flow.changed:
            observed.update(self.handed_off.pop(jid, set()))
        if observed:
            with self.flow.change() as state:
                state['pi_sessions'][jid]['received'] = sorted(observed)

    def agent(self, entry, role):
        flow = self.flow
        jid = entry['id']
        job_dir = flow.root / 'jobs' / jid
        workspace = job_dir / 'workspace'
        workspace.mkdir(parents=True, exist_ok=True, mode=0o700)
        state = flow.store.read()
        mounts, prompt, role_data = self.ops.inputs(entry, role, workspace, state)
        model = flow.env.get('HG_CUSTOMIZATION_MODEL', '').strip()
        base_url = flow.env.get('HG_CUSTOMIZATION_BASE_URL', '').strip().rstrip('/')
        match = active_native_search(flow.env, wire_api=state['pi']['api']) if role in ('build', 'improve') else None
        route = ModelRoute(base_url, model, flow.env.get('HG_CUSTOMIZATION_API_KEY'),
                           state['config']['execution']['request_timeout_s'], native_search=match)
        tools = self.ops.tools(entry, role, workspace, role_data)
        if match is not None:
            tools['read_native_search'] = Tool(
                'Read this job’s recorded web searches, newest first. Omit index for the latest result.',
                {'type': 'object', 'properties': {'index': {'type': 'integer'}}, 'additionalProperties': False},
                lambda args: activity.read_native_search(args.get('index', 0)))
        home = Path(flow.env.get('HOME') or Path.home())
        data_home = Path(flow.env.get('XDG_DATA_HOME') or home / '.local/share')
        seed = data_home / 'harnessgrad' / 'customization-tools' / '.venv'
        system_prompt = COMMON + '\n\n' + INSTRUCTIONS[role]
        if match is not None:
            system_prompt += (
                '\nNative web search is available in the workflow model. Use it when useful to find public '
                'materials. If you need the recorded search links, call read_native_search. '
                'Use fetch_source for original documents or data that the workflow should retain and verify.'
            )

        def record_native_search(evidence):
            activity.native_search({**evidence, 'provider': match.provider, 'protocol': match.wire_api})

        with tempfile.TemporaryDirectory(prefix='hg-pi-') as socket_dir:
            socket = Path(socket_dir) / 'rpc.sock'
            with (
                SessionGateway(socket, tools, route, on_native_search=record_native_search if match else None) as gateway,
                PiActivity(
                    job_dir, role, {**flow.env, 'HG_PI_ROLE_TOKEN': gateway.token},
                    model=model, system_prompt=system_prompt,
                ) as activity,
            ):
                with PiSession(workspace, session_id=entry['session'], endpoint=gateway.socket_path,
                               token=gateway.token, model=model, api=state['pi']['api'],
                               runtime_directory=job_dir / 'pi', readonly=mounts,
                               python_environment=seed if (seed / 'pyvenv.cfg').is_file() else None,
                               executable=flow.check_runtime(flow.env), system_prompt=system_prompt,
                               on_event=lambda event: self._agent_event(jid, role, event, activity)) as pi:
                    observed = self._start_turn(pi, entry, state, prompt, role_data, activity=activity)
                    while True:
                        if pi.wait(cancelled=flow.paused) is None:
                            gateway.cancel()
                            pi.abort()
                            raise WorkflowPaused()
                        self._acknowledge_turn(jid, observed)
                        if flow.store.read()['stage'] in TERMINAL_STAGES:
                            break
                        fresh = self._next_results(jid, observed, activity=activity)
                        if not fresh:
                            break
                        checkpoint_pause(flow.paused)
                        activity.prompt(pi, 'Completed job results: ' + encode(self.results(fresh, parent=jid)))
        return self.ops.agent_result(entry, role)

    def _next_results(self, jid, observed, *, activity=None):
        with ExitStack() as waiting:
            recorded = False
            while not self.flow.paused():
                children = self.children(jid)
                ready = [row['id'] for row in children
                         if row['status'] in RESULT_READY and row['id'] not in observed]
                pending = [row['id'] for row in children if row['status'] in BUSY]
                if ready or not pending:
                    return ready
                if activity is not None and not recorded:
                    waiting.enter_context(activity.waiting(pending))
                    recorded = True
                with self.flow.changed:
                    self.flow.changed.wait(0.2)
            raise WorkflowPaused()

    def _agent_event(self, jid, role, event, observer):
        # Direct event fixtures can supply scratch state without constructing a Pi session.
        if isinstance(observer, dict):
            if 'observer' not in observer:
                observer['observer'] = PiActivity(self.flow.root / 'jobs' / jid, role, self.flow.env)
            observer = observer['observer']
        observer.event(event)
