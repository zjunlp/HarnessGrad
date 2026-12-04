"""Single-candidate scheduler with durable boundaries and explicit agent authority."""
from __future__ import annotations

from collections import Counter
from functools import partial
import json
import os
import shutil
from pathlib import Path
import tempfile
import time
import uuid

from harnessgrad.core.source_tree import copy_source, identity, source_files
from harnessgrad.plugins import install as plugin_install
from harnessgrad.plugins import library as plugin_library

from .acceptance import compare, summary, reachability
from .artifacts import (apply_plugin_proposal, apply_proposal, assemble, basic_check,
                        source_changes, text_sources)
from .contracts import SCHEMA, digest, implementation_identity, model_identity, positive_int, read_json, text
from .data import assert_scoring_protocol, normalize_reviews, public_question, questions, review_result
from .store import Store, atomic
from . import imports as user_data
from . import import_mapping
from . import candidate_proposals, data_plan, evidence, plugin_delivery, plugin_policy
from . import stopping, planning, runtime_contract

TERMINAL = {'frozen', 'incomplete'}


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
    if gap and (state['dataset']['validation'] or state.get('last_generated_review') or state.get('data_seen')):
        # Builder can see private validation prompts and unpublished draft reviews.
        return 'Additional source evidence is needed for the requested batch.'
    return gap


def discovery_policy(state):
    policy = state['config'].get('web_research')
    if policy:
        topic = policy.get('public_topic') or state.get('data_search_topic')
        if topic:
            return {**policy, 'public_topic': topic}
    return None


def _initial_data_stage(state):
    if data_plan.required(state['config']['data']) and 'data_plan' not in state:
        return 'plan_data'
    return 'build'


def _planned_scenarios(state):
    if 'data_plan' in state and state['data_purpose'] == 'initial':
        return state['data_plan']['scenarios']
    return []


