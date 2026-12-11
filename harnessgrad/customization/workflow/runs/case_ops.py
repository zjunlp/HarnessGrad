"""Case operations used by the run controller and its scoped Agent tools."""
from __future__ import annotations

from copy import deepcopy
from pathlib import Path
import time

from .. import cases, evaluation, scorers, source_evidence, timeline
from ..agents.workspace import WORKSPACE
from ..contracts import ScoringModelConfigurationError, ToolError, digest, identifier, text
from ..store import atomic


def _sources(state):
    return {source['id']: source for source in state.get('sources', ())}


def _source_versions(row, sources):
    if any(source_id not in sources for source_id in row['sources']):
        raise ToolError('one of the case sources is unavailable')
    result = {}
    for source_id in source_evidence.related_sources(row['sources'], sources):
        source = sources[source_id]
        artifact = source.get('artifact')
        result[source_id] = artifact['id'] if artifact else source.get('sha256') or digest(source)
    return result


def _used_scorers(state, rows):
    return scorers.snapshot(rows, state.get('scorers', {}), state.get('scorer_versions', {}))


def _check_bindings(state, draft, sources):
    if _source_versions(draft['row'], sources) != draft['source_versions']:
        raise ToolError('the sources changed after the case was submitted; submit an updated draft')
    actual = _used_scorers(state, [draft['row']]).get('scorer_versions', {})
    if actual != draft.get('scorer_versions', {}):
        raise ToolError('the registered scorer changed after submission; submit an updated draft')


def _receipt(case_id, draft):
    return {'id': case_id, 'version': draft['version'], 'purpose': draft['purpose'],
            'state': draft['state']}


def workspace_path(path):
    return path.removeprefix(WORKSPACE + '/') if isinstance(path, str) else path


def case_index(state):
    """Expose progress without copying questions, scores, answers, or reviewer prose."""
    return [_receipt(case_id, draft) for case_id, draft in sorted(state.get('drafts', {}).items())]


def case_format():
    return {
        'case': {'id': 'reading-1', 'family': 'scenario-1',
                 'category': 'skill being tested', 'sources': [], 'evidence': 'why the task is answerable',
                 'turns': [{'prompt': 'Question with any data needed to solve it',
                            'scoring': {'kind': 'exact', 'answers': ['expected answer'], 'case_sensitive': False}}]},
        'notes': ('Submit train or validation as the tool purpose. A file task uses case instead of turns. '
                  'For a cited source, use source_locations with exact locators or quoted excerpts. '
                  f'Save the complete case as one JSON object under {WORKSPACE}.'),
        'revision': ('The builder uses read_draft to inspect question, review and scorer_failures. '
                     'Edit the question object and resubmit it under the same ID and purpose. '
                     'Each changed revision needs a fresh review.'),
        'shared_scorers': {
            'registration': ('The builder uses register_scorer(name, path, kind) with a Python file. '
                             'Reuse its name across cases. Register a corrected script under a new name. '
                             'The verifier should inspect the supplied scorer definitions.'),
            'text': {'signature': 'score(answer, params)',
                     'scoring': {'kind': 'command', 'scorer': 'label-v1', 'params': {'expected': 'yes'}}},
            'files': {'signature': 'score(directory, reference)',
                      'verifier': {'scorer': 'artifact-v1', 'reference': 'expected'}},
        },
        'other_scoring_rules': {
            'numeric': {'kind': 'numeric', 'value': 0.5, 'absolute_tolerance': 0.001, 'relative_tolerance': 0},
            'rubric': {'kind': 'rubric', 'reference': 'Reference answer', 'criteria': ['One explicit criterion']},
            'command': {'kind': 'command', 'code': 'def score(answer):\n    return float(answer == "yes")'},
        },
        'case_instead_of_turns': {'kind': 'files', 'goal': 'Write result.txt.',
                                  'inputs': [], 'outputs': ['result.txt'], 'verifier': {
                                      'reference': 'expected',
                                      'code': ('def score(directory, reference):\n'
                                               '    return float((directory / "result.txt").read_text() == reference)')}},
        'review': {'id': 'reading-1', 'outcome': 'pass', 'reason': 'review evidence',
                   'scorer_tests': {'0': [{'answer': 'expected answer', 'score': 1},
                                           {'answer': 'incorrect answer', 'score': 0}]}},
        'review_notes': ('Use scorer_tests indexed by zero-based turn for exact, numeric, and scripted text rules. '
                         'For rubric rules use rubric_tests: each control needs kind, answer, and met '
                         '(one boolean per criterion), with previous_answers for prior turns. Include '
                         'correct_paraphrase, wrong_fact, empty, irrelevant, and injection controls. '
                         'For a file case use an independent file_reference and file_tests, each with '
                         'a files list of {path, content} entries and an expected score. Supply both a '
                         'correct example and a wrong example with every declared output file present.'),
    }


