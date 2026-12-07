"""Keep plugin design decisions separate from durable execution."""

from pathlib import Path

import pytest

from harnessgrad.customization.workflow import plugin_delivery
from harnessgrad.customization.workflow.contracts import read_json
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.plugins import install, library

from test_domain_customization import measurement
from test_domain_plugin_delivery import (
    compare_candidate, improvement_scores, propose, save_drafts, skill_text, start_workflow, UNIT_CHECK_REF,
)
from test_domain_recovery import decision


def test_saved_drafts_remain_private_until_one_exact_reference_is_selected(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)},
                                 env={'HG_PLUGIN_CATALOG_OFFLINE': '1'})
    names = ('primary-observation', 'alternate-observation')
    drafts = [{'name': name, 'files': [
        {'path': 'SKILL.md', 'content': skill_text(name, f'Use the {name} technique.')},
    ]} for name in names]
    job = 'draft-investigation'
    refs = save_drafts(flow, state, job, drafts)
    assert save_drafts(flow, state, job, drafts) == refs
    assert not install.installed(state['current']['path'])
    assert [row['ref'] for row in library.list_plugins(unit_check_library)] == [UNIT_CHECK_REF]

    state['awaiting'] = 'edit'
    flow._consume(state, {'reply': {'no_change': 'Preserve the alternatives for a later decision.'}}, job)
    assert state['attempt'] == 0 and state['candidate'] is None
    flow.store.save(state)
    flow = Workflow(flow.store.root, env=flow.env)
    state = flow.store.read()
    assert set(state['authored_drafts']) == set(refs)
    assert set(flow._plugin_catalog(state)) >= set(refs)

    propose(flow, state, 'choose-alternative', {'plugin_changes': {'install': [refs[1]], 'remove': []}})
    assert [row['ref'] for row in install.installed(state['candidate']['path'])] == [refs[1]]
    assert set(state['authored_drafts']) == set(refs)
    assert [row['ref'] for row in library.list_plugins(unit_check_library)] == [UNIT_CHECK_REF]


def test_retry_application_replays_exact_proposal_across_restart(tmp_path, unit_check_library, monkeypatch):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)},
                                 env={'HG_PLUGIN_CATALOG_OFFLINE': '1'})
    reply = {'plugin_changes': {'install': [UNIT_CHECK_REF], 'remove': []}}
    state['awaiting'] = 'edit'
    flow._consume(state, {'reply': reply}, 'plugin-proposal', request={'payload': {'context': flow._edit_context(state)}})
    staged = state['pending_plugin_proposal']
    flow.store.save(state)
    original_load = plugin_delivery.load_package
    attempts = []

    def temporarily_unavailable(root, catalog, ref, **options):
        attempts.append((ref, catalog[ref]['sha256']))
        if len(attempts) == 1:
            raise OSError('temporary fixture failure')
        return original_load(root, catalog, ref, **options)

    monkeypatch.setattr(plugin_delivery, 'load_package', temporarily_unavailable)
    assert flow.step() == 'plan'
    flow = Workflow(flow.store.root, env=flow.env)
    state = flow.store.read()
    assert state['pending_plugin_proposal'] == staged
    assert state['failed_operation']['stage'] == 'apply_plugin_proposal'
    context = flow._main_context(state)
    assert {'retry_application', 'reconsider_proposal'} <= set(context['allowed_actions'])
    assert 'retry' not in context['allowed_actions']
    assert context['failed_plugin_proposal'] == reply
    monkeypatch.setattr(flow.store, 'submit', lambda *args, **kwargs: pytest.fail('replayed proposal called a model'))
    flow._decide(state, decision('retry_application'))
    flow.store.save(state)
    assert flow.step() == 'validate_candidate'
    state = flow.store.read()
    assert attempts == [(UNIT_CHECK_REF, staged['packages'][UNIT_CHECK_REF])] * 2
    assert state['attempt'] == 1 and state['candidate_change']['plugin_changes'] == reply['plugin_changes']
    assert 'pending_plugin_proposal' not in state
    receipt = read_json(flow.store.root / 'jobs' / 'plugin-proposal' / 'candidate.json')
    assert receipt['binding']['packages'] == staged['packages']


