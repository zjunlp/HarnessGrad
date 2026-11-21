"""Single-candidate scheduler with durable boundaries and explicit agent authority."""
from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
import time
import uuid

from .acceptance import compare, summary
from .artifacts import apply_proposal, basic_check, capture, identity, text_sources
from .contracts import SCHEMA, digest, implementation_identity, model_identity, number, positive_int, read_json, text
from .data import append_questions, partition, public_question, questions, review_result
from .store import Store, atomic
from . import imports as user_data

TERMINAL = {'frozen', 'incomplete'}


def workflow_progress(state):
    """Expose completed work separately from adoption and historical failures."""
    comparisons = [item for item in state.get('history', []) if item['kind'] == 'acceptance']
    return {'prepared_candidates': state.get('attempt', 0),
            'completed_comparisons': len(comparisons),
            'latest_completed_comparison': comparisons[-1] if comparisons else None,
            'active_failure': {'error': state['error'], 'operation': state.get('failed_operation')}
            if state.get('error') else None}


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
            baseline = self.store.root / 'versions' / 'baseline'
            sha = capture(source, baseline)
            candidate = {'path': str(baseline), 'sha256': sha}
            import_receipts, import_records = user_data.snapshot(config['data'].get('imports', []), self.store.root)
            state = {'schema': SCHEMA, 'run_id': uuid.uuid4().hex, 'config': config,
                     'config_sha256': digest(config), 'models': model_identity(self.env),
                     'implementation_sha256': self.implementation,
                     'stage': 'adapt' if basic_check(baseline) else 'sources',
                     'current': candidate, 'phase_reference': candidate, 'candidate': None,
                     'phase': 1, 'attempt': 0, 'events': [], 'history': [], 'pending': None,
                     'sources': [], 'dataset': {'train': [], 'validation': []},
                     'train_measurements': {}, 'validation_measurements': {},
                     'analysis': None, 'knowledge': [], 'helper_reports': [],
                     'error': None, 'failed_operation': None, 'decision': None,
                     'created_at': time.time(), 'data_purpose': 'initial',
                     'import_receipts': import_receipts, 'import_records': import_records,
                     'import_index': 0, 'import_accepted': [], 'import_purposes': {}, 'data_issues': []}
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
        report = summary(state['dataset']['validation'], state['validation_measurements'],
                         state['config']['execution']['trials'])
        return {key: report[key] for key in ('score', 'count', 'categories')}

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

    def _draft_sources(self, state):
        cited = {sid for row in state['draft'] for sid in row['sources']}
        return [source for source in state['sources'] if source['id'] in cited]

    def _main_context(self, state):
        ready = bool(state['dataset']['train'] and state['validation_measurements'])
        if state['error']:
            allowed = ['retry', 'incomplete', 'delegate']
            operation = state['failed_operation'] or {}
            if (operation.get('awaiting') == 'import' or operation.get('stage') == 'publish_imports'
                    or (state.get('draft_origin') == 'import' and
                        operation.get('awaiting') in ('solve', 'verify', 'check_scorers'))):
                allowed.append('review_imports')
            elif operation.get('awaiting') in ('build', 'solve', 'verify', 'check_scorers'):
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
                'data_issues': state.get('data_issues', []),
                'target': state['config'].get('target'), 'history': state['history'],
                'recovery_note': state.get('recovery_note'),
                'knowledge': state['knowledge'], 'helper_reports': state['helper_reports'],
                'error': state['error'], 'failed_operation': state['failed_operation'],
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
                                   'progress': result.get('progress', {})})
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
            state['import_batch'] = queue[state['import_index']:state['import_index'] + size]
            self._agent(state, 'import', {**self._context(state), 'sources': state['sources'],
                'import_records': state['import_batch'], 'repair': state.get('data_repair'),
                'existing_questions': [public_question(row) | {'family': row['family']}
                                       for row in state['import_accepted']]}, 'import')
        elif stage == 'publish_imports':
            self._publish_imports(state)
        elif stage == 'build':
            total = state.get('requested_count', config['data']['questions'])
            collected = state.get('data_batches', [])
            count = min(config['data'].get('batch_size', total), total - state.get('data_attempted', 0))
            self._agent(state, 'build', {**self._context(state), 'sources': state['sources'],
                'repair': state.get('data_repair'),
                'count': count,
                'batch': {'accepted': len(collected), 'attempted': state.get('data_attempted', 0), 'target': total},
                'objective': state.get('objective', config['goal']),
                'existing_questions': [public_question(row) | {'family': row['family']}
                    for row in [*state['dataset']['train'], *state['dataset']['validation'],
                                *state.get('data_seen', [])]]}, 'build')
        elif stage == 'solve':
            self._agent(state, 'solve', {**self._context(state), 'sources': self._draft_sources(state),
                'questions': [public_question(row) for row in state['draft']]}, 'solve')
        elif stage == 'verify':
            self._agent(state, 'verify', {**self._context(state), 'sources': self._draft_sources(state),
                'questions': state['draft'], 'independent_solutions': state['solutions'],
                'original_imports': state.get('import_batch', []) if state.get('draft_origin') == 'import' else [],
                'conversion_mappings': state.get('import_mapping', []) if state.get('draft_origin') == 'import' else [],
                'existing_questions': [public_question(row) | {'family': row['family']}
                    for row in [*state['dataset']['train'], *state['dataset']['validation'],
                                *(state.get('import_accepted', []) if state.get('draft_origin') == 'import' else []),
                                *state.get('data_batches', [])]]}, 'verify')
        elif stage == 'check_scorers':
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
                'validation': self._validation_summary(state), 'history': state['history']}, 'analyze')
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
        elif awaiting == 'import':
            allowed_sources = {source['id'] for source in state['sources']} | {source['id'] for source in state['import_receipts']}
            state['draft'] = questions(output['reply'].get('questions'), sources=allowed_sources)
            state['import_mapping'] = user_data.mapping(state['import_batch'], state['draft'], output['reply'])
            previous = {row['id'] for row in state['import_accepted']}
            if any(row['id'] in previous for row in state['draft']):
                raise ValueError('import conversion reused a question id from an earlier batch')
            state['draft_origin'] = 'import'
            state['stage'] = 'solve'
        elif awaiting == 'build':
            state['draft_origin'] = 'generated'
            state['draft'] = questions(output['reply'].get('questions'),
                                       sources={source['id'] for source in state['sources']})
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
            if (not isinstance(solutions, list) or len(solutions) != len(state['draft'])
                    or {item.get('id') for item in solutions} != {row['id'] for row in state['draft']}):
                raise ValueError('independent verifier did not solve every question')
            state['solutions'] = solutions
            state['stage'] = 'verify'
        elif awaiting == 'verify':
            state['verified'] = review_result(state['draft'], output['reply'])
            if state.get('draft_origin') == 'import':
                state['import_review_job'] = jid
            state['history'].append({'kind': 'data_review', 'accepted': len(state['verified']),
                                     'total': len(state['draft']), 'report_job': jid})
            if (not state['verified'] and state.get('draft_origin') != 'import'
                    and 'batch_size' not in state['config']['data']):
                raise ValueError('independent review accepted no questions')
            state['stage'] = 'check_scorers'
        elif awaiting == 'check_scorers':
            if state.get('draft_origin') == 'import':
                accepted = {row['id'] for row in state['verified']}
                atomic(self.store.root / 'imports' / 'versions' / (jid + '.json'), {
                    'questions': state['draft'], 'accepted_ids': sorted(accepted),
                    'mappings': state['import_mapping'], 'review_job': state['import_review_job']})
                state['import_accepted'].extend(state['verified'])
                for item in state['import_mapping']:
                    if item['question_id'] in accepted:
                        state['import_purposes'][item['question_id']] = item['purpose']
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
        dataset, excluded = user_data.assign(state['import_accepted'], dict(state['import_purposes']),
            fraction=state['config']['data']['validation_fraction'], seed=state['config']['seed'])
        missing = [side for side in ('train', 'validation') if not dataset[side]]
        count = state['config']['data']['questions']
        if missing and not count:
            raise ValueError('reviewed imports leave a missing development partition; generation was not requested')
        state['dataset'] = dataset
        state['data_issues'].extend(excluded)
        self.store.event(state, 'imports_published', counts={side: len(rows) for side, rows in dataset.items()},
                         sha256=digest(dataset), excluded=excluded)
        if missing or count:
            state['data_purpose'] = missing[0] if missing else 'train'
            state['requested_count'] = count
            state['stage'] = 'build'
        else:
            state['stage'] = 'train'

    def _publish_data(self, state):
        rows = state['verified']
        purpose = state['data_purpose']
        if purpose == 'initial':
            state['dataset'] = partition(rows, fraction=state['config']['data']['validation_fraction'],
                                         seed=state['config']['seed'])
        else:
            state['dataset'] = append_questions(state['dataset'], rows, side=purpose)
        self.store.event(state, 'data_published', purpose=purpose,
                         sha256=digest(state['dataset']), counts={side: len(items)
                         for side, items in state['dataset'].items()})
        if purpose == 'validation' and state['train_measurements']:
            if state['candidate']:
                raise ValueError('cannot change validation during candidate processing')
            state['phase'] += 1
            state['phase_reference'] = state['current']
            state['validation_measurements'] = {}
            state['stage'] = 'validate_current'
        else:
            state['stage'] = 'train'

    def _accept(self, state):
        decision = compare(state['dataset']['validation'], state['validation_measurements'],
                           state['candidate_measurements'], trials=state['config']['execution']['trials'],
                           policy=state['config']['acceptance'])
        self.store.event(state, 'acceptance', attempt=state['attempt'], decision=decision,
                         parent=state['current']['sha256'], candidate=state['candidate']['sha256'])
        # Main/Improve receive aggregate/category feedback, never validation gold.
        report = {key: value for key, value in decision.items() if key not in ('baseline', 'candidate')}
        for key in ('baseline', 'candidate'):
            report[key] = {name: value for name, value in decision[key].items() if name != 'per_task'}
        state['history'].append({'kind': 'acceptance', 'attempt': state['attempt'], **report})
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
        state['objective'] = text(decision.get('objective'), 'task objective')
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
                    request['payload']['context']['repair'] = {
                        'error': state['error'], 'objective': state['objective']}
                if request['kind'] == 'measure':
                    request['payload']['models'] = state['models']
                state['error'] = state['failed_operation'] = None
                self.store.submit(state, request['kind'], request['payload'], env=self.env)
            else:
                state['stage'] = failed['stage']
                state['error'] = state['failed_operation'] = None
            return
        if action == 'improve':
            if state['candidate']:
                raise ValueError('only one candidate may be active')
            state['stage'] = 'edit'
        elif action == 'rebuild_data':
            state['data_repair'] = {'error': state['error'], 'objective': state['objective']}
            state['error'] = state['failed_operation'] = None
            state['stage'] = 'build'
        elif action == 'review_imports':
            if state['train_measurements'] or state['validation_measurements']:
                raise ValueError('published measured imports cannot be rewritten')
            state['data_repair'] = {'error': state['error'], 'objective': state['objective']}
            state['error'] = state['failed_operation'] = None
            state['import_index'] = 0
            state['import_accepted'] = []
            state['import_purposes'] = {}
            state['data_issues'] = []
            state['stage'] = 'import'
        elif action in ('build_train', 'extend_validation'):
            state.pop('data_batches', None)
            state.pop('data_seen', None)
            state.pop('data_attempted', None)
            state['requested_count'] = positive_int(decision.get('count'), 'question count')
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
