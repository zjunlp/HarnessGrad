"""Exercise revision and scorer handoffs between isolated Pi role sessions."""
from __future__ import annotations

import os
import shutil
import subprocess
from types import SimpleNamespace

import pytest

from harnessgrad.customization.workflow import scorers
from harnessgrad.customization.workflow.contracts import ToolError, read_json
from harnessgrad.customization.workflow.runs import Workflow
from harnessgrad.customization.workflow.runs.case_ops import CaseOperations
from harnessgrad.customization.workflow.store import Store, atomic


@pytest.fixture
def run(tmp_path):
    root = tmp_path / 'run'
    flow = SimpleNamespace(root=root, store=Store(root), paused=lambda: False,
                           env={'PATH': os.environ['PATH'], 'HOME': str(tmp_path)})
    state = {'config': {'goal': 'Answer the stated question.', 'protocol': {},
                        'execution': {'verify_timeout_s': 15, 'request_timeout_s': 15}},
             'stage': 'plan', 'phase': 1, 'models': {}, 'events': [], 'sources': [],
             'dataset': {'train': [], 'validation': []}}
    return SimpleNamespace(ops=CaseOperations(flow), state=state, root=root,
                           builder=tmp_path / 'build', verifier=tmp_path / 'verify')


def _draft(run, question, purpose='train'):
    atomic(run.builder / 'question.json', question)
    return run.ops.submit_case(run.state, run.builder, 'question.json', purpose)


def _assess(run, draft, review):
    atomic(run.verifier / 'assessment.json', review)
    request = run.ops.review(run.state, run.verifier, draft['id'], draft['version'], 'assessment.json')
    result = run.ops.check_review(run.state, request, 'review-job')
    return run.ops.commit_review(run.state, request, result), request, result


def _question(case_id, prompt, scoring):
    return {'id': case_id, 'family': case_id, 'category': 'reading',
            'sources': [], 'evidence': 'All inputs are in the prompt.',
            'turns': [{'prompt': prompt, 'scoring': scoring}]}


def _pass_review(positive, negative):
    return {'outcome': 'pass', 'reason': 'The stated format allows this equivalent representation.',
            'scorer_tests': {'0': [{'answer': positive, 'score': 1}, {'answer': negative, 'score': 0}]}}


def test_new_builder_can_read_rejection_then_repair_failed_control(run):
    question = _question('depth', 'Convert the depth.', {'kind': 'exact', 'answers': ['1800'],
                                                        'case_sensitive': False})
    draft = _draft(run, question)
    rejection = {'outcome': 'reject:ambiguous', 'reason': 'Supply both the input value and requested unit.'}
    rejected, _, _ = _assess(run, draft, rejection)
    assert rejected['state'] == 'rejected'
    repair = run.ops.read_draft(run.state, 'depth')
    assert repair['question'] == question
    assert repair['purpose'] == 'train'
    assert repair['review']['reason'] == rejection['reason']
    assert repair['version'] == draft['version']
    with pytest.raises(ToolError, match='rejected'):
        run.ops.publish(run.state, ['depth'])

    repaired = repair['question']
    repaired['turns'][0]['prompt'] = 'Convert 1.8 km to metres. Give the number alone.'
    assert run.ops.read_draft(run.state, 'depth')['question'] == question
    next_draft = _draft(run, repaired)
    assert next_draft['version'] != draft['version']
    assert run.ops.read_draft(run.state, 'depth')['review'] is None
    review = _pass_review('1800.00', '180')
    problem, old_request, old_result = _assess(run, next_draft, review)
    assert problem['state'] == 'needs_revision'
    assert 'feedback' not in problem and 'scorer_failures' not in problem
    assert problem['failed_checks'] == 1
    repair = run.ops.read_draft(run.state, 'depth')
    assert repair['review']['scorer_tests'] == review['scorer_tests']
    assert repair['scorer_failures'][0]['control'] == 1
    assert repair['scorer_failures'][0]['code'] == 'control_mismatch'
    assert run.ops.review_feedback(run.state, old_request)['scorer_failures'] == repair['scorer_failures']
    with pytest.raises(ToolError, match='needs_revision'):
        run.ops.publish(run.state, ['depth'])

    fixed = repair['question']
    fixed['turns'][0]['scoring'] = {'kind': 'numeric', 'value': 1800,
                                     'absolute_tolerance': 0, 'relative_tolerance': 0}
    final_draft = _draft(run, fixed)
    assert run.ops.commit_review(run.state, old_request, old_result)['state'] == 'superseded'
    assert not run.ops.review_feedback(run.state, old_request)
    assert run.ops.read_draft(run.state, 'depth')['scorer_failures'] == []
    approved, _, _ = _assess(run, final_draft, review)
    assert approved['state'] == 'approved'
    assert run.ops.publish(run.state, ['depth'])['counts'] == {'train': 1, 'validation': 0}
    assert run.state['dataset']['train'] == [fixed]
    assert set(run.ops.case_index(run.state)[0]) == {'id', 'version', 'state', 'purpose'}


