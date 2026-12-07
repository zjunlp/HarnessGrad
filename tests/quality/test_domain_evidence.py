"""Reproductions of invented evidence IDs, wrong facts and review selection bias."""
from copy import deepcopy
import json

import pytest

from harnessgrad.core.source_tree import identity
from harnessgrad.customization.workflow import evidence
from harnessgrad.customization.workflow.contracts import configuration, digest, read_json
from harnessgrad.customization.workflow.engine import Workflow, resource_records
from harnessgrad.customization.workflow.store import atomic
from test_domain_customization import drive, endpoint, fixture_config, fixture_questions, measurement


def analysis_context():
    rows = fixture_questions(2)
    measurements = {}
    for index, row in enumerate(rows):
        measurements[row['id']] = [{'identity': digest(['receipt', index]), 'status': 'scored',
            'candidate_sha256': 'current-candidate', 'question_sha256': digest(row),
            'trial': 0, 'sample': 'formal', 'score': float(index),
            'turns': [{'answer': 'actual submission', 'score': float(index)}]}]
    return {'current_candidate_sha256': 'current-candidate',
            'training': evidence.training_context(rows, measurements),
            'program_facts': [evidence.fact('validation_summary', {
                'partition': 'validation', 'candidate_sha256': 'current-candidate',
                'dataset_sha256': 'fixed-validation'}, {'score': .75, 'count': 4})]}


def reply(context, *, correct_trial=False):
    trial = context['training'][int(correct_trial)]['trials'][0]
    fid = trial['evidence_id']
    return {'summary': 'An interpretation, not an independently verified fact.', 'findings': [{
        'problem': 'Inspect the outcome.', 'hypothesis': 'A possible boundary issue.',
        'suggestion': 'Investigate the cause.', 'confidence': .7, 'evidence_ids': [fid],
        'observations': [{'evidence_id': fid, 'field': ['score'], 'value': trial['score']}]}]}


def archived_contexts(flow, state, role):
    for event in state['events']:
        if event['kind'] == 'job_completed' and event['role'] == role:
            request = read_json(flow.store.root / 'jobs' / event['job'] / 'request.json')
            yield request['payload']['context']


@pytest.mark.parametrize('bad_id', ['q0', 'source-116', 'question-116', 'validation.categories'])
def test_question_import_and_invented_paths_are_not_measurement_evidence(bad_id):
    context = analysis_context(); result = reply(context)
    result['findings'][0]['evidence_ids'] = [bad_id]
    with pytest.raises(ValueError, match='unknown evidence'):
        evidence.validate_analysis(result, context)


@pytest.mark.parametrize('field,value', [(['score'], 0), (['score'], True),
    (['turns', 0, 'answer'], 'invented response'), (['turns', 0, 'score'], .5), (['score'], float('nan'))])
def test_correct_trial_cannot_be_reported_as_failure_or_another_answer(field, value):
    context = analysis_context(); result = reply(context, correct_trial=True)
    result['findings'][0]['observations'][0].update(field=field, value=value)
    with pytest.raises(ValueError, match='contradicts'):
        evidence.validate_analysis(result, context)


@pytest.mark.parametrize('field', [['unknown'], ['turns', -1], ['turns', 3], ['score', 'train'], []])
def test_observation_must_select_an_existing_field(field):
    context = analysis_context(); result = reply(context)
    result['findings'][0]['observations'][0]['field'] = field
    with pytest.raises(ValueError, match='field'):
        evidence.validate_analysis(result, context)


def test_evidence_binds_candidate_partition_question_and_original_receipt():
    context = analysis_context(); result = reply(context)
    checked = evidence.validate_analysis(result, context)
    observation = checked['findings'][0]['observations'][0]
    assert observation['binding']['question_id'] == 'q0'
    assert observation['binding']['candidate_sha256'] == 'current-candidate'
    assert observation['binding']['partition'] == 'train'
    old = deepcopy(context)
    old['training'][0]['trials'][0]['candidate_sha256'] = 'old-candidate'
    with pytest.raises(ValueError, match='identity changed'):
        evidence.validate_analysis(result, old)
    other = deepcopy(context)
    other['training'][0]['question']['turns'][0]['scoring']['answers'] = ['changed gold']
    with pytest.raises(ValueError, match='does not match'):
        evidence.validate_analysis(result, other)
    old['training'][0]['trials'][0]['evidence_id'] = evidence.training_fact(
        old['training'][0]['question'], old['training'][0]['trials'][0])['id']
    with pytest.raises(ValueError, match='another candidate'):
        evidence.validate_analysis(reply(old), old)


