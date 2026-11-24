"""Single-candidate scheduler with durable boundaries and explicit agent authority."""
from __future__ import annotations

from collections import Counter
import json
import os
import shutil
from pathlib import Path
import time
import uuid

from .acceptance import compare, summary
from .artifacts import apply_proposal, basic_check, capture, identity, source_changes, text_sources
from .contracts import SCHEMA, digest, implementation_identity, model_identity, number, positive_int, read_json, text
from .data import append_questions, assert_scoring_protocol, partition, public_question, questions, review_result
from .store import Store, atomic
from . import imports as user_data
from . import import_mapping
from . import overlap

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
            sha = capture(source, baseline)
            candidate = {'path': str(baseline), 'sha256': sha}
            state = {'schema': SCHEMA, 'run_id': uuid.uuid4().hex, 'config': config,
                     'config_sha256': digest(config), 'models': models,
                     'implementation_sha256': self.implementation,
                     'stage': 'adapt' if basic_check(baseline) else 'sources',
                     'current': candidate, 'phase_reference': candidate, 'candidate': None,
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
            self.store.event(state, 'initialized', source_sha256=sha)
            self.store.save(state)
        return self.status()

    def status(self):
        state = self.store.read()
        result = {key: state[key] for key in ('run_id', 'stage', 'phase', 'attempt', 'current',
                                             'created_at', 'updated_at')}
        result['data_counts'] = {side: len(rows) for side, rows in state['dataset'].items()}
        result['last_event'] = state['events'][-1] if state['events'] else None
        result['error'] = state.get('error')
        result['final_test'] = 'not_run'
        # This user-facing view may read the separate test status. Never copy
        # test results into scheduler state or the development-agent context.
        test_report = self.store.root / 'final-test' / 'report.json'
        test_state = self.store.root / 'final-test' / 'state.json'
        if test_report.exists():
            result['final_test'] = read_json(test_report)['status']
        elif test_state.exists():
            result['final_test'] = read_json(test_state)['stage']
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
                'actor_contract': {
                    'task_fields': ['task_id', 'goal', 'submission', 'cli_task'],
                    'goal': 'Public question; later turns include prior public questions and actual answers.',
                    'cli_task': 'Platform-rendered public goal and delivery instructions for CLI adapters.',
                    'submission': {'kind': 'text'},
                    'output': 'Write the final answer to answer.txt in the supplied workdir.',
                    'metadata': 'category, family, sources, evidence and scoring are evaluator-only; '
                                'they are NOT fields of the runtime task. Implement behavior using '
                                'the public goal, not unavailable metadata or question-ID lookups.',
                    'observations': 'Each measured turn.answer is the actual scored submission. '
                                    'Trace events can contain intermediate or superseded replies; '
                                    'inspect the Harness source before alleging a scoring mismatch.'}}

    def _training(self, state):
        return [{'question': row, 'trials': state['train_measurements'].get(row['id'], [])}
                for row in state['dataset']['train']]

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

    def _main_context(self, state):
        ready = bool(state['dataset']['train'] and state['validation_measurements'])
        if state['error']:
            allowed = ['retry', 'incomplete', 'delegate']
            operation = state['failed_operation'] or {}
            if operation.get('awaiting') in ('map_import', 'review_mapping'):
                allowed.append('revise_mapping')
            if (operation.get('awaiting') == 'import' or operation.get('stage') in ('import', 'publish_imports')
                    or (state.get('draft_origin') == 'import' and
                        operation.get('awaiting') in ('solve', 'verify', 'check_scorers'))):
                allowed.append('review_imports')
            elif (operation.get('awaiting') in ('build', 'solve', 'verify', 'check_scorers')
                  or operation.get('stage') == 'publish'):
                allowed.append('rebuild_data')
            if operation.get('awaiting') in ('sources', 'research_sources'):
                allowed.append('research')
        elif ready:
            allowed = ['improve', 'build_train', 'extend_validation', 'research',
                       'diagnostic', 'delegate', 'finish', 'incomplete']
        else:
            allowed = ['research', 'build_train', 'incomplete']
        return {**self._context(state), 'allowed_actions': allowed,
                'current': state['current']['sha256'], 'phase': state['phase'],
                'analysis': state['analysis'], 'validation': self._validation_summary(state)
                if state['validation_measurements'] else None,
                'training_ids': [row['id'] for row in state['dataset']['train']],
                'data_counts': {key: len(value) for key, value in state['dataset'].items()},
                'data_coverage': data_coverage(state['dataset']),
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
                'resource_records': [event for event in state['events'] if event['kind'] == 'job_completed']}

    def _agent(self, state, role, context, awaiting):
        state['awaiting'] = awaiting
        self.store.submit(state, 'agent', {'role': role, 'context': context,
                                         'timeout': state['config']['execution']['request_timeout_s']}, env=self.env)

    def _measure(self, state, side, candidate, awaiting, *, rows=None, sample='formal'):
        state['awaiting'] = awaiting
        self.store.submit(state, 'measure', {
            'run_id': state['run_id'], 'config': state['config'], 'models': state['models'],
            'implementation_sha256': state['implementation_sha256'],
            'questions': state['dataset'][side] if rows is None else rows,
            'candidate': candidate, 'sample': sample}, env=self.env)

    def step(self):
        with self.store.transaction():
            state = self.store.read()
            if digest(state['config']) != state['config_sha256']:
                raise ValueError('run configuration changed; comparisons cannot resume')
            user_data.check_snapshots(state.get('import_receipts', []))
            self._check_validation_version(state)
            if state.get('implementation_sha256') != self.implementation:
                raise ValueError('workflow or evaluator implementation changed; measurement reuse refused')
            if model_identity(self.env) != state['models']:
                raise ValueError('model or endpoint identity changed; resume requires the original configuration')
            if state['stage'] in TERMINAL:
                return state['stage']
            if identity(state['current']['path']) != state['current']['sha256']:
                raise ValueError('adopted version changed outside the scheduler')
            if state['pending']:
                result = self.store.poll(state, env=self.env)
                if result is None:
                    return 'running'
                pending = state['pending']
                state['pending'] = None
                self.store.event(state, 'job_completed', job=pending['id'],
                                 status=result['status'], elapsed_s=result.get('elapsed_s'),
                                 usage=result.get('output', {}).get('usage'))
                if result['status'] != 'completed':
                    self._failure(state, result.get('error', 'execution interrupted'),
                                  {'job': pending['id'], 'awaiting': state['awaiting'],
                                   'progress': result.get('progress') or self.store.progress(pending['id']),
                                   'diagnostics': result.get('diagnostics', {})})
                else:
                    try:
                        self._consume(state, result['output'], pending['id'])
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

    def _failure(self, state, error, operation):
        state['error'] = error
        state['failed_operation'] = operation
        self.store.event(state, 'execution_failed', error=error, operation=operation)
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
                       'resources': state['knowledge'] if config['protocol']['external_knowledge'] else []}
            self._agent(state, 'adapt' if stage == 'adapt' else 'improve', context, stage)
        elif stage in ('sources', 'research_sources'):
            state['awaiting'] = stage
            sources = config['sources'] if stage == 'sources' else state['source_requests']
            self.store.submit(state, 'sources', {'sources': sources,
                'timeout': config['execution']['request_timeout_s']}, env=self.env)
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
        elif stage == 'review_import_overlap':
            self._agent(state, 'review_overlap', {**self._context(state),
                **overlap.context(state['import_overlap_components'])}, 'review_import_overlap')
        elif stage == 'build':
            total = state.get('requested_count', config['data']['questions'])
            collected = state.get('data_batches', [])
            count = min(config['data'].get('batch_size', total), total - state.get('data_attempted', 0))
            self._agent(state, 'build', {**self._context(state), 'sources': state['sources'],
                'repair': state.get('data_repair'),
                'count': count, 'purpose': state['data_purpose'],
                'batch': {'accepted': len(collected), 'attempted': state.get('data_attempted', 0), 'target': total},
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
                'expected_question_count': len(state['draft']),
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
                              'execution': config['execution']}, env=self.env)
        elif stage == 'publish':
            self._publish_data(state)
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
            self._agent(state, 'analyze', {**self._context(state), 'training': self._training(state),
                'validation': self._validation_summary(state), 'history': state['history'],
                'last_candidate_feedback': state.get('last_candidate_feedback')}, 'analyze')
        elif stage == 'plan':
            self._agent(state, 'main', self._main_context(state), 'plan')
        elif stage == 'research':
            self._agent(state, 'research', {**self._context(state), 'objective': state['objective'],
                'sources': state['sources']}, 'research')
        elif stage == 'helper':
            self._agent(state, 'helper', {**self._context(state), 'objective': state['objective'],
                'analysis': state['analysis'], 'history': state['history'],
                'error': state['error']}, 'helper')
        elif stage == 'diagnostic':
            rows = [row for row in state['dataset']['train'] if row['id'] in state['diagnostic_ids']]
            self._measure(state, 'train', state['current'], 'diagnostic', rows=rows,
                          sample='diagnostic-' + str(len(state['history'])))
        else:
            raise ValueError('unknown workflow stage')

    def _consume(self, state, output, jid):
        awaiting = state['awaiting']
        if awaiting in ('sources', 'research_sources'):
            existing = {source['id']: source for source in state['sources']}
            for source in output['sources']:
                if source['id'] in existing and source != existing[source['id']]:
                    raise ValueError('source id changed content')
                existing[source['id']] = source
            state['sources'] = list(existing.values())
            state['stage'] = ('research' if awaiting == 'research_sources' else
                              'import' if state.get('import_records') else 'build' if existing else 'plan')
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
        elif awaiting == 'review_import_overlap':
            groups = overlap.review(state['import_overlap_components'], output['reply'])
            receipt = {'input_sha256': digest(state['import_accepted']), 'groups': groups, 'review_job': jid}
            atomic(self.store.root / 'imports' / 'overlap' / (jid + '.json'), receipt)
            state['import_overlap_review'] = receipt
            self.store.event(state, 'import_overlap_reviewed', questions=len(groups),
                             case_groups=len(set(groups.values())), review_job=jid)
            state['stage'] = 'publish_imports'
        elif awaiting == 'build':
            state['draft_origin'] = 'generated'
            state['draft'] = questions(output['reply'].get('questions'),
                                       sources={source['id'] for source in state['sources']})
            assert_scoring_protocol(state['draft'], state['config']['protocol'])
            if 'batch_size' in state['config']['data']:
                remaining = state.get('requested_count', state['config']['data']['questions']) - state.get('data_attempted', 0)
                expected = min(remaining, state['config']['data']['batch_size'])
                if len(state['draft']) != expected:
                    raise ValueError(f'builder must return exactly {expected} questions for this batch')
                existing_ids = {row['id'] for row in state.get('data_seen', [])}
                if any(row['id'] in existing_ids for row in state['draft']):
                    raise ValueError('batch reuses an already verified question id')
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
            fixed = {item['question_id'] for item in state.get('import_mapping', [])} \
                if state.get('draft_origin') == 'import' else set()
            state['verified'] = review_result(state['draft'], output['reply'], retain_ids=fixed)
            reviews = output['reply']['reviews']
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
                target = state.get('requested_count', state['config']['data']['questions'])
                if state['data_attempted'] < target:
                    state['stage'] = 'build'
                    return
                state['verified'] = state['data_batches']
                state['stage'] = 'publish'
                return
            self._publish_data(state)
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
            # Acceptance is a separate durable boundary, safely replayed after restart.
            state['stage'] = 'accept'
        elif awaiting == 'analyze':
            text(output['reply'].get('summary'), 'analysis summary')
            if not isinstance(output['reply'].get('findings'), list):
                raise ValueError('analysis needs findings')
            state['analysis'] = output['reply']
            state['stage'] = 'plan'
        elif awaiting == 'plan':
            self._decide(state, output['reply'])
        elif awaiting in ('adapt', 'edit'):
            destination = self.store.root / 'versions' / ('proposal-' + jid)
            receipt = self.store.root / 'jobs' / jid / 'candidate.json'
            binding = {'parent': state['current']['sha256'], 'proposal': digest(output['reply'])}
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
                proposal = apply_proposal(state['current']['path'], destination, output['reply'],
                                          adaptation=awaiting == 'adapt')
                atomic(receipt, {'binding': binding, 'result': proposal})
            self.store.event(state, 'candidate_checked', proposal=proposal)
            if proposal['problems']:
                raise ValueError('candidate failed basic checks: ' + json.dumps(proposal['problems']))
            if not proposal['changed']:
                if awaiting == 'adapt':
                    raise ValueError('baseline still needs adaptation')
                state['history'].append({'kind': 'no_change', 'reason': proposal.get('reason', '')})
                state['stage'] = 'plan'
                return
            version = {key: proposal[key] for key in ('path', 'sha256')}
            if awaiting == 'adapt':
                state['current'] = state['phase_reference'] = version
                state['stage'] = 'sources'
            else:
                state['candidate_change'] = {
                    'parent_sha256': state['current']['sha256'], 'candidate_sha256': version['sha256'],
                    'objective': state.get('objective'), 'hypothesis': proposal.get('hypothesis', ''),
                    'changes': source_changes(state['current']['path'], version['path'])}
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
            groups = overlap.components(state['import_accepted'])
            if groups:
                state['import_overlap_components'] = groups
                state['stage'] = 'review_import_overlap'
                return
        dataset, excluded = user_data.assign(state['import_accepted'], dict(state['import_purposes']),
            fraction=state['config']['data']['validation_fraction'], seed=state['config']['seed'],
            reviewed_groups=receipt['groups'] if receipt else None)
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
        attempted = state.get('data_attempted', len(state.get('draft', rows)))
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
            state['dataset'] = partition(rows, fraction=state['config']['data']['validation_fraction'],
                                         seed=state['config']['seed'])
        else:
            state['dataset'] = append_questions(state['dataset'], rows, side=purpose)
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
        self.store.event(state, 'acceptance', attempt=state['attempt'], decision=decision,
                         parent=state['current']['sha256'], candidate=state['candidate']['sha256'])
        # Main/Improve receive aggregate/category feedback, never validation gold.
        report = {key: value for key, value in decision.items() if key not in ('baseline', 'candidate')}
        for key in ('baseline', 'candidate'):
            report[key] = {name: value for name, value in decision[key].items() if name != 'per_task'}
        report['validation_version'] = state.get('validation_version')
        state['history'].append({'kind': 'acceptance', 'attempt': state['attempt'], **report})
        change = state.pop('candidate_change', None)
        state['last_candidate_feedback'] = ({**change, 'attempt': state['attempt'], 'comparison': report}
                                            if change is not None else None)
        if decision['adopted']:
            state['current'] = state['candidate']
            state['validation_measurements'] = state['candidate_measurements']
            state['train_measurements'] = {}
            state['stage'] = 'train'
        else:
            state['stage'] = 'analyze'
        state['candidate'] = None
        state.pop('candidate_measurements', None)

    def _decide(self, state, decision):
        if not isinstance(decision, dict):
            raise ValueError('main decision must be an object')
        action = decision.get('action')
        if action not in self._main_context(state)['allowed_actions']:
            raise ValueError('main agent requested an unavailable action')
        text(decision.get('reason'), 'decision reason')
        number(decision.get('confidence'), 'decision confidence', maximum=1)
        permitted = {'action', 'reason', 'objective', 'confidence', 'count', 'urls',
                     'task_ids', 'unresolved', 'attempted'}
        if set(decision) - permitted:
            raise ValueError('main agent attempted an undeclared control change')
        self.store.event(state, 'main_decision', decision=decision)
        state['decision'] = decision
        if action in ('finish', 'incomplete'):
            if not isinstance(decision.get('unresolved'), list) or not isinstance(decision.get('attempted'), list):
                raise ValueError('ending requires attempted work and unresolved issues')
            state['stage'] = 'frozen' if action == 'finish' else 'incomplete'
            self._deliver(state, decision)
            return
        objective = text(decision.get('objective'), 'task objective')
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
                    context = request['payload']['context']
                    if request['payload']['role'] == 'map_import' and 'import_records' in context:
                        # An unmeasured run may retain an older rejected request.
                        # Preserve its assigned examples, but remove wrapper ambiguity.
                        context.update(import_mapping.builder_examples(context.pop('import_records')))
                    repair = {'error': state['error'], 'objective': objective}
                    if request['payload']['role'] in ('adapt', 'improve', 'map_import', 'review_mapping', 'review_overlap'):
                        result_path = self.store.root / 'jobs' / failed['job'] / 'result.json'
                        result = read_json(result_path) if result_path.exists() else {}
                        previous = result.get('output', {}).get('reply')
                        if result.get('status') == 'completed' and isinstance(previous, dict):
                            # Return a valid structured reply only to its own role.
                            # Malformed responses and data-review prose stay private.
                            key = {'analyze': 'previous_analysis', 'map_import': 'previous_mapping', 'review_mapping': 'previous_review',
                                   'review_overlap': 'previous_review', 'review_finish': 'previous_review'}.get(
                                request['payload']['role'], 'previous_proposal')
                            repair[key] = previous
                        if request['payload']['role'] == 'review_mapping':
                            repair['check_summary'] = state.get('mapping_review_summary')
                    request['payload']['context']['repair'] = repair
                if request['kind'] == 'measure':
                    request['payload']['models'] = state['models']
                state['error'] = state['failed_operation'] = None
                self.store.submit(state, request['kind'], request['payload'], env=self.env)
            else:
                state['stage'] = failed['stage']
                state['error'] = state['failed_operation'] = None
            return
        state['objective'] = objective
        if action == 'improve':
            if state['candidate']:
                raise ValueError('only one candidate may be active')
            state['stage'] = 'edit'
        elif action == 'rebuild_data':
            if (state['failed_operation'] or {}).get('stage') == 'publish':
                self.store.event(state, 'unpublished_data_rebuild',
                                 purpose=state['data_purpose'],
                                 attempted=state.get('data_attempted'),
                                 discarded_sha256=digest(state.get('verified', [])))
                for key in ('data_batches', 'data_seen', 'data_attempted'):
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
            state['requested_count'] = positive_int(decision.get('count'), 'question count')
            state['data_objective'] = state['objective']
            state['data_purpose'] = ('validation' if action == 'extend_validation' else 'train') \
                if state['dataset']['train'] else 'initial'
            state['stage'] = 'build'
        elif action == 'research':
            urls = decision.get('urls', [])
            if not isinstance(urls, list) or any(not isinstance(url, str) for url in urls):
                raise ValueError('research urls must be a list')
            state['source_requests'] = [{'id': 'web-' + digest(url)[:16], 'url': url} for url in urls]
            state['error'] = state['failed_operation'] = None
            state['stage'] = 'research_sources' if urls else 'research'
        elif action == 'diagnostic':
            ids = decision.get('task_ids')
            train_ids = {row['id'] for row in state['dataset']['train']}
            if not isinstance(ids, list) or not ids or set(ids) - train_ids:
                raise ValueError('diagnostics may select only training questions')
            state['diagnostic_ids'] = ids
            state['stage'] = 'diagnostic'
        elif action == 'delegate':
            state['stage'] = 'helper'

    def _deliver(self, state, decision):
        report = {'status': state['stage'], 'current': state['current'], 'phase': state['phase'],
                  'attempts': state['attempt'], 'reason': decision['reason'],
                  'unresolved': decision['unresolved'], 'attempted': decision['attempted'],
                  'final_test': 'not_run', 'models': state['models'],
                  'config_sha256': state['config_sha256'], 'data_sha256': digest(state['dataset']),
                  'data_issues': state.get('data_issues', []),
                  'implementation_sha256': state['implementation_sha256'],
                  'validation': self._validation_summary(state) if state['validation_measurements'] else None}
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
            self.store.save(state)
        return self.status()