def test_new_build_session_gets_reviewed_draft_and_builder_only_tools(run):
    draft = _draft(run, _question('label', 'Choose the requested value.', {
        'kind': 'exact', 'answers': ['yes'], 'case_sensitive': True}), purpose='validation')
    _assess(run, draft, {'outcome': 'reject:ambiguous', 'reason': 'The options are missing.'})
    run.state['config'].update(data={}, acceptance={'alpha': 0.05})
    run.state['source_failures'] = []
    flow = Workflow(run.root, env={})
    flow.store.save(run.state)
    ops = flow.jobs.ops
    entry = {'id': 'fresh-build', 'inputs': {'task': 'Revise the ambiguous label.'}}
    workspace = run.root / 'jobs' / entry['id'] / 'workspace'
    workspace.mkdir(parents=True)
    mounts, _, visible = ops.inputs(entry, 'build', workspace, flow.store.read())
    pending, = read_json(mounts['/inputs'] / 'revisions.json')
    builder = ops.tools(entry, 'build', workspace, visible)
    assert builder['read_draft'].handler({'case_id': 'label'}) == pending
    assert pending['feedback'] == 'The options are missing.'
    assert 'register_scorer' in builder
    for role in ('main', 'verify', 'improve', 'solve'):
        tools = ops.tools({'id': role}, role, workspace, set())
        assert not {'register_scorer', 'read_draft'} & tools.keys()


def test_registration_is_immutable_and_rejects_unavailable_files(run):
    run.builder.mkdir()
    path = run.builder / 'grade.py'
    path.write_text('def score(answer, params):\n    return 0.0\n', encoding='utf-8')
    receipt = run.ops.register_scorer(run.state, run.builder, 'label-v1', 'grade.py')
    assert run.ops.register_scorer(run.state, run.builder, 'label-v1', 'grade.py') == receipt
    assert len(run.state['events']) == 1
    path.write_text('def score(answer, params):\n    return 1.0\n', encoding='utf-8')
    with pytest.raises(ValueError, match='use a new ID'):
        run.ops.register_scorer(run.state, run.builder, 'label-v1', 'grade.py')
    assert 'return 0.0' in run.state['scorers']['label-v1']['code']
    (run.builder / 'link.py').symlink_to(path)
    with pytest.raises(ToolError):
        run.ops.register_scorer(run.state, run.builder, 'label-v2', 'link.py')
    assert 'label-v2' not in run.state['scorers']
    atomic(run.builder / 'files.json', {'kind': 'files', 'code': 'def score(directory, reference): return 1.0'})
    assert run.ops.register_scorer(run.state, run.builder, 'files', 'files.json')['kind'] == 'files'
    with pytest.raises(ValueError, match='must have kind text'):
        _draft(run, _question('bad', 'Read the label.', {'kind': 'command', 'scorer': 'files', 'params': {}}))


def test_shared_scorer_is_scoped_to_assigned_review_and_frozen_with_dataset(run):
    bwrap = shutil.which('bwrap')
    if not bwrap or subprocess.run([bwrap, '--unshare-all', '--ro-bind', '/', '/', '--', '/bin/true'],
                                   capture_output=True).returncode:
        pytest.skip('Bubblewrap is required for executing authored scripts')
    run.builder.mkdir()
    script = 'def score(answer, params):\n    return float(answer.strip() == params["expected"])\n'
    (run.builder / 'label.py').write_text(script, encoding='utf-8')
    registered = run.ops.register_scorer(run.state, run.builder, 'label-v1', 'label.py')
    run.ops.register_scorer(run.state, run.builder, 'unused-private', 'label.py')
    for case_id, purpose, label in [('one', 'train', 'yes'), ('two', 'validation', 'no')]:
        rule = {'kind': 'command', 'scorer': 'label-v1', 'params': {'expected': label}}
        draft = _draft(run, _question(case_id, 'Return label ' + label, rule), purpose)
        run.ops.prepare_review(run.state, [case_id], run.verifier)
        assignment = read_json(run.verifier / 'review_cases.json')
        assert assignment['scorer_versions'] == {'label-v1': registered['version']}
        assert assignment['scorers'] == {'label-v1': {'kind': 'text', 'code': script}}
        assert run.ops.read_draft(run.state, case_id)['scorers'] == assignment['scorers']
        outcome, _, _ = _assess(run, draft, _pass_review(' ' + label, 'invalid'))
        assert outcome['state'] == 'approved'
    publication = run.ops.publish(run.state, ['one', 'two'])
    snapshot = read_json(run.root / 'dataset-versions' / (publication['dataset_version'] + '.json'))
    validation = read_json(run.root / 'validation-versions' / (publication['validation_version']['sha256'] + '.json'))
    for stored in (snapshot, validation):
        assert stored['scorers'] == assignment['scorers']
        assert stored['scorer_versions'] == assignment['scorer_versions']
    assert scorers.bind_text(snapshot['dataset']['train'][0]['turns'][0]['scoring'],
                             snapshot['scorers'])['params'] == {'expected': 'yes'}