def test_validation_aggregate_cannot_be_relabelled_as_training_evidence():
    context = analysis_context(); result = reply(context)
    fact = context['program_facts'][0]
    result['findings'][0].update(evidence_ids=[fact['id']], observations=[{
        'evidence_id': fact['id'], 'field': ['score'], 'value': .75}])
    checked = evidence.validate_analysis(result, context)
    observation = checked['findings'][0]['observations'][0]
    assert observation['binding']['partition'] == 'validation'
    assert 'question_id' not in observation['binding']
    context['program_facts'][0]['values']['score'] = .5
    with pytest.raises(ValueError, match='fact identity changed'):
        evidence.validate_analysis(result, context)


def test_comparison_keeps_its_validation_version_across_expansion_and_delivery(tmp_path):
    from test_domain_recovery import prepared

    flow, state = prepared(tmp_path, {})
    flow._seal_validation(state)
    original_version = deepcopy(state['validation_version'])

    def compare_candidate(name, attempt):
        candidate = tmp_path / name
        candidate.mkdir()
        (candidate / 'prompt.md').write_text(name, encoding='utf-8')
        candidate_sha256 = identity(candidate)
        state['candidate'] = {'path': str(candidate), 'sha256': candidate_sha256}
        state['candidate_change'] = {'parent_sha256': state['current']['sha256'], 'candidate_sha256': candidate_sha256}
        state['candidate_measurements'] = measurement(state['dataset']['validation'], .5)
        state['attempt'] = attempt
        flow._accept(state)

    compare_candidate('candidate-before-expansion', 1)
    comparison, = [fact for fact in flow._analysis_context(state)['program_facts']
                   if fact['kind'] == 'validation_comparison']
    assert comparison['binding']['validation_version'] == original_version
    assert state['events'][-1]['validation_version'] == original_version

    old_snapshot = flow.store.root / 'validation-versions' / (original_version['sha256'] + '.json')
    original_snapshot = old_snapshot.read_bytes()
    state.update(data_purpose='validation', verified=fixture_questions(13)[12:])
    flow._publish_data(state)
    extended_version = state['validation_version']
    assert extended_version['count'] == original_version['count'] + 1
    assert state['stage'] == 'validate_current' and not state['validation_measurements']
    state['awaiting'] = 'validate_current'
    flow._consume(state, {'measurements': measurement(state['dataset']['validation'], .5)}, 'new-baseline')
    flow.store.save(state)
    state = flow.store.read()

    facts = flow._analysis_context(state)['program_facts']
    assert next(fact for fact in facts if fact['kind'] == 'validation_comparison') == comparison
    validation = next(fact for fact in facts if fact['kind'] == 'validation_summary')
    assert validation['binding']['dataset_sha256'] == extended_version['sha256']
    assert old_snapshot.read_bytes() == original_snapshot

    compare_candidate('candidate-after-expansion', 2)
    state['stage'] = 'frozen'
    flow._deliver(state, {'reason': 'Deliver the measured version.', 'unresolved': [], 'attempted': []})
    report = read_json(flow.store.root / 'delivery.json')
    assert report['validation']['version'] == extended_version
    assert [item['validation_version'] for item in report['attempted']['comparisons']] == [
        original_version, extended_version]

    first_event = next(event for event in state['events'] if event['kind'] == 'acceptance')
    first_event.pop('validation_version')
    assert flow._state_facts(state)['comparisons'][0]['validation_version'] == original_version


def test_candidate_changed_after_measurement_is_not_compared(tmp_path):
    from test_domain_recovery import prepared

    flow, state = prepared(tmp_path, {})
    candidate = flow.store.root / 'versions' / 'candidate'
    candidate.mkdir()
    prompt = candidate / 'prompt.md'
    prompt.write_text('measured version', encoding='utf-8')
    state['candidate'] = {'path': str(candidate), 'sha256': identity(candidate)}
    state['stage'] = 'accept'
    state['candidate_measurements'] = measurement(state['dataset']['validation'], 1)
    incumbent = state['current']
    flow.store.save(state)

    prompt.write_text('different version', encoding='utf-8')

    assert flow.step() == 'plan'
    state = flow.store.read()
    assert state['error'] == 'candidate changed before comparison'
    assert state['current'] == incumbent
    assert not any(item['kind'] == 'acceptance' for item in state['history'])


