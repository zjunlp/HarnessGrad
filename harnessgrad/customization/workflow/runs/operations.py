"""Role tool permissions and dispatch to trusted workflow modules."""
from pathlib import PurePosixPath
import shutil

from .. import acceptance, candidates, cases, data, evaluation, research, source_evidence, timeline
from ..contracts import TASK_BRIEF_SOURCE, ToolError, digest, encode, identifier, number, text
from ..research.config import independent_search_capability
from ..store import atomic
from ..tools import Tool
from ..web_sources import configured_web_proxy
from .case_ops import CaseOperations, workspace_path
from .evaluation_ops import EvaluationOperations

_EVAL = {'train', 'validate', 'compare'}
_BUSY = {'queued', 'running', 'paused'}
_DEFAULT_RESEARCH_WAIT_S = 5
_STRING = {'type': 'string'}
_BOOLEAN = {'type': 'boolean'}
_STRINGS = {'type': 'array', 'items': _STRING}


def _tool(description, handler, required=None, optional=None):
    required = required or {}
    return Tool(description, {'type': 'object', 'properties': {**required, **(optional or {})},
                              'required': list(required), 'additionalProperties': False}, handler)


def _improvement_sources(state, job_id, *, pending_draft_sources=()):
    """Keep unpublished and validation provenance outside the improvement role."""
    records = {row['id']: row for row in state['sources']}
    train = state['dataset']['train']
    published = {row['id'] for row in train}
    restricted = [pending_draft_sources, *(row.get('sources', ()) for row in state['dataset']['validation'])]
    for case_id, draft in state['drafts'].items():
        if draft['purpose'] != 'train' or draft['state'] != 'published' or case_id not in published:
            restricted.append(draft['row'].get('sources', ()))
    for revisions in state.get('draft_history', {}).values():
        restricted.extend(item.get('sources', ()) for item in revisions)

    def lineage(ids):
        return set(source_evidence.related_sources(ids, records))

    excluded = lineage(source_id for ids in restricted for source_id in ids)
    eligible = lineage(source_id for row in train for source_id in row.get('sources', ()))
    eligible.update(row['id'] for row in (*state['config'].get('sources', ()),
                                         *state.get('added_references', ())))
    if state['config'].get('task_brief_source'):
        eligible.add(TASK_BRIEF_SOURCE)
    eligible.update(source_id for source_id, row in records.items() if row.get('improvement_job') == job_id)
    # A derived record can itself be training material while still incorporating
    # an ancestor that belongs to validation or an unpublished question.
    descendants = {}
    for source_id, record in records.items():
        for parent in record.get('provenance', {}).get('source_ids', ()):
            descendants.setdefault(parent, set()).add(source_id)
    pending = list(excluded)
    while pending:
        source_id = pending.pop()
        newly_excluded = descendants.get(source_id, set()) - excluded
        excluded.update(newly_excluded)
        pending.extend(newly_excluded)
    return (eligible & records.keys()) - excluded


def _improvement_training(feedback, visible):
    """Remove source references after the evaluator binds facts to the full case."""
    projected = []
    for item in feedback:
        question = dict(item['question'])
        cited = question.get('sources')
        if cited is not None and any(source not in visible for source in cited):
            question['sources'] = [source for source in cited if source in visible]
            question.pop('evidence', None)
        if 'source_locations' in question:
            question['source_locations'] = {source: locations for source, locations in
                                            question['source_locations'].items() if source in visible}
        if 'case' in question:
            case = question['case']
            question['case'] = {**case, 'inputs': [entry if entry['source'] in visible else {'path': entry['path']}
                                                   for entry in case['inputs']]}
        projected.append({**item, 'question': question})
    return projected