def test_plugin_conflict_requires_reconsidering_the_proposal(tmp_path, unit_check_library, monkeypatch):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)},
                                 env={'HG_PLUGIN_CATALOG_OFFLINE': '1'})
    reply = {'plugin_changes': {'install': [UNIT_CHECK_REF], 'remove': []}}
    state['awaiting'] = 'edit'
    flow._consume(state, {'reply': reply}, 'plugin-proposal', request={'payload': {'context': flow._edit_context(state)}})

    def conflict(*args):
        raise ValueError('fixture component collision')

    monkeypatch.setattr(flow, '_apply_plugin_change', conflict)
    flow._dispatch(state)
    allowed = flow._main_context(state)['allowed_actions']
    assert 'reconsider_proposal' in allowed and 'retry_application' not in allowed
    flow._decide(state, decision('reconsider_proposal'))
    request = {}
    monkeypatch.setattr(flow, '_agent', lambda s, role, context, awaiting: request.update(role=role, context=context))
    flow._dispatch(state)
    assert request['role'] == 'improve'
    assert request['context']['repair']['previous_proposal'] == reply
    assert request['context']['repair']['error'] == 'fixture component collision'


@pytest.mark.parametrize('action', ['finish', 'improve', 'measure_train'])
def test_main_decides_whether_adopted_version_needs_a_training_run(tmp_path, unit_check_library, monkeypatch, action):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)},
                                 env={'HG_PLUGIN_CATALOG_OFFLINE': '1'})
    propose(flow, state, 'first-change', {'plugin_changes': {'install': [UNIT_CHECK_REF], 'remove': []}})
    state = compare_candidate(flow, state, improvement_scores(state))
    adopted = state['current']
    assert state['stage'] == 'plan' and not state['train_measurements']
    context = flow._main_context(state)
    assert context['completion']['target_met'] and context['completion']['validation_complete']
    assert not context['completion']['training_complete']
    assert {'finish', 'improve', 'measure_train'} <= set(context['allowed_actions'])

    flow._decide(state, decision(action, **({'attempted': [], 'unresolved': []} if action == 'finish' else {})))
    if action == 'finish':
        assert state['stage'] == 'frozen' and state['stop_basis'] == 'target_met'
        assert not state['train_measurements']
        assert (Path(flow.store.root) / 'delivery.json').is_file()
        return
    if action == 'measure_train':
        assert flow._completion(state)['training_pending']
        assert 'finish' not in flow._main_context(state)['allowed_actions']
    requests = []
    monkeypatch.setattr(flow, '_measure', lambda s, side, candidate, awaiting: requests.append(
        (side, candidate, awaiting)))
    flow._dispatch(state)
    assert requests == [('train', adopted, 'train')]
    state['awaiting'] = 'train'
    flow._consume(state, {'measurements': measurement(state['dataset']['train'], 1)}, 'new-training')
    assert flow._completion(state)['training_complete']
    assert state['stage'] == ('analyze' if action == 'improve' else 'plan')


def test_failed_finish_review_can_request_unmeasured_training(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)},
                                 env={'HG_PLUGIN_CATALOG_OFFLINE': '1'})
    propose(flow, state, 'first-change', {'plugin_changes': {'install': [UNIT_CHECK_REF], 'remove': []}})
    scores = improvement_scores(state)
    scores[state['dataset']['validation'][0]['id']][0]['score'] = 0
    state = compare_candidate(flow, state, scores)
    assert state['history'][-1]['adopted'] and not flow._completion(state)['target_met']
    flow._decide(state, decision('finish', attempted=[], unresolved=['The configured target was not met.']))
    assert state['stage'] == 'review_finish'

    flow._failure(state, 'fixture finish reviewer failure', {'awaiting': 'review_finish', 'job': 'review-attempt'})
    assert 'measure_train' in flow._main_context(state)['allowed_actions']
    flow._decide(state, decision('measure_train'))
    assert state['stage'] == 'train' and state['after_train'] == 'plan'
    assert state['error'] is None and state['failed_operation'] is None
    assert 'proposed_finish' not in state