@pytest.mark.parametrize('fault', ['id', 'value'])
def test_bad_analysis_is_repaired_before_it_reaches_planning(tmp_path, endpoint, fault):
    env, requests, mode = endpoint
    mode.update(bad_analysis_once=fault, retry_errors=True)
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path))
    state = drive(flow, timeout=100)
    assert state['stage'] == 'frozen', state.get('error')
    failures = [e for e in state['events'] if e['kind'] == 'execution_failed']
    assert len(failures) == 1 and failures[0]['operation']['awaiting'] == 'analyze'
    contexts = [json.loads(r['messages'][1]['content']) for r in requests
                if 'failure analyst' in r['messages'][0]['content']]
    assert 'previous_analysis' in contexts[1]['repair']
    assert 'previous_proposal' not in contexts[1]['repair']
    assert contexts[0]['training'] == contexts[1]['training']
    accepted_analysis = next(context['analysis'] for context in archived_contexts(flow, state, 'main')
                             if context['analysis'])
    binding = accepted_analysis['findings'][0]['observations'][0]['binding']
    assert binding['partition'] == 'train'
    assert binding['candidate_sha256'] == contexts[1]['current_candidate_sha256']
    assert binding['candidate_sha256'] != state['current']['sha256']
    assert state['analysis'] is None


def test_scored_answer_paths_match_the_visible_receipt_and_errors_locate_bad_claim():
    context = analysis_context(); result = reply(context)
    trial = context['training'][0]['trials'][0]
    result['findings'][0]['observations'][0].update(
        field=['turns', 0, 'answer'], value=trial['turns'][0]['answer'])
    checked = evidence.validate_analysis(result, context)
    assert checked['findings'][0]['observations'][0]['value'] == 'actual submission'
    result['findings'][0]['observations'].append({
        'evidence_id': trial['evidence_id'], 'field': ['turns', 0, 'absent'], 'value': 'x'})
    with pytest.raises(ValueError, match='finding 0 observation 1 field does not exist'):
        evidence.validate_analysis(result, context)


def test_one_rejection_reports_all_checkable_conflicts_without_echoing_model_text():
    context = analysis_context(); result = reply(context)
    first = result['findings'][0]
    first['observations'][0]['value'] = 1
    first['observations'].append({'evidence_id': first['evidence_ids'][0],
        'field': ['private-model-field'], 'value': 'private-model-value'})
    second = reply(context, correct_trial=True)['findings'][0]
    second['observations'][0]['value'] = 0
    result['findings'].append(second)
    originals = deepcopy((context, result))
    with pytest.raises(ValueError) as caught:
        evidence.validate_analysis(result, context)
    message = str(caught.value)
    assert 'finding 0 observation 0 contradicts' in message
    assert 'finding 0 observation 1 field does not exist' in message
    assert 'finding 1 observation 0 contradicts' in message
    assert 'private-model-field' not in message and 'private-model-value' not in message
    assert (context, result) == originals
    # All observations still need correction before anything is accepted.
    first['observations'][0]['value'] = 0
    first['observations'].pop()
    with pytest.raises(ValueError, match='finding 1 observation 0 contradicts'):
        evidence.validate_analysis(result, context)
    second['observations'][0]['value'] = 1
    assert len(evidence.validate_analysis(result, context)['findings']) == 2


def test_missing_evidence_is_located_and_does_not_hide_other_factual_errors():
    context = analysis_context(); result = reply(context)
    result['findings'][0]['observations'][0]['value'] = 1
    empty = deepcopy(result['findings'][0]); empty.update(evidence_ids=[], observations=[])
    unknown = deepcopy(result['findings'][0])
    unknown['evidence_ids'] = ['private-invented-id']
    result['findings'].extend([empty, unknown])
    with pytest.raises(ValueError) as caught:
        evidence.validate_analysis(result, context)
    message = str(caught.value)
    assert 'finding 0 observation 0 contradicts' in message
    assert 'finding 1 needs nonempty evidence_ids' in message
    assert 'finding 1 needs structured observations' in message
    assert 'finding 2 cites unknown evidence IDs at indices [0]' in message
    assert 'finding 1 cites unknown' not in message
    assert 'private-invented-id' not in message


def test_workflow_status_has_citable_program_evidence(tmp_path):
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    for side, item in zip(('train', 'validation'), analysis_context()['training']):
        row = item['question']; trial = item['trials'][0]
        trial['candidate_sha256'] = state['current']['sha256']
        state['dataset'][side] = [row]
        state[side + '_measurements'] = {row['id']: [trial]}
    context = flow._analysis_context(state)
    progress = next(f for f in context['program_facts'] if f['kind'] == 'workflow_progress')
    assert progress['values'] == context['workflow_progress']
    assert progress['binding']['candidate_sha256'] == state['current']['sha256']
    assert progress['binding']['config_sha256'] == state['config_sha256']
    result = {'summary': 'No comparisons have completed yet.', 'findings': [{
        'problem': 'No measured candidate change yet.', 'hypothesis': 'A justified edit may help.',
        'suggestion': 'Consider improving the baseline.', 'confidence': .8,
        'evidence_ids': [progress['id']], 'observations': [{'evidence_id': progress['id'],
            'field': ['completed_comparisons'], 'value': 0}]}]}
    checked = evidence.validate_analysis(result, context)
    assert checked['findings'][0]['observations'][0]['kind'] == 'workflow_progress'
    result['findings'][0]['observations'][0]['value'] = 1
    with pytest.raises(ValueError, match='finding 0 observation 0 contradicts'):
        evidence.validate_analysis(result, context)


