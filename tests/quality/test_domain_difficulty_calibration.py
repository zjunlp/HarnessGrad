"""The optional early baseline run informs planning without entering formal scores."""

import json

import pytest

from harnessgrad.customization.workflow import execution, planning, public_summary
from harnessgrad.customization.workflow.contracts import read_json
from harnessgrad.customization.workflow.engine import Workflow

from test_domain_data_plan_workflow import advance_to, batched_plan, offline_workflow


OBJECTIVE = 'Check whether the original harness can handle representative label tasks.'
PILOT_SAMPLE = 'difficulty-calibration'
ALL_CASES = (1, 2, 3, 4, 5, 6)
PRIVATE_ANSWER = 'synthetic answer returned only in the private worker result'


def _proposal(*groups, pilot=True):
    plan = batched_plan(*groups)
    plan['difficulty_levels'] = {
        'direct': 'Apply a single stated label rule.',
        'preservation': 'Check whether reversal preserves special characters.',
    }
    for index, capability in enumerate(plan['capabilities']):
        level = 'direct' if index == 0 else 'preservation'
        for row in capability['scenarios']:
            row['difficulty'] = {'level': level, 'required_work': row['description']}
    if pilot:
        plan['calibration_objective'] = OBJECTIVE
    return plan


def _decision(action, **fields):
    return {'action': action, 'objective': OBJECTIVE,
            'reason': 'Check representative training work before publication.', 'confidence': 1, **fields}


def _job(flow, jid, filename):
    return read_json(flow.store.root / 'jobs' / jid / filename)


def _observe_measurement(monkeypatch, *, after_score=None, fail_case=None, missing_case=None, correct_case=None):
    original = execution.measure
    requests, calls = [], []

    def measure(payload, *, run_root, progress, pause_requested):
        sample = payload['sample']
        request = (sample, [row['id'] for row in payload['questions']])
        requests.append(request)
        scenario_by_prompt = {row['turns'][0]['prompt']: row for row in payload['questions']}

        def actor(repo, task, **options):
            row = scenario_by_prompt[task['goal']]
            sid = row['id']
            calls.append((sample, sid))
            if fail_case == sid and calls.count((sample, sid)) == 1 and sample == PILOT_SAMPLE:
                raise RuntimeError(PRIVATE_ANSWER)
            if missing_case == sid and sample == PILOT_SAMPLE:
                return {'answer': '', 'exit_code': 0, 'verdict': {'submission': {'answer_file': 'missing'}}}
            if correct_case == sid and sample == PILOT_SAMPLE:
                return {'answer': row['turns'][0]['scoring']['answers'][0], 'trace': '', 'exit_code': 0, 'verdict': {}}
            return {'answer': PRIVATE_ANSWER, 'trace': '', 'exit_code': 0, 'verdict': {}}

        def report(value):
            progress(value)
            if after_score and sample == PILOT_SAMPLE and value['completed'] == 1 and requests.count(request) == 1:
                after_score()

        return original(payload, run_root=run_root, progress=report, actor=actor, pause_requested=pause_requested)

    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    monkeypatch.setattr(execution, 'measure', measure)
    return requests, calls


@pytest.mark.parametrize('pilot', [False, True])
def test_optional_pilot_can_be_skipped_at_publication_boundary(tmp_path, monkeypatch, pilot):
    calls = []
    requests, _ = _observe_measurement(monkeypatch)

    def decide(context):
        assert context['difficulty_calibration']['status'] == 'offered'
        assert context['difficulty_calibration']['objective'] == OBJECTIVE
        assert set(context['draft_plan']['approved_scenarios']) == {f'scenario-{i}' for i in ALL_CASES}
        return _decision('continue_construction')

    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, decide=decide,
                            proposal=_proposal(ALL_CASES, pilot=pilot))
    state = advance_to(flow, 'train')
    assert len(state['dataset']['train']) == 4
    assert len(state['dataset']['validation']) == 2
    assert sum(role == 'main' for role, _ in calls) == int(pilot)
    assert requests == []


