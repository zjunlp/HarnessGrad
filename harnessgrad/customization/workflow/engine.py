"""Single-candidate scheduler with durable boundaries and explicit agent authority."""
from __future__ import annotations

from collections import Counter
from contextlib import ExitStack
import json
import os
import shutil
from pathlib import Path
import tempfile
import time
import uuid

from harnessgrad.core.snapshot import SnapshotInvalid
from harnessgrad.core.source_tree import copy_source, identity, source_files
from harnessgrad.plugins import install as plugin_install
from harnessgrad.plugins import library as plugin_library
from harnessgrad.plugins import manifest as plugin_manifest

from .acceptance import compare, reachability, summary
from .artifacts import apply_plugin_proposal, assemble, basic_check, text_sources
from .contracts import (CANDIDATE_FILE_ROLES, SCHEMA, TASK_BRIEF_SOURCE, TOOL_ROLES, ScoringModelConfigurationError,
                        actor_environment, changed_model_role, checked_scoring_models, digest, identifier,
                        implementation_identity, missing_actor_settings, model_change_message, model_identity,
                        positive_int, read_json, source_declaration, text, uses_rubric, validate_improve_reply,
                        verify_trial_ids, verify_trial_solutions)
from .data import (assert_scoring_protocol, normalize_reviews, planned_reviews, planned_trial_solutions,
                   public_question, questions, review_result)
from .store import Store, atomic, job_fields
from . import imports as user_data
from . import import_mapping
from . import data_plan, evidence, planned_work, plugin_authoring, plugin_delivery, plugin_policy, scorers, source_evidence
from . import stopping, planning, runtime_contract, timeline

TERMINAL = {'frozen', 'incomplete', 'scoring_blocked', 'main_blocked'}
BUILD_REPLY_FAILURES = {'invalid_json', 'non_object', 'incomplete_response'}
DRAFT_FAILURE_CODES = {
    'source_locations must reference cited source IDs': 'citation_source_mismatch',
    'question cites an unknown source': 'citation_unknown_source',
    'could not read the cited source snapshot': 'citation_unavailable',
}
IMPORT_MAPPING_EXAMPLES = 8


def workflow_progress(state):
    """Expose completed work separately from adoption and historical failures."""
    comparisons = [item for item in state.get('history', []) if item['kind'] == 'acceptance']
    baseline_seen = False
    publications = []
    expansions = {'train': 0, 'validation': 0}
    for event in state.get('events', []):
        if event['kind'] == 'baseline_measured':
            baseline_seen = True
        elif event['kind'] in ('data_published', 'data_construction_completed'):
            purpose = event['purpose']
            publications.append({'purpose': purpose, 'after_baseline': baseline_seen,
                                 'attempted': event.get('attempted'), 'approved': event.get('approved'),
                                 'dataset_counts': event['counts']})
            if baseline_seen and purpose in expansions:
                expansions[purpose] += 1
    return {'prepared_candidates': state.get('attempt', 0),
            'completed_comparisons': len(comparisons),
            'latest_completed_comparison': comparisons[-1] if comparisons else None,
            'completed_train_expansion_attempts': expansions['train'],
            'completed_validation_expansion_attempts': expansions['validation'],
            'completed_diagnostics': sum(item['kind'] == 'diagnostic' for item in state.get('history', [])),
            'construction_publications': publications,
            'active_failure': {'error': state['error'], 'operation': state.get('failed_operation')}
            if state.get('error') else None}


def data_coverage(dataset):
    """Report published coverage without exposing individual validation records."""
    return {side: {'count': len(rows),
                   'categories': dict(sorted(Counter(row['category'] for row in rows).items()))}
            for side, rows in dataset.items()}


def data_source_gap_summary(state):
    gap = state.get('data_source_gap')
    if gap and (state['dataset']['validation'] or state.get('last_generated_review') or state.get('data_seen')
                or _planned_scenarios(state)):
        # Builder can see private validation prompts and unpublished draft reviews.
        return 'Additional source evidence is needed for the requested batch.'
    return gap


def _initial_data_stage(state):
    if data_plan.required(state['config']['data']) and 'data_plan' not in state:
        return 'plan_data'
    return 'build'


def _planned_scenarios(state):
    plan = state.get('data_plan')
    if plan and state['data_purpose'] == plan.get('purpose', 'initial'):
        return plan['scenarios']
    return []


def _planning_constraints(state):
    config = state['config']['data']
    if state['data_purpose'] == 'initial':
        return {key: config[key] for key in ('questions', 'validation_fraction', 'batch_size') if key in config}
    return {'questions': state['requested_count'], **({'batch_size': config['batch_size']} if 'batch_size' in config else {})}


def _construction_batches(state):
    planned = state['data_plan'].get('batches')
    if 'pending_batches' not in state:
        return planned
    scheduled = state['pending_batches']
    if planned is None:
        planned = [[item['id'] for item in _planned_scenarios(state)]]
    listed = {sid for group in scheduled for sid in group}
    return [*scheduled, *(extra for group in planned if (extra := [sid for sid in group if sid not in listed]))]


def _draft_plan_context(state, *, include_drafts=False):
    if not _planned_scenarios(state) or (state['data_purpose'] == 'initial' and any(state['dataset'].values())):
        return None
    work = state.get('planned_work', {})
    plan = state['data_plan']
    unfinished = planned_work.pending(plan['scenarios'], work)
    blocked_reviews = [item['id'] for item in unfinished if work.get(item['id'], {}).get('verify_stalled')]
    pending_ids = [item['id'] for item in unfinished if
                   not work.get(item['id'], {}).get('review_blocker')
                   and work.get(item['id'], {}).get('repair', {}).get('phase') != 'sources'
                   and (include_drafts or 'draft' not in work.get(item['id'], {}) or item['id'] in blocked_reviews)]
    scheduled = _construction_batches(state) or [pending_ids]
    if 'pending_batches' in state:
        plan = {**plan, 'batches': scheduled}
    approved = [item['id'] for item in plan['scenarios'] if 'approved' in work.get(item['id'], {})]
    difficulty_coverage = data_plan.difficulty_coverage(plan, batches=scheduled)
    return {'plan': plan, 'constraints': _planning_constraints(state),
            'topic_coverage': data_plan.topic_coverage(plan, approved=set(approved)),
            **({'difficulty_coverage': difficulty_coverage} if difficulty_coverage is not None else {}),
            'acceptance': state['config']['acceptance'],
            'approved_scenarios': approved,
            'reviewed_families': {sid: entry['approved']['family'] for sid, entry in work.items() if 'approved' in entry},
            'drafted_scenarios': [item['id'] for item in plan['scenarios'] if 'draft' in work.get(item['id'], {})],
            'pending_scenarios': [item['id'] for item in unfinished],
            'pending_scenario_ids': pending_ids,
            'pending_batches': [remaining for group in scheduled if (remaining := [sid for sid in group if sid in pending_ids])],
            'deferred_scenarios': [sid for sid in pending_ids if work.get(sid, {}).get('deferred')],
            'verify_stalled_scenarios': blocked_reviews,
            'stalled_scenarios': [sid for sid in pending_ids if work.get(sid, {}).get('stalled')],
            'drafts_awaiting_decision': [sid for sid in pending_ids if work.get(sid, {}).get('needs_decision')],
            'repair_phases': {sid: entry['repair']['phase'] for sid, entry in work.items() if 'repair' in entry}}


def _build_reply_assignment(payload):
    context = payload['context']
    return {'scenario_ids': [item['id'] for item in context.get('planned_scenarios', [])],
            'count': context.get('count'), 'purpose': context.get('purpose')}


def _build_reply_problem(diagnostics):
    last_problem = diagnostics.get('format_repair', {}).get('last_problem')
    problem = last_problem or diagnostics
    return {key: problem[key] for key in (
        'failure', 'envelope', 'json_error', 'json_recovery', 'incomplete_reason', 'finish_reason',
    ) if key in problem}


def _question_target(state):
    if scenarios := _planned_scenarios(state):
        return len(scenarios)
    if 'requested_count' in state:
        return state['requested_count']
    return state['config']['data']['questions']


def _reference_declarations(state):
    return [*state['config']['sources'], *state.get('added_references', ())]


def _import_count(state, purpose=None):
    if 'import_records' in state:
        return sum(purpose is None or row['purpose'] == purpose for row in state['import_records'])
    return sum(source['records'] for source in state.get('import_receipts', [])
               if purpose is None or source['purpose'] == purpose)


def _import_position(state):
    offset = state['import_index']
    for source in state['import_receipts']:
        if offset < source['records']:
            return source, offset
        offset -= source['records']
    raise ValueError('import cursor is outside the original records')


def _import_examples(state):
    if 'mapping_examples' in state:
        return state['mapping_examples']
    source, _ = _import_position(state)
    size = state['config']['data'].get('batch_size', IMPORT_MAPPING_EXAMPLES)
    return user_data.read_examples(source, min(size, IMPORT_MAPPING_EXAMPLES))


def _import_batch(state):
    if 'import_records' in state:
        return state['import_batch']
    source, offset = _import_position(state)
    return user_data.read_batch(source, offset, state['import_batch_count'])


def resource_records(events):
    """Keep every completion identity/timing, without repeating per-call metadata."""
    records = []
    for event in events:
        if event['kind'] != 'job_completed':
            continue
        usage = event.get('usage') or {}
        calls = usage.get('calls', [])
        complete_usage = (usage.get('logical_calls', len(calls)) == len(calls)
                          and all(not c.get('unknown_transport_attempts', 0) for c in calls))
        known = lambda key: sum(c[key] for c in calls if isinstance(c.get(key), (int, float))) \
            if complete_usage and calls and all(isinstance(c.get(key), (int, float)) for c in calls) else None
        records.append({'job': event['job'], 'status': event['status'], 'elapsed_s': event.get('elapsed_s'),
                        'reported_calls': len(calls), 'reported_input_tokens': known('prompt_tokens'),
                        'reported_output_tokens': known('completion_tokens'),
                        'logical_calls': usage.get('logical_calls'),
                        'transport_attempts': usage.get('transport_attempts'),
                        'usage_note': 'reported_calls counts usage receipts, not requests reaching the provider; missing usage is unknown'})
    return records