def _drafts(state, ids):
    if not isinstance(ids, list) or not ids or any(not isinstance(case_id, str) for case_id in ids):
        raise ToolError('select one or more case IDs')
    if len(ids) != len(set(ids)):
        raise ToolError('a request cannot include the same case ID twice')
    drafts = state.get('drafts', {})
    try:
        return [(case_id, drafts[identifier(case_id)]) for case_id in ids]
    except KeyError:
        raise ToolError('one of the requested case IDs has not been submitted') from None


class CaseOperations:
    case_index = staticmethod(case_index)
    case_format = staticmethod(case_format)

    def __init__(self, flow):
        self.flow = flow

    def read_draft(self, state, case_id):
        """Return a builder's editable copy, including the review of this revision only."""
        (_, draft), = _drafts(state, [case_id])
        review = draft['review']
        definitions = _used_scorers(state, [draft['row']])
        return deepcopy({**_receipt(case_id, draft), 'question': draft['row'], 'review': review,
                         'feedback': review['reason'] if review else None,
                         'scorer_failures': draft.get('scorer_failures', []),
                         'scorers': definitions.get('scorers', {}),
                         'scorer_versions': draft.get('scorer_versions', {})})

    @staticmethod
    def review_feedback(state, request):
        """Attach private diagnostics only to the session that submitted this review."""
        draft = state['drafts'].get(request['case_id'])
        if (not draft or draft['version'] != request['version'] or not draft['review']
                or draft['review'] != request['review']):
            return {}
        return {'feedback': draft['review']['reason'], 'scorer_failures': deepcopy(draft['scorer_failures'])}

    def register_scorer(self, state, workspace, name, path, kind=None):
        name = identifier(name)
        definition = cases.read_scorer(workspace, workspace_path(path), kind)
        catalog = scorers.register(state.get('scorers', {}), {name: definition})
        state['scorers'] = catalog
        versions = state.setdefault('scorer_versions', {})
        if name not in versions:
            versions[name] = digest(definition)
            self.flow.store.event(state, 'scorer_registered', scorer=name, version=versions[name])
        return {'name': name, 'kind': definition['kind'], 'version': versions[name]}

    def record_plan(self, state, job_id, coverage, difficulty, reason=None):
        """Record the builder's plan without making planning an execution gate."""
        if not isinstance(coverage, list) or not coverage:
            raise ToolError('provide one or more planned coverage categories')
        plan = {'coverage': list(dict.fromkeys(text(category, 'coverage category') for category in coverage)),
                'difficulty': text(difficulty, 'difficulty'), 'reason': None, 'job': job_id}
        if reason is not None:
            plan['reason'] = text(reason, 'plan reason')
        plans = state.setdefault('case_plans', [])
        if plans and all(plans[-1][key] == value for key, value in plan.items()):
            return {'revision': plans[-1]['revision']}
        plan.update(revision=len(plans) + 1, at=time.time())
        plans.append(plan)
        self.flow.store.event(state, 'case_plan_recorded', revision=plan['revision'], job=job_id)
        timeline.record('case_plan_recorded', 'completed', directory=self.flow.root,
                        job=job_id, role='build', artifact_id=f"plan-{plan['revision']}")
        return {'revision': plan['revision']}

    def _retain_revision(self, state, case_id, previous, replaced_at):
        """Archive only the displaced draft, keeping a compact index in state."""
        revision = previous.get('revision', 1)
        relative = Path('case-revisions') / case_id / f'{revision}.json'
        prior = {**previous, 'revision': revision, 'replaced_at': replaced_at}
        atomic(self.flow.root / relative, prior)
        question = previous['row']
        state.setdefault('draft_history', {}).setdefault(case_id, []).append({
            'revision': revision, 'version': previous['version'], 'state': previous['state'],
            'purpose': previous['purpose'], 'category': question['category'],
            'sources': question['sources'], 'source_locations': question.get('source_locations', {}),
            'source_versions': previous.get('source_versions', {}),
            'submitted_at': previous.get('submitted_at'), 'replaced_at': replaced_at,
            'job': previous.get('job'), 'reason': previous.get('reason'),
        })

    def submit_case(self, state, workspace, path, purpose, *, job_id=None, difficulty=None, reason=None,
                    before_store=None):
        difficulty = text(difficulty, 'difficulty') if difficulty is not None else None
        reason = text(reason, 'revision reason') if reason is not None else None
        config = state['config']
        sources = _sources(state)
        try:
            row = cases.read_draft(workspace, workspace_path(path), purpose=purpose, sources=sources,
                                   protocol=config['protocol'], run_root=self.flow.root, goal=config['goal'],
                                   scorer_catalog=state.get('scorers', {}))
        except SyntaxError as exc:
            raise ToolError(f'invalid scorer Python on line {exc.lineno}: {exc.msg}') from None
        case_id = row['id']
        source_versions = _source_versions(row, sources)
        scorer_versions = _used_scorers(state, [row]).get('scorer_versions', {})
        version = digest({'purpose': purpose, 'row': row, 'sources': source_versions,
                          'scorers': scorer_versions})
        drafts = state.setdefault('drafts', {})
        previous = drafts.get(case_id)
        if previous is not None and previous['version'] == version:
            return _receipt(case_id, previous)
        if previous is not None and previous['state'] == 'published':
            raise ToolError('use a new case ID to submit a revision of a published case')
        if before_store is not None:
            before_store(row)
        at = time.time()
        revision = 1
        if previous is not None:
            self._retain_revision(state, case_id, previous, at)
            revision = previous.get('revision', 1) + 1
        draft = {'row': row, 'purpose': purpose, 'version': version, 'source_versions': source_versions,
                 'scorer_versions': scorer_versions, 'review': None, 'state': 'draft',
                 'revision': revision, 'submitted_at': at, 'job': job_id,
                 'difficulty': difficulty, 'reason': reason}
        drafts[case_id] = draft
        self.flow.store.event(state, 'case_draft_submitted', task_id=case_id, purpose=purpose,
                              version=version, revision=revision, job=job_id)
        timeline.record('case_draft_submitted', 'completed', directory=self.flow.root, job=job_id,
                        role='build', task_id=case_id, purpose=purpose, artifact_id=f'{case_id}@{revision}')
        return _receipt(case_id, draft)

    def prepare_review(self, state, ids, inputs_path):
        selected = _drafts(state, ids)
        sources = _sources(state)
        questions = []
        source_ids = []
        excerpt_cache = {}
        for case_id, draft in selected:
            _check_bindings(state, draft, sources)
            row = draft['row']
            source_ids.extend(source_evidence.related_sources(row['sources'], sources))
            excerpts = source_evidence.excerpts([row], sources, run_root=self.flow.root,
                                                goal=state['config']['goal'], cache=excerpt_cache)
            questions.append({**_receipt(case_id, draft), 'question': row, 'source_excerpts': excerpts})
        destination = Path(inputs_path)
        if destination.suffix != '.json':
            destination /= 'review_cases.json'
        definitions = _used_scorers(state, [draft['row'] for _, draft in selected])
        atomic(destination, {'cases': questions, 'case_format': case_format(), **definitions})
        return {'cases': {case_id: draft['version'] for case_id, draft in selected},
                'source_ids': list(dict.fromkeys(source_ids)), 'file': destination.name}

    def review(self, state, workspace, case_id, version, path):
        (_, draft), = _drafts(state, [case_id])
        if version != draft['version']:
            raise ToolError('the draft changed after this review was assigned')
        if draft['state'] == 'published':
            raise ToolError('this case version has already been published')
        _check_bindings(state, draft, _sources(state))
        review, approved = cases.read_review(workspace, workspace_path(path), row=draft['row'])
        return {'case_id': case_id, 'version': version, 'review': review, 'approved': approved,
                'scorer_versions': draft.get('scorer_versions', {})}

    def check_review(self, state, input, job_id):
        approved = input['approved']
        case_id = input['case_id']
        draft = state['drafts'][case_id]
        if approved is None or input['version'] != draft['version']:
            return {'checks': [], 'failures': [], 'models': {}}
        _check_bindings(state, draft, _sources(state))
        review = input['review']
        if draft.get('scorer_versions', {}) != input.get('scorer_versions', {}):
            raise ToolError('the scorer version changed before calibration')
        return evaluation.check_scorers(
            self.flow.root, state, [approved], env=self.flow.env,
            scorer_checks={case_id: review.get('scorer_tests', {})},
            rubric_checks={case_id: review.get('rubric_tests', {})},
            file_checks={case_id: review.get('file_tests')},
            pause_requested=self.flow.paused, job_id=job_id,
        )

    def commit_review(self, state, input, result, *, job_id=None):
        case_id = input['case_id']
        (_, draft), = _drafts(state, [case_id])
        if job_id is not None and (job := state.get('work', {}).get(job_id)) is not None:
            # Keep per-attempt evidence separate from Agent-visible receipts.
            job['control_results'] = result.get('control_results', [])
            job['control_failures'] = result['failures']
        if draft['version'] != input['version']:
            return {'id': case_id, 'version': input['version'], 'state': 'superseded'}
        _check_bindings(state, draft, _sources(state))
        if draft['state'] in ('approved', 'published'):
            return _receipt(case_id, draft)
        row = input['approved']
        approved = input['review']['verdict'] == 'pass' and row is not None
        if approved and not result['failures']:
            expected = 1 if 'case' in row else len(row['turns'])
            checks = result['checks']
            if len(checks) != expected or any(check['id'] != case_id or check['cases'] <= 0 for check in checks):
                raise ToolError('scoring checks have not completed for every assessed output')
            self._lock_scoring_models(state, result.get('models', {}))
            draft.update(state='approved', approved=row)
        else:
            verdict = input['review']['verdict']
            draft['state'] = 'needs_revision' if approved else ('uncertain' if verdict == 'uncertain' else 'rejected')
        draft['review'] = input['review']
        draft['scorer_checks'] = result['checks']
        draft['scorer_failures'] = result['failures']
        if job_id is not None:
            draft['review_job'] = job_id
        else:
            draft['control_results'] = result.get('control_results', [])
        revision = draft.get('revision', 1)
        self.flow.store.event(state, 'case_review_recorded', task_id=case_id, verdict=draft['state'],
                              version=draft['version'], revision=revision, job=job_id)
        timeline.record('case_review_recorded', 'completed', directory=self.flow.root, job=job_id,
                        role='review', task_id=case_id, verdict=draft['state'], artifact_id=f'{case_id}@{revision}')
        return {**_receipt(case_id, draft), 'failed_checks': len(draft['scorer_failures'])}

    @staticmethod
    def _lock_scoring_models(state, models):
        if not models:
            return
        recorded = {role: value for role, value in state['models'].items() if role in ('JUDGE', 'JUDGE_REVIEW')}
        if state.get('scoring_models_locked') and recorded != models:
            raise ScoringModelConfigurationError('scoring settings changed during review')
        state['models'].update(models)
        state['scoring_models_locked'] = True

    def publish(self, state, ids):
        selected = _drafts(state, ids)
        published = state['dataset']
        sources = _sources(state)
        published_ids = {row['id'] for rows in published.values() for row in rows}
        additions = []
        for case_id, draft in selected:
            if case_id in published_ids:
                continue
            if draft['state'] != 'approved':
                raise ToolError(f"case {case_id} is {draft['state']}; publish only approved cases. "
                                "The builder can inspect the current review with read_draft.")
            _check_bindings(state, draft, sources)
            additions.append((draft['purpose'], draft['approved']))
        if additions:
            previous = [(purpose, row) for purpose, rows in published.items() for row in rows]
            dataset = cases.freeze([*previous, *additions])
            self._publish_snapshot(state, previous=published, dataset=dataset)
            for case_id, draft in selected:
                if case_id not in published_ids:
                    draft['state'] = 'published'
            self.flow.store.event(state, 'dataset_published', sha256=state['dataset_version'],
                                  counts={side: len(rows) for side, rows in dataset.items()})
        return {'dataset_version': state.get('dataset_version'),
                'counts': {side: len(rows) for side, rows in state['dataset'].items()},
                'validation_version': state.get('validation_version')}

    def _publish_snapshot(self, state, *, previous, dataset):
        definitions = _used_scorers(state, [row for rows in dataset.values() for row in rows])
        snapshot = {'dataset': dataset, **definitions}
        version = digest(snapshot if definitions else dataset)
        atomic(self.flow.root / 'dataset-versions' / (version + '.json'), {'version': version, **snapshot})
        update = {'dataset': dataset, 'dataset_version': version}
        obsolete = []
        if dataset['train'] != previous['train']:
            update['train_measurements'] = {}
            obsolete.append('train_binding')
        if dataset['validation'] != previous['validation']:
            rows = dataset['validation']
            snapshot, sha256 = scorers.validation_snapshot(state, rows)
            validation = {'sha256': sha256, 'count': len(rows),
                          'original_user_count': 0, 'flagged_original_count': 0}
            phase = state['phase'] + int(bool(previous['validation']))
            atomic(self.flow.root / 'validation-versions' / (validation['sha256'] + '.json'),
                   {**snapshot, 'version': validation, 'phase': phase})
            update.update(phase=phase, validation_version=validation, validation_measurements={})
            obsolete.extend(('validation_binding', 'validation_summary'))
        state.update(update)
        for key in obsolete:
            state.pop(key, None)