def test_improve_can_use_provided_material_without_granting_runtime_retrieval(tmp_path, monkeypatch):
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    state.update(stage='edit', sources=[{'id': 'manual', 'text': 'Provided organization policy.'}])
    validation = fixture_questions(1)
    validation[0]['turns'][0]['prompt'] = 'private-validation-canary'
    state['dataset']['validation'] = validation
    captured = {}
    monkeypatch.setattr(flow, '_agent', lambda s, role, context, awaiting: captured.update(context))
    flow._dispatch(state)
    assert captured['provided_materials'] == state['sources']
    assert captured['protocol']['external_knowledge'] is False
    assert captured['protocol']['network'] == 'none'
    assert 'private-validation-canary' not in json.dumps(captured)


def test_imported_training_disagreements_are_retained_and_reach_analysis_safely(tmp_path, endpoint):
    env, _, mode = endpoint
    mode['withhold'] = ['q0', 'q11']
    config = fixture_config(tmp_path); declarations = []
    for purpose, rows in [('train', fixture_questions(12)[:6]), ('validation', fixture_questions(12)[6:])]:
        path = tmp_path / (purpose + '.json'); atomic(path, rows)
        declarations.append({'path': str(path), 'purpose': purpose})
    config['data'].update(questions=0, batch_size=4, imports=declarations)
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(configuration(config, base=tmp_path))
    state = drive(flow, timeout=100)
    assert state['stage'] == 'frozen', state.get('error')
    assert len(state['dataset']['train']) == len(state['dataset']['validation']) == 6
    assigned = next(archived_contexts(flow, state, 'analyze'))['training']
    assert len(assigned) == 6 and all(item['trials'] for item in assigned)
    assert assigned[0]['review']['status'] == 'retained_original_train_with_flag'
    assert 'q11' not in {item['question']['id'] for item in assigned}
    assert not state['train_measurements']
    assert {i['status'] for i in state['data_issues']} == {
        'retained_original_train_with_flag', 'retained_original_validation_with_flag'}
    issue = next(i for i in state['data_issues'] if i['id'] == 'q0')
    issue['review'].update(reason='private-validation-detail', issue='private-validation-detail')
    context = flow._training(state)
    assert 'private-validation-detail' not in str(context)
    assert context[0]['review']['status'] == 'retained_original_train_with_flag'
    assert context[0]['review']['issue'] == 'unspecified'
    assert 'q11' not in {item['question']['id'] for item in context}


def test_retained_disputed_training_still_requires_working_scorer(tmp_path, endpoint):
    env, _, mode = endpoint
    mode['withhold'] = ['q0']
    cases = [{'answer': 'good', 'score': 1}, {'answer': 'bad', 'score': 0}]
    mode['scorer_tests'] = {'q0': {'0': cases}}
    rows = fixture_questions(12)
    rows[0]['turns'][0]['scoring'] = {'kind': 'command', 'code': 'def score(answer): return 0.0', 'cases': cases}
    path = tmp_path / 'input.json'; atomic(path, rows)
    config = fixture_config(tmp_path)
    config['data'].update(questions=0, imports=[{'path': str(path), 'purpose': 'pool'}])
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(configuration(config, base=tmp_path))
    state = drive(flow, timeout=100)
    assert state['stage'] == 'incomplete'
    assert 'independently reviewed cases' in state['error']
    assert not list((flow.store.root / 'observations').glob('*.json'))


def test_main_resource_view_keeps_all_jobs_and_marks_unknown_usage():
    events = [{'kind': 'job_completed', 'job': 'a', 'status': 'completed', 'elapsed_s': 2,
               'usage': {'calls': [{'prompt_tokens': 10, 'completion_tokens': 2, 'transport_attempts': 1},
                                    {'prompt_tokens': 20, 'completion_tokens': None}]}},
              {'kind': 'job_completed', 'job': 'b', 'status': 'failed', 'elapsed_s': 5, 'usage': None}]
    original = deepcopy(events); records = resource_records(events)
    assert [r['job'] for r in records] == ['a', 'b']
    assert records[0]['reported_input_tokens'] == 30
    assert records[0]['reported_output_tokens'] is None and records[1]['reported_input_tokens'] is None
    assert events == original
