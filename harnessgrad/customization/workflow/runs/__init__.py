"""Controller for durable, tool-driven Pi customization."""
from __future__ import annotations

from contextlib import contextmanager
from functools import cached_property
import os
from pathlib import Path
import shutil
import subprocess
import threading
import time
import uuid

from .. import candidates, plugin_delivery, public_summary, source_evidence, timeline
from ..activity import _secret_pattern
from ..agents.pi import resolve_executable
from ..contracts import (TASK_BRIEF_SOURCE, TERMINAL_STAGES, WorkflowPaused, actor_environment, digest,
                         identifier, implementation_identity, model_identity, require_pi_run,
                         scoring_model_identity, source_declaration)
from ..store import Store, atomic
from ..web_sources import configured_download_root
from .jobs import Jobs


class Workflow:
    def __init__(self, root, *, env=None):
        self.store = Store(root)
        self.root = self.store.root
        self.env = actor_environment(dict(os.environ if env is None else env))
        self.env.update(PYTHONDONTWRITEBYTECODE='1', HG_REVIEWED_ENVIRONMENT_ONLY='1',
                        HARNESSGRAD_WORK_ROOT=str(self.root / 'runtime'),
                        PYTHONPATH=str(Path(__file__).resolve().parents[4]))
        self.changed = threading.Condition()
        self.shutdown = threading.Event()
        self.external_pause = None
        self.jobs = Jobs(self)

    @cached_property
    def implementation(self):
        return implementation_identity()

    @staticmethod
    def check_runtime(env):
        executable = resolve_executable(env)
        if not shutil.which('bwrap', path=env.get('PATH', os.defpath)):
            raise ValueError('Pi customization requires Bubblewrap on the server')
        return executable

    def runtime(self):
        executable = self.check_runtime(self.env)
        public = {key: self.env[key] for key in ('PATH', 'HOME', 'LANG', 'LC_ALL') if key in self.env}
        try:
            version = subprocess.run([str(executable), '--version'], check=True, capture_output=True,
                                     text=True, encoding='utf-8', errors='strict', env=public).stdout.strip()
        except (OSError, UnicodeDecodeError, subprocess.CalledProcessError) as exc:
            raise ValueError('could not read the installed Pi version') from exc
        if not version or '\n' in version:
            raise ValueError('Pi did not report a CLI version')
        api = self.env.get('HG_CUSTOMIZATION_PI_WIRE_API', 'openai-completions')
        if api not in ('openai-completions', 'openai-responses'):
            raise ValueError('invalid Pi model protocol')
        return {'version': version, 'api': api}

    def initialize(self, config, *, plugin_snapshot=None, expected_base=None):
        source = Path(config['harness']).resolve()
        if (self.root.is_relative_to(Path(__file__).resolve().parents[4])
                or self.root.is_relative_to(source) or source.is_relative_to(self.root)):
            raise ValueError('run directory must be external to the repository and Base Harness')
        pi = self.runtime()
        with self.store.transaction(), timeline.bind(self.root, env=self.env):
            if (self.root / 'state.json').exists():
                raise ValueError('run already exists; resume it explicitly')
            run_id = uuid.uuid4().hex
            state = {'schema': config['schema'], 'runner': 'pi', 'pi': pi,
                     'run_id': run_id, 'config': config, 'config_sha256': digest(config),
                     'implementation_sha256': self.implementation, 'models': model_identity(self.env),
                     'stage': 'plan', 'phase': 1, 'attempt': 0, 'created_at': time.time(),
                     'history': [], 'events': [], 'candidate': None, 'pending': None,
                     'sources': [], 'source_failures': [], 'dataset': {'train': [], 'validation': []},
                     'validation_version': None, 'train_measurements': {}, 'validation_measurements': {},
                     'work': {}, 'drafts': {}, 'authored_drafts': {}, 'operations': {},
                     'main_session': uuid.uuid4().hex, 'error': None,
                     **candidates.initialize(self.root, config, env=self.env, plugin_snapshot=plugin_snapshot,
                                               expected_base=expected_base)}
            if config.get('task_brief_source'):
                state['sources'].append({'id': TASK_BRIEF_SOURCE, 'title': 'Task brief',
                                         'text_from': 'goal', 'sha256': digest(config['goal'])})
            self.store.event(state, 'initialized', source_sha256=state['current']['sha256'])
            for source in config['sources']:
                self.jobs.queue(state, 'reference', {'source': source}, parent=None)
            if folder := self.env.get('HG_CUSTOMIZATION_DOWNLOAD_DIR'):
                with configured_download_root(self.root, run_id, folder, harness_root=config['harness']):
                    self.store.save(state)
            else:
                self.store.save(state)
        return self.status()

    def status(self):
        state = self.store.read()
        require_pi_run(state)
        report = {key: state[key] for key in
                  ('run_id', 'stage', 'phase', 'attempt', 'current', 'created_at', 'updated_at')}
        report.update(data_counts={side: len(rows) for side, rows in state['dataset'].items()},
                      last_event=state['events'][-1] if state['events'] else None, error=state.get('error'))
        if pending := state.get('pending'):
            report['job'] = {**pending, 'progress': self.store.progress(pending['id'])}
        if state.get('source_failures'):
            report['source_failures'] = state['source_failures']
        if state.get('validation_summary'):
            report['validation'] = state['validation_summary']
        elif state.get('validation_measurements'):
            report['validation'] = public_summary.validation(state)
        if state.get('plugin_bundle'):
            report['plugin_bundle'] = plugin_delivery.bundle_status(self.root, state)
        return report

    def _check_binding(self, state, *, model_change=False):
        if state['pi'] != self.runtime() or state['implementation_sha256'] != self.implementation:
            raise ValueError('Pi or workflow implementation changed; resume with the original versions')
        if digest(state['config']) != state['config_sha256']:
            raise ValueError('run configuration changed')
        profiles = model_identity(self.env)
        if state['models']['AGENT'] != profiles['AGENT']:
            raise ValueError('answer model settings changed since initialization')
        if state.get('scoring_models_locked'):
            locked = {key: state['models'][key] for key in ('JUDGE', 'JUDGE_REVIEW') if key in state['models']}
            if locked != scoring_model_identity(self.env):
                raise ValueError('scoring model settings changed; restore the original scoring settings')
        if state['models']['CUSTOMIZATION'] != profiles['CUSTOMIZATION']:
            if not model_change:
                raise ValueError('workflow model settings changed; confirm the change to continue')
            self.store.event(state, 'workflow_model_changed',
                             previous=state['models']['CUSTOMIZATION'].get('MODEL'),
                             selected=profiles['CUSTOMIZATION'].get('MODEL'))
            state['models']['CUSTOMIZATION'] = profiles['CUSTOMIZATION']
            state['main_session'] = uuid.uuid4().hex
            for work in state['work'].values():
                if work['status'] in ('paused', 'queued', 'running'):
                    work['session'] = uuid.uuid4().hex

    def resume(self, recovery_note=None, workflow_model_change=False):
        with self.change() as state:
            if state['stage'] == 'frozen':
                plugin_delivery.repair_frozen(self.store, state)
                return self.status()
            self._check_binding(state, model_change=workflow_model_change)
            if recovery_note:
                state['recovery_note'] = recovery_note
            state.update(stage='plan', pending=None, error=None)
            for work in state['work'].values():
                if work['status'] in ('running', 'paused'):
                    work['status'] = 'queued'
            self.store.event(state, 'resume_requested', note=recovery_note)
        self.store.clear_pause()
        self.shutdown.clear()
        return self.status()

    def add_reference(self, source, *, base):
        row = source_declaration(source, base=base)
        with self.change() as state:
            if state['stage'] == 'frozen':
                raise ValueError('this run is frozen')
            sources = state['config']['sources'] + state.get('added_references', [])
            if row['id'] in {TASK_BRIEF_SOURCE, *(item['id'] for item in sources)}:
                raise ValueError('reference ID is already used')
            state.setdefault('added_references', []).append(row)
            entry = self.jobs.queue(state, 'reference', {'source': row}, parent=None)
        self.jobs.load_reference(entry['id'])
        return self.status()

    def retry_reference(self, source_id, *, replacement=None, base):
        source_id = identifier(source_id)
        with self.change() as state:
            if state['stage'] == 'frozen':
                raise ValueError('this run is frozen')
            sources = state['config']['sources'] + state.get('added_references', [])
            original = next((item for item in sources if item['id'] == source_id), None)
            if original is None:
                raise ValueError('unknown reference ID')
            registered = {item['id']: item for item in state['sources']}
            if any(source_id in source_evidence.related_sources(case['sources'], registered)
                   for rows in state['dataset'].values() for case in rows):
                raise ValueError('published cases use this reference; add a new source ID instead')
            replacements = state.setdefault('reference_replacements', {})
            row = (source_declaration({**replacement, 'id': source_id}, base=base)
                   if replacement else replacements.get(source_id, original))
            replacements[source_id] = row
            for job in state['work'].values():
                if job['kind'] == 'reference' and job['inputs']['source']['id'] == source_id:
                    if job['status'] in ('queued', 'paused', 'running'):
                        job['status'] = 'superseded'
            entry = self.jobs.queue(state, 'reference', {'source': row}, parent=None, retry=True)
        self.jobs.load_reference(entry['id'])
        return self.status()

    @contextmanager
    def change(self):
        with self.store.transaction():
            state = self.store.read()
            require_pi_run(state)
            yield state
            self.store.save(state)
        with self.changed:
            self.changed.notify_all()

    def paused(self):
        return (self.shutdown.is_set() or self.store.pause_requested()
                or bool(self.external_pause and self.external_pause()))

    def safe_error(self, exc):
        value = str(exc)
        pattern = _secret_pattern(self.env)
        return pattern.sub('[redacted]', value) if pattern else value

    def progress(self, job_id, progress):
        atomic(self.root / 'jobs' / job_id / 'progress.json', progress)

    def step(self, *, pause_requested=None):
        self.external_pause = pause_requested
        state = self.store.read()
        require_pi_run(state)
        if state['stage'] in TERMINAL_STAGES:
            return state['stage']
        try:
            if not self.paused():
                self._check_binding(state)
                with self.change() as state:
                    state['running_since'] = time.time()
                    for work in state['work'].values():
                        if work['status'] in ('running', 'paused'):
                            work['status'] = 'queued'
                    main = {'id': 'main', 'kind': 'main', 'session': state['main_session'], 'inputs': {}}
                # Finish resolving declared inputs before taking any role's
                # read-only view. Independent failures stay visible to the Agent.
                for job_id, work in state['work'].items():
                    if work['status'] == 'queued' and work['kind'] == 'reference':
                        self.jobs.launch(job_id)
                self.jobs.join()
                if self.paused():
                    raise WorkflowPaused()
                for job_id, work in self.store.read()['work'].items():
                    if work['status'] == 'queued' and work['kind'] != 'reference':
                        self.jobs.launch(job_id)
                self.jobs.agent(main, 'main')
        except KeyboardInterrupt:
            self.store.request_pause()
        except WorkflowPaused:
            pass
        except (RuntimeError, ValueError, OSError, subprocess.SubprocessError) as exc:
            if not self.paused():
                with self.change() as state:
                    state.update(stage='main_blocked', pending=None, error=self.safe_error(exc))
                self.shutdown.set()
        finally:
            self.jobs.join()
        with self.change() as state:
            started = state.pop('running_since', None)
            if started is not None:
                state['elapsed_s'] = state.get('elapsed_s', 0) + max(0, time.time() - started)
            stopped = state['stage'] in TERMINAL_STAGES
            paused = not stopped and (self.store.pause_requested() or (pause_requested and pause_requested()))
            if paused:
                state.update(stage='plan', pending=None)
                self.store.event(state, 'workflow_paused')
            elif not stopped:
                state.update(stage='main_blocked', pending=None,
                             error='Main Agent stopped without a finish request or further work')
        if paused:
            timeline.record('workflow', 'paused', directory=self.root)
            return 'paused'
        return state['stage']