class Workflow:
    def __init__(self, root, *, env=None):
        self.store = Store(root)
        environment = os.environ if env is None else env
        self._missing_actor_settings = missing_actor_settings(environment)
        self.env = actor_environment(environment)
        platform = Path(__file__).resolve().parents[3]
        self.env['PYTHONPATH'] = str(platform)
        self.env['PYTHONDONTWRITEBYTECODE'] = '1'
        self.env['HG_REVIEWED_ENVIRONMENT_ONLY'] = '1'
        self.env['HARNESSGRAD_WORK_ROOT'] = str(self.store.root / 'runtime')
        self.implementation = implementation_identity()
        self._checked_imports = {}

    def initialize(self, config, *, plugin_snapshot=None, expected_base=None):
        platform = Path(__file__).resolve().parents[3]
        if self.store.root.is_relative_to(platform):
            raise ValueError('run directory must be outside the platform checkout')
        source = Path(config['harness'])
        if self.store.root.is_relative_to(source) or source.is_relative_to(self.store.root):
            raise ValueError('harness source and run directory must not contain one another')
        with timeline.bind(self.store.root, phase='1'), timeline.span('initialization'):
            return self._initialize(config, source=source, plugin_snapshot=plugin_snapshot, expected_base=expected_base)

    def _initialize(self, config, *, source, plugin_snapshot, expected_base):
        self._check_actor_settings()
        with self.store.transaction(), ExitStack() as resources:
            if (self.store.root / 'state.json').exists():
                raise ValueError('run already exists; resume it explicitly')
            with timeline.span('initialization_step', operation='check_base_harness'):
                problems = basic_check(source)
                if problems:
                    details = ' | '.join(problem['detail'] for problem in problems)
                    raise ValueError('Base Harness must be prepared before customization: ' + details)
            run_id = uuid.uuid4().hex
            if download_dir := self.env.get('HG_CUSTOMIZATION_DOWNLOAD_DIR'):
                from .web_sources import configured_download_root

                resources.enter_context(configured_download_root(self.store.root, run_id, download_dir,
                                                                harness_root=source))
            models = model_identity(self.env)
            with timeline.span('initialization_step', operation='snapshot_inputs'):
                import_receipts = user_data.snapshot(config['data'].get('imports', []), self.store.root)
            baseline = self.store.root / 'versions' / 'baseline'
            plugin_config = config.get('plugins', {})
            with timeline.span('initialization_step', operation='prepare_plugins'):
                library_path, catalog, pins, baseline_packages = plugin_delivery.prepare(
                    self.store.root, plugin_config, config['protocol'], env=self.env, snapshot=plugin_snapshot)
            with timeline.span('initialization_step', operation='assemble_baseline'):
                if baseline_packages:
                    # Measure the base before installing plugins into a copy of it.
                    with tempfile.TemporaryDirectory(prefix='.base-', dir=self.store.root) as directory:
                        base = Path(directory) / 'harness'
                        copy_source(source, base)
                        base_harness = plugin_delivery.base_metadata(base, identity(base))
                        if expected_base is not None and base_harness != expected_base:
                            raise ValueError('selected Base Harness changed before initialization')
                        base_plugin_receipts = plugin_install.installed(base)
                        sha, installed = assemble(base, baseline, plugin_config['install'], protocol=config['protocol'],
                                                  load_package=baseline_packages.__getitem__)
                else:
                    sha, installed = assemble(source, baseline, [], protocol=config['protocol'],
                                              expected_base=expected_base)
                    base_harness = plugin_delivery.base_metadata(baseline, sha)
                    base_plugin_receipts = installed
            candidate = {'path': str(baseline), 'sha256': sha}
            sources = [{'id': TASK_BRIEF_SOURCE, 'title': 'Task brief', 'text_from': 'goal',
                        'sha256': digest(config['goal'])}] if config.get('task_brief_source') else []
            state = {'schema': SCHEMA, 'run_id': run_id, 'config': config,
                     'config_sha256': digest(config), 'models': models,
                     'implementation_sha256': self.implementation,
                     'stage': 'sources',
                     'current': candidate, 'phase_reference': candidate, 'candidate': None,
                     'base_harness': base_harness, 'base_plugin_receipts': base_plugin_receipts,
                     'plugin_pins': pins, 'plugin_library': library_path, 'authored_plugins': {},
                     'phase': 1, 'attempt': 0, 'events': [], 'history': [], 'pending': None,
                     'sources': sources, 'dataset': {'train': [], 'validation': []},
                     'train_measurements': {}, 'validation_measurements': {},
                     'analysis': None, 'helper_reports': [],
                     'error': None, 'failed_operation': None, 'decision': None,
                     'created_at': time.time(), 'data_purpose': 'initial',
                     'import_receipts': import_receipts,
                     'import_index': 0, 'import_accepted': [], 'import_purposes': {}, 'data_issues': [],
                     'import_policy': 'reviewed_mapping_preserved_imports_v2', 'import_plans': {},
                     'validation_version': None}
            if base_harness['name'] == 'codex':
                runtime = read_json(baseline / 'harness.json').get('_codex_runtime')
                if isinstance(runtime, dict) and isinstance(version := runtime.get('version'), str):
                    state['base_harness_cli_version'] = version.removeprefix('codex-cli ')
            if catalog:
                state['plugin_catalog'] = catalog
            self.store.event(state, 'initialized', source_sha256=sha)
            if installed:
                self.store.event(state, 'plugins_installed', packages=installed, candidate_sha256=sha)
            self.store.save(state)
        return self.status()

    def status(self):
        state = self.store.read()
        if state['validation_measurements']:
            self._check_validation_version(state)
        return self._status(state)

    def _status(self, state):
        result = {key: state[key] for key in ('run_id', 'stage', 'phase', 'attempt', 'current',
                                             'created_at', 'updated_at')}
        result['data_counts'] = {side: len(rows) for side, rows in state['dataset'].items()}
        if 'data_plan' in state:
            result['data_plan'] = {'counts': state['data_plan']['counts']}
        if state.get('source_failures'):
            result['source_failures'] = state['source_failures']
        result['last_event'] = state['events'][-1] if state['events'] else None
        result['error'] = state.get('error')
        if state.get('scoring_issue'):
            result['scoring_issue'] = state['scoring_issue']
        if state['stage'] == 'frozen' and 'plugin_bundle' in state:
            result['plugin_bundle'] = plugin_delivery.bundle_status(self.store.root, state)
        if state['pending']:
            result['job'] = {**state['pending'], 'progress': self.store.progress(state['pending']['id'])}
        if state['validation_measurements']:
            result['validation'] = self._validation_summary(state)
        return result

    @staticmethod
    def _validation_summary(state):
        """Summarize scores after the caller has checked the loaded checkpoint."""
        report = summary(state['dataset']['validation'], state['validation_measurements'],
                         state['config']['execution']['trials'])
        return {key: report[key] for key in ('score', 'count', 'categories')} | {
            'version': state.get('validation_version')}

    def _check_validation_version(self, state):
        version = state.get('validation_version')
        if version and self._validation_snapshot(state)[0] != version['sha256']:
            raise ValueError('fixed validation version changed outside publication')

    def _validation_snapshot(self, state):
        rows = state['dataset']['validation']
        catalog = scorers.used(rows, state.get('scorers', {}))
        snapshot = {'questions': rows, **({'scorers': catalog} if catalog else {})}
        return digest(snapshot if catalog else rows), snapshot

    def _seal_validation(self, state):
        rows = state['dataset']['validation']
        if not rows:
            return
        fingerprint, snapshot = self._validation_snapshot(state)
        version = {'sha256': fingerprint, 'count': len(rows),
                   'original_user_count': _import_count(state, 'validation'),
                   'flagged_original_count': sum(x.get('status') == 'retained_original_validation_with_flag'
                                                 for x in state['data_issues'])}
        atomic(self.store.root / 'validation-versions' / (version['sha256'] + '.json'),
               {**snapshot, 'version': version, 'phase': state['phase']})
        state['validation_version'] = version

    @staticmethod
    def _task_context(state):
        return {'goal': state['config']['goal'], 'protocol': state['config']['protocol'],
                'bound_task_shape': state.get('bound_task_shape', {})}

    def _context(self, state):
        return {**self._task_context(state), 'workflow_progress': workflow_progress(state),
                'actor_contract': runtime_contract.contract()}

    def _state_facts(self, state):
        return {**planning.ledger(state), 'completion': self._completion(state),
                'validation': self._validation_summary(state) if state['validation_measurements'] else None,
                'acceptance_reachability': self._acceptance_reachability(state)}

    def _closure_gate(self, state):
        key = planning.closure_key(state)
        previous = [r for r in state.get('closure_requests', []) if r['key'] == key]
        facts, jobs = {}, []
        for record in previous:
            jid = record.get('job')
            if jid:
                jobs.append(jid)
                request = read_json(self.store.root / 'jobs' / jid / 'request.json')
                facts.update({f['id']: f for f in request['payload']['context']['program_facts']})
        return {'evidence_version': key, 'previous': previous, 'review_jobs': jobs,
                'facts': list(facts.values()), 'fact_ids': list(facts),
                'used_responses': [r['response_key'] for r in previous]}

    def _plugin_catalog(self, state):
        return ({row['ref']: row for row in state.get('plugin_catalog', [])}
                | state.get('authored_drafts', {}) | state.get('authored_plugins', {}))

    def _plugin_policy_settings(self, state):
        protected = ()
        if 'available' not in state['config'].get('plugins', {}):
            protected = tuple(plugin_library.parse_reference(row['ref'])[0] for row in state['base_plugin_receipts'])
        return {'protected': protected, 'offline': plugin_delivery.plugin_catalog.offline_mode(self.env),
                'pins': self.store.root / 'plugin-pins'}

    def _plugin_options(self, state, catalog):
        return plugin_policy.options(state['current']['path'], catalog, state['config']['protocol'],
                                     **self._plugin_policy_settings(state))

    def _remember_plugin_drafts(self, state, jid):
        records = plugin_authoring.saved_drafts(self.store.root / 'jobs' / jid)
        if records:
            if 'available' in state['config'].get('plugins', {}):
                raise ValueError('this run does not allow plugin authoring')
            drafts = state.setdefault('authored_drafts', {})
            drafts.update({ref: record for ref, record in records.items() if ref not in state['authored_plugins']})

    def _stage_plugin_proposal(self, state, reply, context, jid):
        if context['proposal_parent_sha256'] != state['current']['sha256']:
            raise ValueError('plugin selection belongs to a different adopted version')
        catalog = self._plugin_catalog(state)
        options = self._plugin_options(state, catalog.values())
        change = reply['plugin_changes']
        refs, remove = plugin_library.references(change['install']), change['remove']
        allowed = {row['ref']: row['sha256'] for row in options.get('install', [])}
        if not set(refs) <= allowed.keys() or not set(remove) <= set(options.get('remove', [])):
            raise ValueError('plugin change is outside the authorized catalog')
        state['pending_plugin_proposal'] = {
            'job': jid, 'parent': state['current']['sha256'], 'reply': reply,
            'packages': {ref: allowed[ref] for ref in refs},
        }
        state['stage'] = 'apply_plugin_proposal'

    def _apply_plugin_change(self, state, destination, staged):
        catalog = self._plugin_catalog(state)
        offline = plugin_delivery.plugin_catalog.offline_mode(self.env)
        reply = staged['reply']
        packages = staged['packages']
        for ref, sha in packages.items():
            if catalog.get(ref, {}).get('sha256') != sha:
                raise ValueError('selected plugin no longer matches the pinned catalog')

        def load(ref):
            try:
                return plugin_delivery.load_package(self.store.root, catalog, ref,
                                                    library_path=state['plugin_library'], offline=offline)
            except (OSError, ValueError) as exc:
                raise OSError(f'could not load selected plugin {ref}: {exc}') from exc

        options = {'install': [{'ref': ref, 'sha256': sha} for ref, sha in packages.items()],
                   'remove': reply['plugin_changes']['remove']}
        result = apply_plugin_proposal(state['current']['path'], destination, reply, options=options,
                                       protocol=state['config']['protocol'], load_package=load,
                                       parent_sha256=staged['parent'])
        drafts = {ref: state['authored_drafts'][ref] for ref in packages if ref in state.get('authored_drafts', {})}
        if drafts:
            result['authored_plugins'] = {ref: {key: value for key, value in row.items() if key != 'run_draft'}
                                          for ref, row in drafts.items()}
        return result

    def _apply_staged_plugin_proposal(self, state):
        staged = state['pending_plugin_proposal']
        jid = staged['job']
        if staged['parent'] != state['current']['sha256'] or state['candidate']:
            raise ValueError('plugin proposal does not match the currently adopted Harness')
        destination = self.store.root / 'versions' / ('proposal-' + jid)
        receipt = self.store.root / 'jobs' / jid / 'candidate.json'
        binding = {'parent': staged['parent'], 'proposal': digest(staged['reply']), 'packages': staged['packages']}
        if receipt.exists():
            saved = read_json(receipt)
            if saved['binding'] != binding:
                raise ValueError('candidate receipt belongs to different inputs')
            proposal = saved['result']
            if proposal['path'] != str(destination) or identity(destination) != proposal['sha256']:
                raise ValueError('applied candidate changed before scheduler recovery')
        else:
            if destination.exists():
                if destination == Path(state['current']['path']):
                    raise ValueError('cannot overwrite the adopted candidate')
                shutil.rmtree(destination)
            with (timeline.bind(self.store.root, job=jid, phase=str(state['phase'])),
                  timeline.span('plugin_proposal')):
                proposal = self._apply_plugin_change(state, destination, staged)
            atomic(receipt, {'binding': binding, 'result': proposal})
        self.store.event(state, 'candidate_checked', proposal=proposal)
        if proposal['problems']:
            timeline.record('candidate', 'rejected', directory=self.store.root, job=jid,
                            code='candidate_basic_checks', failed=len(proposal['problems']))
            raise ValueError('candidate failed basic checks: ' + json.dumps(proposal['problems']))
        state.pop('pending_plugin_proposal')
        if not proposal['changed']:
            timeline.record('candidate', 'skipped', directory=self.store.root, job=jid, code='candidate_unchanged')
            state['history'].append({'kind': 'no_change', 'reason': 'Plugin proposal left the candidate unchanged.'})
            state['stage'] = 'plan'
            return
        version = {key: proposal[key] for key in ('path', 'sha256')}
        state['candidate_change'] = {
            'parent_sha256': staged['parent'], 'candidate_sha256': version['sha256'],
            'objective': state.get('objective'), 'hypothesis': proposal.get('hypothesis', ''),
            'plugin_changes': proposal['plugin_changes']}
        if proposal.get('authored_plugins'):
            state['candidate_plugins'] = proposal['authored_plugins']
        state['candidate'] = version
        state['attempt'] += 1
        state['stage'] = 'validate_candidate'
        timeline.record('candidate', 'ready', directory=self.store.root, job=jid, attempt=state['attempt'])

    def _plugin_tool_policy(self, state, context):
        catalog = self._plugin_catalog(state)
        settings = self._plugin_policy_settings(state)
        protocol = state['config']['protocol']
        refs, _, assessments = plugin_policy.selection(state['current']['path'], catalog.values(), protocol, **settings)
        return {'catalog': list(catalog.values()), 'library': state['plugin_library'],
                'can_author': context['can_author_plugins'], 'protocol': protocol,
                'protected': list(settings['protected']), 'offline': settings['offline'],
                'installable': refs, 'assessments': assessments}

    def _edit_context(self, state, task_ids=None):
        training = self._training(state)
        if task_ids is not None:
            training = [item for item in training if item['question']['id'] in task_ids]
        candidate_paths = sorted(source_files(state['current']['path']))
        parent_sha256 = state['current']['sha256']
        catalog = self._plugin_catalog(state)
        if 'available' in state['config'].get('plugins', {}):
            plugin_options = self._plugin_options(state, catalog.values())
        else:
            refs, removable, _ = plugin_policy.selection(state['current']['path'], catalog.values(),
                state['config']['protocol'], **self._plugin_policy_settings(state))
            plugin_options = {'install_count': len(refs), 'remove': removable}
        capabilities = plugin_manifest.capabilities(state['current']['path'])
        return {**self._context(state), 'candidate_paths': candidate_paths,
                **({'plugin_options': plugin_options} if plugin_options else {}),
                'plugin_capabilities': capabilities,
                'can_author_plugins': bool(capabilities) and 'available' not in state['config'].get('plugins', {}),
                'proposal_parent_sha256': parent_sha256,
                'objective': state.get('objective', 'Improve the candidate'), 'training': training,
                'training_scope': {'selected': [x['question']['id'] for x in training],
                                   'total': len(state['dataset']['train']), 'aggregates_cover_full_partitions': True},
                'runtime_example': runtime_contract.training_example(training),
                'state_facts': self._state_facts(state), 'analysis': state['analysis'],
                'last_candidate_feedback': state.get('last_candidate_feedback'),
                'provided_materials': state['sources']}

    def _training(self, state):
        # Review prose can quote other records, including validation questions.
        # Only scoped codes and this training record's import identity may cross.
        reviews = {item['id']: {'status': item['status'], 'record_id': item.get('record_id'),
                               **{key: item.get('review', {}).get(key)
                                  for key in ('verdict', 'issue', 'subject')}}
                   for item in state.get('data_issues', [])
                   if item.get('status', '').startswith('retained_original_')}
        for review in reviews.values():
            if review['issue'] not in {'reference_error', 'ambiguous', 'unsupported',
                                       'scorer_error', 'protocol_mismatch'}:
                review['issue'] = 'unspecified'
        return evidence.training_context(state['dataset']['train'], state['train_measurements'], reviews=reviews)

    def _analysis_context(self, state, task_ids=None):
        validation_rows_sha256 = digest(state['dataset']['validation'])
        facts = [evidence.fact('workflow_progress', {
            'candidate_sha256': state['current']['sha256'],
            'config_sha256': state['config_sha256'], 'phase': state['phase']}, workflow_progress(state))]
        for side in ('train', 'validation'):
            rows = state['dataset'][side]
            if side == 'train' and not state['train_measurements']:
                continue
            report = summary(rows, state[side + '_measurements'], state['config']['execution']['trials'])
            facts.append(evidence.fact(side + '_summary', {
                'partition': side, 'candidate_sha256': state['current']['sha256'],
                'dataset_sha256': validation_rows_sha256 if side == 'validation' else digest(rows)}, {
                    'score': report['score'], 'count': report['count'], 'categories': report['categories'],
                    'category_counts': dict(Counter(row['category'] for row in rows))}))
        feedback = state.get('last_candidate_feedback')
        capacity = self._acceptance_reachability(state)
        facts.append(evidence.fact('acceptance_reachability', {
            'candidate_sha256': state['current']['sha256'],
            'dataset_sha256': validation_rows_sha256,
            'policy_sha256': digest(state['config']['acceptance'])}, capacity))
        if feedback:
            comparison = feedback['comparison']
            facts.append(evidence.fact('validation_comparison', {
                'partition': 'validation', 'parent_sha256': feedback['parent_sha256'],
                'candidate_sha256': feedback['candidate_sha256'],
                'validation_version': comparison.get('validation_version')}, comparison))
        training = self._training(state)
        if task_ids is not None:
            training = [item for item in training if item['question']['id'] in set(task_ids)]
        state_facts = self._state_facts(state)
        return {**self._context(state), 'training': training, 'evidence_contract': 'references_v2',
                'acceptance_reachability': capacity,
                'analysis_objective': state.get('objective'),
                'training_scope': {'selected': [item['question']['id'] for item in training],
                                   'total': len(state['dataset']['train']),
                                   'aggregates_cover_full_partitions': True},
                'provided_materials': state['sources'],
                'runtime_example': runtime_contract.training_example(training),
                'state_facts': state_facts,
                'current_candidate_sha256': state['current']['sha256'], 'program_facts': facts,
                'validation': state_facts['validation'], 'history': state['history'],
                'last_candidate_feedback': feedback}

    def _previous_mapping(self, state):
        """Return a rejected plan only to the same source's data builder."""
        failed = state.get('failed_operation') or {}
        if not failed.get('job'):
            return None
        job = self.store.root / 'jobs' / failed['job']
        request = read_json(job / 'request.json')
        if request['kind'] != 'agent':
            return None
        payload = request['payload']; context = payload['context']
        if payload['role'] == 'map_import' and context['source_id'] == state['mapping_source']:
            result = read_json(job / 'result.json')
            previous = result.get('output', {}).get('reply')
            return previous if result.get('status') == 'completed' and isinstance(previous, dict) else None
        if payload['role'] == 'review_mapping' and {r['source_id'] for r in
                context['original_examples']} == {state['mapping_source']}:
            return context['plan']
        return None

    def _draft_sources(self, state, *, trial_rows=None):
        if state.get('draft_origin') == 'import':
            # Imported rows cite their original records. Only the explicit
            # supporting documents belong in the independent trial.
            selected = state['sources']
        else:
            rows = state['draft'] if trial_rows is None else trial_rows
            cited = {sid for row in rows for sid in row['sources']}
            if trial_rows is None:
                records = {source['id']: source for source in state['sources']}
                cited = set(source_evidence.related_sources(cited, records))
            selected = [source for source in state['sources'] if source['id'] in cited]
        excerpts = state.get('draft_source_excerpts', {})
        if trial_rows is None:
            return [source | {'excerpts': excerpts[source['id']]} if source['id'] in excerpts else source
                    for source in selected]
        locations = {(sid, location['locator'],
                      location.get('quote', (location.get('offset', 0), location.get('length'))))
                     for row in trial_rows for sid, selectors in row.get('source_locations', {}).items()
                     for location in selectors}
        public = []
        for source in selected:
            sid = source['id']
            reference = {'id': sid, 'title': source['title']}
            origin = source.get('origin')
            if isinstance(origin, str) and origin.startswith(('https://', 'http://')):
                reference['origin'] = origin
            matching = [{key: value for key, value in excerpt.items() if key != 'requested_length'}
                        for excerpt in excerpts.get(sid, [])
                        if ((sid, excerpt['locator'], excerpt['text']) in locations
                            or (sid, excerpt['locator'], (excerpt['offset'], excerpt['requested_length'])) in locations)]
            if matching:
                reference['excerpts'] = matching
            elif source.get('text_from') == 'goal':
                # The scoped independent trial has no separate goal field.
                reference['text'] = state['config']['goal']
            elif 'text' in source:
                reference['text'] = source['text']
            public.append(reference)
        return public

    def _available_trial_ids(self, state):
        tried = {solution['id'] for solution in state['solutions']}
        tried.update(sid for sid, entry in state.get('planned_work', {}).items() if entry.get('trial_failure'))
        rows = self._import_review_rows(state, state['draft'])
        return [row['id'] for row in rows if 'turns' in row and row['id'] not in tried]

    @staticmethod
    def _import_review_rows(state, rows):
        if scope := state.get('import_review_scope'):
            selected = set(scope)
            return [row for row in rows if row['id'] in selected]
        return rows

    def _trial_questions(self, rows):
        # Authored IDs and metadata can encode the answer. Give the fresh
        # request only prompt turns and opaque IDs local to this call.
        return [{'id': f'question-{index}', 'turns': [{'prompt': turn['prompt']} for turn in row['turns']]}
                for index, row in enumerate(rows, start=1)]

    def _trial_rows(self, state):
        draft = {row['id']: row for row in state['draft']}
        return [draft[qid] for qid in state['trial_ids']]

    def _family_purposes(self, state):
        existing = {row['family']: purpose for purpose, rows in state['dataset'].items() for row in rows}
        return {**{item['family']: item['purpose'] for item in _planned_scenarios(state)}, **existing}

    def _advance_planned(self, state):
        scenarios = _planned_scenarios(state)
        work = state.get('planned_work', {})
        unfinished = planned_work.pending(scenarios, work)
        if not unfinished:
            state['verified'] = [work[item['id']]['approved'] for item in scenarios]
            state['data_attempted'] = len(work)
            state['stage'] = 'publish'
            return
        ready_reviews = {item['id']: work[item['id']] for item in unfinished
                         if 'draft' in work.get(item['id'], {}) and not work[item['id']].get('verify_stalled')
                         and not work[item['id']].get('review_blocker')}
        drafted = list(ready_reviews.values())
        for group in state.get('pending_batches', ()):
            scoped = [ready_reviews[sid] for sid in group if sid in ready_reviews]
            if scoped:
                drafted = scoped
                break
        if drafted:
            self._set_planned_review(state, drafted)
            return
        blockers = {item['id']: work[item['id']]['repair'] for item in unfinished
                    if work.get(item['id'], {}).get('needs_decision') and not work[item['id']].get('deferred')}
        if blockers:
            scenarios_to_repair = list(blockers)
            self._failure(state, 'Rejected drafts require a decision about what to repair, reschedule, or defer.',
                          {'awaiting': 'build', 'diagnostics': {
                              'failure': 'drafts_need_recovery', 'scenario_ids': scenarios_to_repair,
                              'draft_rejections': {sid: {'reason': issue['error'],
                                  'same_submission_seen': issue.get('same_submission_seen', False)}
                                  for sid, issue in blockers.items()}},
                           'build_reply_recovery': {'scenario_ids': scenarios_to_repair,
                                                    'count': len(blockers), 'purpose': state['data_purpose'],
                                                    'dispatch_from_plan': True}})
            return
        gaps = [item['id'] for item in unfinished
                if work.get(item['id'], {}).get('repair', {}).get('phase') == 'sources']
        if planned_work.next_batch(scenarios, work, size=1, batches=_construction_batches(state)):
            state['stage'] = 'build'
            return
        if recovery := self._quality_recovery(state):
            self._failure(state, 'Unresolved independent review or calibration requires a recovery decision.',
                          {'awaiting': 'verify', 'diagnostics': {'quality_recovery': True,
                           'scenario_ids': [row['id'] for row in recovery['scenarios']]}})
            return
        blocked_reviews = [item['id'] for item in unfinished if work.get(item['id'], {}).get('verify_stalled')]
        if blocked_reviews:
            self._failure(state, 'Independent review did not return usable decisions for the remaining drafts.',
                          {'awaiting': 'verify', 'diagnostics': {'scenario_ids': blocked_reviews,
                           'review_failures': {sid: work[sid]['verify_feedback'] for sid in blocked_reviews}}})
            return
        ids = gaps or [item['id'] for item in unfinished]
        stalled = all(work.get(sid, {}).get('stalled') for sid in ids)
        message = ('Development sources are insufficient for the remaining scenarios.' if gaps else
                   'The remaining scenarios require a recovery decision.')
        self._failure(state, message, {'awaiting': 'build', 'diagnostics': {
            'planned_no_progress': stalled, 'planned_source_gap': bool(gaps), 'scenario_ids': ids}})

    def _offer_difficulty_calibration(self, state):
        objective = state['data_plan'].get('calibration_objective')
        if (not objective or 'difficulty_calibration' in state or state['data_purpose'] != 'initial'
                or any(state['dataset'].values())):
            return False
        work = state['planned_work']
        scenarios = [{key: item[key] for key in ('id', 'description', 'capability', 'difficulty', 'topic') if key in item}
                     for item in _planned_scenarios(state)
                     if item['purpose'] == 'train' and 'approved' in work.get(item['id'], {})]
        if not scenarios:
            return False
        state['difficulty_calibration'] = {'status': 'offered', 'objective': objective, 'scenarios': scenarios}
        state['stage'] = 'plan'
        self.store.event(state, 'difficulty_calibration_offered', scenario_ids=[item['id'] for item in scenarios])
        return True

    def _consume_planned_build(self, state, output, assigned, jid, *, advance=True, checkpointed=()):
        work = state.setdefault('planned_work', {})
        assigned = [item for item in assigned if not {'draft', 'approved'}.intersection(work.get(item['id'], {}))]
        existing = {source['id']: source for source in state['sources']}
        researched = {source['id']: source for source in output.get('research_sources', [])}
        sources = researched | existing
        excerpts, cached_sections = {}, {}
        reply = output.get('reply')
        existing_scorers = state.get('scorers', {})
        definitions = reply.get('scorers', {}) if isinstance(reply, dict) else {}
        used_scorers = {}

        def validate(row):
            catalog = scorers.register_for_task(existing_scorers | used_scorers, definitions, row)
            questions([row], sources=sources, scorer_catalog=catalog)
            assert_scoring_protocol([row], state['config']['protocol'])
            excerpts[row['id']] = source_evidence.excerpts(
                [row], sources, run_root=self.store.root, goal=state['config']['goal'], cache=cached_sections)
            used_scorers.update(scorers.used([row], catalog))

        raw = reply.get('questions') if isinstance(reply, dict) else None
        submitted = raw if isinstance(raw, dict) else {}
        accepted, issues = data_plan.bind_drafts(reply, assigned, validate=validate)
        if used_scorers:
            state['scorers'] = existing_scorers | used_scorers
        global_gap = reply.get('needs_sources') if isinstance(reply, dict) and set(reply) == {'needs_sources'} else None
        gaps = []
        source_ids = sorted(sources)
        if accepted:
            timeline.record('scenario', 'completed', directory=self.store.root, job=jid,
                            operation='draft', scenario_ids=list(accepted), count=len(accepted))
        for item in assigned:
            sid = item['id']
            if sid not in accepted and not advance:
                if sid in issues:
                    timeline.record('scenario', 'failed', directory=self.store.root, job=jid,
                                    scenario_id=sid, code='draft_checkpoint_invalid')
                continue
            if sid not in submitted and isinstance(raw, dict) and (accepted or checkpointed):
                # A useful partial submission leaves the remaining cases eligible.
                timeline.record('scenario', 'skipped', directory=self.store.root, job=jid,
                                operation='draft', scenario_id=sid, code='draft_deferred')
                continue
            entry = work.setdefault(sid, {})
            if sid in accepted:
                entry.update(draft=accepted[sid], excerpts=excerpts[sid])
                for field in ('repair', 'needs_decision', 'deferred', 'stalled', 'independent_solution',
                              'trial_failure', 'verify_feedback', 'verify_stalled', 'review_blocker', 'review_followup'):
                    entry.pop(field, None)
                continue
            previous = submitted.get(sid)
            local_gap = isinstance(previous, dict) and set(previous) == {'needs_sources'}
            gap = previous['needs_sources'] if local_gap else global_gap
            if isinstance(gap, str) and gap.strip():
                state['data_source_gap'] = gap.strip()
                planned_work.reject(entry, phase='sources', error=gap.strip(), signature=source_ids)
                gaps.append(sid)
                timeline.record('scenario', 'skipped', directory=self.store.root, job=jid,
                                operation='draft', scenario_id=sid, code='missing_sources')
            else:
                error = issues[sid]
                planned_work.reject(entry, phase='build', error=error, signature=[error, digest(previous)],
                                    previous=previous)
                entry['needs_decision'] = True
                code = DRAFT_FAILURE_CODES.get(error, 'draft_rejected')
                timeline.record('scenario', 'failed', directory=self.store.root, job=jid,
                                operation='draft', scenario_id=sid, code=code, action='awaiting_recovery_decision')

        cited = set(source_evidence.related_sources(
            (sid for row in accepted.values() for sid in row['sources']), sources))
        state['sources'] = [*existing.values(), *(source for sid, source in researched.items()
                                                   if sid in cited and sid not in existing)]
        if gaps:
            self.store.event(state, 'data_sources_needed', job=jid, purpose=state['data_purpose'], scenario_ids=gaps)
        if not any(entry.get('repair', {}).get('phase') == 'sources' for entry in work.values()):
            state.pop('data_source_gap', None)
        if advance:
            state['solutions'] = []
            state.pop('trial_ids', None)
            self._advance_planned(state)
        return list(accepted)

    def _consume_saved_drafts(self, state, payload, jid):
        from .tool_runtime import read_draft_checkpoints

        assigned = {item['id']: item for item in payload['context'].get('planned_scenarios', ())}
        if assigned:
            try:
                checkpoints = read_draft_checkpoints(self.store.root / 'jobs' / jid)
            except OSError as exc:
                checkpoints = []
                timeline.record('scenario', 'failed', directory=self.store.root, job=jid,
                                code='unreadable_draft_checkpoints', error_type=type(exc).__name__)
            for receipt in checkpoints:
                sid = receipt.get('scenario_id')
                if sid not in assigned:
                    continue
                try:
                    output = {'reply': {'questions': {sid: receipt['question']}, 'scorers': receipt['scorers']},
                              'research_sources': receipt['research_sources']}
                    self._consume_planned_build(state, output, [assigned[sid]], jid, advance=False)
                except (ValueError, OSError, TypeError, KeyError) as exc:
                    timeline.record('scenario', 'failed', directory=self.store.root, job=jid,
                                    scenario_id=sid, code='draft_checkpoint_invalid', error_type=type(exc).__name__)
        work = state.get('planned_work', {})
        accepted = [sid for sid in assigned if {'draft', 'approved'}.intersection(work.get(sid, {}))]
        return accepted, [sid for sid in assigned if sid not in accepted]

    def _new_build_sources(self, state, jid):
        def acquired(job):
            directory = self.store.root / 'jobs' / job / 'acquired-sources'
            if directory.is_symlink():
                return set()
            return {path.stem for path in directory.glob('*.json') if path.is_file() and not path.is_symlink()}

        new = acquired(jid) - {row['id'] for row in state['sources']}
        for job in state['build_research_jobs']:
            if not new:
                break
            if job != jid:
                new.difference_update(acquired(job))
        return sorted(new)

    @staticmethod
    def _set_planned_review(state, entries):
        excerpts, seen = {}, set()
        for entry in entries:
            for source, sections in entry['excerpts'].items():
                for section in sections:
                    location = (source, section['locator'], section['offset'],
                                section['requested_length'], len(section['text']))
                    if location not in seen:
                        seen.add(location)
                        excerpts.setdefault(source, []).append(section)
        state['draft'] = [entry['draft'] for entry in entries]
        state['solutions'] = [entry['independent_solution'] for entry in entries if 'independent_solution' in entry]
        state['draft_source_excerpts'] = excerpts
        state['draft_origin'] = 'generated'
        state['stage'] = 'verify'

    @staticmethod
    def _quality_recovery(state):
        imported = state.get('draft_origin') == 'import'
        if imported:
            held = state.get('import_quality_blocks', {})
        else:
            work = state.get('planned_work', {})
            held = {item['id']: entry['review_blocker'] for item in _planned_scenarios(state)
                    if (entry := work.get(item['id'], {})).get('review_blocker')}
        if not held:
            return None
        # Main makes scope decisions using safe diagnostics, not validation questions or control answers.
        return {
            'can_redraft': not imported and any(issue.get('subject') != 'scenario' for issue in held.values()),
            'scenarios': [
                {'id': sid, 'stage': issue['stage'], 'code': issue['code'],
                 **{key: issue[key] for key in ('subject', 'verdict', 'scenario_issue') if key in issue}}
                for sid, issue in held.items()
            ],
        }

    def _choose_quality_recovery(self, state, action, scenario_ids, objective):
        state['error'] = state['failed_operation'] = None
        if state.get('draft_origin') == 'import':
            state['import_review_scope'] = scenario_ids
            state['import_recheck_objective'] = objective
            state['stage'] = 'verify'
            return
        entries = [state['planned_work'][sid] for sid in scenario_ids]
        if action == 'recheck_scenarios':
            for entry in entries:
                entry['review_followup'] = {**entry['review_blocker'], 'objective': objective}
                entry.pop('verify_stalled', None)
            self._set_planned_review(state, entries)
            return
        for entry in entries:
            issue = entry.pop('review_blocker')
            row = entry.pop('draft')
            entry['repair'] = {'phase': 'scorer' if issue['stage'] == 'check_scorers' else 'verify',
                               'error': issue['reason'], 'objective': objective,
                               'previous_draft': planned_work.content(row)}
            for field in ('controls', 'calibration_issues'):
                if field in issue:
                    entry['repair'][field] = issue[field]
            if solution := entry.get('independent_solution'):
                entry['repair']['independent_solution'] = solution
            for field in ('excerpts', 'review_followup', 'verify_feedback', 'verify_stalled'):
                entry.pop(field, None)
        self._advance_planned(state)

    def _approve_planned(self, state):
        work = state['planned_work']
        for row in state['verified']:
            entry = work[row['id']]
            entry['approved'] = row
            entry.pop('draft', None)
            entry.pop('excerpts', None)
            entry.pop('issues', None)
            entry.pop('review_blocker', None)
            entry.pop('review_followup', None)
        if state['verified']:
            timeline.record('scenario', 'completed', directory=self.store.root, operation='approve',
                            scenario_ids=[row['id'] for row in state['verified']],
                            completed=sum('approved' in item for item in work.values()),
                            total=len(_planned_scenarios(state)))
        self.store.event(state, 'data_batch_verified', accepted=len(state['verified']),
                         collected=sum('approved' in entry for entry in work.values()), attempted=len(work))
        state['solutions'] = []
        if not self._offer_difficulty_calibration(state):
            self._advance_planned(state)

    def _consume_planned_review(self, state, reply, jid):
        work = state['planned_work']
        scenarios = _planned_scenarios(state)
        require_family = state['data_plan'].get('family_policy') == data_plan.FAMILY_POLICY
        reviews, passed, problems = planned_reviews(state['draft'], reply, require_family=require_family,
            family_purposes=self._family_purposes(state) if require_family else None,
            purpose_by_id={item['id']: item['purpose'] for item in scenarios},
            difficulty_scenario_ids={item['id'] for item in scenarios if 'difficulty' in item})
        issue_counts = Counter(review['issue'] for review in reviews.values() if review['verdict'] != 'pass')
        for row in state['draft']:
            sid = row['id']
            entry = work[sid]
            if sid in passed:
                entry.pop('verify_feedback', None)
                entry.pop('verify_stalled', None)
                continue
            if review := reviews.get(sid):
                issue = {'stage': 'verify', 'code': review['issue'], 'reason': review['reason'],
                         'verdict': review['verdict'], 'job': jid,
                         **{key: review[key] for key in ('subject', 'scenario_issue') if key in review}}
                prior = entry.get('review_followup')
                trial_available = 'independent_solution' in entry
                local_recheck = review.get('next_step') == 'recheck' and (
                    prior is None or (trial_available and not prior.get('independent_trial_available')))
                issue['independent_trial_available'] = trial_available
                if local_recheck:
                    entry['review_followup'] = issue
                else:
                    entry['review_blocker'] = issue
                timeline.record('scenario', 'partial' if local_recheck else 'rejected',
                                directory=self.store.root, job=jid, operation='verify',
                                scenario_id=sid, code=review['issue'],
                                action='recheck' if local_recheck else 'quality_recovery')
            else:
                problem = problems.get(sid, 'No independent review was submitted for this scenario.')
                if entry.get('verify_feedback') == problem:
                    entry['verify_stalled'] = True
                entry['verify_feedback'] = problem
                timeline.record('scenario', 'rejected', directory=self.store.root, job=jid,
                                operation='verify', scenario_id=sid, code='review_missing_or_invalid')
        state['history'].append({'kind': 'data_review', 'accepted': len(passed), 'retained': len(passed),
                                 'flagged_original_validation': 0, 'total': len(state['draft']), 'report_job': jid,
                                 'issue_counts': {**issue_counts, **({'invalid_review': len(problems)} if problems else {})}})
        if not passed:
            self._advance_planned(state)
            return
        state['draft'] = state['verified'] = list(passed.values())
        state['scorer_checks'] = {sid: reviews[sid].get('scorer_tests', {}) for sid in passed}
        state['rubric_checks'] = {sid: reviews[sid].get('rubric_tests', {}) for sid in passed}
        state['file_checks'] = {sid: reviews[sid]['file_tests'] for sid, row in passed.items() if 'case' in row}
        timeline.record('scenario', 'completed', directory=self.store.root, job=jid,
                        operation='verify', scenario_ids=list(passed), count=len(passed))
        state['stage'] = 'check_scorers'

    def _repair_failed_scorers(self, state, failures, jid):
        previous = state.get('scorer_repair')
        if not failures and not previous:
            return False
        errors = {}
        for failure in failures:
            errors.setdefault(failure['id'], []).append(failure)
        drafts = {row['id']: row for row in state['draft']}
        passed = [row for row in state['verified'] if row['id'] not in errors]
        def reviewed_controls(qid):
            if 'case' in drafts[qid]:
                return state.get('file_checks', {}).get(qid)
            deterministic = state.get('scorer_checks', {}).get(qid, {})
            rubric = state.get('rubric_checks', {}).get(qid)
            return {'scorer_tests': deterministic, 'rubric_tests': rubric} if rubric else deterministic

        controls = {qid: reviewed_controls(qid) for qid in errors}
        if state.get('draft_origin') == 'import':
            held = state.setdefault('import_quality_blocks', {})
            for sid, issues in errors.items():
                held[sid] = self._calibration_blocker(issues, controls[sid], jid)
            self._hold_import_quality(state, jid)
            return True
        if _planned_scenarios(state):
            for sid, issues in errors.items():
                state['planned_work'][sid]['review_blocker'] = self._calibration_blocker(issues, controls[sid], jid)
                timeline.record('scenario', 'failed', directory=self.store.root, operation='check_scorers',
                                scenario_id=sid, code=issues[0]['code'], action='quality_recovery')
            state['verified'] = passed
            self._approve_planned(state)
            return True

        previous = previous or {'drafts': [], 'approved': [], 'pending': {}}
        current = {row['id']: row for row in previous['drafts']} | drafts
        approved = {row['id']: row for row in [*previous['approved'], *passed]}
        if not errors:
            state['draft'] = list(current.values())
            state['verified'] = [approved[qid] for qid in current if qid in approved]
            state.pop('scorer_repair', None)
            return False

        pending = {qid: {'previous_draft': drafts[qid], 'error': '; '.join(item['error'] for item in issues),
                         'controls': controls[qid]} for qid, issues in errors.items()}
        state['scorer_repair'] = {'drafts': list(current.values()), 'approved': list(approved.values()),
                                  'pending': pending}
        unchanged = pending.keys() == previous['pending'].keys() and all(
            all(item[key] == previous['pending'][qid][key] for key in ('previous_draft', 'error'))
            for qid, item in pending.items())
        if unchanged:
            self._failure(state, 'Scorer repair is not progressing.', {'awaiting': 'build',
                          'diagnostics': {'scorer_repair_stalled': True}})
        else:
            state['stage'] = 'build'
        return True

    @staticmethod
    def _calibration_blocker(issues, controls, jid):
        return {'stage': 'check_scorers', 'code': issues[0]['code'], 'subject': 'scorer', 'job': jid,
                'reason': '; '.join(issue['error'] for issue in issues),
                'controls': controls, 'calibration_issues': issues}

    def _hold_import_quality(self, state, jid):
        state.pop('import_review_scope', None)
        state.pop('import_recheck_objective', None)
        self._failure(state, 'Imported tasks need scoring review after failing independently reviewed cases.',
                      {'awaiting': 'check_scorers', 'job': jid, 'diagnostics': {
                          'quality_recovery': True, 'scenario_ids': list(state['import_quality_blocks'])}})

    def _consume_import_recheck(self, state, reply, jid):
        rows = self._import_review_rows(state, state['draft'])
        selected = {row['id'] for row in rows}
        reply = normalize_reviews(reply)
        checked = review_result(rows, reply, retain_ids=selected, require_controls=True)
        replacements = {row['id']: row for row in checked}
        state['verified'] = [replacements.get(row['id'], row) for row in state['verified']]
        flags = set(state['import_flags']) - selected
        overrides = state.setdefault('import_review_overrides', {})
        for review in reply['reviews']:
            sid = review['id']
            state['scorer_checks'][sid] = review.get('scorer_tests', {})
            state['rubric_checks'][sid] = review.get('rubric_tests', {})
            if 'case' in replacements[sid]:
                state['file_checks'][sid] = review['file_tests']
            overrides[sid] = {'job': jid, 'review': review}
            if review['verdict'] != 'pass':
                flags.add(sid)
        state['import_flags'] = sorted(flags)
        state['stage'] = 'check_scorers'

    def _unavailable_reference_ids(self, state):
        loaded = {row['id'] for row in state['sources']}
        failed = {row['id'] for row in state.get('source_failures', ())} - loaded
        return [row['id'] for row in _reference_declarations(state) if row['id'] in failed]

    def _research_scenario_ids(self, state):
        work = state.get('planned_work', {})
        return [item['id'] for item in _planned_scenarios(state)
                if 'approved' not in work.get(item['id'], {})
                and work.get(item['id'], {}).get('repair', {}).get('phase') == 'sources']

    def _research_scenarios(self, state, scenario_ids, objective):
        for sid in scenario_ids:
            entry = state['planned_work'][sid]
            for field in ('stalled', 'deferred', 'needs_decision'):
                entry.pop(field, None)
            entry['repair']['phase'] = 'build'
        state['requested_build_scenarios'] = scenario_ids
        state['data_objective'] = objective
        state['error'] = state['failed_operation'] = None
        state['stage'] = 'build'
        timeline.record('scenario', 'scheduled', directory=self.store.root, operation='draft',
                        scenario_ids=scenario_ids, code='source_gap_reopened')

    def _completion(self, state):
        reports = {}
        for side in ('train', 'validation'):
            try:
                rows = state['dataset'][side]
                reports[side] = summary(rows, state[side + '_measurements'], state['config']['execution']['trials']) if rows else None
            except ValueError:
                reports[side] = None
        target = state['config'].get('target')
        score = reports['validation']['score'] if reports['validation'] else None
        floors = state['config']['acceptance']['hard_floors']
        hard_failures = [key for key, floor in floors.items()
                         if reports['validation'] is None or reports['validation']['categories'].get(key, -1) < floor]
        training_requested = bool(state['train_measurements']) or state.get('after_train') == 'plan'
        return {'candidate_sha256': state['current']['sha256'], 'target': target,
                'validation_score': score, 'target_met': score >= target if score is not None and target is not None else None,
                'training_complete': reports['train'] is not None,
                'training_pending': training_requested and reports['train'] is None,
                'validation_complete': reports['validation'] is not None,
                'measurements_complete': all(reports.values()),
                'active_candidate': state['candidate'] is not None, 'hard_failures': hard_failures}

    def _acceptance_reachability(self, state):
        try:
            return reachability(state['dataset']['validation'], state['validation_measurements'],
                                trials=state['config']['execution']['trials'], policy=state['config']['acceptance'])
        except ValueError:
            return {'status': 'unknown', 'reason': 'Current validation measurements are incomplete.'}

    def _advisory_recovery(self, state):
        failure = state.get('advisory_failure') or state.get('failed_operation') or {}
        operation = failure.get('awaiting')
        completion = self._completion(state)
        return ((operation == 'review_finish' or (operation == 'analyze' and completion['training_complete']))
                and (state.get('failed_operation') or {}).get('awaiting') in ('analyze', 'review_finish', 'helper')
                and completion['validation_complete'] and not completion['training_pending'] and not state['candidate'])

    def _main_context(self, state):
        ready = bool(state['dataset']['train'] and state['validation_measurements'])
        failed = state.get('failed_operation') or {}
        failed_stage = failed.get('stage')
        operation = failed.get('awaiting')
        build_reply_recovery = failed.get('build_reply_recovery')
        quality = self._quality_recovery(state) if failed.get('diagnostics', {}).get('quality_recovery') else None
        defer_keep_runnable = []
        if failed_stage == 'verify_trial':
            operation = failed_stage
        draft_plan = _draft_plan_context(state, include_drafts=operation in ('verify', 'verify_trial'))
        if state['error']:
            allowed = ['retry', 'incomplete', 'delegate']
            if quality:
                allowed.remove('retry')
                if any(item.get('subject') != 'scenario' for item in quality['scenarios']):
                    allowed.append('recheck_scenarios')
                if quality['can_redraft']:
                    allowed.append('repair_scenarios')
            if operation in ('map_import', 'review_mapping'):
                allowed.append('revise_mapping')
            review_operations = ('verify_trial', 'verify', 'check_scorers')
            if (operation == 'import' or failed_stage in ('import', 'publish_imports')
                    or (state.get('draft_origin') == 'import' and operation in review_operations)):
                allowed.append('review_imports')
            elif draft_plan and (operation in ('build', *review_operations) or failed_stage == 'publish'):
                allowed.append('revise_plan')
                if draft_plan['pending_scenario_ids']:
                    allowed.append('reschedule')
                if 'retry' in allowed and failed.get('diagnostics', {}).get('planned_no_progress'):
                    allowed.remove('retry')
                if build_reply_recovery and build_reply_recovery['scenario_ids']:
                    affected = set(build_reply_recovery['scenario_ids'])
                    work = state.get('planned_work', {})
                    scenarios = _planned_scenarios(state)
                    other = [item for item in scenarios if item['id'] not in affected]
                    has_drafts = any('draft' in work.get(item['id'], {})
                                     and not work[item['id']].get('verify_stalled')
                                     and not work[item['id']].get('review_blocker') for item in other)
                    if has_drafts or planned_work.next_batch(other, work, size=1):
                        allowed.append('defer_batch')
                    elif len(affected) > 1:
                        defer_keep_runnable = [item['id'] for item in scenarios if item['id'] in affected
                                               and planned_work.next_batch([item], work, size=1)]
                        if defer_keep_runnable:
                            allowed.append('defer_batch')
            elif operation in ('build', *review_operations) or failed_stage == 'publish':
                allowed.append('rebuild_data')
            if self._advisory_recovery(state):
                allowed.extend(['improve', 'diagnostic'])
                if self._completion(state)['training_complete']:
                    allowed.append('reanalyze')
                else:
                    allowed.append('measure_train')
                if not self._completion(state)['hard_failures']:
                    allowed.append('finish')
        elif ready:
            allowed = ['improve', 'build_train', 'extend_validation',
                       'diagnostic', 'delegate', 'finish', 'incomplete']
            completion = self._completion(state)
            if not completion['training_complete']:
                allowed.append('measure_train')
            if (not completion['validation_complete'] or completion['training_pending']
                    or completion['active_candidate'] or completion['hard_failures']):
                allowed.remove('finish')
        else:
            allowed = ['build_train', 'incomplete']
        unresolved_review = failed.get('diagnostics', {}).get('unresolved_review')
        if unresolved_review or failed.get('diagnostics', {}).get('scorer_repair_stalled'):
            allowed = [action for action in allowed if action != 'retry']
        if 'retry' in allowed and not (failed.get('job') or failed_stage
                                       or (build_reply_recovery or {}).get('dispatch_from_plan')):
            allowed.remove('retry')
        reference_ids = self._unavailable_reference_ids(state)
        research_ids = self._research_scenario_ids(state) if draft_plan else []
        if reference_ids:
            allowed.append('retry_references')
        if research_ids:
            allowed.append('research_scenarios')
        if failed_stage == 'apply_plugin_proposal' and state.get('pending_plugin_proposal'):
            allowed = [action for action in allowed if action != 'retry']
            allowed.append('reconsider_proposal')
            if failed.get('diagnostics', {}).get('retryable'):
                allowed.append('retry_application')
        if (state['error'] and not state['pending'] and state['candidate']
                and (state.get('candidate_failure') or {}).get('candidate_sha256') == state['candidate']['sha256']):
            allowed.append('abandon_candidate')
        if (failed.get('awaiting') == 'review_finish' and
                failed.get('diagnostics', {}).get('failure', '').startswith('repeated_invalid')):
            allowed = [a for a in allowed if a != 'retry']
        allowed.append('adjust_execution')
        state_facts = self._state_facts(state)
        capacity = state_facts['acceptance_reachability']
        if capacity['status'] == 'unreachable' and 'improve' in allowed:
            allowed.remove('improve')
        reply_repair = None
        if failed.get('awaiting') in ('verify', 'review_finish') and failed.get('job'):
            result_path = self.store.root / 'jobs' / failed['job'] / 'result.json'
            result = read_json(result_path) if result_path.exists() else {}
            output = result.get('output', {})
            repairs = output.get('contract_repairs', output.get('decision_repairs', []))
            if repairs:
                reply_repair = planning.repair_diagnostics(failed['awaiting'], repairs[-1]['error'])
                request = read_json(self.store.root / 'jobs' / failed['job'] / 'request.json')
                if planning.repeated_review_recovery(request, result, state['implementation_sha256']):
                    allowed = [a for a in allowed if a != 'retry']
                    reply_repair = {**reply_repair, 'repeated_recovery': True,
                        'recovery': 'A separately scheduled corrective retry already returned the same invalid control '
                                    'after receiving that exact feedback. Rewording the objective or using a new job ID '
                                    'does not change the evidence. Choose justified different work or end incomplete.'}
        closure_gate = self._closure_gate(state)
        finish_feedback = state.get('finish_feedback')
        if finish_feedback and finish_feedback['job'] not in closure_gate['review_jobs']:
            finish_feedback = None
        calibration = state.get('difficulty_calibration')
        if calibration and calibration['status'] in ('offered', 'measured', 'failed'):
            allowed = ['continue_construction', 'revise_plan']
            if calibration['status'] == 'offered':
                allowed.append('calibrate_difficulty')
            else:
                selected = set(calibration['scenario_ids'])
                calibration = {**calibration, 'scenarios': [item for item in calibration['scenarios']
                                                            if item['id'] in selected]}
                if calibration['status'] == 'failed':
                    allowed.append('retry')
        else:
            calibration = None
        return {**self._context(state), 'allowed_actions': allowed,
                **({'difficulty_calibration': calibration} if calibration else {}),
                **({'draft_plan': draft_plan} if draft_plan else {}),
                **({'quality_recovery': quality} if quality else {}),
                **({'reference_recovery': {'source_ids': reference_ids}} if reference_ids else {}),
                **({'research_recovery': {'scenario_ids': research_ids,
                    'batch_size': state['config']['data'].get('batch_size')}} if research_ids else {}),
                **({'build_reply_recovery': {**build_reply_recovery, 'diagnostics': failed['diagnostics'],
                    'research_jobs': state.get('build_research_jobs', []),
                    **({'defer_keep_runnable_scenario_ids': defer_keep_runnable} if defer_keep_runnable else {})}}
                   if build_reply_recovery else {}),
                'retry_role': {'edit': 'improve', 'plan': 'main',
                               'verify_trial': 'verify'}.get(operation, operation),
                'retry_job_id': failed.get('job'),
                'failed_plugin_proposal': (state['pending_plugin_proposal']['reply']
                                           if failed_stage == 'apply_plugin_proposal'
                                           and state.get('pending_plugin_proposal') else None),
                'previous_main_failure': state.get('main_failure'),
                'helper_failure': state.get('helper_failure'),
                'reply_repair': reply_repair,
                'state_facts': state_facts, 'closure_gate': closure_gate,
                'finish_basis_options': ['scope_complete', 'no_supported_plan'] +
                    (['target_met'] if state_facts['completion']['target_met'] else []) +
                    (['statistical_limit'] if capacity['status'] == 'unreachable' else []),
                'execution_policy': {'role_timeouts': state.get('role_timeouts', {}),
                    'initial_request_timeout_s': state['config']['execution']['request_timeout_s']},
                'execution_profile': planning.execution_profile(state['events']),
                'training_catalog': [{'id': q['id'], 'category': q['category'],
                    'scores': [x['score'] for x in state['train_measurements'].get(q['id'], [])]}
                    for q in state['dataset']['train']],
                'current': state['current']['sha256'], 'phase': state['phase'],
                'completion': state_facts['completion'],
                'analysis': state['analysis'], 'validation': state_facts['validation'],
                'training_ids': [row['id'] for row in state['dataset']['train']],
                'data_counts': {key: len(value) for key, value in state['dataset'].items()},
                'data_coverage': data_coverage(state['dataset']),
                'data_source_gap': data_source_gap_summary(state),
                'unavailable_sources': state.get('source_failures', []),
                'import_progress': {
                    'original_records': _import_count(state),
                    'reviewed_records': state.get('import_index', 0),
                    'approved_records': len(state.get('import_accepted', [])) - sum(
                        x.get('status', '').startswith('retained_original_') for x in state.get('data_issues', [])),
                    'retained_records': len(state.get('import_accepted', [])),
                    'flagged_original_validation_records': sum(
                        x.get('status') == 'retained_original_validation_with_flag' for x in state.get('data_issues', [])),
                    'flagged_original_training_records': sum(
                        x.get('status') == 'retained_original_train_with_flag' for x in state.get('data_issues', [])),
                    'flagged_original_pool_records': sum(
                        x.get('status') == 'retained_original_pool_with_flag' for x in state.get('data_issues', [])),
                    'withheld_records': state.get('import_index', 0) - len(state.get('import_accepted', [])),
                    'last_assigned_batch_records': state.get('import_batch_count', len(state.get('import_batch', []))),
                    'published': any(event['kind'] == 'imports_published' for event in state['events'])},
                'data_issues': {'count': len(state.get('data_issues', [])),
                               'flagged_original_validation': sum(
                                   issue.get('status') == 'retained_original_validation_with_flag'
                                   for issue in state.get('data_issues', [])),
                               'flagged_original_training': sum(
                                   issue.get('status') == 'retained_original_train_with_flag'
                                   for issue in state.get('data_issues', [])),
                               'withheld': sum(issue.get('status') == 'withheld_by_independent_verifier'
                                               for issue in state.get('data_issues', []))},
                'last_candidate_feedback': state.get('last_candidate_feedback'),
                'target': state['config'].get('target'), 'history': state['history'],
                'completion': self._completion(state), 'finish_feedback': finish_feedback,
                'acceptance_reachability': capacity,
                'adoption_blocked_actions': ['improve'] if capacity['status'] == 'unreachable' else [],
                'provided_materials': state['sources'],
                'helper_capabilities': {'file_access': False, 'network': False, 'execution': False,
                                        'provided_materials_in_context': True, 'training_selection': 'task_ids'},
                'recovery_note': state.get('recovery_note'),
                'helper_reports': state['helper_reports'],
                'error': state['error'], 'failed_operation': state['failed_operation'],
                'mapping_review': state.get('mapping_review_summary')
                if (state.get('failed_operation') or {}).get('job') ==
                   (state.get('mapping_review_summary') or {}).get('job') else None,
                'recent_decisions': [event['decision'] for event in state['events']
                                     if event['kind'] == 'main_decision'][-20:],
                'recent_failures': [event for event in state['events']
                                    if event['kind'] == 'execution_failed'][-20:],
                'resource_records': resource_records(state['events'])}

    def _agent(self, state, role, context, awaiting):
        state['awaiting'] = awaiting
        default_timeout = state['config']['execution']['request_timeout_s']
        payload = {'role': role, 'context': context,
                   'timeout': state.get('role_timeouts', {}).get(role, default_timeout)}
        if role in TOOL_ROLES and awaiting != 'verify_trial':
            payload['tool_policy'] = {'web_research': state['config'].get('web_research')}
            if role == 'build' and state.get('build_research_jobs'):
                payload['tool_policy']['research_jobs'] = state['build_research_jobs']
            if role == 'improve':
                payload['tool_policy']['plugins'] = self._plugin_tool_policy(state, context)
        if role in CANDIDATE_FILE_ROLES:
            payload.setdefault('tool_policy', {})['candidate_path'] = state['current']['path']
        self.store.submit(state, 'agent', payload, env=self.env)

    def _case_sources(self, state, rows):
        required = {item['source'] for row in rows for item in row.get('case', {}).get('inputs', ())}
        return [source for source in state['sources'] if source['id'] in required]

    def _measure(self, state, side, candidate, awaiting, *, rows=None, sample='formal'):
        state['awaiting'] = awaiting
        rows = state['dataset'][side] if rows is None else rows
        models = self._job_models(state, rows)
        if awaiting != 'difficulty_calibration' and any(role in models for role in ('JUDGE', 'JUDGE_REVIEW')):
            self._lock_scoring_models(state, models)
        sources = self._case_sources(state, rows)
        catalog = scorers.used(rows, state.get('scorers', {}))
        self.store.submit(state, 'measure', {
            'run_id': state['run_id'], 'config': state['config'], 'models': models,
            'implementation_sha256': state['implementation_sha256'],
            'questions': rows, **({'sources': sources} if sources else {}),
            **({'scorers': catalog} if catalog else {}),
            'candidate': candidate, 'sample': sample,
            **({'plugin_activation_probe': True} if awaiting == 'validate_candidate' else {})}, env=self.env)

    def _job_models(self, state, rows):
        models = {'AGENT': state['models']['AGENT'], 'CUSTOMIZATION': state.get(
            'measurement_workflow_model', state['models']['CUSTOMIZATION'])}
        if uses_rubric(rows):
            models['CUSTOMIZATION'] = state['models']['CUSTOMIZATION']
            models.update(checked_scoring_models(self.env, timeout=state['config']['execution']['request_timeout_s']))
        return models

    def _lock_scoring_models(self, state, models):
        if not state.get('scoring_models_locked'):
            state['models'].pop('JUDGE_REVIEW', None)
            state['models'].update({role: models[role] for role in ('JUDGE', 'JUDGE_REVIEW') if role in models})
            state['scoring_models_locked'] = True
            self.store.event(state, 'scoring_models_locked')

    def _check_actor_settings(self):
        if self._missing_actor_settings:
            raise ValueError('Missing customization actor settings: ' + ', '.join(self._missing_actor_settings))

    def _check_state(self, state, *, check_model=True):
        if digest(state['config']) != state['config_sha256']:
            raise ValueError('run configuration changed; comparisons cannot resume')
        if state.get('role_timeouts_sha256', digest({})) != digest(state.get('role_timeouts', {})):
            raise ValueError('development execution settings changed outside scheduler')
        user_data.check_snapshots(state.get('import_receipts', []), cache=self._checked_imports)
        self._check_validation_version(state)
        if state.get('implementation_sha256') != self.implementation:
            raise ValueError('workflow or evaluator implementation changed; measurement reuse refused')
        if check_model:
            self._check_actor_settings()
            if role := changed_model_role(state, self.env):
                raise ValueError(model_change_message(role))
        if state['stage'] not in TERMINAL and identity(state['current']['path']) != state['current']['sha256']:
            raise ValueError('adopted version changed outside the scheduler')

    def _check_checkpoint(self, state, *, check_model=True):
        try:
            self._check_state(state, check_model=check_model)
        except (ValueError, OSError, RuntimeError, KeyError, TypeError) as exc:
            timeline.record('workflow', 'failed', directory=self.store.root,
                            operation=state['stage'], job=(state.get('pending') or {}).get('id'),
                            code='checkpoint_invalid', error_type=type(exc).__name__)
            raise

    def step(self, *, pause_requested=None):
        with self.store.transaction():
            state = self.store.read()
            reference = state.get('reference_retry')
            explicit_reference = reference and not reference.get('requested_by_main')
            pausing = not explicit_reference and (
                self.store.pause_requested() or (pause_requested is not None and pause_requested()))
            check_model = not explicit_reference
            finished = None
            if state['stage'] not in TERMINAL and state['pending']:
                finished = self.store.poll(state, env=self.env,
                                           before_relaunch=lambda: self._check_checkpoint(state, check_model=check_model),
                                           allow_relaunch=not pausing)
                if finished == 'paused':
                    return 'paused'
                if finished is None:
                    return 'running'
            self._check_checkpoint(state, check_model=check_model)
            if state['stage'] in TERMINAL:
                return state['stage']
            if finished is not None:
                request, result = finished
                if (request['kind'] in ('measure', 'check_scorers')
                        and request['payload'].get('implementation_sha256') != state['implementation_sha256']):
                    timeline.record('workflow', 'failed', directory=self.store.root, job=request['id'],
                                    code='job_implementation_mismatch', operation=state['awaiting'])
                    raise ValueError('pending evaluation belongs to a different execution implementation')
                if result['status'] == 'paused':
                    if pausing:
                        return 'paused'
                    return self._resume_paused_job(state, request)
                pending = state['pending']
                state['pending'] = None
                payload = request['payload']
                if request['kind'] == 'agent' and payload['role'] == 'build':
                    # Research receipts may exist even if the worker never returned a draft.
                    state.setdefault('build_research_jobs', []).append(pending['id'])
                if payload.get('role') == 'review_finish' and state.get('closure_requests'):
                    state['closure_requests'][-1]['job'] = pending['id']
                self.store.event(state, 'job_completed', job=pending['id'],
                                 role=payload.get('role', request['kind']), timeout_s=payload.get('timeout'),
                                 input_bytes=len(json.dumps(payload.get('context', {})).encode()),
                                 status=result['status'], elapsed_s=result.get('elapsed_s'),
                                 usage=result.get('output', {}).get('usage'))
                fields = job_fields(state, request)
                diagnostics = result.get('diagnostics') or {}
                problem = diagnostics.get('failure') or diagnostics.get('scoring_issue')
                if result['status'] == 'interrupted':
                    problem = 'worker_lost'
                if problem == 'worker_start_failed':
                    fields.update(phase='startup', error_type=diagnostics.get('error_type'),
                                  exit_code=diagnostics.get('exit_code'))
                timeline.record('job', result['status'], directory=self.store.root,
                                elapsed_s=result.get('elapsed_s'), code=problem, **fields)
                if state['awaiting'] == 'retry_reference':
                    self._finish_reference_retry(state, result, pending['id'])
                elif result['status'] != 'completed':
                    self._failed_job(state, payload, result, pending['id'])
                else:
                    try:
                        with timeline.bind(self.store.root, job=pending['id'], role=fields['role'],
                                           operation=fields['operation'], phase=str(state['phase'])):
                            with timeline.span('job_result'):
                                self._consume(state, result['output'], pending['id'], request=request,
                                              launch_retries=not pausing)
                    except (ValueError, OSError, RuntimeError, KeyError, TypeError) as exc:
                        self._failure(state, str(exc), {'job': pending['id'], 'awaiting': state['awaiting']},
                                      code='job_result_rejected')
                self.store.save(state)
                return 'paused' if pausing and state['stage'] not in TERMINAL else state['stage']
            if pausing:
                return 'paused'
            try:
                self._dispatch(state)
            except ScoringModelConfigurationError as exc:
                self._failure(state, str(exc), {'stage': state['stage'], 'diagnostics': {
                    'scoring_issue': 'judge-configuration', 'missing': list(exc.missing)}})
            except (ValueError, OSError, RuntimeError, KeyError, TypeError) as exc:
                self._failure(state, str(exc), {'stage': state['stage']}, code='dispatch_failed')
            self.store.save(state)
            return state['stage']

    def _resume_paused_job(self, state, request):
        jid = state['pending']['id']
        payload = request['payload']
        if request['kind'] == 'agent' and payload['role'] == 'build':
            if jid not in state.setdefault('build_research_jobs', []):
                state['build_research_jobs'].append(jid)
            completed, remaining = self._consume_saved_drafts(state, payload, jid)
            if completed:
                if not remaining:
                    state['pending'] = None
                    self._advance_planned(state)
                    self.store.save(state)
                    return state['stage']
                context = payload['context']
                payload = {**payload, 'context': {**context, 'count': len(remaining),
                    'sources': state['sources'], 'scorers': state.get('scorers', {}),
                    'unavailable_sources': state.get('source_failures', []),
                    'planned_scenarios': [row for row in context['planned_scenarios'] if row['id'] in remaining],
                    'planned_repairs': {sid: repair for sid, repair in context.get('planned_repairs', {}).items()
                                        if sid in remaining}}}
        if request['kind'] == 'agent' and payload['role'] == 'improve':
            self._remember_plugin_drafts(state, jid)
            payload = {**payload, 'tool_policy': {**payload['tool_policy'],
                'plugins': self._plugin_tool_policy(state, payload['context'])}}
        self.store.resume_paused(state, request, env=self.env, payload=payload)
        return 'running'

    def _failed_job(self, state, payload, result, jid):
        if state['awaiting'] == 'difficulty_calibration':
            self._fail_difficulty_calibration(state, job=jid, status=result['status'],
                partial=result.get('output', {}).get('partial', {}), diagnostics=result.get('diagnostics', {}))
            return
        if payload.get('role') == 'improve':
            self._remember_plugin_drafts(state, jid)
        diagnostics = result.get('diagnostics', {})
        operation = {'job': jid, 'awaiting': state['awaiting'],
                     'progress': result.get('progress') or self.store.progress(jid), 'diagnostics': diagnostics}
        observed = timeline.page(self.store.root)
        event_types = {'job', 'tool', 'web_fetch', 'web_archive', 'model_request', 'native_search',
                       'reply_validation', 'reference', 'worker', 'trial', 'scorer_calibration'}
        fields = ('tool', 'tool_call_id', 'call', 'call_index', 'call_count', 'phase', 'operation', 'code', 'reason_code',
                  'error_type', 'exit_code', 'elapsed_s', 'remaining_s', 'status_code', 'json_error', 'line', 'column',
                  'source_id', 'search_id', 'linked_job', 'host', 'route', 'bytes_received', 'bytes_total')
        def summarize(row):
            return {'event': row['event'], 'status': row['status'],
                    **{key: row['fields'][key] for key in fields if key in row['fields']}}

        recent = [row for row in observed['events'] if row.get('job') == jid and row['event'] in event_types]
        operation['activity'] = [summarize(row) for row in reversed(recent)]
        acquisition = {'web_fetch', 'web_archive', 'reference', 'native_search'}
        failures = {'timeout', 'failed', 'rejected', 'interrupted'}
        scheduled = any(row['event'] == 'job' and row['status'] == 'scheduled' for row in recent)
        incomplete = observed['incomplete']
        # Keep the context bounded, but preserve one older acquisition failure when
        # later model/tool traffic pushed it out of the recent portion.
        while (before := observed['before']) is not None and not scheduled:
            observed = timeline.page(self.store.root, before=before)
            incomplete |= observed['incomplete']
            for row in observed['events']:
                if row.get('job') != jid or row['event'] not in event_types:
                    continue
                operation['activity_truncated'] = True
                if row['event'] == 'job' and row['status'] == 'scheduled':
                    scheduled = True
                    break
                if row['event'] in acquisition and row['status'] in failures:
                    operation['earlier_acquisition_failure'] = summarize(row)
                    break
            if 'earlier_acquisition_failure' in operation:
                break
        if incomplete:
            operation['activity_incomplete'] = True
        failure = diagnostics.get('failure')
        planned = payload.get('context', {}).get('planned_scenarios')
        if (state['awaiting'] == 'build' and payload.get('role') == 'build'
                and (planned or failure in BUILD_REPLY_FAILURES)):
            assignment = _build_reply_assignment(payload)
            new_sources = self._new_build_sources(state, jid)
            usage = result.get('output', {}).get('usage', {})
            completed = []
            if planned:
                completed, pending = self._consume_saved_drafts(state, payload, jid)
                if completed and not pending:
                    self._advance_planned(state)
                    return
                assignment = {**assignment, 'scenario_ids': pending, 'count': len(pending)}
            recovery = {**assignment, 'timeout_s': payload['timeout'], 'elapsed_s': result.get('elapsed_s'),
                        'logical_calls': usage.get('logical_calls'), 'new_source_ids': new_sources}
            if completed:
                recovery['checkpointed_scenario_ids'] = completed
            if failure in BUILD_REPLY_FAILURES:
                previous = payload.get('build_reply_retry', {})
                # Archived research can still be reused, but it does not resolve an output format problem.
                if (previous.get('assignment') == assignment
                        and _build_reply_problem(diagnostics) in previous['problems']):
                    recovery['same_scope_parser_error_seen'] = True
            operation['build_reply_recovery'] = recovery
        self._failure(state, result.get('error', 'execution interrupted'), operation, status=result['status'])

    def _failure(self, state, error, operation, *, status='failed', code=None):
        stage = operation.get('awaiting') or operation.get('stage')
        if stage == 'difficulty_calibration':
            self._fail_difficulty_calibration(state, job=operation.get('job'), status=status,
                                             diagnostics=operation.get('diagnostics'), code=code)
            return
        candidate = state.get('candidate')
        diagnostics = operation.get('diagnostics', {})
        unresolved_review = diagnostics.get('unresolved_review')
        previous_failure = state.get('failed_operation') or {}
        job = operation.get('job')
        linked = previous_failure.get('job')
        code = code or diagnostics.get('failure') or diagnostics.get('scoring_issue')
        if status == 'interrupted':
            code = 'worker_lost'
        elif unresolved_review and not code:
            code = 'unresolved_review'
        if diagnostics.get('planned_no_progress'):
            code = 'scenario_repair_stalled'
        elif diagnostics.get('planned_source_gap'):
            code = 'missing_sources'
        elif diagnostics.get('scorer_repair_stalled'):
            code = 'scorer_repair_stalled'
        timeline.record('workflow', status, directory=self.store.root, operation=stage, job=job,
                        linked_job=linked if linked != job else None, code=code,
                        scenario_ids=diagnostics.get('scenario_ids') or
                        (operation.get('build_reply_recovery') or {}).get('scenario_ids'))
        if candidate and stage in ('validate_candidate', 'accept'):
            # Keep independent evidence of the candidate failure even if a
            # subsequent helper fails. Do not include private validation output.
            state['candidate_failure'] = {
                'attempt': state['attempt'], 'parent_sha256': state['current']['sha256'],
                'candidate_sha256': candidate['sha256'], 'validation_version': state.get('validation_version'),
                'failed_stage': stage, 'job': operation.get('job') or state.get('candidate_validation_job'),
                'execution_status': status,
                'plugin_changes': (state.get('candidate_change') or {}).get('plugin_changes', {}),
            }
            if unresolved_review:
                state['candidate_failure']['unresolved_review'] = unresolved_review
        self.store.event(state, 'execution_failed', error=error, operation=operation)
        if stage == 'helper' and previous_failure:
            # Keep the original recovery target when optional advice fails.
            state['helper_failure'] = operation
            state['stage'] = 'plan'
            return
        if stage == 'plan':
            state['main_failure'] = {**operation, 'code': code or 'main_decision_failed'}
            state['stage'] = 'main_blocked'
            timeline.record('workflow', 'paused', directory=self.store.root, operation='main_blocked',
                            job=job, linked_job=linked, code=code or 'main_decision_failed')
            return
        if operation.get('awaiting') in ('analyze', 'review_finish'):
            state['advisory_failure'] = operation
        elif operation.get('awaiting') != 'helper':
            state.pop('advisory_failure', None)
        state['error'] = error
        state['failed_operation'] = operation
        scoring_issue = diagnostics.get('scoring_issue')
        if stage == 'check_scorers' and not state.get('scoring_models_locked') and scoring_issue:
            state['scoring_issue'] = {'code': scoring_issue}
            if missing := operation['diagnostics'].get('missing'):
                state['scoring_issue']['missing'] = missing
            state['stage'] = 'scoring_blocked'
            timeline.record('workflow', 'failed', directory=self.store.root, operation='scoring_blocked',
                            job=job, code=scoring_issue)
            return
        state['stage'] = 'plan'

    def _fail_difficulty_calibration(self, state, *, job, status, partial=None, diagnostics=None, code=None):
        calibration = state['difficulty_calibration']
        partial, diagnostics = partial or {}, diagnostics or {}
        issues = [{key: issue[key] for key in ('task_id', 'trial', 'phase', 'code', 'error_type', 'turn', 'http_status')
                   if key in issue} for issue in diagnostics.get('measurement_issues', ())]
        code = code or diagnostics.get('failure') or diagnostics.get('scoring_issue')
        code = ('worker_lost' if status == 'interrupted' else code or 'difficulty_calibration_failed')
        report = {'status': 'failed', 'report_job': job, 'code': code, 'issues': issues,
                  **{key: partial[key] for key in ('completed', 'total') if key in partial}}
        calibration.update(report)
        state['history'].append({'kind': 'difficulty_calibration', 'objective': calibration['objective'],
                                 'scenario_ids': calibration['scenario_ids'], **report})
        state['failed_operation'] = {'awaiting': 'difficulty_calibration', 'job': job, 'diagnostics': {'failure': code}}
        state['error'] = 'The optional baseline difficulty trial could not complete.'
        state['stage'] = 'plan'
        self.store.event(state, 'difficulty_calibration_failed', job=job, code=code)
        timeline.record('workflow', status, directory=self.store.root,
                        operation='difficulty_calibration', job=job, code=code,
                        scenario_ids=calibration['scenario_ids'])

    @staticmethod
    def _difficulty_trial_result(receipt):
        result = {key: receipt[key] for key in ('status', 'score')}
        if any(turn.get('outcome') == 'missing_submission' for turn in receipt.get('turns', ())):
            result['submission'] = 'missing'
        elif isinstance(outcome := receipt.get('outcome'), dict):
            reason = outcome['evidence'].get('reason')
            if reason in ('missing_outputs', 'invalid_outputs'):
                result['submission'] = 'missing' if reason == 'missing_outputs' else 'invalid'
        return result

    def add_reference(self, declaration, *, base):
        """Archive a new reference alongside the original, immutable run inputs."""
        declaration = source_declaration(declaration, base=base)
        sid = declaration['id']
        with self.store.transaction():
            state = self.store.read()
            self._park_paused_construction(state)
            if state['stage'] == 'frozen' or state['pending']:
                raise ValueError('adding a reference requires an idle, unfrozen run')
            self._check_state(state, check_model=False)
            if sid == TASK_BRIEF_SOURCE or any(row['id'] == sid for row in (*_reference_declarations(state), *state['sources'])):
                raise ValueError('reference ID already exists in this run')
            state.setdefault('added_references', []).append(declaration)
            self.store.event(state, 'reference_added', source_id=sid)
            self._submit_references(state, [declaration])

    def _park_paused_construction(self, state):
        pending = state.get('pending')
        if not pending or pending['kind'] != 'agent' or not self.store.pause_requested():
            return
        request = self.store.checked_request(pending)
        payload = request['payload']
        if payload['role'] not in ('plan_data', 'build'):
            return
        status = self.store.poll(state, env=self.env, allow_relaunch=False)
        if status != 'paused' and not (isinstance(status, tuple) and status[1]['status'] == 'paused'):
            return
        state['pending'] = None
        if payload['role'] == 'build':
            jid = pending['id']
            if jid not in state.setdefault('build_research_jobs', []):
                state['build_research_jobs'].append(jid)
            completed, remaining = self._consume_saved_drafts(state, payload, jid)
            if completed and not remaining:
                self._advance_planned(state)
            else:
                state['parked_build'] = {'request': pending, 'remaining': remaining}
        self.store.event(state, 'paused_construction_parked', job=pending['id'], role=payload['role'])

    def retry_reference(self, source_id, *, replacement=None, base):
        """Load one failed declared source and keep the scheduler position."""
        source_id = identifier(source_id)
        with self.store.transaction():
            state = self.store.read()
            self._park_paused_construction(state)
            if state['stage'] == 'frozen' or state['pending']:
                raise ValueError('reference retry requires an idle, unfrozen run')
            original = next((source for source in _reference_declarations(state) if source['id'] == source_id), None)
            failed = any(row['id'] == source_id for row in state.get('source_failures', []))
            loaded = any(row['id'] == source_id for row in state['sources'])
            snapshot = self.store.root / 'source-snapshots' / f'{source_id}.json'
            if not original or not failed or loaded:
                raise ValueError('only failed declared sources can be retried')
            if replacement is not None and snapshot.exists():
                raise ValueError('an existing reference snapshot must be reused')
            self._check_state(state, check_model=False)
            replacements = state.get('source_replacements', {})
            declaration = replacements.get(source_id, original)
            if replacement is not None:
                metadata = {key: original[key] for key in ('id', 'title') if key in original}
                if not isinstance(replacement, dict) or len(replacement) != 1 or set(replacement) - {'path', 'url', 'text'}:
                    raise ValueError('reference replacement needs one path, URL or text')
                declaration = source_declaration({**metadata, **replacement}, base=base)
                state['source_replacements'] = {**replacements, source_id: declaration}
            self.store.event(state, 'reference_retry_requested', source_id=source_id, replaced=replacement is not None)
            timeline.record('reference_retry', 'scheduled', directory=self.store.root,
                            source_id=source_id, code='reference_replaced' if replacement is not None else None)
            self._submit_references(state, [declaration])

    def _submit_references(self, state, declarations, *, requested_by_main=False, launch=True):
        state['reference_retry'] = {'source_ids': [row['id'] for row in declarations],
                                    'stage': state['stage'], 'awaiting': state.get('awaiting'),
                                    'requested_by_main': requested_by_main}
        state['stage'] = 'sources'
        state['awaiting'] = 'retry_reference'
        config = state['config']
        self.store.submit(state, 'sources', {'sources': declarations, 'web_policy': config.get('web_research'),
            'timeout': config['execution']['request_timeout_s']}, env=self.env, launch=launch)

    def _finish_reference_retry(self, state, result, job):
        retry = state.pop('reference_retry')
        output = result.get('output', {}) if result['status'] == 'completed' else {}
        loaded = {row['id']: row for row in output.get('sources', [])}
        failures = {row['id']: row for row in output.get('source_failures', [])}
        selected = retry['source_ids'] if 'source_ids' in retry else [retry['id']]
        declared = {row['id']: row for row in _reference_declarations(state)}
        previous = {row['id']: row for row in state.get('source_failures', ())}
        for sid in selected:
            source, failure = loaded.get(sid), failures.get(sid)
            if result['status'] != 'completed':
                # The worker checkpoints successful references before proceeding to the next.
                try:
                    snapshot = read_json(self.store.root / 'source-snapshots' / f'{sid}.json')
                except (OSError, ValueError):
                    pass
                else:
                    if isinstance(snapshot, dict) and snapshot.get('id') == sid:
                        source = snapshot
            if not source and not failure:
                failure = {'id': sid, 'title': declared[sid].get('title', sid), 'reason': 'reference_job_failed'}
            if source:
                state['sources'].append(source)
                previous.pop(sid, None)
            else:
                previous[sid] = failure
            self.store.event(state, 'reference_retry_finished', source_id=sid, status='loaded' if source else 'failed')
            timeline.record('reference_retry', 'completed' if source else 'failed', directory=self.store.root,
                            source_id=sid, job=job, elapsed_s=result.get('elapsed_s'),
                            code=failure.get('reason') if not source else None)
        state['source_failures'] = list(previous.values())
        state['stage'] = retry['stage']
        if retry['awaiting'] is None:
            state.pop('awaiting', None)
        else:
            state['awaiting'] = retry['awaiting']

    def _dispatch(self, state):
        stage, config = state['stage'], state['config']
        if stage == 'edit':
            ids = state.pop('improve_task_ids', ((state.get('analysis') or {}).get('training_scope') or {}).get('selected'))
            context = self._edit_context(state, ids)
            if repair := state.pop('plugin_proposal_repair', None):
                context['repair'] = repair
            self._agent(state, 'improve', context, stage)
        elif stage == 'apply_plugin_proposal':
            jid = state['pending_plugin_proposal']['job']
            try:
                self._apply_staged_plugin_proposal(state)
            except (ValueError, OSError, RuntimeError, KeyError, TypeError) as exc:
                retryable = isinstance(exc, OSError)
                self._failure(state, str(exc), {'job': jid, 'stage': stage, 'diagnostics': {'retryable': retryable}},
                              code='plugin_application_unavailable' if retryable else 'plugin_application_rejected')
        elif stage == 'sources':
            state['awaiting'] = stage
            loaded = {source['id'] for source in state['sources']}
            replacements = state.get('source_replacements', {})
            sources = [replacements.get(declaration['id'], declaration)
                       for declaration in _reference_declarations(state) if declaration['id'] not in loaded]
            self.store.submit(state, 'sources', {'sources': sources, 'web_policy': config.get('web_research'),
                'timeout': config['execution']['request_timeout_s']}, env=self.env)
        elif stage == 'plan_data':
            constraints = _planning_constraints(state)
            purpose = state['data_purpose']
            start = state.get('next_plan_scenario', state.get('data_plan', {}).get('next_scenario', 1))
            for rows in state['dataset'].values():
                for row in rows:
                    prefix, separator, number = row['id'].partition('-')
                    if prefix == 'scenario' and separator and number.isascii() and number.isdecimal():
                        start = max(start, int(number) + 1)
            self._agent(state, 'plan_data', {**self._task_context(state), 'sources': state['sources'],
                'unavailable_sources': state.get('source_failures', []),
                'fixed_counts': data_plan.fixed_counts(constraints),
                'minimum_validation_families': (data_plan.required_validation_families(constraints, config['acceptance'])
                                                if purpose == 'initial' else None),
                'require_difficulty': True,
                'purpose': purpose, 'scenario_start': start,
                'published_families': {row['family']: side for side, rows in state['dataset'].items() for row in rows},
                'build_timeout_s': state.get('role_timeouts', {}).get('build', config['execution']['request_timeout_s']),
                'constraints': constraints, 'acceptance': config['acceptance']}, 'plan_data')
        elif stage == 'import':
            source, offset = _import_position(state)
            default_size = source['records'] if 'import_records' in state else IMPORT_MAPPING_EXAMPLES
            size = config['data'].get('batch_size', default_size)
            sid = source['id']
            state['mapping_source'] = sid
            state['import_batch_count'] = min(size, source['records'] - offset)
            if 'import_records' in state:
                originals = [row for row in state['import_records'] if row['source_id'] == sid]
                state['import_batch'] = originals[offset:offset + size]
            saved = state['import_plans'].get(sid)
            if saved is None:
                if 'import_records' in state:
                    state['mapping_examples'] = import_mapping.examples(originals, min(size, IMPORT_MAPPING_EXAMPLES))
                self._agent(state, 'map_import', {**self._context(state), 'sources': state['sources'],
                    'source_id': sid, 'source_records': source['records'],
                    **import_mapping.builder_examples(_import_examples(state)),
                    'mapping_feedback': state.get('mapping_feedback'),
                    'repair': state.get('data_repair')}, 'map_import')
                return
            if digest(saved['plan']) != saved['sha256']:
                raise ValueError('approved import mapping changed')
            receipt = read_json(saved['receipt'])
            if receipt['plan'] != saved['plan'] or receipt['source_sha256'] != source['sha256']:
                raise ValueError('import mapping receipt does not match source and plan')
            state['draft'], state['import_mapping'] = import_mapping.convert(
                _import_batch(state), saved['plan'], allowed_sources={s['id'] for s in state['sources']},
                protocol=config['protocol'])
            previous = {row['id'] for row in state['import_accepted']}
            if any(row['id'] in previous for row in state['draft']):
                raise ValueError('import conversion reused a question id from an earlier batch')
            state['draft_origin'] = 'import'
            state['solutions'] = []
            state.pop('trial_ids', None)
            state.pop('draft_source_excerpts', None)
            state['stage'] = 'verify'
        elif stage == 'review_mapping':
            originals = _import_examples(state)
            examples, _ = import_mapping.convert(
                originals, state['mapping_proposal'],
                allowed_sources={s['id'] for s in state['sources']}, protocol=config['protocol'])
            self._agent(state, 'review_mapping', {**self._context(state), 'sources': state['sources'],
                'plan': state['mapping_proposal'], 'original_examples': originals,
                'required_record_ids': [row['record_id'] for row in originals],
                # Show the exact object this reviewer can approve. Program-added
                # provenance is recorded by convert(), outside the editable template.
                'converted_examples': [{key: row[key] for key in import_mapping.FIELDS}
                                       for row in examples]}, 'review_mapping')
        elif stage == 'publish_imports':
            self._publish_imports(state)
        elif stage == 'build':
            if parked := state.pop('parked_build', None):
                original = self.store.checked_request(parked['request'])
                payload = original['payload']
                context = payload['context']
                if context.get('planned_scenarios'):
                    remaining = set(parked['remaining'])
                    context.update(count=len(remaining),
                                   planned_scenarios=[row for row in context['planned_scenarios'] if row['id'] in remaining],
                                   planned_repairs={sid: issue for sid, issue in context.get('planned_repairs', {}).items()
                                                    if sid in remaining})
                context.update(sources=state['sources'], scorers=state.get('scorers', {}),
                               unavailable_sources=state.get('source_failures', []))
                payload['tool_policy']['research_jobs'] = state['build_research_jobs']
                state['awaiting'] = stage
                self.store.submit(state, 'agent', payload, env=self.env, linked_job=original['id'])
                return
            total = _question_target(state)
            collected = state.get('data_batches', [])
            attempted = state.get('data_attempted', 0)
            scenarios = _planned_scenarios(state)
            work = state.get('planned_work', {})
            approved = [entry['approved'] for entry in work.values() if 'approved' in entry]
            known_locations = {}
            if scenarios:
                attempted = sum('approved' in entry or 'draft' in entry or 'previous_draft' in entry.get('repair', {})
                                for entry in work.values())
                for row in approved:
                    for source_id, locations in row.get('source_locations', {}).items():
                        if source_id == 'task-brief':
                            continue
                        known = known_locations.setdefault(source_id, [])
                        for location in locations:
                            if location not in known:
                                known.append(location)
            batches = _construction_batches(state) if scenarios else None
            selected = state.pop('requested_build_scenarios', None)
            if selected is not None:
                by_id = {item['id']: item for item in scenarios}
                assigned = [by_id[sid] for sid in selected]
            else:
                assigned = planned_work.next_batch(scenarios, work, size=config['data'].get('batch_size'), batches=batches)
            scorer_repairs = state.get('scorer_repair', {}).get('pending', {})
            count = len(assigned) if scenarios else min(config['data'].get('batch_size', total), total - attempted)
            if scorer_repairs:
                count = len(scorer_repairs)
            if scenarios and not assigned:
                self._advance_planned(state)
                return
            web_policy = config.get('web_research')
            objective = state.get('data_objective')
            self._agent(state, 'build', {**self._task_context(state), 'sources': state['sources'],
                **({'scorers': state['scorers']} if state.get('scorers') else {}),
                **({'scorer_repairs': scorer_repairs} if scorer_repairs else {}),
                **({'known_source_locations': known_locations} if known_locations else {}),
                'unavailable_sources': state.get('source_failures', []),
                **({'planned_scenarios': assigned,
                    'planned_repairs': {item['id']: work[item['id']]['repair'] for item in assigned
                                        if 'repair' in work.get(item['id'], {})}}
                   if scenarios else {}),
                **({'difficulty_levels': state['data_plan']['difficulty_levels']}
                   if scenarios and 'difficulty_levels' in state['data_plan'] else {}),
                'previous_source_gap': None if scenarios else state.get('data_source_gap'),
                **({'suggested_public_topic': web_policy['public_topic']}
                   if web_policy and web_policy.get('public_topic') else {}),
                'repair': state.get('data_repair'),
                'count': count, 'purpose': state['data_purpose'],
                'batch': {'accepted': len(approved) if scenarios else len(collected),
                          'attempted': attempted, 'target': total},
                **({'objective': objective} if objective and objective != config['goal'] else {}),
                'review_feedback': None if scenarios else state.get('last_generated_review'),
                'existing_questions': [public_question(row) | {'family': row['family']}
                    for row in [*state['dataset']['train'], *state['dataset']['validation'],
                                *state.get('data_seen', []), *approved]]}, 'build')
        elif stage == 'verify_trial':
            rows = self._trial_rows(state)
            self._agent(state, 'verify', {'verify_mode': 'independent_trial',
                'sources': [] if state.get('data_plan', {}).get('family_policy') else self._draft_sources(state, trial_rows=rows),
                'planned_trial': bool(_planned_scenarios(state)),
                'expected_question_count': len(rows), 'questions': self._trial_questions(rows)}, 'verify_trial')
        elif stage == 'verify':
            imported = state.get('draft_origin') == 'import'
            review_rows = self._import_review_rows(state, state['draft'])
            draft_ids = {row['id'] for row in review_rows}
            planned = [item for item in _planned_scenarios(state) if item['id'] in draft_ids]
            originals = _import_batch(state) if imported else []
            mappings = []
            if imported:
                import_mapping.assert_faithful(originals,
                    state['import_plans'][state['mapping_source']]['plan'], state['draft'],
                    allowed_sources={s['id'] for s in state['sources']}, protocol=config['protocol'])
                mappings = [item for item in state['import_mapping'] if item['question_id'] in draft_ids]
                records = {item['record_id'] for item in mappings}
                originals = [row for row in originals if row['record_id'] in records]
                followups = {sid: {**issue, 'objective': state.get('import_recheck_objective')}
                             for sid, issue in state.get('import_quality_blocks', {}).items() if sid in draft_ids}
            else:
                followups = {sid: entry['review_followup'] for sid, entry in state.get('planned_work', {}).items()
                             if sid in draft_ids and entry.get('review_followup')}
            catalog = scorers.used(review_rows, state.get('scorers', {}))
            require_family = bool(planned and state['data_plan'].get('family_policy') == data_plan.FAMILY_POLICY)
            difficulty_levels = state.get('data_plan', {}).get('difficulty_levels') if planned and not imported else None
            self._agent(state, 'verify', {**self._task_context(state), 'sources': self._draft_sources(state),
                **({'scorers': catalog} if catalog else {}),
                'expected_question_count': len(review_rows), 'review_contract': 'outcome_v2',
                **({'planned_review': True, 'planned_scenarios': planned} if not imported and planned else {}),
                **({'difficulty_levels': difficulty_levels} if difficulty_levels else {}),
                **({'family_purposes': self._family_purposes(state), 'confirm_families': True,
                    'scenario_family_plan': _planned_scenarios(state)} if require_family else {}),
                **({'review_repairs': {sid: entry['verify_feedback'] for sid, entry in state.get('planned_work', {}).items()
                                      if sid in draft_ids and 'verify_feedback' in entry}} if planned else {}),
                **({'review_followups': followups} if followups else {}),
                'questions': review_rows,
                'independent_solutions': [solution for solution in state['solutions'] if solution['id'] in draft_ids],
                'available_trial_ids': self._available_trial_ids(state),
                'preserved_import_ids': [row['id'] for row in review_rows] if imported else [],
                'conversion_fidelity_checked': imported,
                'original_imports': originals,
                'conversion_mappings': mappings,
                'fixed_validation_ids': [item['question_id'] for item in mappings
                                         if item['purpose'] == 'validation']}, 'verify')
        elif stage == 'check_scorers':
            rows = self._import_review_rows(state, state['verified'])
            assert_scoring_protocol(rows, config['protocol'])
            sources = self._case_sources(state, rows)
            catalog = scorers.used(rows, state.get('scorers', {}))
            state['awaiting'] = stage
            self.store.submit(state, 'check_scorers', {'questions': rows,
                              'execution': config['execution'], 'models': self._job_models(state, rows),
                              **({'file_checks': state['file_checks']} if state.get('file_checks') else {}),
                              **({'sources': sources} if sources else {}),
                              **({'scorers': catalog} if catalog else {}),
                              'scorer_checks': state.get('scorer_checks', {}),
                              'rubric_checks': state.get('rubric_checks', {})}, env=self.env)
        elif stage == 'publish':
            self._publish_data(state)
            if state['stage'] in ('analyze', 'plan', 'train', 'validate_current'):
                state.pop('data_batches', None)
                state.pop('data_seen', None)
                state.pop('data_attempted', None)
                state.pop('build_research_jobs', None)
                state.pop('planned_work', None)
        elif stage == 'train':
            self._measure(state, 'train', state['current'], 'train')
        elif stage == 'validate_current':
            self._measure(state, 'validation', state['current'], 'validate_current')
        elif stage == 'validate_candidate':
            self._measure(state, 'validation', state['candidate'], 'validate_candidate')
        elif stage == 'accept':
            self._accept(state)
        elif stage == 'analyze':
            self._agent(state, 'analyze', self._analysis_context(state, state.pop('analysis_task_ids', None)), 'analyze')
        elif stage == 'review_finish':
            context = {**self._analysis_context(state, []), 'completion': self._completion(state),
                       'proposed_finish': state['proposed_finish'], 'analysis': state['analysis'],
                       'advisory_issue': state.get('closure_advisory_issue'),
                       'candidate_paths': sorted(source_files(state['current']['path'])),
                       'continuation_actions': ['improve', 'diagnostic', 'build_train', 'extend_validation']}
            # Analyst findings can cite training receipts even though closure
            # omits the full training set. Rebuild only those cited facts from
            # current receipts; never trust copied fact bodies in the narrative.
            cited = {fid for finding in (state['analysis'] or {}).get('findings', [])
                     for fid in finding.get('evidence_ids', [])}
            for item in self._training(state):
                for trial in item['trials']:
                    if (trial['evidence_id'] in cited and
                            trial['candidate_sha256'] == state['current']['sha256']):
                        context['program_facts'].append(evidence.training_item_fact(item, trial))
            if context['acceptance_reachability']['status'] == 'unreachable':
                # Review only routes that can change this proven adoption limit.
                # Uncertainty about other closure obligations can still be reported;
                # filtering impossible routes is not automatic approval.
                context['adoption_blocked_actions'] = ['improve', 'diagnostic', 'build_train']
                context['continuation_actions'] = ['extend_validation']
            if not context['completion']['training_complete']:
                context['continuation_actions'].append('measure_train')
            context['program_facts'].append(evidence.fact('completion',
                {'candidate_sha256': state['current']['sha256'], 'config_sha256': state['config_sha256']},
                context['completion']))
            context['program_facts'].append(evidence.fact('task_scope',
                {'config_sha256': state['config_sha256']},
                {'goal': state['config']['goal'], 'protocol': state['config']['protocol']}))
            response = state['proposed_finish'].get('finish_response')
            if response:
                prior = read_json(self.store.root / 'jobs' / response['review_job'] / 'result.json')
                context['repair'] = {'previous_review': prior.get('output', {}).get('reply'),
                                     'error': response['reason'], 'correction': response}
            self._agent(state, 'review_finish', context, 'review_finish')
            if state.get('pending'):
                state['closure_requests'][-1]['job'] = state['pending']['id']
        elif stage == 'plan':
            context = self._main_context(state)
            # A resume note supplies evidence for the next Main request, not
            # fresh authorization for every later retry. The durable job input
            # retains it across controller restarts and records its provenance.
            note = state.pop('recovery_note', None)
            try:
                self._agent(state, 'main', context, 'plan')
            except Exception:
                if note is not None and not state.get('pending'):
                    state['recovery_note'] = note
                raise
        elif stage == 'helper':
            main_context = self._main_context(state)
            self._agent(state, 'helper', {**self._context(state), 'objective': state['objective'],
                'analysis': state['analysis'], 'history': state['history'],
                'current_candidate_sha256': state['current']['sha256'],
                'provided_materials': state['sources'],
                'current_sources': text_sources(state['current']['path']),
                'training': [item for item in self._training(state)
                             if item['question']['id'] in state.get('helper_task_ids', [])],
                'validation': main_context['validation'],
                'allowed_next_actions': main_context['allowed_actions'],
                'capabilities': {'file_access': False, 'network': False, 'execution': False},
                'failed_operation': state['failed_operation'], 'error': state['error']}, 'helper')
        elif stage == 'difficulty_calibration':
            selected = state['difficulty_calibration']['scenario_ids']
            rows = [state['planned_work'][sid]['approved'] for sid in selected]
            self._measure(state, 'train', state['current'], stage, rows=rows, sample='difficulty-calibration')
        elif stage == 'diagnostic':
            rows = [row for row in state['dataset']['train'] if row['id'] in state['diagnostic_ids']]
            self._measure(state, 'train', state['current'], 'diagnostic', rows=rows,
                          sample='diagnostic-' + str(len(state['history'])))
        else:
            raise ValueError('unknown workflow stage')

    def _consume(self, state, output, jid, *, request=None, launch_retries=True):
        def request_context():
            original = request
            if original is None:
                original = read_json(self.store.root / 'jobs' / jid / 'request.json')
            return original['payload']['context']

        awaiting = state['awaiting']
        if awaiting == 'sources':
            existing = {source['id']: source for source in state['sources']}
            for source in output['sources']:
                if source['id'] in existing and source != existing[source['id']]:
                    raise ValueError('source id changed content')
                existing[source['id']] = source
            declared = [source['id'] for source in _reference_declarations(state)]
            state['sources'] = [existing.pop(source_id) for source_id in declared if source_id in existing]
            state['sources'].extend(existing.values())
            state['source_failures'] = output.get('source_failures', [])
            timeline.record('references', 'completed', directory=self.store.root, job=jid,
                            completed=len(output['sources']), failed=len(state['source_failures']))
            if _import_count(state):
                state['stage'] = 'import'
            else:
                state['stage'] = _initial_data_stage(state)
        elif awaiting == 'plan_data':
            config = state['config']
            context = request_context()
            plan = data_plan.normalize(output['reply'], _planning_constraints(state), protocol=config['protocol'],
                                       acceptance=config['acceptance'], require_families=True,
                                       require_difficulty=context.get('require_difficulty', False),
                                       purpose=context.get('purpose', 'initial'), start=context.get('scenario_start', 1),
                                       goal=config['goal'], bound_task_shape=state.get('bound_task_shape'))
            known = context.get('published_families', {})
            if any(row['family'] in known and known[row['family']] != row['purpose'] for row in plan['scenarios']):
                raise ValueError('a family cannot span training and validation')
            state['data_plan'] = plan
            state['bound_task_shape'] = plan.get('task_shape', {})
            state['next_plan_scenario'] = max(int(row['id'].rsplit('-', 1)[1]) for row in plan['scenarios']) + 1
            state.pop('pending_batches', None)
            state['planned_work'] = {}
            difficulty_coverage = data_plan.difficulty_coverage(plan)
            self.store.event(state, 'data_planned', counts=plan['counts'],
                             **({'difficulty_coverage': difficulty_coverage} if difficulty_coverage is not None else {}),
                             **({'batch_sizes': [len(batch) for batch in plan['batches']]} if 'batches' in plan else {}))
            timeline.record('plan', 'completed', directory=self.store.root, job=jid, operation='plan_data',
                            train=plan['counts']['train'], validation=plan['counts']['validation'],
                            batch_count=len(plan.get('batches', [])))
            state['stage'] = 'build'
        elif awaiting == 'map_import':
            # Check every source record before publishing any batch of this source.
            if 'import_records' in state:
                originals = (row for row in state['import_records'] if row['source_id'] == state['mapping_source'])
            else:
                source, _ = _import_position(state)
                originals = user_data.iter_records(source)
            import_mapping.validate_source(originals, output['reply'],
                allowed_sources={s['id'] for s in state['sources']}, protocol=state['config']['protocol'])
            state['mapping_proposal'] = output['reply']
            state['stage'] = 'review_mapping'
        elif awaiting == 'review_mapping':
            state['mapping_feedback'] = output['reply']
            originals = _import_examples(state)
            state['mapping_review_summary'] = {'job': jid, **import_mapping.review_diagnostics(
                state['mapping_proposal'], originals, output['reply'],
                allowed_sources={s['id'] for s in state['sources']}, protocol=state['config']['protocol'])}
            import_mapping.review(state['mapping_proposal'], originals, output['reply'],
                                  allowed_sources={s['id'] for s in state['sources']},
                                  protocol=state['config']['protocol'])
            sid = state['mapping_source']
            plan = state['mapping_proposal']
            path = self.store.root / 'imports' / 'mappings' / (sid + '-' + jid + '.json')
            atomic(path, {'plan': plan, 'review_job': jid,
                          'source_sha256': next(item['sha256'] for item in state['import_receipts'] if item['id'] == sid)})
            state['import_plans'][sid] = {'plan': plan, 'sha256': digest(plan), 'receipt': str(path)}
            state.pop('mapping_feedback', None)
            state.pop('data_repair', None)
            self.store.event(state, 'import_mapping_approved', source_id=sid, sha256=digest(plan), review_job=jid)
            state['stage'] = 'import'
        elif awaiting == 'build':
            if _planned_scenarios(state):
                context = request_context()
                planned = context['planned_scenarios']
                checkpointed, _ = self._consume_saved_drafts(state, {'context': context}, jid)
                self._consume_planned_build(state, output, planned, jid, checkpointed=checkpointed)
                return
            reply = output['reply']
            if 'needs_sources' in reply:
                if set(reply) != {'needs_sources'}:
                    raise ValueError('builder must return either questions or a source gap')
                gap = text(reply['needs_sources'], 'builder source gap').strip()
                state['data_source_gap'] = gap
                self.store.event(state, 'data_sources_needed', job=jid, purpose=state['data_purpose'])
                raise ValueError(f'development sources are insufficient: {data_source_gap_summary(state)}')
            existing = {source['id']: source for source in state['sources']}
            researched = {source['id']: source for source in output.get('research_sources', [])}
            sources = researched | existing
            existing_scorers = state.get('scorers', {})
            catalog = scorers.register(existing_scorers, reply.get('scorers', {}))
            draft = questions(reply.get('questions'), sources=sources, scorer_catalog=catalog)
            assert_scoring_protocol(draft, state['config']['protocol'])
            scorer_repairs = state.get('scorer_repair', {}).get('pending', {})
            if scorer_repairs:
                if {row['id'] for row in draft} != scorer_repairs.keys():
                    raise ValueError('return exactly the question IDs assigned for scorer repair')
            elif 'batch_size' in state['config']['data']:
                remaining = _question_target(state) - state.get('data_attempted', 0)
                expected = min(remaining, state['config']['data']['batch_size'])
                if len(draft) != expected:
                    raise ValueError(f'builder must return exactly {expected} questions for this batch')
                existing_ids = {row['id'] for row in state.get('data_seen', [])}
                if any(row['id'] in existing_ids for row in draft):
                    raise ValueError('batch reuses an already verified question id')
            state['draft_source_excerpts'] = source_evidence.excerpts(
                draft, sources, run_root=self.store.root, goal=state['config']['goal'])
            used_scorers = scorers.used(draft, catalog)
            if used_scorers:
                state['scorers'] = existing_scorers | used_scorers
            cited = {sid for row in draft for sid in row['sources']}
            state['sources'] = [*existing.values(), *[source for sid, source in researched.items()
                                                     if sid in cited and sid not in existing]]
            state['draft_origin'] = 'generated'
            state['draft'] = draft
            state['solutions'] = []
            state.pop('trial_ids', None)
            state.pop('data_source_gap', None)
            state['stage'] = 'verify'
        elif awaiting == 'verify_trial':
            rows = self._trial_rows(state)
            trial_questions = request_context()['questions']
            if trial_questions != self._trial_questions(rows):
                raise ValueError('independent trial request does not match the draft selection')
            if request_context().get('planned_trial'):
                solutions, issues = planned_trial_solutions(trial_questions, output['reply'])
            else:
                solutions, issues = verify_trial_solutions(output['reply'], trial_questions), {}
            originals = {question['id']: row['id'] for question, row in zip(trial_questions, rows)}
            received = [{**item, 'id': originals[item['id']]} for item in solutions]
            state['solutions'].extend(received)
            if request_context().get('planned_trial'):
                work = state['planned_work']
                for item in received:
                    work[item['id']]['independent_solution'] = item
                for opaque, problem in issues.items():
                    work[originals[opaque]]['trial_failure'] = problem
                if not received and not issues:
                    raise ValueError('independent trial returned no usable solutions')
            state.pop('trial_ids')
            state['stage'] = 'verify'
        elif awaiting == 'verify':
            if 'trial_ids' in output['reply']:
                state['trial_ids'] = verify_trial_ids(output['reply'], self._available_trial_ids(state))
                state['stage'] = 'verify_trial'
                return
            if _planned_scenarios(state) and request_context().get('planned_review'):
                self._consume_planned_review(state, output['reply'], jid)
                return
            if state.get('draft_origin') == 'import' and state.get('import_review_scope'):
                self._consume_import_recheck(state, output['reply'], jid)
                return
            output = {**output, 'reply': normalize_reviews(output['reply'])}
            fixed = {item['question_id'] for item in state.get('import_mapping', [])} \
                if state.get('draft_origin') == 'import' else set()
            state['verified'] = review_result(state['draft'], output['reply'], retain_ids=fixed, require_controls=True)
            reviews = output['reply']['reviews']
            state['scorer_checks'] = {r['id']: r.get('scorer_tests', {}) for r in reviews}
            state['rubric_checks'] = {r['id']: r.get('rubric_tests', {}) for r in reviews}
            file_ids = {row['id'] for row in state['verified'] if row.get('case', {}).get('kind') == 'files'}
            state['file_checks'] = {r['id']: r['file_tests'] for r in reviews if r['id'] in file_ids}
            issue_codes = {'reference_error', 'ambiguous', 'unsupported',
                           'scorer_error', 'protocol_mismatch'}
            issues = Counter()
            for review in reviews:
                if review['verdict'] != 'pass':
                    code = review.get('issue')
                    issues[code if isinstance(code, str) and code in issue_codes else 'unspecified'] += 1
            if state.get('draft_origin') != 'import':
                # Detailed validation feedback stays with data roles. Main and
                # Analyst receive only allowlisted aggregate issue counts below.
                state['last_generated_review'] = {
                    'purpose': state['data_purpose'], 'questions': state['draft'],
                    'reviews': reviews, 'independent_solutions': state['solutions']}
            if state.get('draft_origin') == 'import':
                state['import_review_job'] = jid
                state['import_flags'] = [review['id'] for review in reviews
                    if review['id'] in fixed and review['verdict'] != 'pass']
            state['history'].append({'kind': 'data_review', 'accepted': sum(r['verdict'] == 'pass' for r in reviews),
                                     'retained': len(state['verified']),
                                     'flagged_original_validation': sum(item['question_id'] in state.get('import_flags', [])
                                         and item['purpose'] == 'validation' for item in state.get('import_mapping', []))
                                     if state.get('draft_origin') == 'import' else 0,
                                     'total': len(state['draft']), 'report_job': jid,
                                     'issue_counts': dict(issues)})
            if (not state['verified'] and state.get('draft_origin') != 'import' and not state.get('scorer_repair')
                    and 'batch_size' not in state['config']['data']):
                raise ValueError('independent review accepted no questions')
            state.pop('draft_source_excerpts', None)
            state['stage'] = 'check_scorers'
        elif awaiting == 'check_scorers':
            if any(check.get('kind') == 'rubric' for check in output['checks']):
                original = request or read_json(self.store.root / 'jobs' / jid / 'request.json')
                self._lock_scoring_models(state, original['payload']['models'])
            if scope := state.get('import_review_scope'):
                for sid in scope:
                    state['import_quality_blocks'].pop(sid, None)
            if self._repair_failed_scorers(state, output.get('failures', []), jid):
                return
            if state.get('draft_origin') == 'import':
                if state.get('import_quality_blocks'):
                    self._hold_import_quality(state, jid)
                    return
                for field in ('import_quality_blocks', 'import_review_scope', 'import_recheck_objective'):
                    state.pop(field, None)
                plan = state['import_plans'][state['mapping_source']]['plan']
                originals = _import_batch(state)
                import_mapping.assert_faithful(originals, plan, state['draft'],
                                               allowed_sources={s['id'] for s in state['sources']},
                                               protocol=state['config']['protocol'])
                accepted = {row['id'] for row in state['verified']}
                overrides = state.pop('import_review_overrides', {})
                atomic(self.store.root / 'imports' / 'versions' / (jid + '.json'), {
                    'questions': state['draft'], 'accepted_ids': sorted(accepted),
                    'mappings': state['import_mapping'], 'mapping_sha256': digest(plan),
                    **({'recheck_jobs': {sid: item['job'] for sid, item in overrides.items()}} if overrides else {}),
                    'flagged_original_ids': state['import_flags'], 'review_job': state['import_review_job']})
                state['import_accepted'].extend(state['verified'])
                reviews = {review['id']: review for review in read_json(self.store.root / 'jobs' /
                    state['import_review_job'] / 'result.json')['output']['reply']['reviews']} \
                    if state['import_flags'] else {}
                for item in state['import_mapping']:
                    if item['question_id'] in accepted:
                        state['import_purposes'][item['question_id']] = item['purpose']
                        if item['question_id'] in state['import_flags']:
                            sid = item['question_id']
                            review = overrides[sid]['review'] if sid in overrides else reviews[sid]
                            review_job = overrides[sid]['job'] if sid in overrides else state['import_review_job']
                            state['data_issues'].append({'id': sid, 'record_id': item['record_id'],
                                'status': 'retained_original_' + item['purpose'] + '_with_flag',
                                'review_job': review_job,
                                'review': {key: review.get(key) for key in ('verdict', 'issue', 'subject', 'reason')}})
                    else:
                        state['data_issues'].append({'id': item['question_id'], 'record_id': item['record_id'],
                                                     'status': 'withheld_by_independent_verifier'})
                state['import_index'] += len(originals)
                state['stage'] = 'import' if state['import_index'] < _import_count(state) else 'publish_imports'
                return
            if _planned_scenarios(state):
                self._approve_planned(state)
                return
            if 'batch_size' in state['config']['data']:
                state['data_batches'] = [*state.get('data_batches', []), *state['verified']]
                state['data_seen'] = [*state.get('data_seen', []), *state['draft']]
                state['data_attempted'] = len(state['data_seen'])
                approved = {row['id'] for row in state['verified']}
                state['data_issues'].extend({'id': row['id'], 'status': 'withheld_by_independent_verifier'}
                                            for row in state['draft'] if row['id'] not in approved)
                self.store.event(state, 'data_batch_verified', accepted=len(state['verified']),
                                 collected=len(state['data_batches']), attempted=state['data_attempted'])
                target = _question_target(state)
                if state['data_attempted'] < target:
                    state.pop('build_research_jobs', None)
                    state['stage'] = 'build'
                    return
                state['verified'] = state['data_batches']
                state['stage'] = 'publish'
                return
            state['stage'] = 'publish'
        elif awaiting == 'train':
            state['train_measurements'] = output['measurements']
            # summary checks completeness even when validation already exists.
            summary(state['dataset']['train'], output['measurements'], state['config']['execution']['trials'])
            if not state['validation_measurements']:
                state['stage'] = 'validate_current'
            else:
                state['stage'] = state.pop('after_train', 'analyze')
        elif awaiting == 'validate_current':
            state['validation_measurements'] = output['measurements']
            report = self._validation_summary(state)
            if state['current'] == state['phase_reference']:
                state['phase_reference_measurements'] = output['measurements']
            self.store.event(state, 'baseline_measured', phase=state['phase'], validation=report)
            state['stage'] = 'analyze' if state['train_measurements'] else 'plan'
        elif awaiting == 'validate_candidate':
            state['candidate_measurements'] = output['measurements']
            state['candidate_validation_job'] = jid
            state.pop('candidate_failure', None)
            # Acceptance is a separate durable boundary, safely replayed after restart.
            state['stage'] = 'accept'
        elif awaiting == 'analyze':
            context = request_context()
            state['analysis'] = evidence.validate_analysis(output['reply'], context)
            state['analysis']['training_scope'] = context.get('training_scope')
            state.pop('advisory_failure', None)
            state['stage'] = 'plan'
        elif awaiting == 'review_finish':
            context = request_context()
            if context['completion'] != self._completion(state):
                raise ValueError('candidate or completion state changed during finish review')
            review = stopping.review(output['reply'], context)
            state.pop('advisory_failure', None)
            state['finish_feedback'] = {'job': jid, **review}
            self.store.event(state, 'finish_reviewed', job=jid, verdict=review['verdict'], basis=review['basis'])
            if review['verdict'] == 'approve':
                decision = state.pop('proposed_finish')
                state['stage'] = 'frozen'
                state['stop_basis'] = review['basis']
                self._deliver(state, decision, finish_review=state['finish_feedback'])
            else:
                state.pop('proposed_finish', None)
                state['stage'] = 'plan'
        elif awaiting == 'plan':
            self._decide(state, output['reply'], launch_retries=launch_retries, job=jid)
        elif awaiting == 'edit':
            self._remember_plugin_drafts(state, jid)
            reply = validate_improve_reply(output['reply'])
            if 'no_change' in reply:
                timeline.record('candidate', 'skipped', directory=self.store.root, job=jid,
                                code='candidate_unchanged')
                state['history'].append({'kind': 'no_change', 'reason': reply['no_change']})
                state['stage'] = 'plan'
                return
            self._stage_plugin_proposal(state, reply, request_context(), jid)
        elif awaiting == 'helper':
            text(output['reply'].get('summary'), 'helper summary')
            state['helper_reports'].append(output['reply'])
            state['stage'] = 'plan'
        elif awaiting == 'difficulty_calibration':
            calibration = state['difficulty_calibration']
            measurements = {sid: [self._difficulty_trial_result(receipt)
                                  for receipt in output['measurements'][sid]]
                            for sid in calibration['scenario_ids']}
            report = {'status': 'measured', 'report_job': jid, 'measurements': measurements}
            calibration.update(report)
            state['history'].append({'kind': 'difficulty_calibration', 'objective': calibration['objective'],
                                     'scenario_ids': calibration['scenario_ids'], **report})
            state['stage'] = 'plan'
            self.store.event(state, 'difficulty_calibration_measured', job=jid, scenario_ids=calibration['scenario_ids'])
        elif awaiting == 'diagnostic':
            state['history'].append({'kind': 'diagnostic', 'objective': state['objective'],
                                     'report_job': jid, 'measurements': output['measurements']})
            state['stage'] = 'analyze' if state['train_measurements'] else 'plan'
        else:
            raise ValueError('unknown completed operation')

    def _publish_imports(self, state):
        if not state['import_accepted']:
            raise ValueError('no imported questions passed independent review; revise or end incomplete')
        assert_scoring_protocol(state['import_accepted'], state['config']['protocol'])
        dataset = user_data.assign(state['import_accepted'], state['import_purposes'],
            fraction=state['config']['data'].get('validation_fraction'), seed=state['config']['seed'])
        original_count = _import_count(state, 'validation')
        if original_count and len(dataset['validation']) != original_count:
            raise ValueError('fixed user validation coverage is incomplete or expanded during import')
        missing = [side for side in ('train', 'validation') if not dataset[side]]
        count = state['config']['data']['questions']
        if missing and not count:
            raise ValueError('reviewed imports leave a missing development partition; generation was not requested')
        state['dataset'] = dataset
        self._seal_validation(state)
        self.store.event(state, 'imports_published', counts={side: len(rows) for side, rows in dataset.items()},
                         sha256=digest(dataset))
        timeline.record('data_publication', 'completed', directory=self.store.root, operation='publish_imports',
                        train=len(dataset['train']), validation=len(dataset['validation']))
        if missing or count:
            state['data_purpose'] = missing[0] if missing else 'train'
            state['requested_count'] = count
            state['data_objective'] = ('Construct independent ' + state['data_purpose'] +
                ' questions from the supplied sources, following the goal\'s generation and coverage requirements. '
                'Preserve the supplied records from the completed import.')
            state.pop('data_repair', None)
            state['stage'] = 'plan_data'
        else:
            state['stage'] = 'train'

    def _publish_data(self, state):
        rows = state['verified']
        assert_scoring_protocol(rows, state['config']['protocol'])
        purpose = state['data_purpose']
        plan = state.get('data_plan') if _planned_scenarios(state) else None
        attempted = state.get('data_attempted', len(state.get('draft', rows)))
        existing_ids = {row['id'] for part in state['dataset'].values() for row in part}
        if any(row['id'] in existing_ids for row in rows):
            raise ValueError('generated question reuses an existing question id')
        if purpose == 'validation' and state['candidate']:
            raise ValueError('cannot change validation during candidate processing')
        if not rows and purpose != 'initial':
            if not all(state['dataset'].values()):
                raise ValueError('no approved questions for a missing development partition')
            # The requested construction attempt completed, but no new coverage
            # was approved. Preserve the validation phase and existing evidence.
            self.store.event(state, 'data_construction_completed', purpose=purpose,
                             attempted=attempted, approved=0,
                             counts={side: len(items) for side, items in state['dataset'].items()})
            timeline.record('data_publication', 'skipped', directory=self.store.root, operation='publish',
                            purpose=purpose, code='no_new_tasks')
            if not state['validation_measurements']:
                state['stage'] = 'train'
            else:
                state['stage'] = 'analyze' if state['train_measurements'] else 'plan'
            return
        if purpose == 'initial':
            if not rows:
                raise ValueError('no approved questions for a missing development partition')
            if plan:
                dataset = data_plan.partition(rows, plan, acceptance=state['config']['acceptance'],
                                              constraints=_planning_constraints(state))
            else:
                dataset = user_data.assign(rows, {}, fraction=state['config']['data']['validation_fraction'],
                                           seed=state['config']['seed'])
            if not all(dataset.values()):
                raise ValueError('reviewed questions leave a missing development partition')
            state['dataset'] = dataset
        else:
            if plan:
                additions = data_plan.partition(rows, plan)
                rows = additions[purpose]
                opposite = 'train' if purpose == 'validation' else 'validation'
                seen = {row['family'] for row in state['dataset'][opposite]}
                if any(row['family'] in seen for row in rows):
                    raise ValueError('a family cannot span training and validation')
            state['dataset'] = {**state['dataset'], purpose: [*state['dataset'][purpose], *rows]}
        self.store.event(state, 'data_published', purpose=purpose,
                         attempted=attempted, approved=len(rows),
                         sha256=digest(state['dataset']), counts={side: len(items)
                         for side, items in state['dataset'].items()})
        if purpose == 'validation' and state['validation_measurements']:
            state['phase'] += 1
            state['phase_reference'] = state['current']
            state['validation_measurements'] = {}
            state['analysis'] = None
            state['stage'] = 'validate_current'
        elif purpose == 'train' and state['validation_measurements'] and not state['train_measurements']:
            state['stage'] = 'plan'
        else:
            state['stage'] = 'train'
        if purpose != 'train' or not state.get('validation_version'):
            self._seal_validation(state)
        timeline.record('data_publication', 'completed', directory=self.store.root, operation='publish',
                        purpose=purpose, train=len(state['dataset']['train']),
                        validation=len(state['dataset']['validation']))

    def _accept(self, state):
        candidate = state['candidate']
        try:
            candidate_sha256 = identity(candidate['path'])
        except SnapshotInvalid as exc:
            raise ValueError('candidate source is unavailable before comparison') from exc
        if candidate_sha256 != candidate['sha256']:
            raise ValueError('candidate changed before comparison')
        with timeline.span('acceptance', directory=self.store.root, operation='accept',
                           job=state.get('candidate_validation_job'), attempt=state['attempt']) as receipt:
            decision = compare(state['dataset']['validation'], state['validation_measurements'],
                               state['candidate_measurements'], trials=state['config']['execution']['trials'],
                               policy=state['config']['acceptance'])
            receipt.update(verdict='adopted' if decision['adopted'] else 'retained', code=decision['reason'])
        validation_version = state.get('validation_version')
        self.store.event(state, 'acceptance', attempt=state['attempt'], decision=decision,
                         parent=state['current']['sha256'], candidate=state['candidate']['sha256'],
                         validation_version=validation_version)
        # Main/Improve receive aggregate/category feedback, never validation gold.
        report = {key: value for key, value in decision.items() if key not in ('baseline', 'candidate')}
        for key in ('baseline', 'candidate'):
            report[key] = {name: value for name, value in decision[key].items() if name != 'per_task'}
        report['validation_version'] = validation_version
        state['history'].append({'kind': 'acceptance', 'attempt': state['attempt'], **report})
        change = state.get('candidate_change')
        state['last_candidate_feedback'] = ({**change, 'attempt': state['attempt'], 'comparison': report}
                                            if change is not None else None)
        if decision['adopted']:
            state['current'] = state['candidate']
            if state.get('candidate_plugins'):
                state.setdefault('authored_plugins', {}).update(state['candidate_plugins'])
                for ref in state['candidate_plugins']:
                    state.get('authored_drafts', {}).pop(ref, None)
            state['validation_measurements'] = state['candidate_measurements']
            state['train_measurements'] = {}
            state['analysis'] = None
            state['stage'] = 'plan'
        else:
            state['stage'] = 'analyze' if state['train_measurements'] else 'plan'
        self._clear_candidate(state)

    def _clear_candidate(self, state):
        state['candidate'] = None
        for field in ('candidate_change', 'candidate_plugins', 'candidate_measurements', 'candidate_failure',
                      'candidate_validation_job'):
            state.pop(field, None)

    def _decide(self, state, decision, *, launch_retries=True, job=None):
        if not isinstance(decision, dict):
            raise ValueError('main decision must be an object')
        context = self._main_context(state)
        revised_plan = planning.validate_plan(decision, context)
        action = decision['action']
        state.pop('main_failure', None)
        self.store.event(state, 'main_decision', decision=decision)
        timeline.record('main_decision', 'completed', directory=self.store.root, job=job,
                        action=action, linked_job=(state.get('failed_operation') or {}).get('job'),
                        scenario_ids=decision.get('scenario_ids'))
        state['decision'] = decision
        if context.get('difficulty_calibration'):
            self._decide_difficulty_calibration(state, decision, revised_plan)
            return
        if action == 'abandon_candidate':
            self.store.event(state, 'candidate_abandoned', failure=state['candidate_failure'])
            timeline.record('candidate', 'skipped', directory=self.store.root, job=job,
                            linked_job=state['candidate_failure'].get('job'), code='candidate_abandoned',
                            attempt=state['attempt'])
            self._clear_candidate(state)
            state['error'] = state['failed_operation'] = None
            state.pop('advisory_failure', None)
            state['stage'] = 'plan'
            return
        if action in ('finish', 'incomplete'):
            if not isinstance(decision.get('unresolved'), list) or not isinstance(decision.get('attempted'), list):
                raise ValueError('ending requires attempted work and unresolved issues')
            if action == 'finish':
                completion = self._completion(state)
                advisory = bool(state['error']) and self._advisory_recovery(state)
                if (not completion['validation_complete'] or completion['training_pending'] or completion['active_candidate']
                        or completion['hard_failures'] or (state['error'] and not advisory)):
                    raise ValueError('finish requires completed current validation and no unresolved required work')
                if advisory:
                    state['closure_advisory_issue'] = {'error': state['error'],
                                                       'operation': state['failed_operation']}
                    self.store.event(state, 'advisory_failure_replanned', **state['closure_advisory_issue'],
                                     action='finish', reason=decision['reason'])
                    state['error'] = state['failed_operation'] = None
                    state['analysis'] = None
                    state.pop('advisory_failure', None)
                response = decision.get('finish_response')
                if completion['target_met'] is not True or advisory or state.get('closure_advisory_issue') or response:
                    state.setdefault('closure_requests', []).append({
                        'key': context['closure_gate']['evidence_version'],
                        'response_key': planning.response_key(response)})
                    state['proposed_finish'] = decision
                    state['stage'] = 'review_finish'
                    return
                state['stop_basis'] = 'target_met'
            state['stage'] = 'frozen' if action == 'finish' else 'incomplete'
            self._deliver(state, decision, finish_review=context['finish_feedback'])
            return
        objective = text(decision.get('objective'), 'task objective')
        if action in ('repair_scenarios', 'recheck_scenarios'):
            self._choose_quality_recovery(state, action, decision['scenario_ids'], objective)
            return
        if action == 'reschedule':
            state['pending_batches'] = revised_plan
            work = state.setdefault('planned_work', {})
            for group in revised_plan:
                for sid in group:
                    entry = work.get(sid, {})
                    entry.pop('deferred', None)
                    entry.pop('needs_decision', None)
                    entry.pop('verify_stalled', None)
                    entry.pop('stalled', None)
            state['error'] = state['failed_operation'] = None
            state['data_objective'] = objective
            self.store.event(state, 'data_batches_rescheduled', batch_sizes=[len(group) for group in revised_plan])
            timeline.record('plan', 'completed', directory=self.store.root, operation='reschedule',
                            batch_count=len(revised_plan))
            self._advance_planned(state)
            return
        if action == 'adjust_execution':
            previous = dict(state.get('role_timeouts', {}))
            state['role_timeouts'] = previous | decision['role_timeouts']
            state['role_timeouts_sha256'] = digest(state['role_timeouts'])
            self.store.event(state, 'development_execution_adjusted', previous=previous,
                             current=state['role_timeouts'], reason=decision['reason'])
            state['stage'] = 'plan'
            return
        if action == 'defer_batch':
            failed = state['failed_operation']
            recovery = failed['build_reply_recovery']
            selected = decision.get('scenario_ids', recovery['scenario_ids'])
            work = state.setdefault('planned_work', {})
            for sid in selected:
                work.setdefault(sid, {})['deferred'] = True
            self.store.event(state, 'data_batch_deferred', job=failed.get('job'), scenario_ids=selected)
            timeline.record('scenario', 'skipped', directory=self.store.root, operation='draft',
                            linked_job=failed.get('job'), scenario_ids=selected, code='deferred_by_main')
            state['error'] = state['failed_operation'] = None
            self._advance_planned(state)
            return
        if action == 'retry_references':
            selected = decision['source_ids']
            replacements = state.get('source_replacements', {})
            declarations = {row['id']: replacements.get(row['id'], row) for row in _reference_declarations(state)}
            self.store.event(state, 'references_retry_selected', source_ids=selected, objective=objective)
            timeline.record('reference_retry', 'scheduled', directory=self.store.root, source_ids=selected)
            self._submit_references(state, [declarations[sid] for sid in selected],
                                    requested_by_main=True, launch=launch_retries)
            return
        if action == 'research_scenarios':
            self._research_scenarios(state, decision['scenario_ids'], objective)
            return
        if action == 'retry':
            failed = state['failed_operation']
            if not failed:
                raise ValueError('nothing to retry')
            build_reply_recovery = failed.get('build_reply_recovery')
            if build_reply_recovery and build_reply_recovery.get('dispatch_from_plan'):
                selected = decision.get('scenario_ids', build_reply_recovery['scenario_ids'])
                for sid in selected:
                    state['planned_work'][sid].pop('needs_decision', None)
                state['requested_build_scenarios'] = selected
                state['data_objective'] = objective
                state['error'] = state['failed_operation'] = None
                state['stage'] = 'build'
                return
            if 'job' in failed:
                request = read_json(self.store.root / 'jobs' / failed['job'] / 'request.json')
                state['awaiting'] = failed['awaiting']
                # Measurement receipts are reused by identity. Agent retries can get
                # corrective feedback, except for trials that must stay blind.
                if request['kind'] == 'agent':
                    role = request['payload']['role']
                    if 'task_ids' in decision:
                        if role not in ('analyze', 'improve', 'helper'):
                            raise ValueError('retry scope only applies to training-side analyze/improve/helper jobs')
                        if role == 'analyze':
                            request['payload']['context'] = self._analysis_context(state, decision['task_ids'])
                        elif role == 'improve':
                            request['payload']['context'] = self._edit_context(state, decision['task_ids'])
                        else:
                            request['payload']['context']['training'] = [x for x in self._training(state)
                                if x['question']['id'] in decision['task_ids']]
                            request['payload']['context']['training_scope'] = {
                                'selected': decision['task_ids'], 'total': len(state['dataset']['train']),
                                'aggregates_cover_full_partitions': True}
                    request['payload']['timeout'] = state.get('role_timeouts', {}).get(role,
                        state['config']['execution']['request_timeout_s'])
                    context = request['payload']['context']
                    blind_trial = failed.get('awaiting') == 'verify_trial'
                    if role == 'plan_data':
                        context['sources'] = state['sources']
                        context['unavailable_sources'] = state.get('source_failures', [])
                        context['build_timeout_s'] = state.get('role_timeouts', {}).get(
                            'build', state['config']['execution']['request_timeout_s'])
                    if role == 'build':
                        context['sources'] = state['sources']
                        context['scorers'] = state.get('scorers', {})
                        context['unavailable_sources'] = state.get('source_failures', [])
                        context['previous_source_gap'] = state.get('data_source_gap')
                        if state.get('build_research_jobs'):
                            request['payload']['tool_policy']['research_jobs'] = state['build_research_jobs']
                        previous_retry = request['payload'].pop('build_reply_retry', {})
                        if build_reply_recovery:
                            previous_assignment = _build_reply_assignment(request['payload'])
                            if previous_assignment['scenario_ids']:
                                selected = set(decision.get('scenario_ids', build_reply_recovery['scenario_ids']))
                                context['planned_scenarios'] = [item for item in context['planned_scenarios']
                                                                if item['id'] in selected]
                                context['planned_repairs'] = {sid: repair for sid, repair in
                                                              context.get('planned_repairs', {}).items() if sid in selected}
                                context['count'] = len(context['planned_scenarios'])
                            diagnostics = failed.get('diagnostics', {})
                            if _build_reply_assignment(request['payload']) == previous_assignment:
                                problems = (previous_retry['problems']
                                            if previous_retry.get('assignment') == previous_assignment else [])
                                if diagnostics.get('failure') in BUILD_REPLY_FAILURES:
                                    problems = [*problems, _build_reply_problem(diagnostics)]
                                if problems:
                                    request['payload']['build_reply_retry'] = {
                                        'assignment': previous_assignment, 'problems': problems}
                            state['stage'] = 'build'
                    if role in ('verify', 'review_finish') and not blind_trial:
                        result_path = self.store.root / 'jobs' / failed['job'] / 'result.json'
                        result = read_json(result_path) if result_path.exists() else {}
                        output = result.get('output', {})
                        repairs = output.get('contract_repairs', output.get('decision_repairs', []))
                        if repairs:
                            # The original private reply returns only to its own
                            # reviewer, never to Main or the candidate improver.
                            context['contract_repair'] = {'previous_reply': repairs[-1]['reply'],
                                                          'error': repairs[-1]['error']}
                    if request['payload']['role'] == 'map_import' and 'import_records' in context:
                        # An unmeasured run may retain an older rejected request.
                        # Preserve its assigned examples, but remove wrapper ambiguity.
                        context.update(import_mapping.builder_examples(context.pop('import_records')))
                    repair = {'error': state['error'], 'objective': objective}
                    if role in ('improve', 'analyze', 'map_import', 'review_mapping', 'review_finish', 'plan_data'):
                        result_path = self.store.root / 'jobs' / failed['job'] / 'result.json'
                        result = read_json(result_path) if result_path.exists() else {}
                        previous = result.get('output', {}).get('reply')
                        if result.get('status') == 'completed' and isinstance(previous, dict):
                            # Return a valid structured reply only to its own role.
                            # Malformed responses and data-review prose stay private.
                            key = {'analyze': 'previous_analysis', 'map_import': 'previous_mapping',
                                   'review_mapping': 'previous_review',
                                   'review_finish': 'previous_review', 'plan_data': 'previous_plan'}.get(
                                role, 'previous_proposal')
                            repair[key] = previous
                        if request['payload']['role'] == 'review_mapping':
                            repair['check_summary'] = state.get('mapping_review_summary')
                    if not blind_trial:
                        request['payload']['context']['repair'] = repair
                if request['kind'] in ('measure', 'check_scorers'):
                    request['payload']['models'] = self._job_models(state, request['payload']['questions'])
                if request['payload'].get('role') == 'improve' and 'tool_policy' in request['payload']:
                    payload = request['payload']
                    payload['tool_policy']['plugins'] = self._plugin_tool_policy(state, payload['context'])
                state['error'] = state['failed_operation'] = None
                self.store.submit(state, request['kind'], request['payload'], env=self.env, launch=launch_retries,
                                  linked_job=failed['job'])
            else:
                state['stage'] = failed['stage']
                state['error'] = state['failed_operation'] = None
            return
        if action in ('retry_application', 'reconsider_proposal'):
            staged = state['pending_plugin_proposal']
            if action == 'retry_application':
                state['stage'] = 'apply_plugin_proposal'
            else:
                state['plugin_proposal_repair'] = {'previous_proposal': staged['reply'], 'error': state['error'],
                                                   'objective': objective}
                state['objective'] = objective
                state.pop('pending_plugin_proposal')
                state['stage'] = 'edit'
            state['error'] = state['failed_operation'] = None
            return
        state['objective'] = objective
        if state['error'] and action in ('reanalyze', 'improve', 'diagnostic', 'measure_train'):
            if not self._advisory_recovery(state):
                raise ValueError('cannot bypass required data, scorer or measurement failures')
            self.store.event(state, 'advisory_failure_replanned', error=state['error'],
                             operation=state['failed_operation'], action=action, reason=decision['reason'])
            state['error'] = state['failed_operation'] = None
            state['analysis'] = None
            state.pop('advisory_failure', None)
            state.pop('proposed_finish', None)
        if action in ('reanalyze', 'improve', 'diagnostic', 'build_train', 'extend_validation', 'measure_train'):
            state.pop('closure_advisory_issue', None)
        state.pop('stop_basis', None)
        if action == 'improve':
            if state['candidate']:
                raise ValueError('only one candidate may be active')
            if not self._completion(state)['training_complete']:
                if 'task_ids' in decision:
                    state['analysis_task_ids'] = decision['task_ids']
                state['stage'] = 'train'
            else:
                if 'task_ids' in decision:
                    state['improve_task_ids'] = decision['task_ids']
                state['stage'] = 'edit'
        elif action == 'measure_train':
            state['after_train'] = 'plan'
            state['stage'] = 'train'
        elif action == 'reanalyze':
            state['analysis_task_ids'] = decision['task_ids']
            state['stage'] = 'analyze'
        elif action == 'revise_plan':
            self._revise_draft_plan(state, decision, revised_plan)
        elif action == 'rebuild_data':
            failed = state['failed_operation'] or {}
            if failed.get('stage') == 'publish':
                self.store.event(state, 'unpublished_data_rebuild',
                                 purpose=state['data_purpose'],
                                 attempted=state.get('data_attempted'),
                                 discarded_sha256=digest(state.get('verified', [])))
                for key in ('data_batches', 'data_seen', 'data_attempted', 'build_research_jobs'):
                    state.pop(key, None)
            state['data_repair'] = {'error': state['error'], 'objective': state['objective']}
            state['data_objective'] = state['objective']
            state['error'] = state['failed_operation'] = None
            state['stage'] = 'build'
        elif action == 'revise_mapping':
            if state['mapping_source'] in state['import_plans']:
                raise ValueError('cannot revise an already approved import mapping')
            state['data_repair'] = {'error': state['error'], 'objective': state['objective']}
            previous = self._previous_mapping(state)
            if previous is not None:
                state['data_repair']['previous_mapping'] = previous
            state['error'] = state['failed_operation'] = None
            state['stage'] = 'import'
        elif action == 'review_imports':
            if state['train_measurements'] or state['validation_measurements']:
                raise ValueError('published measured imports cannot be rewritten')
            self.store.event(state, 'imports_review_restarted',
                             reviewed_records=state['import_index'],
                             approved_records=len(state['import_accepted']),
                             previous_review_sha256=digest(state['import_accepted']))
            state['data_repair'] = {'error': state['error'], 'objective': state['objective']}
            state['error'] = state['failed_operation'] = None
            state['import_index'] = 0
            state.pop('import_batch_count', None)
            state['import_accepted'] = []
            state['import_purposes'] = {}
            state['data_issues'] = []
            state['import_plans'] = {}
            state.pop('mapping_feedback', None)
            state.pop('import_overlap_components', None)
            for field in ('import_quality_blocks', 'import_review_scope', 'import_recheck_objective',
                          'import_review_overrides'):
                state.pop(field, None)
            state.pop('scorer_repair', None)
            state.pop('build_research_jobs', None)
            state['dataset'] = {'train': [], 'validation': []}
            state['validation_version'] = None
            state['stage'] = 'import'
        elif action in ('build_train', 'extend_validation'):
            state.pop('scorer_repair', None)
            state.pop('data_repair', None)
            state.pop('data_batches', None)
            state.pop('data_seen', None)
            state.pop('data_attempted', None)
            state.pop('data_source_gap', None)
            state.pop('build_research_jobs', None)
            state['data_objective'] = state['objective']
            state['data_purpose'] = ('validation' if action == 'extend_validation' else 'train') \
                if state['dataset']['train'] else 'initial'
            if state['data_purpose'] == 'initial' and data_plan.required(state['config']['data']):
                state['stage'] = _initial_data_stage(state)
            else:
                state['requested_count'] = positive_int(decision.get('count'), 'question count')
                state['stage'] = 'plan_data'
        elif action == 'diagnostic':
            ids = decision.get('task_ids')
            train_ids = {row['id'] for row in state['dataset']['train']}
            if not isinstance(ids, list) or not ids or set(ids) - train_ids:
                raise ValueError('diagnostics may select only training questions')
            state['diagnostic_ids'] = ids
            state['stage'] = 'diagnostic'
        elif action == 'delegate':
            state['helper_task_ids'] = decision.get('task_ids', [])
            state['stage'] = 'helper'

    def _decide_difficulty_calibration(self, state, decision, revised_plan):
        calibration = state['difficulty_calibration']
        action = decision['action']
        if action in ('calibrate_difficulty', 'retry'):
            if action == 'calibrate_difficulty':
                calibration['scenario_ids'] = decision['scenario_ids']
            for key in ('report_job', 'code', 'issues', 'completed', 'total'):
                calibration.pop(key, None)
            calibration['status'] = 'running'
            state['stage'] = 'difficulty_calibration'
            state['error'] = state['failed_operation'] = None
            return
        calibration['status'] = 'closed'
        self.store.event(state, 'difficulty_calibration_closed', action=action)
        if action == 'revise_plan':
            self._revise_draft_plan(state, decision, revised_plan)
        else:
            state['error'] = state['failed_operation'] = None
            self._advance_planned(state)

    def _revise_draft_plan(self, state, decision, revised):
        current = state['data_plan']
        failed = state['failed_operation'] or {}
        retained = {item['id'] for item in revised['scenarios']}
        state['data_plan'] = revised
        state['bound_task_shape'] = revised.get('task_shape', {})
        state['next_plan_scenario'] = revised['next_scenario']
        state.pop('pending_batches', None)
        state['planned_work'] = {sid: entry for sid, entry in state.get('planned_work', {}).items() if sid in retained}
        state.pop('data_repair', None)
        gap = next((entry['repair']['error'] for entry in state['planned_work'].values()
                    if entry.get('repair', {}).get('phase') == 'sources'), None)
        if gap:
            state['data_source_gap'] = gap
        else:
            state.pop('data_source_gap', None)
        state['solutions'] = [item for item in state.get('solutions', []) if item['id'] in retained]
        state.pop('trial_ids', None)
        state['error'] = state['failed_operation'] = None
        state['data_objective'] = decision['objective']
        self.store.event(state, 'data_plan_revised', previous=current['counts'], counts=revised['counts'],
                         kept=decision['plan_revision']['keep_scenarios'], reason=decision['reason'])
        timeline.record('plan', 'completed', directory=self.store.root, operation='revise_plan',
                        train=revised['counts']['train'], validation=revised['counts']['validation'],
                        batch_count=len(revised.get('batches', [])),
                        scenario_ids=decision['plan_revision']['keep_scenarios'])
        if (failed.get('awaiting') or failed.get('stage')) == 'check_scorers':
            state['verified'] = [row for row in state['verified'] if row['id'] in retained]
            if state['verified']:
                state['stage'] = 'check_scorers'
                return
        self._advance_planned(state)

    def _deliver(self, state, decision, *, finish_review=None):
        state_facts = self._state_facts(state)
        report = {'status': state['stage'], 'current': state['current'], 'phase': state['phase'],
                  'attempts': state['attempt'], 'reason': decision['reason'],
                  'unresolved': decision['unresolved'], 'attempted': planning.ledger(state),
                  'state_facts': state_facts,
                  'agent_assessment': {'reason': decision['reason'], 'unresolved': decision['unresolved'],
                                       'attempted_claims': decision['attempted'],
                                       'verification': 'Agent judgment, not verified historical facts'},
                  'development_execution': state.get('role_timeouts', {}),
                  'models': state['models'],
                  'config_sha256': state['config_sha256'], 'data_sha256': digest(state['dataset']),
                  'data_issues': state.get('data_issues', []),
                  'implementation_sha256': state['implementation_sha256'],
                  'completion': state_facts['completion'], 'stop_basis': state.get('stop_basis'),
                  'acceptance_reachability': state_facts['acceptance_reachability'],
                  'closure_advisory_issue': state.get('closure_advisory_issue'),
                  'finish_review': finish_review,
                  'validation': state_facts['validation']}
        if state['stage'] == 'frozen':
            with timeline.bind(self.store.root, phase=str(state['phase'])):
                state['plugin_bundle'] = plugin_delivery.publish(self.store.root, state)
            report['plugin_bundle'] = state['plugin_bundle']
        atomic(self.store.root / 'delivery.json', report)
        failed = state.get('failed_operation') or {}
        finalized = state['stage'] == 'frozen'
        timeline.record('workflow', 'completed' if finalized else 'incomplete', directory=self.store.root,
                        operation=state['stage'],
                        linked_job=failed.get('job'), code=state.get('stop_basis'))

    def resume(self, recovery_note=None, workflow_model_change=False):
        with self.store.transaction():
            state = self.store.read()
            if state['stage'] == 'frozen':
                with timeline.bind(self.store.root, phase=str(state['phase'])):
                    plugin_delivery.repair_frozen(self.store, state)
                return self.status()
            if recovery_note:
                state['recovery_note'] = text(recovery_note, 'recovery note')
            if workflow_model_change:
                self._change_workflow_model(state)
            # During implementation, an unmeasured run may be resumed after an
            # integration fix. Never upgrade identity around existing valid scores.
            if state.get('implementation_sha256') != self.implementation:
                if any((self.store.root / 'observations').glob('*.json')):
                    raise ValueError('implementation changed after measurement; start a new run')
                if state.get('scoring_models_locked'):
                    raise ValueError('implementation changed after rubric calibration; start a new run')
                pending = state.get('pending')
                if pending and self.store.checked_request(pending)['kind'] in ('measure', 'check_scorers'):
                    raise ValueError('implementation changed while an evaluation job was pending; resume using its original implementation')
                if _import_count(state) and state.get('import_policy') != 'reviewed_mapping_preserved_imports_v2':
                    raise ValueError('legacy import policy cannot be upgraded in place; start a new run')
                self.store.event(state, 'implementation_updated_before_measurement',
                                 previous=state.get('implementation_sha256'), current=self.implementation)
                timeline.record('workflow', 'resumed', directory=self.store.root, code='implementation_updated')
                state['implementation_sha256'] = self.implementation
            if state['stage'] == 'scoring_blocked':
                state['stage'] = 'check_scorers'
                state['error'] = state['failed_operation'] = None
                state.pop('scoring_issue', None)
                self.store.event(state, 'scoring_calibration_resumed')
                timeline.record('workflow', 'resumed', directory=self.store.root, operation='check_scorers')
            elif state['stage'] == 'main_blocked':
                state['stage'] = 'plan'
                self.store.event(state, 'resume_requested')
                timeline.record('workflow', 'resumed', directory=self.store.root, operation='plan',
                                linked_job=(state.get('main_failure') or {}).get('job'))
            elif state['stage'] == 'incomplete':
                state['stage'] = 'plan'
                failed = state.get('failed_operation') or {}
                if failed.get('awaiting') == 'plan' and failed.get('job'):
                    request = read_json(self.store.root / 'jobs' / failed['job'] / 'request.json')
                    context = request['payload']['context']
                    # Restore only the unresolved failure supplied to THIS plan.
                    # A historical failure may already have been repaired and must
                    # not be resurrected after a later successful measurement.
                    state['error'] = context.get('error')
                    state['failed_operation'] = context.get('failed_operation')
                self.store.event(state, 'resume_requested')
                timeline.record('workflow', 'resumed', directory=self.store.root, operation='plan',
                                linked_job=failed.get('job'))
            self._check_checkpoint(state)
            if state.get('pending'):
                self.store.checked_request(state['pending'])
            self.store.save(state)
            self.store.clear_pause()
            return self._status(state)

    def _change_workflow_model(self, state):
        self._park_paused_construction(state)
        if state.get('pending') or state.get('scoring_models_locked'):
            raise ValueError('workflow model changes require an idle boundary before rubric scoring is pinned')
        original = state['models']['CUSTOMIZATION']
        updated = model_identity(self.env)['CUSTOMIZATION']
        if original == updated:
            return
        if not updated.get('MODEL') or not updated.get('BASE_URL') or not self.env.get('HG_CUSTOMIZATION_API_KEY'):
            raise ValueError('complete the new workflow model configuration')
        # Deterministic measurement/checkpoint IDs must stay stable across a workflow-model change.
        state.setdefault('measurement_workflow_model', original)
        state['models']['CUSTOMIZATION'] = updated
        self.store.event(state, 'workflow_model_changed', previous=original['MODEL'], current=updated['MODEL'])
        timeline.record('workflow', 'completed', directory=self.store.root, operation='change_workflow_model',
                        model=updated['MODEL'])