def _question_target(state):
    if scenarios := _planned_scenarios(state):
        return len(scenarios)
    if 'requested_count' in state:
        return state['requested_count']
    return state['config']['data']['questions']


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
        self.env = dict(os.environ if env is None else env)
        platform = Path(__file__).resolve().parents[3]
        self.env['PYTHONPATH'] = str(platform)
        self.env['PYTHONDONTWRITEBYTECODE'] = '1'
        self.env['HG_REVIEWED_ENVIRONMENT_ONLY'] = '1'
        self.env['HARNESSGRAD_WORK_ROOT'] = str(self.store.root / 'runtime')
        self.implementation = implementation_identity()

    def initialize(self, config):
        platform = Path(__file__).resolve().parents[3]
        if self.store.root.is_relative_to(platform):
            raise ValueError('run directory must be outside the platform checkout')
        source = Path(config['harness'])
        if self.store.root.is_relative_to(source) or source.is_relative_to(self.store.root):
            raise ValueError('harness source and run directory must not contain one another')
        with self.store.transaction():
            if (self.store.root / 'state.json').exists():
                raise ValueError('run already exists; resume it explicitly')
            models = model_identity(self.env)
            import_receipts, import_records = user_data.snapshot(config['data'].get('imports', []), self.store.root)
            baseline = self.store.root / 'versions' / 'baseline'
            plugin_config = config.get('plugins', {})
            library_path, catalog, pins, baseline_packages = plugin_delivery.prepare(
                self.store.root, plugin_config, config['protocol'], env=self.env)
            if baseline_packages:
                # Measure the base before installing plugins into a copy of it.
                with tempfile.TemporaryDirectory(prefix='.base-', dir=self.store.root) as directory:
                    base = Path(directory) / 'harness'
                    copy_source(source, base)
                    base_harness = plugin_delivery.base_metadata(base, identity(base))
                    base_plugin_receipts = plugin_install.installed(base)
                    sha, installed = assemble(base, baseline, plugin_config['install'], protocol=config['protocol'],
                                              load_package=baseline_packages.__getitem__)
            else:
                sha, installed = assemble(source, baseline, [], protocol=config['protocol'])
                base_harness = plugin_delivery.base_metadata(baseline, sha)
                base_plugin_receipts = installed
            candidate = {'path': str(baseline), 'sha256': sha}
            state = {'schema': SCHEMA, 'run_id': uuid.uuid4().hex, 'config': config,
                     'config_sha256': digest(config), 'models': models,
                     'implementation_sha256': self.implementation,
                     'stage': 'adapt' if basic_check(baseline) else 'sources',
                     'current': candidate, 'phase_reference': candidate, 'candidate': None,
                     'base_harness': base_harness, 'base_plugin_receipts': base_plugin_receipts,
                     'plugin_pins': pins, 'plugin_library': library_path,
                     'source_changes_required': False,
                     'phase': 1, 'attempt': 0, 'events': [], 'history': [], 'pending': None,
                     'sources': [], 'dataset': {'train': [], 'validation': []},
                     'train_measurements': {}, 'validation_measurements': {},
                     'analysis': None, 'knowledge': [], 'helper_reports': [],
                     'error': None, 'failed_operation': None, 'decision': None,
                     'created_at': time.time(), 'data_purpose': 'initial',
                     'data_objective': config['goal'],
                     'import_receipts': import_receipts, 'import_records': import_records,
                     'import_index': 0, 'import_accepted': [], 'import_purposes': {}, 'data_issues': [],
                     'import_policy': 'reviewed_mapping_preserved_imports_v2', 'import_plans': {},
                     'validation_version': None}
            if catalog:
                state['plugin_catalog'] = catalog
            self.store.event(state, 'initialized', source_sha256=sha)
            if installed:
                self.store.event(state, 'plugins_installed', packages=installed, candidate_sha256=sha)
            self.store.save(state)
        return self.status()

    def status(self):
        state = self.store.read()
        result = {key: state[key] for key in ('run_id', 'stage', 'phase', 'attempt', 'current',
                                             'created_at', 'updated_at')}
        result['data_counts'] = {side: len(rows) for side, rows in state['dataset'].items()}
        if 'data_plan' in state:
            result['data_plan'] = {'counts': state['data_plan']['counts']}
        result['last_event'] = state['events'][-1] if state['events'] else None
        result['error'] = state.get('error')
        if state['stage'] == 'frozen' and 'plugin_bundle' in state:
            result['plugin_bundle'] = state['plugin_bundle']
        if state['pending']:
            result['job'] = {**state['pending'], 'progress': self.store.progress(state['pending']['id'])}
        if state['validation_measurements']:
            result['validation'] = self._validation_summary(state)
        return result

    def _validation_summary(self, state):
        self._check_validation_version(state)
        report = summary(state['dataset']['validation'], state['validation_measurements'],
                         state['config']['execution']['trials'])
        return {key: report[key] for key in ('score', 'count', 'categories')} | {
            'version': state.get('validation_version')}

    def _check_validation_version(self, state):
        version = state.get('validation_version')
        if version and digest(state['dataset']['validation']) != version['sha256']:
            raise ValueError('fixed validation version changed outside publication')

    def _seal_validation(self, state):
        rows = state['dataset']['validation']
        if not rows:
            return
        version = {'sha256': digest(rows), 'count': len(rows),
                   'original_user_count': sum(r['purpose'] == 'validation' for r in state['import_records']),
                   'flagged_original_count': sum(x.get('status') == 'retained_original_validation_with_flag'
                                                 for x in state['data_issues'])}
        atomic(self.store.root / 'validation-versions' / (version['sha256'] + '.json'),
               {'version': version, 'questions': rows, 'phase': state['phase']})
        state['validation_version'] = version

    def _context(self, state):
        return {'goal': state['config']['goal'], 'protocol': state['config']['protocol'],
                'workflow_progress': workflow_progress(state),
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

    def _edit_context(self, state, task_ids=None):
        training = self._training(state)
        if task_ids is not None:
            training = [item for item in training if item['question']['id'] in task_ids]
        sources = text_sources(state['current']['path'])
        parent_sha256 = state['current']['sha256']
        protected = []
        if 'available' not in state['config'].get('plugins', {}):
            protected = [plugin_library.parse_reference(row['ref'])[0] for row in state['base_plugin_receipts']]
        plugin_options = plugin_policy.options(state['current']['path'], state.get('plugin_catalog'),
                                               state['config']['protocol'], protected=protected)
        return {**self._context(state), 'sources': sources,
                'proposal_options': candidate_proposals.options(sources, training, parent_sha256),
                **({'plugin_options': plugin_options} if plugin_options else {}),
                'proposal_parent_sha256': parent_sha256,
                'objective': state.get('objective', 'Improve the candidate'), 'training': training,
                'training_scope': {'selected': [x['question']['id'] for x in training],
                                   'total': len(state['dataset']['train']), 'aggregates_cover_full_partitions': True},
                'runtime_example': runtime_contract.training_example(training),
                'state_facts': self._state_facts(state), 'analysis': state['analysis'],
                'last_candidate_feedback': state.get('last_candidate_feedback'),
                'provided_materials': state['sources'], 'resources': state['knowledge']}

    def _training(self, state):
        # Review prose can quote other records, including validation questions.
        # Only scoped codes and this training record's import identity may cross.
        reviews = {item['id']: {'status': item['status'], 'record_id': item.get('record_id'),
                               **{key: item.get('review', {}).get(key)
                                  for key in ('verdict', 'issue', 'subject')}}
                   for item in state.get('data_issues', [])
                   if item.get('status', '').startswith('retained_original_')}
        for review in reviews.values():
            if review['issue'] not in {'duplicate', 'reference_error', 'ambiguous', 'unsupported',
                                       'scorer_error', 'protocol_mismatch'}:
                review['issue'] = 'unspecified'
        return evidence.training_context(state['dataset']['train'], state['train_measurements'], reviews=reviews)

    def _analysis_context(self, state, task_ids=None):
        facts = [evidence.fact('workflow_progress', {
            'candidate_sha256': state['current']['sha256'],
            'config_sha256': state['config_sha256'], 'phase': state['phase']}, workflow_progress(state))]
        for side in ('train', 'validation'):
            rows = state['dataset'][side]
            report = summary(rows, state[side + '_measurements'], state['config']['execution']['trials'])
            facts.append(evidence.fact(side + '_summary', {
                'partition': side, 'candidate_sha256': state['current']['sha256'],
                'dataset_sha256': digest(rows)}, {
                    'score': report['score'], 'count': report['count'], 'categories': report['categories'],
                    'category_counts': dict(Counter(row['category'] for row in rows))}))
        feedback = state.get('last_candidate_feedback')
        capacity = self._acceptance_reachability(state)
        facts.append(evidence.fact('acceptance_reachability', {
            'candidate_sha256': state['current']['sha256'],
            'dataset_sha256': digest(state['dataset']['validation']),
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
        return {**self._context(state), 'training': training, 'evidence_contract': 'references_v2',
                'acceptance_reachability': capacity,
                'analysis_objective': state.get('objective'),
                'training_scope': {'selected': [item['question']['id'] for item in training],
                                   'total': len(state['dataset']['train']),
                                   'aggregates_cover_full_partitions': True},
                'provided_materials': state['sources'],
                'runtime_example': runtime_contract.training_example(training),
                'state_facts': self._state_facts(state),
                'current_candidate_sha256': state['current']['sha256'], 'program_facts': facts,
                'validation': self._validation_summary(state), 'history': state['history'],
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

    def _draft_sources(self, state):
        if state.get('draft_origin') == 'import':
            # Imported rows cite their immutable original file. Supporting public
            # documents still belong to the independent solver, never the answer file.
            return state['sources']
        cited = {sid for row in state['draft'] for sid in row['sources']}
        return [source for source in state['sources'] if source['id'] in cited]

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
        return {'candidate_sha256': state['current']['sha256'], 'target': target,
                'validation_score': score, 'target_met': score >= target if score is not None and target is not None else None,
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
        return (failure.get('awaiting') in ('analyze', 'review_finish')
                and (state.get('failed_operation') or {}).get('awaiting') in ('analyze', 'review_finish', 'helper')
                and self._completion(state)['measurements_complete'] and not state['candidate'])

    def _main_context(self, state):
        ready = bool(state['dataset']['train'] and state['validation_measurements'])
        if state['error']:
            allowed = ['retry', 'incomplete', 'delegate']
            operation = state['failed_operation'] or {}
            if operation.get('awaiting') in ('map_import', 'review_mapping'):
                allowed.append('revise_mapping')
            if (operation.get('awaiting') == 'import' or operation.get('stage') in ('import', 'publish_imports')
                    or (state.get('draft_origin') == 'import' and
                        operation.get('awaiting') in ('solve', 'verify', 'check_scorers', 'check_relations'))):
                allowed.append('review_imports')
            elif (operation.get('awaiting') in ('build', 'solve', 'verify', 'check_scorers', 'check_relations')
                  or operation.get('stage') == 'publish'):
                allowed.append('rebuild_data')
            if operation.get('awaiting') == 'sources':
                allowed.append('research')
            if self._advisory_recovery(state):
                allowed.extend(['reanalyze', 'improve', 'diagnostic'])
                if not self._completion(state)['hard_failures']:
                    allowed.append('finish')
        elif ready:
            allowed = ['improve', 'build_train', 'extend_validation', 'research',
                       'diagnostic', 'delegate', 'finish', 'incomplete']
            completion = self._completion(state)
            if not completion['measurements_complete'] or completion['active_candidate'] or completion['hard_failures']:
                allowed.remove('finish')
        else:
            allowed = ['research', 'build_train', 'incomplete']
        failed = state.get('failed_operation') or {}
        unresolved_review = failed.get('diagnostics', {}).get('unresolved_review')
        if unresolved_review:
            allowed = [action for action in allowed if action != 'retry']
        if unresolved_review == 'question_relatedness' and state.get('relations_origin') == 'imports':
            # Re-importing the same originals cannot settle a saved pair judgment.
            allowed = [action for action in allowed if action not in ('review_imports', 'rebuild_data')]
        if (state['error'] and not state['pending'] and state['candidate']
                and (state.get('candidate_failure') or {}).get('candidate_sha256') == state['candidate']['sha256']):
            allowed.append('abandon_candidate')
        if discovery_policy(state) and (
                not state['error'] or failed.get('awaiting') in ('sources', 'discover_sources', 'build', 'solve', 'verify')):
            allowed.append('discover_sources')
        if failed.get('awaiting') == 'research_sources':
            allowed = [action for action in allowed if action != 'retry']
        if (failed.get('awaiting') == 'review_finish' and
                failed.get('diagnostics', {}).get('failure', '').startswith('repeated_invalid')):
            allowed = [a for a in allowed if a != 'retry']
        allowed.append('adjust_execution')
        capacity = self._acceptance_reachability(state)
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
        return {**self._context(state), 'allowed_actions': allowed,
                'retry_role': {'edit': 'improve', 'improve_proposal': 'improve', 'plan': 'main'}.get(
                    failed.get('awaiting'), failed.get('awaiting')),
                'reply_repair': reply_repair,
                'state_facts': self._state_facts(state), 'closure_gate': self._closure_gate(state),
                'finish_basis_options': ['scope_complete', 'no_supported_plan'] +
                    (['target_met'] if self._completion(state)['target_met'] else []) +
                    (['statistical_limit'] if capacity['status'] == 'unreachable' else []),
                'execution_policy': {'role_timeouts': state.get('role_timeouts', {}),
                    'initial_request_timeout_s': state['config']['execution']['request_timeout_s']},
                'execution_profile': planning.execution_profile(state['events']),
                'training_catalog': [{'id': q['id'], 'category': q['category'],
                    'scores': [x['score'] for x in state['train_measurements'].get(q['id'], [])]}
                    for q in state['dataset']['train']],
                'current': state['current']['sha256'], 'phase': state['phase'],
                'analysis': state['analysis'], 'validation': self._validation_summary(state)
                if state['validation_measurements'] else None,
                'training_ids': [row['id'] for row in state['dataset']['train']],
                'data_counts': {key: len(value) for key, value in state['dataset'].items()},
                'data_coverage': data_coverage(state['dataset']),
                'data_source_gap': data_source_gap_summary(state),
                'import_progress': {
                    'original_records': len(state.get('import_records', [])),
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
                    'last_assigned_batch_records': len(state.get('import_batch', [])),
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
                'completion': self._completion(state), 'finish_feedback': state.get('finish_feedback'),
                'acceptance_reachability': capacity,
                'adoption_blocked_actions': ['improve'] if capacity['status'] == 'unreachable' else [],
                'provided_materials': state['sources'],
                'helper_capabilities': {'file_access': False, 'network': False, 'execution': False,
                                        'provided_materials_in_context': True, 'training_selection': 'task_ids'},
                'recovery_note': state.get('recovery_note'),
                'knowledge': state['knowledge'], 'helper_reports': state['helper_reports'],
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
        self.store.submit(state, 'agent', {'role': role, 'context': context,
                                         'timeout': state.get('role_timeouts', {}).get(role, state['config']['execution']['request_timeout_s'])}, env=self.env)

    def _measure(self, state, side, candidate, awaiting, *, rows=None, sample='formal'):
        state['awaiting'] = awaiting
        self.store.submit(state, 'measure', {
            'run_id': state['run_id'], 'config': state['config'], 'models': state['models'],
            'implementation_sha256': state['implementation_sha256'],
            'questions': state['dataset'][side] if rows is None else rows,
            'candidate': candidate, 'sample': sample}, env=self.env)

    def _check_state(self, state):
        if digest(state['config']) != state['config_sha256']:
            raise ValueError('run configuration changed; comparisons cannot resume')
        if state.get('role_timeouts_sha256', digest({})) != digest(state.get('role_timeouts', {})):
            raise ValueError('development execution settings changed outside scheduler')
        user_data.check_snapshots(state.get('import_receipts', []))
        self._check_validation_version(state)
        if state.get('implementation_sha256') != self.implementation:
            raise ValueError('workflow or evaluator implementation changed; measurement reuse refused')
        if model_identity(self.env) != state['models']:
            raise ValueError('model or endpoint identity changed; resume requires the original configuration')
        if state['stage'] not in TERMINAL and identity(state['current']['path']) != state['current']['sha256']:
            raise ValueError('adopted version changed outside the scheduler')

    def step(self):
        with self.store.transaction():
            state = self.store.read()
            finished = None
            if state['stage'] not in TERMINAL and state['pending']:
                finished = self.store.poll(state, env=self.env, before_relaunch=lambda: self._check_state(state))
                if finished is None:
                    return 'running'
            self._check_state(state)
            if state['stage'] in TERMINAL:
                return state['stage']
            if finished is not None:
                request, result = finished
                pending = state['pending']
                state['pending'] = None
                payload = request['payload']
                if payload.get('role') == 'review_finish' and state.get('closure_requests'):
                    state['closure_requests'][-1]['job'] = pending['id']
                self.store.event(state, 'job_completed', job=pending['id'],
                                 role=payload.get('role', request['kind']), timeout_s=payload.get('timeout'),
                                 input_bytes=len(json.dumps(payload.get('context', {})).encode()),
                                 status=result['status'], elapsed_s=result.get('elapsed_s'),
                                 usage=result.get('output', {}).get('usage'))
                if result['status'] != 'completed':
                    self._failure(state, result.get('error', 'execution interrupted'),
                                  {'job': pending['id'], 'awaiting': state['awaiting'],
                                   'progress': result.get('progress') or self.store.progress(pending['id']),
                                   'diagnostics': result.get('diagnostics', {})}, status=result['status'])
                else:
                    try:
                        self._consume(state, result['output'], pending['id'], request=request)
                    except (ValueError, OSError, RuntimeError, KeyError, TypeError) as exc:
                        self._failure(state, str(exc), {'job': pending['id'], 'awaiting': state['awaiting']})
                self.store.save(state)
                return state['stage']
            try:
                self._dispatch(state)
            except (ValueError, OSError, RuntimeError, KeyError, TypeError) as exc:
                self._failure(state, str(exc), {'stage': state['stage']})
            self.store.save(state)
            return state['stage']

    def _failure(self, state, error, operation, *, status='failed'):
        stage = operation.get('awaiting') or operation.get('stage')
        candidate = state.get('candidate')
        unresolved_review = operation.get('diagnostics', {}).get('unresolved_review')
        if candidate and stage in ('validate_candidate', 'accept'):
            # Keep independent evidence of the candidate failure even if a
            # subsequent helper fails. Do not include private validation output.
            state['candidate_failure'] = {
                'attempt': state['attempt'], 'parent_sha256': state['current']['sha256'],
                'candidate_sha256': candidate['sha256'], 'validation_version': state.get('validation_version'),
                'failed_stage': stage, 'job': operation.get('job') or state.get('candidate_validation_job'),
                'execution_status': status,
                'changed_paths': [change['path']
                                  for change in (state.get('candidate_change') or {}).get('changes', [])],
            }
            if unresolved_review:
                state['candidate_failure']['unresolved_review'] = unresolved_review
        self.store.event(state, 'execution_failed', error=error, operation=operation)
        if stage == 'helper' and (state.get('failed_operation') or {}).get('diagnostics', {}).get('unresolved_review'):
            # Advice is optional. Its failure cannot clear the required review.
            state['stage'] = 'plan'
            return
        if operation.get('awaiting') in ('analyze', 'review_finish'):
            state['advisory_failure'] = operation
        elif operation.get('awaiting') != 'helper':
            state.pop('advisory_failure', None)
        state['error'] = error
        state['failed_operation'] = operation
        # The main agent itself is behind the bounded request executor. If it
        # cannot return a decision, persist an explicit incomplete result.
        if operation.get('awaiting') == 'plan':
            state['stage'] = 'incomplete'
            self._deliver(state, {'reason': 'main agent could not supply an executable decision',
                                  'unresolved': [error], 'attempted': state['history']})
        else:
            state['stage'] = 'plan'

    def _dispatch(self, state):
        stage, config = state['stage'], state['config']
        if stage in ('adapt', 'edit'):
            parent = state['current']
            context = {**self._context(state), 'sources': text_sources(parent['path']),
                       'objective': state.get('objective', 'Preserve behavior and adapt the entrypoint'),
                       'training': self._training(state) if stage == 'edit' else [],
                       'analysis': state['analysis'] if stage == 'edit' else None,
                       'last_candidate_feedback': state.get('last_candidate_feedback') if stage == 'edit' else None,
                       # Design-time material does not grant the Actor runtime retrieval.
                       'provided_materials': state['sources'] if stage == 'edit' else [],
                       'resources': state['knowledge'] if stage == 'edit' else []}
            if stage == 'edit':
                ids = state.pop('improve_task_ids', ((state.get('analysis') or {}).get('training_scope') or {}).get('selected'))
                context = self._edit_context(state, ids)
            self._agent(state, 'adapt' if stage == 'adapt' else 'improve', context, stage)
        elif stage == 'improve_proposal':
            state['awaiting'] = stage
            timeout = state.get('role_timeouts', {}).get('improve', config['execution']['request_timeout_s'])
            self.store.submit(state, stage, {**state['proposal_request'], 'timeout': timeout}, env=self.env)
        elif stage == 'discover_sources':
            policy = discovery_policy(state)
            if policy is None:
                raise ValueError('source discovery requires authorization and a public topic')
            state['awaiting'] = stage
            self.store.submit(state, stage, {'policy': policy,
                'known_urls': sorted({url for source in state['sources'] if source.get('web')
                                      for url in (source['origin'], source['web']['final_url'])}),
                'timeout': config['execution']['request_timeout_s']}, env=self.env)
        elif stage == 'sources':
            state['awaiting'] = stage
            sources = config['sources']
            self.store.submit(state, 'sources', {'sources': sources, 'web_policy': config.get('web_research'),
                'timeout': config['execution']['request_timeout_s']}, env=self.env)
        elif stage == 'plan_data':
            constraints = {key: config['data'][key] for key in ('questions', 'validation_fraction')
                           if key in config['data']}
            self._agent(state, 'plan_data', {**self._context(state), 'sources': state['sources'],
                'constraints': constraints, 'acceptance': config['acceptance']}, 'plan_data')
        elif stage == 'import':
            queue = state['import_records']
            size = config['data'].get('batch_size', len(queue))
            sid = queue[state['import_index']]['source_id']
            source_records = [row for row in queue if row['source_id'] == sid]
            state['mapping_source'] = sid
            state['import_batch'] = [row for row in queue[state['import_index']:]
                                     if row['source_id'] == sid][:size]
            saved = state['import_plans'].get(sid)
            if saved is None:
                state['mapping_examples'] = import_mapping.examples(source_records, min(size, 8))
                self._agent(state, 'map_import', {**self._context(state), 'sources': state['sources'],
                    'source_id': sid, 'source_records': len(source_records),
                    **import_mapping.builder_examples(state['mapping_examples']),
                    'mapping_feedback': state.get('mapping_feedback'),
                    'repair': state.get('data_repair')}, 'map_import')
                return
            if digest(saved['plan']) != saved['sha256']:
                raise ValueError('approved import mapping changed')
            receipt = read_json(saved['receipt'])
            if receipt['plan'] != saved['plan'] or receipt['source_sha256'] != next(
                    item['sha256'] for item in state['import_receipts'] if item['id'] == sid):
                raise ValueError('import mapping receipt does not match source and plan')
            state['draft'], state['import_mapping'] = import_mapping.convert(
                state['import_batch'], saved['plan'], allowed_sources={s['id'] for s in state['sources']},
                protocol=config['protocol'])
            previous = {row['id'] for row in state['import_accepted']}
            if any(row['id'] in previous for row in state['draft']):
                raise ValueError('import conversion reused a question id from an earlier batch')
            state['draft_origin'] = 'import'
            state['stage'] = 'solve'
        elif stage == 'review_mapping':
            examples, _ = import_mapping.convert(
                state['mapping_examples'], state['mapping_proposal'],
                allowed_sources={s['id'] for s in state['sources']}, protocol=config['protocol'])
            self._agent(state, 'review_mapping', {**self._context(state), 'sources': state['sources'],
                'plan': state['mapping_proposal'], 'original_examples': state['mapping_examples'],
                'required_record_ids': [row['record_id'] for row in state['mapping_examples']],
                # Show the exact object this reviewer can approve. Program-added
                # provenance is recorded by convert(), outside the editable template.
                'converted_examples': [{key: row[key] for key in import_mapping.FIELDS}
                                       for row in examples]}, 'review_mapping')
        elif stage == 'publish_imports':
            self._publish_imports(state)
        elif stage == 'check_relations':
            state['awaiting'] = stage
            self.store.submit(state, stage, state['relations_request'], env=self.env)
        elif stage == 'build':
            total = _question_target(state)
            collected = state.get('data_batches', [])
            attempted = state.get('data_attempted', 0)
            count = min(config['data'].get('batch_size', total), total - attempted)
            scenarios = _planned_scenarios(state)
            web_policy = config.get('web_research')
            self._agent(state, 'build', {**self._context(state), 'sources': state['sources'],
                **({'planned_scenarios': scenarios[attempted:attempted + count]} if scenarios else {}),
                'previous_source_gap': state.get('data_source_gap'),
                'suggest_public_search_topic': bool(web_policy and 'public_topic' not in web_policy),
                'repair': state.get('data_repair'),
                'count': count, 'purpose': state['data_purpose'],
                'batch': {'accepted': len(collected), 'attempted': attempted, 'target': total},
                'objective': state.get('data_objective', config['goal']),
                'review_feedback': state.get('last_generated_review'),
                'existing_questions': [public_question(row) | {'family': row['family']}
                    for row in [*state['dataset']['train'], *state['dataset']['validation'],
                                *state.get('data_seen', [])]]}, 'build')
        elif stage == 'solve':
            # Evaluator metadata can itself be the answer (e.g. intent category),
            # and authored IDs can encode it too. Use batch-local opaque IDs;
            # restore original IDs only after the independent reply is received.
            self._agent(state, 'solve', {**self._context(state), 'sources': self._draft_sources(state),
                'expected_question_count': len(state['draft']),
                'questions': [{'id': f'question-{index + 1}',
                               'turns': [{'prompt': turn['prompt']} for turn in row['turns']]}
                              for index, row in enumerate(state['draft'])]}, 'solve')
        elif stage == 'verify':
            imported = state.get('draft_origin') == 'import'
            if imported:
                import_mapping.assert_faithful(state['import_batch'],
                    state['import_plans'][state['mapping_source']]['plan'], state['draft'],
                    allowed_sources={s['id'] for s in state['sources']}, protocol=config['protocol'])
            self._agent(state, 'verify', {**self._context(state), 'sources': self._draft_sources(state),
                'expected_question_count': len(state['draft']), 'review_contract': 'outcome_v2',
                'questions': state['draft'], 'independent_solutions': state['solutions'],
                'preserved_import_ids': [row['id'] for row in state['draft']] if imported else [],
                'conversion_fidelity_checked': imported,
                'original_imports': state.get('import_batch', []) if state.get('draft_origin') == 'import' else [],
                'conversion_mappings': state.get('import_mapping', []) if state.get('draft_origin') == 'import' else [],
                'fixed_validation_ids': [item['question_id'] for item in state.get('import_mapping', [])
                                         if item['purpose'] == 'validation']
                if state.get('draft_origin') == 'import' else [],
                'existing_questions': [public_question(row) | {'family': row['family']}
                    for row in [*state['dataset']['train'], *state['dataset']['validation'],
                                *(state.get('import_accepted', []) if state.get('draft_origin') == 'import' else []),
                                *state.get('data_batches', [])]]}, 'verify')
        elif stage == 'check_scorers':
            assert_scoring_protocol(state['verified'], config['protocol'])
            state['awaiting'] = stage
            self.store.submit(state, 'check_scorers', {'questions': state['verified'],
                              'execution': config['execution'], 'models': state['models'],
                              'rubric_checks': state.get('rubric_checks', {})}, env=self.env)
        elif stage == 'publish':
            self._publish_data(state)
            if state['stage'] != 'check_relations':
                state.pop('data_batches', None)
                state.pop('data_seen', None)
                state.pop('data_attempted', None)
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
                       'current_sources': text_sources(state['current']['path']),
                       'continuation_actions': ['improve', 'diagnostic', 'research', 'build_train', 'extend_validation']}
            if discovery_policy(state):
                context['continuation_actions'].append('discover_sources')
            # Analyst findings can cite training receipts even though closure
            # omits the full training set. Rebuild only those cited facts from
            # current receipts; never trust copied fact bodies in the narrative.
            cited = {fid for finding in (state['analysis'] or {}).get('findings', [])
                     for fid in finding.get('evidence_ids', [])}
            for item in self._training(state):
                for trial in item['trials']:
                    if (trial['evidence_id'] in cited and
                            trial['candidate_sha256'] == state['current']['sha256']):
                        context['program_facts'].append(evidence.training_fact(item['question'], trial))
            if context['acceptance_reachability']['status'] == 'unreachable':
                # Review only routes that can change this proven adoption limit.
                # Uncertainty about other closure obligations can still be reported;
                # filtering impossible routes is not automatic approval.
                context['adoption_blocked_actions'] = ['improve', 'diagnostic', 'research', 'build_train']
                context['continuation_actions'] = ['extend_validation']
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
        elif stage == 'research':
            self._agent(state, 'research', {**self._context(state), 'objective': state['objective'],
                'sources': state['sources']}, 'research')
        elif stage == 'helper':
            self._agent(state, 'helper', {**self._context(state), 'objective': state['objective'],
                'analysis': state['analysis'], 'history': state['history'],
                'current_candidate_sha256': state['current']['sha256'],
                'provided_materials': state['sources'], 'resources': state['knowledge'],
                'current_sources': text_sources(state['current']['path']),
                'training': [item for item in self._training(state)
                             if item['question']['id'] in state.get('helper_task_ids', [])],
                'validation': self._validation_summary(state) if state['validation_measurements'] else None,
                'allowed_next_actions': self._main_context(state)['allowed_actions'],
                'capabilities': {'file_access': False, 'network': False, 'execution': False},
                'failed_operation': state['failed_operation'], 'error': state['error']}, 'helper')
        elif stage == 'diagnostic':
            rows = [row for row in state['dataset']['train'] if row['id'] in state['diagnostic_ids']]
            self._measure(state, 'train', state['current'], 'diagnostic', rows=rows,
                          sample='diagnostic-' + str(len(state['history'])))
        else:
            raise ValueError('unknown workflow stage')

    def _consume(self, state, output, jid, *, request=None):
        def request_context():
            original = request
            if original is None:
                original = read_json(self.store.root / 'jobs' / jid / 'request.json')
            return original['payload']['context']

        awaiting = state['awaiting']
        if awaiting in ('sources', 'discover_sources'):
            existing = {source['id']: source for source in state['sources']}
            previous_count = len(existing)
            for source in output['sources']:
                if source['id'] in existing and source != existing[source['id']]:
                    raise ValueError('source id changed content')
                existing[source['id']] = source
            state['sources'] = list(existing.values())
            if awaiting == 'discover_sources':
                report = output['web_research']
                added = len(existing) - previous_count
                self.store.event(state, 'web_discovery_completed', job=jid, provider=report['provider'],
                                 queries=len(report['queries']), hits=report['hit_count'],
                                 selected=report['selected_count'], added=added,
                                 rejected=len(report['failures']))
                if state.get('data_source_gap'):
                    if not added:
                        raise ValueError('web discovery produced no new approved text sources for question construction')
                    state['stage'] = 'build'
                else:
                    if not existing:
                        raise ValueError('web discovery produced no approved text sources')
                    state['stage'] = 'plan'
            elif state.get('import_records'):
                state['stage'] = 'import'
            else:
                state['stage'] = _initial_data_stage(state)
        elif awaiting == 'plan_data':
            plan = data_plan.normalize(output['reply'], state['config']['data'])
            state['data_plan'] = plan
            self.store.event(state, 'data_planned', counts=plan['counts'])
            state['stage'] = 'build'
        elif awaiting == 'map_import':
            source_records = [row for row in state['import_records'] if row['source_id'] == state['mapping_source']]
            # Check every source record before publishing any batch of this source.
            import_mapping.convert(source_records, output['reply'],
                                   allowed_sources={s['id'] for s in state['sources']},
                                   protocol=state['config']['protocol'])
            state['mapping_proposal'] = output['reply']
            state['stage'] = 'review_mapping'
        elif awaiting == 'review_mapping':
            state['mapping_feedback'] = output['reply']
            state['mapping_review_summary'] = {'job': jid, **import_mapping.review_diagnostics(
                state['mapping_proposal'], state['mapping_examples'], output['reply'],
                allowed_sources={s['id'] for s in state['sources']}, protocol=state['config']['protocol'])}
            import_mapping.review(state['mapping_proposal'], state['mapping_examples'], output['reply'],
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
        elif awaiting == 'check_relations':
            request = state['relations_request']
            if output['input_sha256'] != digest(request['questions']):
                raise ValueError('relatedness receipt belongs to different questions')
            receipt = {**output, 'review_job': jid}
            atomic(self.store.root / 'relations' / ('receipt-' + jid + '.json'), receipt)
            origin = state['relations_origin']
            state['import_overlap_review' if origin == 'imports' else 'generated_overlap_review'] = receipt
            self.store.event(state, 'data_relations_reviewed', origin=origin,
                             questions=len(request['questions']), duplicates=len(output['duplicates']),
                             retrieval=output['retrieval'], review_job=jid)
            state['stage'] = 'publish_imports' if origin == 'imports' else 'publish'
        elif awaiting == 'build':
            reply = output['reply']
            if 'needs_sources' in reply:
                if set(reply) - {'needs_sources', 'public_topic'}:
                    raise ValueError('builder must return either questions or a source gap')
                gap = text(reply['needs_sources'], 'builder source gap').strip()
                first_gap = not state.get('data_source_gap')
                web_policy = state['config'].get('web_research')
                if web_policy and 'public_topic' not in web_policy and 'public_topic' in reply:
                    state['data_search_topic'] = text(reply['public_topic'], 'builder public topic').strip()
                state['data_source_gap'] = gap
                if first_gap and discovery_policy(state):
                    self.store.event(state, 'data_sources_needed', job=jid, purpose=state['data_purpose'])
                    state['stage'] = 'discover_sources'
                    return
                raise ValueError(f'development sources are insufficient: {data_source_gap_summary(state)}')
            state['draft_origin'] = 'generated'
            state['draft'] = questions(reply.get('questions'),
                                       sources={source['id'] for source in state['sources']})
            assert_scoring_protocol(state['draft'], state['config']['protocol'])
            if _planned_scenarios(state):
                data_plan.check_draft(state['draft'], request_context()['planned_scenarios'])
            elif 'batch_size' in state['config']['data']:
                remaining = _question_target(state) - state.get('data_attempted', 0)
                expected = min(remaining, state['config']['data']['batch_size'])
                if len(state['draft']) != expected:
                    raise ValueError(f'builder must return exactly {expected} questions for this batch')
                existing_ids = {row['id'] for row in state.get('data_seen', [])}
                if any(row['id'] in existing_ids for row in state['draft']):
                    raise ValueError('batch reuses an already verified question id')
            state.pop('data_source_gap', None)
            state.pop('data_search_topic', None)
            state['stage'] = 'solve'
        elif awaiting == 'solve':
            solutions = output['reply'].get('solutions')
            originals = {f'question-{index + 1}': row['id']
                         for index, row in enumerate(state['draft'])}
            if (not isinstance(solutions, list) or len(solutions) != len(state['draft'])
                    or not all(isinstance(item, dict) for item in solutions)
                    or {item.get('id') for item in solutions} != set(originals)):
                received = len(solutions) if isinstance(solutions, list) else 0
                raise ValueError('independent verifier did not solve every question: '
                                 f'expected {len(originals)} solutions, received {received}; '
                                 'return every assigned questions[].id exactly once, including all turns. '
                                 'The current batch is already converted; repair this reply without re-importing data.')
            state['solutions'] = [{**item, 'id': originals[item['id']]} for item in solutions]
            state['stage'] = 'verify'
        elif awaiting == 'verify':
            output = {**output, 'reply': normalize_reviews(output['reply'])}
            fixed = {item['question_id'] for item in state.get('import_mapping', [])} \
                if state.get('draft_origin') == 'import' else set()
            state['verified'] = review_result(state['draft'], output['reply'], retain_ids=fixed)
            reviews = output['reply']['reviews']
            state['rubric_checks'] = {r['id']: r.get('rubric_tests', {}) for r in reviews}
            issue_codes = {'duplicate', 'reference_error', 'ambiguous', 'unsupported',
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
            if (not state['verified'] and state.get('draft_origin') != 'import'
                    and 'batch_size' not in state['config']['data']):
                raise ValueError('independent review accepted no questions')
            state['stage'] = 'check_scorers'
        elif awaiting == 'check_scorers':
            if state.get('draft_origin') == 'import':
                plan = state['import_plans'][state['mapping_source']]['plan']
                import_mapping.assert_faithful(state['import_batch'], plan, state['draft'],
                                               allowed_sources={s['id'] for s in state['sources']},
                                               protocol=state['config']['protocol'])
                accepted = {row['id'] for row in state['verified']}
                atomic(self.store.root / 'imports' / 'versions' / (jid + '.json'), {
                    'questions': state['draft'], 'accepted_ids': sorted(accepted),
                    'mappings': state['import_mapping'], 'mapping_sha256': digest(plan),
                    'flagged_original_ids': state['import_flags'], 'review_job': state['import_review_job']})
                state['import_accepted'].extend(state['verified'])
                reviews = {review['id']: review for review in read_json(self.store.root / 'jobs' /
                    state['import_review_job'] / 'result.json')['output']['reply']['reviews']} \
                    if state['import_flags'] else {}
                for item in state['import_mapping']:
                    if item['question_id'] in accepted:
                        state['import_purposes'][item['question_id']] = item['purpose']
                        if item['question_id'] in state['import_flags']:
                            review = reviews[item['question_id']]
                            state['data_issues'].append({'id': item['question_id'], 'record_id': item['record_id'],
                                'status': 'retained_original_' + item['purpose'] + '_with_flag',
                                'review_job': state['import_review_job'],
                                'review': {key: review.get(key) for key in ('verdict', 'issue', 'subject', 'reason')}})
                    else:
                        state['data_issues'].append({'id': item['question_id'], 'record_id': item['record_id'],
                                                     'status': 'withheld_by_independent_verifier'})
                state['import_index'] += len(state['import_batch'])
                state['stage'] = 'import' if state['import_index'] < len(state['import_records']) else 'publish_imports'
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
            state['stage'] = 'analyze' if state['validation_measurements'] else 'validate_current'
        elif awaiting == 'validate_current':
            state['validation_measurements'] = output['measurements']
            report = self._validation_summary(state)
            if state['current'] == state['phase_reference']:
                state['phase_reference_measurements'] = output['measurements']
            self.store.event(state, 'baseline_measured', phase=state['phase'], validation=report)
            state['stage'] = 'analyze'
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
                self._deliver(state, decision)
            else:
                state.pop('proposed_finish', None)
                state['stage'] = 'plan'
        elif awaiting == 'plan':
            self._decide(state, output['reply'])
        elif awaiting == 'edit' and 'proposal' in output['reply']:
            context = request_context()
            if context.get('proposal_parent_sha256') != state['current']['sha256']:
                raise ValueError('proposal selection belongs to a different adopted version')
            proposal_request = candidate_proposals.prepare(output['reply'], context)
            state['proposal_request'] = proposal_request
            state['proposal_selection_job'] = jid
            self.store.event(state, 'improve_proposal_selected', job=jid,
                             **candidate_proposals.provenance(proposal_request))
            state['stage'] = 'improve_proposal'
        elif awaiting in ('adapt', 'edit', 'improve_proposal'):
            generation = None
            if awaiting == 'improve_proposal':
                expected = candidate_proposals.provenance(state['proposal_request'])
                generation = output['provenance']
                if (expected['parent_sha256'] != state['current']['sha256']
                        or any(generation.get(key) != value for key, value in expected.items())):
                    raise ValueError('proposal result belongs to another selection or adopted version')
                generation = {**generation, 'selection_job': state['proposal_selection_job'], 'generation_job': jid}
            destination = self.store.root / 'versions' / ('proposal-' + jid)
            receipt = self.store.root / 'jobs' / jid / 'candidate.json'
            binding = {'parent': state['current']['sha256'], 'proposal': digest(output['reply'])}
            if generation is not None:
                binding['generation'] = digest(generation)
            if receipt.exists():
                saved = read_json(receipt)
                if saved['binding'] != binding:
                    raise ValueError('candidate receipt belongs to different inputs')
                proposal = saved['result']
                if proposal.get('path') and identity(proposal['path']) != proposal['sha256']:
                    raise ValueError('applied candidate changed before scheduler recovery')
            else:
                if destination.exists():
                    # Only this job's unpublished application scratch may be
                    # discarded. No accepted/versioned measurement refers to it.
                    protected = [state['current'], state.get('candidate')]
                    if any(version and version['path'] == str(destination) for version in protected):
                        raise ValueError('cannot overwrite a published candidate')
                    shutil.rmtree(destination)
                if 'plugin_changes' in output['reply']:
                    if awaiting != 'edit':
                        raise ValueError('only Improve can propose a plugin change')
                    context = request_context()
                    if context['proposal_parent_sha256'] != state['current']['sha256']:
                        raise ValueError('plugin selection belongs to a different adopted version')
                    options = context.get('plugin_options', {})
                    catalog = {row['ref']: row for row in state.get('plugin_catalog', [])}
                    proposal = apply_plugin_proposal(state['current']['path'], destination, output['reply'],
                        options=options, protocol=state['config']['protocol'],
                        load_package=partial(plugin_delivery.load_package, self.store.root, catalog,
                            library_path=state['plugin_library'],
                            offline=self.env.get('HG_PLUGIN_CATALOG_OFFLINE') == '1'))
                else:
                    proposal = apply_proposal(state['current']['path'], destination, output['reply'],
                                              adaptation=awaiting == 'adapt')
                atomic(receipt, {'binding': binding, 'result': proposal})
            self.store.event(state, 'candidate_checked', proposal=proposal)
            if proposal['problems']:
                raise ValueError('candidate failed basic checks: ' + json.dumps(proposal['problems']))
            if generation is not None:
                state.pop('proposal_request')
                state.pop('proposal_selection_job')
            if not proposal['changed']:
                if awaiting == 'adapt':
                    raise ValueError('baseline still needs adaptation')
                state['history'].append({'kind': 'no_change', 'reason': proposal.get('reason', ''),
                                         **({'proposal_generation': generation} if generation else {})})
                state['stage'] = 'plan'
                return
            version = {key: proposal[key] for key in ('path', 'sha256')}
            if awaiting == 'adapt':
                state['current'] = state['phase_reference'] = version
                state['source_changes_required'] = True
                state['stage'] = 'sources'
            else:
                state['candidate_change'] = {
                    'parent_sha256': state['current']['sha256'], 'candidate_sha256': version['sha256'],
                    'source_edit': 'plugin_changes' not in output['reply'],
                    'objective': state.get('objective'), 'hypothesis': proposal.get('hypothesis', ''),
                    'changes': source_changes(state['current']['path'], version['path'])}
                if generation is not None:
                    state['candidate_change']['proposal_generation'] = generation
                state['candidate'] = version
                state['attempt'] += 1
                state['stage'] = 'validate_candidate'
        elif awaiting == 'research':
            text(output['reply'].get('summary'), 'research summary')
            state['knowledge'].append(output['reply'])
            state['history'].append({'kind': 'research', 'report_job': jid})
            state['stage'] = 'plan'
        elif awaiting == 'helper':
            text(output['reply'].get('summary'), 'helper summary')
            state['helper_reports'].append(output['reply'])
            state['stage'] = 'plan'
        elif awaiting == 'diagnostic':
            state['history'].append({'kind': 'diagnostic', 'objective': state['objective'],
                                     'report_job': jid, 'measurements': output['measurements']})
            state['stage'] = 'analyze'
        else:
            raise ValueError('unknown completed operation')

    def _relations(self, state, rows, origin, preferred=()):
        state['relations_request'] = {'questions': rows,
            'retrieval': state['config']['data'].get('retrieval', {}),
            'timeout': state.get('role_timeouts', {}).get('verify', state['config']['execution']['request_timeout_s']),
            'identity': {'models': state['models'], 'implementation': state['implementation_sha256']},
            'preferred': list(preferred)}
        state['relations_origin'] = origin
        state['stage'] = 'check_relations'

    def _publish_imports(self, state):
        if not state['import_accepted']:
            raise ValueError('no imported questions passed independent review; revise or end incomplete')
        assert_scoring_protocol(state['import_accepted'], state['config']['protocol'])
        receipt = state.get('import_overlap_review')
        if receipt and receipt['input_sha256'] != digest(state['import_accepted']):
            raise ValueError('imported questions changed after relatedness review')
        if not receipt:
            # Reject deterministic split conflicts before spending a model call.
            user_data.assign(state['import_accepted'], dict(state['import_purposes']),
                fraction=state['config']['data']['validation_fraction'], seed=state['config']['seed'],
                reviewed_groups={})
            self._relations(state, state['import_accepted'], 'imports',
                            preferred=[qid for qid, purpose in state['import_purposes'].items() if purpose != 'pool'])
            return
        duplicate_pool = {item['id'] for item in receipt['duplicates']
                          if state['import_purposes'].get(item['id']) == 'pool'}
        dataset, excluded = user_data.assign([row for row in state['import_accepted'] if row['id'] not in duplicate_pool],
            dict(state['import_purposes']),
            fraction=state['config']['data']['validation_fraction'], seed=state['config']['seed'],
            reviewed_groups=receipt['groups'] if receipt else None)
        excluded.extend({**item, 'reason': 'reviewed duplicate pool question'}
                        for item in receipt['duplicates'] if item['id'] in duplicate_pool)
        published = {row['id'] for part in dataset.values() for row in part}
        excluded.extend({**item, 'status': 'retained_original_with_duplicate_flag'}
                        for item in receipt['duplicates'] if item['id'] in published)
        original_count = sum(row['purpose'] == 'validation' for row in state['import_records'])
        if original_count and len(dataset['validation']) != original_count:
            raise ValueError('fixed user validation coverage is incomplete or expanded during import')
        missing = [side for side in ('train', 'validation') if not dataset[side]]
        count = state['config']['data']['questions']
        if missing and not count:
            raise ValueError('reviewed imports leave a missing development partition; generation was not requested')
        state['dataset'] = dataset
        state['data_issues'].extend(excluded)
        self._seal_validation(state)
        self.store.event(state, 'imports_published', counts={side: len(rows) for side, rows in dataset.items()},
                         sha256=digest(dataset), excluded=excluded)
        if missing or count:
            state['data_purpose'] = missing[0] if missing else 'train'
            state['requested_count'] = count
            state['data_objective'] = ('Construct independent ' + state['data_purpose'] +
                ' questions from the supplied sources, following the goal\'s generation and coverage requirements. '
                'Import is already complete: do not re-import or rewrite the supplied records. '
                'Return only the current batch count, not the total construction target.')
            state.pop('data_repair', None)
            state['stage'] = 'build'
        else:
            state['stage'] = 'train'

    def _publish_data(self, state):
        rows = state['verified']
        assert_scoring_protocol(rows, state['config']['protocol'])
        purpose = state['data_purpose']
        plan = state.get('data_plan') if purpose == 'initial' else None
        attempted = state.get('data_attempted', len(state.get('draft', rows)))
        existing = [*state['dataset']['train'], *state['dataset']['validation']]
        all_rows = [*existing, *rows]
        receipt = state.get('generated_overlap_review')
        if rows and (not receipt or receipt['input_sha256'] != digest(all_rows)):
            self._relations(state, all_rows, 'generated', preferred=[row['id'] for row in existing])
            return
        if rows:
            incoming = {row['id'] for row in rows}
            duplicate_ids = {item['id'] for item in receipt['duplicates'] if item['id'] in incoming}
            if plan and duplicate_ids:
                raise ValueError('development plan has duplicate questions; rebuild the affected scenarios')
            state['data_issues'].extend({**item, 'status': 'withheld_duplicate', 'review_job': receipt['review_job']}
                for item in receipt['duplicates'] if item['id'] in duplicate_ids)
            rows = [row for row in rows if row['id'] not in duplicate_ids]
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
            state['stage'] = 'analyze' if state['train_measurements'] and state['validation_measurements'] else 'train'
            return
        if purpose == 'initial':
            if not rows:
                raise ValueError('no approved questions for a missing development partition')
            if plan:
                dataset = data_plan.partition(rows, plan,
                    seed=state['config']['seed'], reviewed_groups=receipt['groups'])
                excluded = []
            else:
                dataset, excluded = user_data.assign(rows, {},
                    fraction=state['config']['data']['validation_fraction'], seed=state['config']['seed'],
                    reviewed_groups=receipt['groups'])
            if not all(dataset.values()):
                raise ValueError('reviewed unique questions leave a missing development partition')
            state['dataset'] = dataset
            state['data_issues'].extend(excluded)
        else:
            other = 'validation' if purpose == 'train' else 'train'
            if any(row['family'] == old['family'] for row in rows for old in state['dataset'][other]):
                raise ValueError('generated question family crosses development partitions')
            state['dataset'] = {**state['dataset'], purpose: [*state['dataset'][purpose], *rows]}
        self.store.event(state, 'data_published', purpose=purpose,
                         attempted=attempted, approved=len(rows),
                         sha256=digest(state['dataset']), counts={side: len(items)
                         for side, items in state['dataset'].items()})
        if purpose == 'validation' and state['train_measurements']:
            state['phase'] += 1
            state['phase_reference'] = state['current']
            state['validation_measurements'] = {}
            state['stage'] = 'validate_current'
        else:
            state['stage'] = 'train'
        self._seal_validation(state)

    def _accept(self, state):
        self._check_validation_version(state)
        decision = compare(state['dataset']['validation'], state['validation_measurements'],
                           state['candidate_measurements'], trials=state['config']['execution']['trials'],
                           policy=state['config']['acceptance'])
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
            if change is None or change.get('source_edit', True):
                state['source_changes_required'] = True
            state['validation_measurements'] = state['candidate_measurements']
            state['train_measurements'] = {}
            state['stage'] = 'train'
        else:
            state['stage'] = 'analyze'
        self._clear_candidate(state)

    def _clear_candidate(self, state):
        state['candidate'] = None
        for field in ('candidate_change', 'candidate_measurements', 'candidate_failure', 'candidate_validation_job'):
            state.pop(field, None)

    def _decide(self, state, decision):
        if not isinstance(decision, dict):
            raise ValueError('main decision must be an object')
        planning.validate_plan(decision, self._main_context(state))
        action = decision['action']
        self.store.event(state, 'main_decision', decision=decision)
        state['decision'] = decision
        if action == 'abandon_candidate':
            self.store.event(state, 'candidate_abandoned', failure=state['candidate_failure'])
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
                if (not completion['measurements_complete'] or completion['active_candidate']
                        or completion['hard_failures'] or (state['error'] and not advisory)):
                    raise ValueError('finish requires completed current measurements and no unresolved required work')
                if advisory:
                    state['closure_advisory_issue'] = {'error': state['error'],
                                                       'operation': state['failed_operation']}
                    self.store.event(state, 'advisory_failure_replanned', **state['closure_advisory_issue'],
                                     action='finish', reason=decision['reason'])
                    state['error'] = state['failed_operation'] = None
                    state['analysis'] = None
                    state.pop('advisory_failure', None)
                if completion['target_met'] is not True or advisory or state.get('closure_advisory_issue'):
                    state.setdefault('closure_requests', []).append({
                        'key': planning.closure_key(state), 'response_key': planning.response_key(decision.get('finish_response'))})
                    state['proposed_finish'] = decision
                    state['stage'] = 'review_finish'
                    return
                state['stop_basis'] = 'target_met'
            state['stage'] = 'frozen' if action == 'finish' else 'incomplete'
            self._deliver(state, decision)
            return
        objective = text(decision.get('objective'), 'task objective')
        if action == 'adjust_execution':
            previous = dict(state.get('role_timeouts', {}))
            state['role_timeouts'] = previous | decision['role_timeouts']
            state['role_timeouts_sha256'] = digest(state['role_timeouts'])
            self.store.event(state, 'development_execution_adjusted', previous=previous,
                             current=state['role_timeouts'], reason=decision['reason'])
            state['stage'] = 'plan'
            return
        if action == 'retry':
            failed = state['failed_operation']
            if not failed:
                raise ValueError('nothing to retry')
            if 'job' in failed:
                request = read_json(self.store.root / 'jobs' / failed['job'] / 'request.json')
                state['awaiting'] = failed['awaiting']
                # Feed error/correction into role repair, rather than repeating an
                # unchanged model request. Measurement receipts are reused by identity.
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
                    if role in ('verify', 'review_finish'):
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
                    if role in ('adapt', 'improve', 'analyze', 'map_import', 'review_mapping',
                                'review_overlap', 'review_finish', 'plan_data'):
                        result_path = self.store.root / 'jobs' / failed['job'] / 'result.json'
                        result = read_json(result_path) if result_path.exists() else {}
                        previous = result.get('output', {}).get('reply')
                        if result.get('status') == 'completed' and isinstance(previous, dict):
                            # Return a valid structured reply only to its own role.
                            # Malformed responses and data-review prose stay private.
                            key = {'analyze': 'previous_analysis', 'map_import': 'previous_mapping',
                                   'review_mapping': 'previous_review', 'review_overlap': 'previous_review',
                                   'review_finish': 'previous_review', 'plan_data': 'previous_plan'}.get(
                                role, 'previous_proposal')
                            repair[key] = previous
                        if request['payload']['role'] == 'review_mapping':
                            repair['check_summary'] = state.get('mapping_review_summary')
                    request['payload']['context']['repair'] = repair
                if request['kind'] == 'measure':
                    request['payload']['models'] = state['models']
                if request['kind'] == 'improve_proposal':
                    request['payload']['timeout'] = state.get('role_timeouts', {}).get(
                        'improve', state['config']['execution']['request_timeout_s'])
                    request['payload']['repair'] = {'error': state['error'], 'objective': objective}
                if request['kind'] == 'check_relations':
                    request['payload']['timeout'] = state.get('role_timeouts', {}).get(
                        'verify', state['config']['execution']['request_timeout_s'])
                state['error'] = state['failed_operation'] = None
                self.store.submit(state, request['kind'], request['payload'], env=self.env)
            else:
                state['stage'] = failed['stage']
                state['error'] = state['failed_operation'] = None
            return
        state['objective'] = objective
        if state['error'] and action in ('reanalyze', 'improve', 'diagnostic'):
            if not self._advisory_recovery(state):
                raise ValueError('cannot bypass required data, scorer or measurement failures')
            self.store.event(state, 'advisory_failure_replanned', error=state['error'],
                             operation=state['failed_operation'], action=action, reason=decision['reason'])
            state['error'] = state['failed_operation'] = None
            state['analysis'] = None
            state.pop('advisory_failure', None)
            state.pop('proposed_finish', None)
        if action in ('reanalyze', 'improve', 'diagnostic', 'build_train', 'extend_validation'):
            state.pop('finish_feedback', None)
            state.pop('closure_advisory_issue', None)
        state.pop('stop_basis', None)
        if action == 'improve':
            if state['candidate']:
                raise ValueError('only one candidate may be active')
            if 'task_ids' in decision:
                state['improve_task_ids'] = decision['task_ids']
            state['stage'] = 'edit'
        elif action == 'reanalyze':
            state['analysis_task_ids'] = decision['task_ids']
            state['stage'] = 'analyze'
        elif action == 'rebuild_data':
            failed = state['failed_operation'] or {}
            if failed.get('stage') in ('publish', 'check_relations') or failed.get('awaiting') == 'check_relations':
                self.store.event(state, 'unpublished_data_rebuild',
                                 purpose=state['data_purpose'],
                                 attempted=state.get('data_attempted'),
                                 discarded_sha256=digest(state.get('verified', [])))
                for key in ('data_batches', 'data_seen', 'data_attempted', 'generated_overlap_review'):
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
            state['import_accepted'] = []
            state['import_purposes'] = {}
            state['data_issues'] = []
            state['import_plans'] = {}
            state.pop('mapping_feedback', None)
            state.pop('import_overlap_components', None)
            state.pop('import_overlap_review', None)
            state['dataset'] = {'train': [], 'validation': []}
            state['validation_version'] = None
            state['stage'] = 'import'
        elif action in ('build_train', 'extend_validation'):
            state.pop('data_repair', None)
            state.pop('data_batches', None)
            state.pop('data_seen', None)
            state.pop('data_attempted', None)
            state.pop('data_source_gap', None)
            state.pop('data_search_topic', None)
            state['data_objective'] = state['objective']
            state['data_purpose'] = ('validation' if action == 'extend_validation' else 'train') \
                if state['dataset']['train'] else 'initial'
            if state['data_purpose'] == 'initial' and data_plan.required(state['config']['data']):
                state['stage'] = _initial_data_stage(state)
            else:
                state['requested_count'] = positive_int(decision.get('count'), 'question count')
                state['stage'] = 'build'
        elif action == 'discover_sources':
            state['error'] = state['failed_operation'] = None
            state['stage'] = 'discover_sources'
        elif action == 'research':
            state['error'] = state['failed_operation'] = None
            state['stage'] = 'research'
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

    def _deliver(self, state, decision):
        report = {'status': state['stage'], 'current': state['current'], 'phase': state['phase'],
                  'attempts': state['attempt'], 'reason': decision['reason'],
                  'unresolved': decision['unresolved'], 'attempted': planning.ledger(state),
                  'state_facts': self._state_facts(state),
                  'agent_assessment': {'reason': decision['reason'], 'unresolved': decision['unresolved'],
                                       'attempted_claims': decision['attempted'],
                                       'verification': 'Agent judgment, not verified historical facts'},
                  'development_execution': state.get('role_timeouts', {}),
                  'models': state['models'],
                  'config_sha256': state['config_sha256'], 'data_sha256': digest(state['dataset']),
                  'data_issues': state.get('data_issues', []),
                  'implementation_sha256': state['implementation_sha256'],
                  'completion': self._completion(state), 'stop_basis': state.get('stop_basis'),
                  'acceptance_reachability': self._acceptance_reachability(state),
                  'closure_advisory_issue': state.get('closure_advisory_issue'),
                  'finish_review': state.get('finish_feedback'),
                  'validation': self._validation_summary(state) if state['validation_measurements'] else None}
        if state['stage'] == 'frozen':
            state['plugin_bundle'] = plugin_delivery.publish(self.store.root, state)
            report['plugin_bundle'] = state['plugin_bundle']
        atomic(self.store.root / 'delivery.json', report)

    def resume(self, recovery_note=None):
        with self.store.transaction():
            state = self.store.read()
            if recovery_note:
                state['recovery_note'] = text(recovery_note, 'recovery note')
            # During implementation, an unmeasured run may be resumed after an
            # integration fix. Never upgrade identity around existing valid scores.
            if state.get('implementation_sha256') != self.implementation:
                if any((self.store.root / 'observations').glob('*.json')):
                    raise ValueError('implementation changed after measurement; start a new run')
                if state.get('import_records') and state.get('import_policy') != 'reviewed_mapping_preserved_imports_v2':
                    raise ValueError('legacy import policy cannot be upgraded in place; start a new run')
                self.store.event(state, 'implementation_updated_before_measurement',
                                 previous=state.get('implementation_sha256'), current=self.implementation)
                state['implementation_sha256'] = self.implementation
                state['models'] = model_identity(self.env)
            if state['stage'] == 'incomplete':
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
            self._check_state(state)
            if state.get('pending'):
                self.store.checked_request(state['pending'])
            self.store.save(state)
        return self.status()
