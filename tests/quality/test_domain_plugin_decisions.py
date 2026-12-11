"""Plugin selection, assembly retries and adoption under the Pi workflow."""

from types import SimpleNamespace

import pytest

from harnessgrad.customization.workflow import candidates, evaluation, plugin_delivery
from harnessgrad.customization.workflow.contracts import ToolError, read_json
from harnessgrad.customization.workflow.runs import Workflow
from harnessgrad.customization.workflow.runs import jobs
from harnessgrad.plugins import install, library

from test_domain_plugin_delivery import (
    compare_candidate, improvement_scores, propose, save_drafts, skill_text, start_workflow, UNIT_CHECK_REF,
    validation_result,
)


pytestmark = pytest.mark.usefixtures('offline_pi_runtime')


def test_saved_drafts_remain_private_until_one_exact_reference_is_selected(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)})
    names = ('primary-observation', 'alternate-observation')
    drafts = [{'name': name, 'files': [
        {'path': 'SKILL.md', 'content': skill_text(name, f'Use the {name} technique.')},
    ]} for name in names]
    job = 'draft-investigation'
    refs = save_drafts(flow, state, job, drafts)
    assert save_drafts(flow, state, job, drafts) == refs
    assert not install.installed(state['current']['path'])
    assert [row['ref'] for row in library.list_plugins(unit_check_library)] == [UNIT_CHECK_REF]
    assert state['attempt'] == 0 and state['candidate'] is None
    flow.store.save(state)
    flow = Workflow(flow.root, env=flow.env)
    state = flow.store.read()
    assert set(state['authored_drafts']) == set(refs)
    options = candidates.search(flow.root, state, 'observation', env=flow.env)
    assert {row['ref'] for row in options['available'] if row['installable']} >= set(refs)

    propose(flow, state, 'choose-alternative', {'plugin_changes': {'install': [refs[1]], 'remove': []}})
    assert [row['ref'] for row in install.installed(state['candidate']['path'])] == [refs[1]]
    assert set(state['authored_drafts']) == set(refs)
    assert [row['ref'] for row in library.list_plugins(unit_check_library)] == [UNIT_CHECK_REF]


def test_retry_application_replays_exact_proposal_across_restart(tmp_path, unit_check_library, monkeypatch):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)})
    inputs = {'current': state['current'], 'changes': {'install': [UNIT_CHECK_REF], 'remove': []},
              'hypothesis': 'Check units before computing the answer.'}
    original_load = plugin_delivery.load_package
    attempts = []

    def temporarily_unavailable(root, catalog, ref, **options):
        attempts.append((ref, catalog[ref]['sha256']))
        if len(attempts) == 1:
            raise OSError('temporary fixture failure')
        return original_load(root, catalog, ref, **options)

    monkeypatch.setattr(plugin_delivery, 'load_package', temporarily_unavailable)
    first = flow.jobs.submit('assemble', inputs, parent='improve')
    flow.jobs.join()
    flow = Workflow(flow.root, env=flow.env)
    state = flow.store.read()
    failed = state['work'][first['id']]
    assert failed['status'] == 'failed' and failed['inputs'] == inputs
    assert state['candidate'] is None
    assert flow.jobs.submit('assemble', inputs, parent='improve')['id'] == first['id']
    assert len(attempts) == 1

    retry = flow.jobs.submit('assemble', inputs, parent='improve', retry=True)
    flow.jobs.join()
    state = flow.store.read()
    assert state['work'][retry['id']]['retry_of'] == first['id']
    assert state['work'][retry['id']]['status'] == 'completed'
    assert attempts == [(UNIT_CHECK_REF, library.load(UNIT_CHECK_REF, unit_check_library).sha256)] * 2
    assert state['attempt'] == 0 and state['candidate']['plugin_changes'] == inputs['changes']
    receipt = read_json(flow.root / 'jobs' / retry['id'] / 'candidate.json')
    assert receipt['binding']['parent'] == inputs['current']['sha256']
    assert receipt['binding']['changes'] == inputs['changes']