def test_pilot_runs_only_selected_approved_training_and_keeps_separate_receipts(tmp_path, monkeypatch):
    calls = []
    selected = ['scenario-1', 'scenario-3']

    def decide(context):
        calibration = context['difficulty_calibration']
        assert context['draft_plan']['approved_scenarios'] == ['scenario-1', 'scenario-2', 'scenario-3']
        assert [row['id'] for row in calibration['scenarios']] == selected
        if calibration['status'] == 'offered':
            for invalid in ([], ['scenario-2'], ['scenario-4'], ['scenario-1', 'scenario-1']):
                with pytest.raises(ValueError, match='scenario_ids'):
                    planning.validate_plan(_decision('calibrate_difficulty', scenario_ids=invalid), context)
            return _decision('calibrate_difficulty', scenario_ids=selected)
        assert calibration['status'] == 'measured'
        assert calibration['measurements'] == {
            selected[0]: [{'status': 'scored', 'score': 0, 'submission': 'missing'}],
            selected[1]: [{'status': 'scored', 'score': 0}],
        }
        assert PRIVATE_ANSWER not in json.dumps(context)
        return _decision('continue_construction')

    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, decide=decide,
                            proposal=_proposal((1, 2, 3), (4, 5, 6)))
    requests, actors = _observe_measurement(monkeypatch, after_score=flow.store.request_pause,
                                            missing_case=selected[0])
    baseline = flow.store.read()['current']
    advance_to(flow, 'difficulty_calibration')
    flow.step()
    working = flow.store.read()
    assert public_summary.build(working)['job_operation'] == 'difficulty_calibration'
    paused_job = working['pending']['id']
    payload = _job(flow, paused_job, 'request.json')['payload']
    assert payload['candidate'] == baseline and payload['sample'] == PILOT_SAMPLE
    assert [row['id'] for row in payload['questions']] == selected
    assert _job(flow, paused_job, 'result.json')['status'] == 'paused'
    assert flow.step() == 'paused'
    assert actors == [(PILOT_SAMPLE, 'scenario-1')]

    resumed = Workflow(flow.store.root, env={})
    resumed.resume()
    state = advance_to(resumed, 'plan')
    assert state['dataset'] == {'train': [], 'validation': []}
    assert not state['train_measurements'] and not state['validation_measurements']
    receipt, = (row for row in state['history'] if row['kind'] == 'difficulty_calibration')
    report = _job(resumed, receipt['report_job'], 'result.json')['output']
    assert PRIVATE_ANSWER in json.dumps(report['measurements'])
    assert receipt['report_job'] != paused_job
    assert actors == [(PILOT_SAMPLE, sid) for sid in selected]

    state = advance_to(resumed, 'train')
    assert not state['train_measurements'] and not state['validation_measurements']
    assert sum(role == 'main' for role, _ in calls) == 2
    assert len(state['dataset']['train']) == 4
    advance_to(resumed, 'validate_current')
    assert requests == [(PILOT_SAMPLE, selected), (PILOT_SAMPLE, selected),
                        ('formal', ['scenario-1', 'scenario-3', 'scenario-4', 'scenario-6'])]
    assert actors.count(('formal', 'scenario-1')) == 1
    official = resumed.store.read()['train_measurements']['scenario-1'][0]
    assert official['identity'] != report['measurements']['scenario-1'][0]['identity']
    assert official['sample'] == 'formal'


@pytest.mark.parametrize('retry', [True, False], ids=['retry', 'continue'])
def test_failed_pilot_waits_for_main(tmp_path, monkeypatch, retry):
    selected = ['scenario-1', 'scenario-3']
    requests, actors = _observe_measurement(monkeypatch, fail_case=selected[-1])

    def decide(context):
        calibration = context['difficulty_calibration']
        if calibration['status'] == 'offered':
            return _decision('calibrate_difficulty', scenario_ids=selected)
        if calibration['status'] == 'failed':
            assert calibration['completed'] == 1 and calibration['total'] == 2
            assert calibration['issues'][0]['task_id'] == selected[-1]
            assert PRIVATE_ANSWER not in json.dumps(context)
            for fields in ({}, {'job_id': 'a different job'}):
                with pytest.raises(ValueError, match='job_id'):
                    planning.validate_plan(_decision('retry', **fields), context)
            if retry:
                return _decision('retry', job_id=context['failed_operation']['job'])
            return _decision('continue_construction')
        assert calibration['status'] == 'measured'
        return _decision('continue_construction')

    flow = offline_workflow(tmp_path, monkeypatch, {}, [], decide=decide, proposal=_proposal(ALL_CASES))
    advance_to(flow, 'difficulty_calibration')
    flow.step()
    assert flow.step() == 'plan'
    assert len(requests) == 1
    state = flow.store.read()
    assert not any(state['dataset'].values())
    assert not state['train_measurements'] and not state['validation_measurements']
    assert flow.step() == 'plan'  # Start the Main job, without rerunning the pilot.
    assert len(requests) == 1
    assert flow.step() == ('difficulty_calibration' if retry else 'publish')
    advance_to(flow, 'train')
    assert requests == [(PILOT_SAMPLE, selected)] * (2 if retry else 1)
    expected_actors = [(PILOT_SAMPLE, sid) for sid in selected]
    if retry:
        expected_actors.append((PILOT_SAMPLE, selected[1]))
    assert actors == expected_actors


