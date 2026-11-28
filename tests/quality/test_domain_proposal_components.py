"""Exercise shared proposal selection and the scheduler's measurement boundary."""

import json
from pathlib import Path

import pytest

from harnessgrad.customization.workflow import candidate_proposals
from harnessgrad.customization.workflow.contracts import read_json
from harnessgrad.customization.workflow.engine import Workflow
from test_domain_customization import actor_source, drive, endpoint, fixture_config


def test_improve_selects_shared_proposal_then_reconnects_and_validates(tmp_path, endpoint):
    env, requests, mode = endpoint
    mode.update(proposal_component=True, invalid_selection_once=True)
    config = fixture_config(tmp_path)
    source = Path(config['harness'])
    original = 'Copy the label.'
    (source / 'prompt.md').write_text(original)
    (source / 'agent.py').write_text(actor_source().replace(
        'write_text(label)', 'write_text(label[::-1] if Path(__file__).with_name("prompt.md")'
        '.read_text().startswith("Reverse") else label)'))

    root = tmp_path / 'run'
    workflow = Workflow(root, env=env)
    workflow.initialize(config)
    selected = drive(workflow, stop=lambda state: state['stage'] == 'improve_proposal')
    selection_receipt = read_json(root / 'jobs' / selected['proposal_selection_job'] / 'result.json')
    assert selection_receipt['output']['contract_repairs']
    assert selected['candidate'] is None and selected['attempt'] == 0
    evidence = selected['proposal_request']['feedback']
    assert len(evidence) == 1 and evidence[0]['kind'] == 'failure'

    state = drive(Workflow(root, env=env))
    assert state['stage'] == 'frozen', state['error']
    assert (source / 'prompt.md').read_text() == original
    assert (Path(state['current']['path']) / 'prompt.md').read_text() == 'Reverse the label.'
    assert state['attempt'] == 1
    provenance = state['last_candidate_feedback']['proposal_generation']
    assert provenance['method'] == 'gepa'
    assert provenance['used_evidence_ids'] == [evidence[0]['id']]
    assert state['last_candidate_feedback']['comparison']['adopted'] is True
    proposals = [request for request in requests if 'You generate a candidate proposal' in
                 request['messages'][0]['content']]
    assert len(proposals) == 1
    context = json.loads(proposals[0]['messages'][1]['content'])
    prompt = context['component_prompt']
    assert evidence[0]['id'] in prompt
    assert all(row['turns'][0]['prompt'] not in prompt for row in state['dataset']['validation'])
    assert all(row['turns'][0]['scoring']['answers'][0] not in prompt for row in state['dataset']['train'])
    measures = [request['payload']['sample'] for path in (root / 'jobs').glob('*/request.json')
                if (request := read_json(path))['kind'] == 'measure'
                and request['payload']['candidate']['sha256'] == state['current']['sha256']]
    assert sorted(measures) == ['formal', 'formal']
    candidate_measure = next(event for event in state['events']
                             if event['kind'] == 'acceptance' and event['decision']['adopted'])
    assert candidate_measure['candidate'] == state['current']['sha256']


@pytest.mark.parametrize('method', ['ace', 'skillopt', 'evo_harness'])
def test_component_adapter_calls_existing_stage_and_preserves_file_scope(monkeypatch, method):
    skill = 'skills/weather/SKILL.md'
    files = {'prompt.md': 'Original.'} if method == 'ace' else {skill: 'Original.'}
    seen = []

    class Model:
        def __init__(self, **kwargs):
            assert kwargs['max_calls'] is None and kwargs['deadline'] > 0

        def __call__(self, raw):
            prompt = json.loads(raw)['component_prompt']
            seen.append(prompt)
            if prompt.startswith('[ACE: reflect]'):
                return {'key_insight': 'Check units.', 'bullet_tags': []}
            if prompt.startswith('[ACE: curate]'):
                return {'operations': [{'type': 'ADD', 'section': 'general', 'content': 'Check units.'}]}
            if prompt.startswith('[SkillOpt: failure]'):
                return {'edits': [{'path': skill, 'op': 'append', 'content': 'Check units.'}]}
            if prompt.startswith('[EvoHarness: reflect]'):
                return {'lesson': 'Check units.', 'trigger': 'Conversion', 'evidence': 'Wrong units.',
                        'scope_hint': 'Units'}
            if prompt.startswith('[EvoHarness: compile topic]'):
                return {'skills': [{'path': 'skills/units/SKILL.md', 'name': 'units',
                                    'description': 'For conversions.', 'source_task_ids': ['trial-1'],
                                    'content': 'Check units.'}]}
            pytest.fail('Unexpected shared component operation.')

        def usage(self):
            return {'logical_calls': len(seen)}

    monkeypatch.setattr(candidate_proposals, 'JsonModel', Model)
    request = {'method': method, 'files': files, 'parent_sha256': 'parent', 'goal': 'Improve conversions.',
               'objective': 'Check units.', 'protocol': {'network': 'none'}, 'timeout': 5,
               'feedback': [{'id': 'trial-1', 'kind': 'failure', 'text': 'Wrong units.'}],
               'existing_skill_paths': list(files)}
    output = candidate_proposals.generate(request, env={})
    expected = 'skills/units/SKILL.md' if method == 'evo_harness' else next(iter(files))
    assert [edit['path'] for edit in output['reply']['files']] == [expected]
    assert 'Check units.' in output['reply']['files'][0]['content']
    assert output['provenance']['used_evidence_ids'] == ['trial-1']
    assert output['usage']['logical_calls'] == len(seen)
    if method == 'evo_harness':
        request['existing_skill_paths'].append(expected)  # Existing binary or otherwise excluded file.
        with pytest.raises(candidate_proposals.InvalidProposal):
            candidate_proposals.generate(request, env={})


def test_skillopt_cannot_edit_an_unselected_skill(monkeypatch):
    class Model:
        def __init__(self, **kwargs):
            pass

        def __call__(self, raw):
            return {'edits': [{'path': 'skills/outside.md', 'op': 'append', 'content': 'Check units.'}]}

        def usage(self):
            return {'logical_calls': 1}

    monkeypatch.setattr(candidate_proposals, 'JsonModel', Model)
    request = {'method': 'skillopt', 'files': {'skills/inside.md': 'Original.'},
               'parent_sha256': 'parent', 'goal': 'Improve conversions.', 'objective': 'Check units.',
               'protocol': {}, 'timeout': 5,
               'feedback': [{'id': 'trial-1', 'kind': 'failure', 'text': 'Wrong units.'}]}
    with pytest.raises(candidate_proposals.InvalidProposal, match='out-of-scope'):
        candidate_proposals.generate(request, env={})