class Operations:
    def __init__(self, flow, jobs):
        self.flow = flow
        self.jobs = jobs
        self.cases = CaseOperations(flow)
        self.evaluation = EvaluationOperations(flow)

    def _change(self, method, *args):
        with self.flow.change() as state:
            self.jobs.require_active(state)
            return method(state, *args)

    def _busy(self, state, kinds):
        return any(row['kind'] in kinds and row['status'] in _BUSY for row in state['work'].values())

    def check_job(self, state, kind, inputs):
        if kind in _EVAL | {'assemble'}:
            if inputs['current'] != state['current']:
                raise ToolError('the adopted Harness changed; inspect status before submitting again')
            if kind in _EVAL:
                side = 'train' if kind == 'train' else 'validation'
                if not state['dataset'][side] or inputs['dataset'] != digest(state['dataset'][side]):
                    raise ToolError('publish the requested cases before evaluation')
        if kind == 'assemble' and (state['candidate'] or self._busy(state, {'assemble', 'compare'})):
            raise ToolError('settle the existing candidate before submitting another')
        if kind == 'compare' and (not state['candidate'] or
                                  inputs['candidate']['sha256'] != state['candidate']['sha256']):
            raise ToolError('select the currently assembled candidate')
        if kind == 'verify':
            for case_id, version in inputs['cases'].items():
                if state['drafts'].get(case_id, {}).get('version') != version:
                    raise ToolError(f'draft {case_id} changed; inspect the latest version')
        if kind == 'improve':
            expected = evaluation.measure_spec(self.flow.root, state, 'train', state['current'], env=self.flow.env)
            if state.get('train_binding') != expected or inputs['training'] != expected:
                raise ToolError('run training on the adopted Harness with the current training cases first')

    def run(self, state, entry):
        kind, inputs = entry['kind'], entry['inputs']
        if kind in _EVAL:
            return self.evaluation.run(state, entry)
        if kind == 'review':
            return self.cases.check_review(state, inputs, entry['id'])
        if kind == 'assemble':
            return candidates.assemble_candidate(self.flow.root, state, entry['id'], inputs['changes'],
                                                 env=self.flow.env, hypothesis=inputs['hypothesis'])
        raise ToolError('unknown job type')

    def commit(self, state, entry, result):
        kind, args = entry['kind'], entry['inputs']
        if kind in _EVAL:
            if kind == 'compare':
                state['last_candidate_decision'] = entry['id']
            return self.evaluation.commit(state, entry, result)
        if kind == 'review':
            return self.cases.commit_review(state, args, result, job_id=entry['id'])
        if kind == 'assemble':
            if state['candidate'] or state['current'] != args['current']:
                raise ToolError('the adopted version changed during assembly')
            state['candidate'] = {**result, 'job': entry['id']}
            return {'candidate_id': entry['id'], 'sha256': result['sha256'],
                    'changes': result['plugin_changes']}
        if kind in ('fetch', 'reference'):
            source = result.get('source')
            if source is not None:
                parent = entry.get('parent')
                if kind == 'fetch' and state['work'].get(parent, {}).get('kind') == 'improve':
                    # The archive can reuse immutable bytes for the same URL. A
                    # new acquisition must not publish another role's logical ID.
                    sid = identifier('research-' + entry['id'])
                    if any(row['id'] == sid for row in (*state['sources'], *state['config'].get('sources', ()),
                                                       *state.get('added_references', ()))):
                        raise ToolError('this improvement acquisition source ID is already registered')
                    source = {**source, 'id': sid, 'improvement_job': parent}
                    result = {**result, 'result': {**result['result'], 'source_id': sid}}
                sid = source['id']
                previous = next((row for row in state['sources'] if row['id'] == sid), None)
                if previous and previous.get('improvement_job') and previous != source:
                    raise ToolError('this source ID is reserved for a different acquisition')
                if previous and previous != source and any(
                    sid in source_evidence.related_sources(
                        row['sources'], {item['id']: item for item in state['sources']})
                    for rows in state['dataset'].values() for row in rows
                ):
                    raise ToolError('this source is used by published cases; add the replacement as a new source')
                state['sources'] = [row for row in state['sources'] if row['id'] != sid] + [source]
                state['source_failures'] = [row for row in state['source_failures'] if row['id'] != sid]
            return result.get('result', result)
        return result

    def expose(self, public, entry, parent):
        if entry['kind'] == 'review' and entry['parent'] == parent and public.get('result'):
            details = self.cases.review_feedback(self.flow.store.read(), entry['inputs'])
            return {**public, 'result': {**public['result'], **details}}
        if entry['kind'] == 'solve' and parent == 'main':
            return {key: value for key, value in public.items() if key != 'result'}
        if entry['kind'] in ('fetch', 'reference') and parent != 'main' and public.get('result'):
            result = public['result']
            if source_id := result.get('source_id'):
                state = self.flow.store.read()
                improve = state['work'].get(parent, {}).get('kind') == 'improve'
                if improve and source_id not in _improvement_sources(state, parent):
                    return {key: value for key, value in public.items() if key != 'result'}
                directory = self.flow.root / 'jobs' / parent / ('improvement-sources' if improve else 'sources')
                return {**public, 'result': {**result, 'path': self._project(source_id, directory, state=state)}}
        return public

    def _research(self, state):
        policy = dict(state['config']['web_research'])
        if proxy := configured_web_proxy(self.flow.env):
            policy['proxy'] = proxy
        return research.Research(self.flow.root, env=self.flow.env,
                                 timeout=state['config']['execution']['request_timeout_s'], policy=policy)

    def _project(self, source_id, directory, *, state=None):
        if state is None:
            state = self.flow.store.read()
        source = next((row for row in state['sources'] if row['id'] == source_id), None)
        if source is None:
            raise ToolError('source is unavailable')
        if source.get('text_from') == 'goal':
            source = {**source, 'text': state['config']['goal']}
        return self._research(state).project(source, directory)

    def _status(self, state):
        from .case_ops import case_index

        return {'goal': state['config']['goal'], 'target': state['config'].get('target'),
                'protocol': state['config']['protocol'], 'data_request': state['config']['data'],
                'acceptance': state['config']['acceptance'],
                'coverage': {part: len(rows) for part, rows in state['dataset'].items()},
                'validation': state.get('validation_summary'),
                'minimum_validation_families': acceptance.minimum_validation_families(
                    state['config']['acceptance']['alpha']),
                'cases': case_index(state), 'source_failures': state['source_failures'],
                'current': state['current']['sha256'],
                'candidate_id': (state.get('candidate') or {}).get('job'),
                'comparison': state['history'][-1] if state['history'] else None,
                'jobs': [self.expose(self.jobs.public(row), row, 'main') for row in state['work'].values()
                         if row['parent'] in (None, 'main')],
                'recovery_note': state.get('recovery_note')}

    def inputs(self, entry, role, workspace, state):
        root = workspace.parent
        inputs = root / 'inputs'
        sources = root / ('improvement-sources' if role == 'improve' else 'sources')
        if role == 'improve' and sources.exists():
            # An interrupted session may have projected a source that is no
            # longer in scope. The directory contains host-owned copies only.
            shutil.rmtree(sources)
        inputs.mkdir(exist_ok=True)
        sources.mkdir(exist_ok=True)
        mounts = {'/inputs': inputs, '/sources': sources}
        args = entry['inputs']
        visible = set()
        assignment = {'task': args.get('task'), 'user_goal': state['config']['goal']}
        if role == 'main':
            assignment = self._status(state)
        elif role in ('build', 'improve'):
            if role == 'build':
                from .case_ops import case_index, case_format

                assignment.update(protocol=state['config']['protocol'], data=state['config']['data'],
                                  cases=case_index(state), source_failures=state['source_failures'],
                                  format=case_format(),
                                  shared_scorers=state.get('scorer_versions', {}),
                                  minimum_validation_families=acceptance.minimum_validation_families(
                                      state['config']['acceptance']['alpha']))
                pending = [self.cases.read_draft(state, case_id)
                           for case_id, draft in state['drafts'].items()
                           if draft['state'] in ('rejected', 'needs_revision', 'uncertain')]
                atomic(inputs / 'revisions.json', pending)
                assignment['revisions'] = '/inputs/revisions.json'
            else:
                visible = _improvement_sources(state, entry['id'])
                feedback = evaluation.training_feedback(
                    state, {'binding': state['train_binding'], 'measurements': state['train_measurements']})
                atomic(inputs / 'training.json', _improvement_training(feedback, visible))
                assignment['training'] = '/inputs/training.json'
                mounts['/candidate'] = state['current']['path']
                assignment['adopted_harness'] = '/candidate'
                assignment['last_candidate_feedback'] = state.get('last_candidate_feedback')
            if role == 'build':
                visible = {source['id'] for source in state['sources']}
        elif role == 'verify':
            binding = self.cases.prepare_review(state, list(args['cases']), inputs)
            if binding['cases'] != args['cases']:
                raise ToolError('a draft changed before independent review')
            visible = set(binding['source_ids'])
            assignment['drafts'] = '/inputs/' + binding['file']
        elif role == 'solve':
            draft = state['drafts'][args['case_id']]
            if draft['version'] != args['version']:
                raise ToolError('the assigned draft changed')
            row = draft['row']
            atomic(inputs / 'case.json', data.public_question(row))
            assignment = {'question': '/inputs/case.json'}
            visible = {item['source'] for item in row.get('case', {}).get('inputs', ())}
        elif role == 'finish':
            request = args['request']
            current = request['current']
            mounts['/candidate'] = current['path']
            assignment.update(request, current={'sha256': current['sha256'], 'path': '/candidate'},
                              protocol=state['config']['protocol'], data_request=state['config']['data'],
                              acceptance=state['config']['acceptance'],
                              history=[item for item in state['history'] if item['kind'] == 'acceptance'],
                              last_candidate_feedback=state.get('last_candidate_feedback'),
                              data_counts={split: len(rows) for split, rows in state['dataset'].items()},
                              source_summary=[{'id': item['id'], 'title': item.get('title', item['id'])}
                                              for item in state['sources']],
                              source_failures=[item['id'] for item in state['source_failures']])
        for source_id in sorted(visible):
            self._project(source_id, sources, state=state)
        assignment['sources'] = sorted(visible)
        return mounts, 'Use the current assignment and available tools.\n' + encode(assignment), visible

    def agent_result(self, entry, role):
        if role == 'main':
            return {}
        state = self.flow.store.read()
        output = state['work'][entry['id']].get('output')
        if role in ('finish', 'solve'):
            if output is None:
                raise ToolError(f'{role} Agent ended without submitting its result')
            return output
        children = self.jobs.children(entry['id'])
        result = {'jobs': [self.jobs.public(row) for row in children
                           if row['kind'] in ('review', 'assemble')]}
        if role == 'build':
            from .case_ops import case_index

            result['cases'] = case_index(state)
        if output is not None:
            result['note'] = output
        if role == 'verify':
            expected = entry['inputs']['cases']
            covered = {row['inputs']['case_id'] for row in children
                       if row['kind'] == 'review' and row['status'] == 'completed'}
            result['unreviewed'] = [case_id for case_id in expected if case_id not in covered]
        return result

    def _set_output(self, state, job, output):
        record = state['work'][job]
        if 'output' in record and record['output'] != output:
            raise ToolError('a different result has already been submitted for this job')
        record['output'] = output
        return {'submitted': True}

    def _publish(self, state, ids):
        if self._busy(state, _EVAL | {'improve'}) or state['candidate']:
            raise ToolError('settle active evaluation and candidate work before changing the published dataset')
        return self.cases.publish(state, ids)

    def _evaluation_job(self, kind, args, parent):
        state = self.flow.store.read()
        inputs = {'current': state['current']}
        if kind == 'compare':
            candidate = state.get('candidate')
            if not candidate or candidate['job'] != args['candidate_id']:
                return self._comparison_receipt(state, args['candidate_id'])
            inputs['candidate'] = candidate
        side = 'train' if kind == 'train' else 'validation'
        inputs['dataset'] = digest(state['dataset'][side])
        return self.jobs.submit(kind, inputs, parent=parent, retry=args.get('retry', False))

    def _comparison_receipt(self, state, candidate_id):
        matches = {job_id: row for job_id, row in state['work'].items()
                   if row['kind'] == 'compare' and row['inputs']['candidate']['job'] == candidate_id}
        # Acceptance and the completed job receipt are saved in one transaction.
        for decision in reversed(state['history']):
            if decision['kind'] == 'acceptance':
                row = matches.get(decision.get('job'))
                if row and row['status'] == 'completed' and row.get('result') == decision:
                    return self.jobs.public(row)
        # A withdrawn candidate may have only failed attempts. Retries supersede
        # their predecessors even when the clock is unchanged or moves backwards.
        retried = {row.get('retry_of') for row in matches.values()}
        latest = max((row for job_id, row in matches.items() if job_id not in retried),
                     key=lambda row: row['created_at'], default=None)
        if latest:
            return self.jobs.public(latest)
        raise ToolError('select the currently assembled candidate')

    def _verify_job(self, args, parent):
        if not isinstance(args['ids'], list) or not args['ids']:
            raise ToolError('select one or more draft IDs')
        state = self.flow.store.read()
        versions = {}
        for case_id in args['ids']:
            if identifier(case_id) not in state['drafts']:
                raise ToolError(f'unknown draft {case_id}')
            draft = state['drafts'][case_id]
            versions[case_id] = draft['version']
        return self.jobs.submit('verify', {'cases': versions}, parent=parent, retry=args.get('retry', False))

    def _request_finish(self, args):
        with self.flow.change() as state:
            self.jobs.require_active(state)
            request = self.evaluation.finish_request(state, args['reason'], args.get('unresolved', []))
            review_job = max((row for row in state['work'].values()
                              if row['kind'] == 'finish'
                              and row['inputs']['request']['binding'] == request['binding']),
                             key=lambda row: row['created_at'], default=None)
            if not request['needs_review'] or (review_job and review_job.get('result', {}).get('verdict') == 'approve'):
                review = review_job.get('result') if review_job else None
                reviewed = review_job['inputs']['request'] if review_job else request
                report = self.evaluation.deliver(state, reviewed, review)
                state['pending'] = None
                return {'frozen': True, 'validation': report['validation'], 'delivery': report['plugin_bundle']}
            if review_job and review_job['status'] != 'failed':
                return {'review': self.jobs.public(review_job)}
            row = self.jobs.queue(state, 'finish', {'request': request}, parent='main',
                                  retry=args.get('retry_review', False))
        self.jobs.launch(row['id'])
        return {'review': self.jobs.public(row)}

    def _discard(self, state, candidate_id):
        if self._busy(state, {'compare', 'assemble'}):
            raise ToolError('the candidate is still being assembled or evaluated')
        selected = state.get('candidate')
        if not selected or selected['job'] != candidate_id:
            raise ToolError('unknown active candidate')
        self.flow.store.event(state, 'candidate_withdrawn', job=candidate_id)
        state['last_candidate_decision'] = candidate_id
        state['candidate'] = None
        return {'withdrawn': True}

    def _record_blocker(self, state, reason):
        state.update(stage='incomplete', pending=None, error=text(reason, 'blocker reason'))
        self.flow.shutdown.set()
        return {'stopped': True}

    def _record_decision(self, state, args):
        fields = {'decision': text(args['decision'], 'decision')}
        for key in ('basis', 'next_step'):
            if key in args:
                fields[key] = text(args[key], key)
        for field, key in (('case_ids', 'drafts'), ('job_ids', 'work')):
            if field in args:
                ids = args[field]
                if not isinstance(ids, list) or not all(isinstance(item, str) and item in state[key] for item in ids):
                    raise ToolError(f'select known {field}')
                fields[field] = list(dict.fromkeys(ids))
        sequence = len(state['events'])
        self.flow.store.event(state, 'decision_recorded', **fields)
        timeline.record('decision_recorded', 'completed', directory=self.flow.root, job='main',
                        role='main', artifact_id=f'decision-{sequence}')
        return {'recorded': True}

    def _submit_case(self, state, workspace, parent, args):
        def protect_active_improvements(row):
            for job in state['work'].values():
                # A paused session may already have mounted or opened evidence.
                # Keep the same isolation when its saved conversation resumes.
                if job['kind'] != 'improve' or job['status'] not in _BUSY:
                    continue
                before = _improvement_sources(state, job['id'])
                after = _improvement_sources(state, job['id'], pending_draft_sources=row['sources'])
                if before - after:
                    raise ToolError('this draft would restrict sources in an active improvement session; '
                                    'wait for the session to end or cite other sources')

        return self.cases.submit_case(state, workspace, args['path'], args['purpose'], job_id=parent,
                                      difficulty=args.get('difficulty'), reason=args.get('reason'),
                                      before_store=protect_active_improvements)

    def _main_tools(self, parent):
        def task(kind, args):
            inputs = {'task': text(args['task'], 'task')}
            if kind == 'improve':
                inputs['training'] = self.flow.store.read().get('train_binding')
            return self.jobs.submit(kind, inputs, parent=parent, retry=args.get('retry', False),
                                    request_key=args.get('idempotency_key'))

        dispatch_options = {'retry': _BOOLEAN, 'idempotency_key': {
            'type': 'string', 'description': 'Reuse this key to retrieve a previous dispatch after interruption. '
                                             'Use a new key for a new assignment.'}}
        return {
            'record_decision': _tool('Optionally record a public decision, its evidence and the next step.',
                                     lambda a: self._change(self._record_decision, a),
                                     {'decision': _STRING},
                                     {'basis': _STRING, 'next_step': _STRING,
                                      'case_ids': _STRINGS, 'job_ids': _STRINGS}),
            'status': _tool('Read current coverage, comparison and job receipts.',
                            lambda _: self._status(self.flow.store.read())),
            'run_build': _tool('Assign construction or revisions with access to existing drafts and feedback.',
                               lambda a: task('build', a), {'task': _STRING}, dispatch_options),
            'run_verify': _tool('Assign drafts to an independent verifier.',
                                lambda a: self._verify_job(a, parent), {'ids': _STRINGS}, {'retry': _BOOLEAN}),
            'publish_cases': _tool('Publish selected, independently approved cases.',
                                   lambda a: self._change(self._publish, a['ids']), {'ids': _STRINGS}),
            'run_training': _tool('Measure the adopted Harness on published training cases.',
                                  lambda a: self._evaluation_job('train', a, parent),
                                  optional={'retry': _BOOLEAN}),
            'run_validation': _tool('Measure the adopted Harness on published validation cases.',
                                    lambda a: self._evaluation_job('validate', a, parent),
                                    optional={'retry': _BOOLEAN}),
            'run_improve': _tool('Assign a plugin improvement task using training evidence.',
                                 lambda a: task('improve', a), {'task': _STRING}, dispatch_options),
            'compare_candidate': _tool('Compare an assembled candidate with the adopted Harness.',
                                       lambda a: self._evaluation_job('compare', a, parent),
                                       {'candidate_id': _STRING}, {'retry': _BOOLEAN}),
            'withdraw_candidate': _tool('Settle a candidate without adopting it.',
                                         lambda a: self._change(self._discard, a['candidate_id']),
                                         {'candidate_id': _STRING}),
            'request_finish': _tool('Request delivery. This may start independent review.',
                                     self._request_finish, {'reason': _STRING},
                                     {'unresolved': _STRINGS, 'retry_review': _BOOLEAN}),
            'record_blocker': _tool('Stop with a concrete blocker and retain all work.',
                                    lambda a: self._change(self._record_blocker, a['reason']),
                                    {'reason': _STRING}),
        }

    def _available_sources(self, state, visible, parent, role):
        if role == 'improve':
            return _improvement_sources(state, parent)
        fetched = {row['result'].get('source_id') for row in self.jobs.children(parent, state)
                   if row['kind'] == 'fetch' and row['status'] == 'completed'}
        return visible | fetched

    def _read_source(self, args, visible, parent, role):
        state = self.flow.store.read()
        wanted = args['source_id']
        if wanted not in self._available_sources(state, visible, parent, role):
            raise ToolError('source is outside this session')
        source = next(row for row in state['sources'] if row['id'] == wanted)
        if source.get('text_from') == 'goal':
            source = {**source, 'text': state['config']['goal']}
        return self._research(state).read(source, args.get('locator'),
                                          offset=args.get('offset', 0), length=args.get('length'))

    def _register_evidence(self, args, parent, workspace, visible, role):
        ids = list(dict.fromkeys(args['source_ids']))
        state = self.flow.store.read()
        if not ids or not set(ids) <= self._available_sources(state, visible, parent, role):
            raise ToolError('select source IDs available to this session')
        records = {row['id']: row for row in state['sources']}
        provenance = list(source_evidence.related_sources(ids, records))
        artifacts = [records[source]['artifact']['id'] for source in provenance
                     if records[source].get('artifact')]
        path = args['path']
        with cases.open_workspace_file(workspace, workspace_path(path)) as stream:
            source = self._research(state).archive.derived(
                stream, PurePosixPath(path).name, source_ids=ids, artifact_ids=artifacts,
                method=text(args['method'], 'evidence method'), deadline=None)
        if role == 'improve':
            source['improvement_job'] = parent
        with self.flow.change() as state:
            self.jobs.require_active(state)
            if not set(ids) <= self._available_sources(state, visible, parent, role):
                raise ToolError('source is no longer available to this session')
            current = {row['id']: row for row in state['sources']}
            if any(current.get(item) != records[item] for item in provenance):
                raise ToolError('source changed during archival; reopen the source before submitting evidence')
            state['sources'].append(source)
        visible.add(source['id'])
        return {'source_id': source['id'], 'path': self._project(
            source['id'], self.flow.root / 'jobs' / parent /
            ('improvement-sources' if role == 'improve' else 'sources'))}

    def _submit_review(self, entry, workspace, args):
        case_id = args['case_id']
        version = entry['inputs']['cases'].get(case_id)
        if version is None:
            raise ToolError('the draft is not assigned to this verifier')
        state = self.flow.store.read()
        payload = self.cases.review(state, workspace, case_id, version, args['path'])
        return self.jobs.submit('review', payload, parent=entry['id'], retry=True)

    def _request_source(self, kind, args, parent):
        wait = number(args.get('wait_s', _DEFAULT_RESEARCH_WAIT_S), 'wait_s')
        inputs = ({'url': args['url'], 'use_proxy': args.get('use_proxy', False)} if kind == 'fetch' else
                  {'query': text(args['query'], 'search query').strip(),
                   'search_service': research.search_binding(self.flow.env)})
        receipt = self.jobs.submit(kind, inputs, parent=parent, retry=args.get('retry', False))
        return self.jobs.wait_jobs([receipt['id']], parent=parent, wait_s=wait)['jobs'][0]

    def _save_plugin(self, state, workspace, entry, args):
        record = candidates.author(self.flow.root, state, workspace, workspace_path(args['directory']),
                                   entry['id'], name=args['name'], base=args.get('base'), env=self.flow.env)
        state['authored_drafts'][record['ref']] = record
        return {key: record[key] for key in ('ref', 'id', 'version', 'description') if key in record}

    def _submit_candidate(self, entry, args):
        state = self.flow.store.read()
        if state['current']['sha256'] != entry['inputs']['training']['candidate_sha256']:
            raise ToolError('the adopted Harness changed; request a fresh improvement job')
        changes = {key: args.get(key, []) for key in ('install', 'remove')}
        if not any(changes.values()) or any(not isinstance(value, list) for value in changes.values()):
            raise ToolError('provide at least one plugin installation or removal')
        return self.jobs.submit('assemble', {'current': state['current'], 'changes': changes,
                                             'hypothesis': text(args['hypothesis'], 'hypothesis')},
                                parent=entry['id'], retry=args.get('retry', False))

    @staticmethod
    def _finish_review(args):
        verdict = args['verdict']
        basis = args['basis']
        if verdict not in ('approve', 'reject', 'uncertain') or basis not in ('scope_complete', 'no_supported_plan'):
            raise ToolError('provide a recognized review verdict and basis')
        return {'verdict': verdict, 'basis': basis, 'reason': text(args['reason'], 'review reason')}

    def tools(self, entry, role, workspace, visible):
        from .case_ops import case_format

        parent = entry['id']
        jobs_schema = {'ids': _STRINGS}
        tools = {
            'get_jobs': _tool('Read accessible job receipts.', lambda a: {'jobs': self.jobs.results(
                a['ids'], parent=parent)}, jobs_schema),
            'wait_jobs': _tool('Wait for a requested job when its result is needed.',
                               lambda a: self.jobs.wait_jobs(a['ids'], parent=parent), jobs_schema),
        }
        if role == 'main':
            return {**tools, **self._main_tools(parent)}
        if role in ('build', 'verify', 'improve'):
            tools['read_source'] = _tool('Read the outline, text or data citation for a visible source.',
                                         lambda a: self._read_source(a, visible, parent, role),
                                         {'source_id': _STRING}, {'locator': _STRING,
                                          'offset': {'type': 'integer'}, 'length': {'type': 'integer'}})
        if role in ('build', 'improve'):
            wait = {
                'type': 'number', 'minimum': 0, 'default': _DEFAULT_RESEARCH_WAIT_S,
                'description': f'Wait up to {_DEFAULT_RESEARCH_WAIT_S} seconds by default. '
                               'Set 0 to return immediately. Unfinished work continues in the background.',
            }
            tools.update(fetch_source=_tool(
                'Open and archive a URL or download its original file as a cancellable job.',
                lambda a: self._request_source('fetch', a, parent),
                {'url': _STRING}, {'use_proxy': _BOOLEAN, 'retry': _BOOLEAN, 'wait_s': wait}))
            tools['register_evidence'] = _tool(
                'Archive a workspace excerpt or analysis file with links to the original sources.',
                lambda a: self._register_evidence(a, parent, workspace, visible, role),
                {'path': _STRING, 'source_ids': _STRINGS, 'method': _STRING})
            if independent_search_capability(self.flow.env):
                tools['search_web'] = _tool('Search the public web and return ranked results.',
                                            lambda a: self._request_source('search', a, parent),
                                            {'query': _STRING}, {'retry': _BOOLEAN, 'wait_s': wait})
        if role in ('build', 'verify'):
            tools['case_format'] = _tool('Read supported file, answer and scorer formats.', lambda _: case_format())
        if role == 'build':
            tools['record_plan'] = _tool(
                'Optionally record or revise the public plan. Use the same coverage category names in the cases, '
                'and describe the judgments, reasoning or work that make them difficult.',
                lambda a: self._change(self.cases.record_plan, parent, a['coverage'],
                                       a['difficulty'], a.get('reason')),
                {'coverage': _STRINGS, 'difficulty': _STRING}, {'reason': _STRING})
            tools['read_draft'] = _tool(
                'Read an existing draft, its complete review and failed scoring checks before revising it.',
                lambda a: self.cases.read_draft(self.flow.store.read(), a['case_id']),
                {'case_id': _STRING})
            tools['register_scorer'] = _tool(
                'Register a named scoring script from a workspace file. Use a new name for changed code.',
                lambda a: self._change(self.cases.register_scorer, workspace, a['name'],
                                       a['path'], a.get('kind')),
                {'name': _STRING, 'path': _STRING}, {'kind': {'enum': ['text', 'files']}})
            tools['submit_case'] = _tool('Submit a draft file and optionally explain its difficulty and revision.',
                                         lambda a: self._change(self._submit_case, workspace, parent, a),
                                         {'path': _STRING, 'purpose': {'enum': ['train', 'validation']}},
                                         {'difficulty': _STRING, 'reason': _STRING})
        if role == 'verify':
            def solve(args):
                case_id = args['case_id']
                version = entry['inputs']['cases'].get(case_id)
                if version is None:
                    raise ToolError('the draft is not assigned to this verifier')
                return self.jobs.submit('solve', {'case_id': case_id, 'version': version},
                                        parent=parent, retry=args.get('retry', False))

            tools['run_independent_trial'] = _tool('Run a fresh solve session with only public inputs.',
                                                   solve, {'case_id': _STRING}, {'retry': _BOOLEAN})
            tools['submit_review'] = _tool('Submit one case review and start its scorer checks.',
                                           lambda a: self._submit_review(entry, workspace, a),
                                           {'case_id': _STRING, 'path': _STRING})
        if role == 'solve':
            tools['submit_solution'] = _tool('Record your independent answer.',
                                             lambda a: self._change(self._set_output, parent, a['answer']),
                                             {'answer': _STRING})
        if role == 'finish':
            tools['submit_finish_review'] = _tool(
                'Record the independent finish judgment.',
                lambda a: self._change(self._set_output, parent, self._finish_review(a)),
                {'verdict': _STRING, 'basis': _STRING, 'reason': _STRING})
        if role == 'improve':
            tools.update(self._plugin_tools(entry, workspace))
        return tools

    def _plugin_tools(self, entry, workspace):
        def checkout(args):
            return candidates.checkout(self.flow.root, self.flow.store.read(), workspace, args['ref'],
                                       workspace_path(args.get('directory')), env=self.flow.env)

        return {
            'search_plugins': _tool('Find available and installed plugins, with compatibility information.',
                                    lambda a: candidates.search(self.flow.root, self.flow.store.read(),
                                                                a.get('query', ''), env=self.flow.env),
                                    optional={'query': _STRING}),
            'checkout_plugin': _tool('Copy a selected plugin into your workspace.',
                                     checkout, {'ref': _STRING}, {'directory': _STRING}),
            'save_plugin': _tool('Validate and register a version of a plugin draft from workspace files.',
                                 lambda a: self._change(self._save_plugin, workspace, entry, a),
                                 {'directory': _STRING, 'name': _STRING}, {'base': _STRING}),
            'submit_candidate': _tool('Assemble a candidate from selected plugin changes.',
                                      lambda a: self._submit_candidate(entry, a),
                                      {'hypothesis': _STRING},
                                      {'install': _STRINGS, 'remove': _STRINGS, 'retry': _BOOLEAN}),
            'report_no_change': _tool('Record why none of the available changes is justified.',
                                      lambda a: self._change(self._set_output, entry['id'],
                                                             text(a['reason'], 'reason')),
                                      {'reason': _STRING}),
        }