@pytest.mark.parametrize('settlement', ['adopted', 'rejected', 'withdrawn'])
def test_comparison_replays_the_settled_attempt_after_a_retry(tmp_path, unit_check_library, monkeypatch, settlement):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)})
    candidate_id = 'compare-retry-candidate'
    propose(flow, state, candidate_id, {'plugin_changes': {'install': [UNIT_CHECK_REF], 'remove': []}})
    flow.store.save(state)
    old_id, retry_id = '1' * 32, 'f' * 32
    ids = iter((old_id, retry_id))
    monkeypatch.setattr(jobs, 'uuid', SimpleNamespace(uuid4=lambda: SimpleNamespace(hex=next(ids))))

    def compare(state, entry):
        if entry['id'] == old_id or settlement == 'withdrawn':
            raise OSError('temporary fixture failure')
        current, candidate = state['current'], state['candidate']
        baseline = validation_result(flow, state, current, state['validation_measurements'])
        scores = improvement_scores(state) if settlement == 'adopted' else state['validation_measurements']
        measurement = validation_result(flow, state, candidate, scores)
        return {'current': current, 'candidate': candidate, 'baseline': baseline, 'measurement': measurement,
                'decision': evaluation.compare(state, baseline, measurement)}

    ops = flow.jobs.ops
    monkeypatch.setattr(ops.evaluation, 'run', compare)
    args = {'candidate_id': candidate_id}
    assert ops._evaluation_job('compare', args, 'main')['id'] == old_id
    flow.jobs.join()
    first = ops._evaluation_job('compare', args, 'main')
    assert first['id'] == old_id and first['status'] == 'failed'
    assert ops._evaluation_job('compare', {**args, 'retry': True}, 'main')['id'] == retry_id
    flow.jobs.join()

    with flow.change() as state:
        assert state['work'][retry_id]['retry_of'] == old_id
        if settlement == 'withdrawn':
            # The retry link remains ordered even if the wall clock does not advance.
            state['work'][retry_id]['created_at'] = state['work'][old_id]['created_at']
            ops._discard(state, candidate_id)
        assert state['candidate'] is None
        latest = flow.jobs.public(state['work'][retry_id])
        if settlement == 'withdrawn':
            assert latest['status'] == 'failed'
        else:
            assert latest['status'] == 'completed' and latest['result']['adopted'] == (settlement == 'adopted')

    restarted = Workflow(flow.root, env=flow.env)
    for retry in (False, True):
        assert restarted.jobs.ops._evaluation_job('compare', {**args, 'retry': retry}, 'main') == latest
    assert set(restarted.store.read()['work']) == {old_id, retry_id}


def test_comparison_receipt_prefers_a_committed_decision_bound_to_the_requested_assembly(tmp_path):
    flow = Workflow(tmp_path / 'run', env={})
    sha = 'a' * 64

    def attempt(job_id, assembly_id, created_at, *, status='completed', **receipt):
        return {'id': job_id, 'kind': 'compare', 'inputs': {'candidate': {'job': assembly_id, 'sha256': sha}},
                'created_at': created_at, 'status': status, **receipt}

    first = {'kind': 'acceptance', 'job': 'committed', 'candidate_sha256': sha, 'adopted': False}
    unrelated = {**first, 'job': 'other-committed', 'adopted': True}
    state = {'history': [first, unrelated], 'work': {
        'committed': attempt('committed', 'requested', 1, result=first),
        'uncommitted': attempt('uncommitted', 'requested', 2, status='failed'),
        'other-committed': attempt('other-committed', 'different-assembly', 3, result=unrelated),
    }}
    assert flow.jobs.ops._comparison_receipt(state, 'requested') == flow.jobs.public(state['work']['committed'])


def test_rejected_assembly_leaves_the_adopted_harness_available_for_another_proposal(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)})
    current = state['current']
    inputs = {'current': current, 'changes': {'install': ['missing@1.0.0'], 'remove': []},
              'hypothesis': 'Try an unavailable plugin.'}
    job = flow.jobs.submit('assemble', inputs, parent='improve')
    flow.jobs.join()
    state = flow.store.read()
    assert state['work'][job['id']]['status'] == 'failed'
    assert 'outside the authorized catalog' in state['work'][job['id']]['error']
    assert state['current'] == current and state['candidate'] is None
    propose(flow, state, 'replacement', {'plugin_changes': {'install': [UNIT_CHECK_REF], 'remove': []}})
    assert state['candidate']['job'] == 'replacement'


def test_adoption_allows_delivery_but_further_improvement_needs_fresh_training(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)})
    propose(flow, state, 'first-change', {'plugin_changes': {'install': [UNIT_CHECK_REF], 'remove': []}})
    state = compare_candidate(flow, state, improvement_scores(state))
    assert state['history'][-1]['adopted']
    assert not state['train_measurements']
    with pytest.raises(ToolError, match='run training on the adopted Harness'):
        flow.jobs.ops.check_job(state, 'improve', {'training': None})
    request = flow.jobs.ops.evaluation.finish_request(state, 'Target reached', [])
    assert request['completion']['target_met']
    assert not request['completion']['training_complete']
    assert not request['needs_review']


def test_below_target_adoption_needs_an_independent_finish_review(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)})
    propose(flow, state, 'first-change', {'plugin_changes': {'install': [UNIT_CHECK_REF], 'remove': []}})
    scores = improvement_scores(state)
    scores[state['dataset']['validation'][0]['id']][0]['score'] = 0
    state = compare_candidate(flow, state, scores)
    assert state['history'][-1]['adopted']
    evaluation = flow.jobs.ops.evaluation
    request = evaluation.finish_request(state, 'No other supported changes.', ['Target not met.'])
    assert request['needs_review']
    with pytest.raises(ValueError, match='independent approval'):
        evaluation.deliver(state, request)
    assert not (flow.root / 'delivery.json').exists()