def test_main_can_revise_unpublished_plan_without_offering_the_pilot_again(tmp_path, monkeypatch):
    calls = []
    requests, _ = _observe_measurement(monkeypatch)
    proposal = _proposal((1, 2, 3), (4, 5, 6))
    replacement = {'description': 'Reverse a two-part fixture label without dropping its separator.',
                   'purpose': 'train', 'family': 'separator-test', 'batch': 1,
                   'difficulty': {'level': 'preservation', 'required_work': 'Preserve a separator exactly.'}}

    def decide(context):
        assert context['difficulty_calibration']['status'] == 'offered'
        return _decision('revise_plan', plan_revision={
            'keep_scenarios': [f'scenario-{i}' for i in ALL_CASES if i != 1],
            'capabilities': [{'name': 'Reverse observation labels', 'scenarios': [replacement]}],
        })

    flow = offline_workflow(tmp_path, monkeypatch, {'questions': 6}, calls, decide=decide, proposal=proposal)
    state = advance_to(flow, 'train')
    assert sum(role == 'main' for role, _ in calls) == 1
    built = [row['id'] for role, context in calls if role == 'build' for row in context['planned_scenarios']]
    assert built.count('scenario-3') == 1
    assert {row['id'] for row in state['dataset']['train']} == {'scenario-3', 'scenario-4', 'scenario-6', 'scenario-7'}
    assert requests == []


def test_main_can_raise_pending_difficulty_without_dropping_topics_or_approved_cases(tmp_path, monkeypatch):
    calls = []
    selected = 'scenario-1'
    requests, _ = _observe_measurement(monkeypatch, correct_case=selected)
    proposal = _proposal((1, 2, 3), (4, 5, 6))
    rows = [row for capability in proposal['capabilities'] for row in capability['scenarios']]
    for row, topic in zip(rows, ('Label structure', 'Label structure', 'Location tags',
                                 'label structure', 'Archive keys', 'Archive keys'), strict=True):
        row['topic'] = topic
    replacement = {'description': 'Select the valid observation tag before reversing its two parts.',
                   'topic': 'Label structure', 'purpose': 'train', 'family': 'multi-part-label', 'batch': 1,
                   'difficulty': {'level': 'preservation', 'required_work': 'Filter invalid labels by status.'}}

    def decide(context):
        draft = context['draft_plan']
        coverage = {row['topic']: row for row in draft['topic_coverage']}
        assert coverage['Label structure']['train'] == {'approved': [selected], 'pending': ['scenario-4']}
        assert coverage['Label structure']['validation'] == {'approved': ['scenario-2'], 'pending': []}
        assert coverage['Archive keys']['validation']['pending'] == ['scenario-5']
        assert coverage['Archive keys']['train']['pending'] == ['scenario-6']
        trial = context['difficulty_calibration']
        if trial['status'] == 'offered':
            assert {row['id'] for row in trial['scenarios']} == {selected, 'scenario-3'}
            return _decision('calibrate_difficulty', scenario_ids=[selected])
        assert trial['status'] == 'measured'
        assert [row['id'] for row in trial['scenarios']] == [selected]
        assert trial['scenarios'][0]['difficulty'] == rows[0]['difficulty']
        assert trial['measurements'] == {selected: [{'status': 'scored', 'score': 1}]}

        revision = {'keep_scenarios': [f'scenario-{i}' for i in ALL_CASES if i != 4],
                    'capabilities': [{'name': 'Preserve hexadecimal characters', 'scenarios': [replacement]}]}
        invalid = {**revision, 'keep_scenarios': [f'scenario-{i}' for i in ALL_CASES if i != 1]}
        with pytest.raises(ValueError, match='retain approved and drafted scenarios'):
            planning.validate_plan(_decision('revise_plan', plan_revision=invalid), context)
        return _decision('revise_plan', plan_revision=revision)

    flow = offline_workflow(tmp_path, monkeypatch, {'questions': 6}, calls, decide=decide, proposal=proposal)
    state = advance_to(flow, 'train')
    assert requests == [(PILOT_SAMPLE, [selected])]
    assignments = [[row['id'] for row in context['planned_scenarios']]
                   for role, context in calls if role == 'build']
    assert assignments == [[selected, 'scenario-2', 'scenario-3'], ['scenario-5', 'scenario-6'], ['scenario-7']]
    plan = {row['id']: row for row in state['data_plan']['scenarios']}
    assert plan['scenario-7']['topic'] == 'Label structure'
    assert plan['scenario-7']['difficulty'] == replacement['difficulty']
    assert plan['scenario-5']['topic'] == 'Archive keys'
