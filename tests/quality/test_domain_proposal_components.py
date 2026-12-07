"""The workflow Improve role may propose only plugin changes."""
import json

import pytest

from harnessgrad.customization.workflow import agents
from test_domain_main_repair import Client, ENV


SOURCE_EDIT = {'files': [{'path': 'agent.py', 'content': 'raise SystemExit(0)'}]}
TEXT_PROPOSAL = {'proposal': {'method': 'text-edit-v1', 'paths': ['prompt.md'],
                             'evidence_ids': ['train-1'], 'reason': 'Clarify the instructions.'}}
PLUGIN_CHANGE = {'plugin_changes': {'install': ['weather@1.0.0'], 'remove': []},
                 'hypothesis': 'A plugin can supply weather-specific instructions.'}


@pytest.mark.parametrize('invalid', [SOURCE_EDIT, TEXT_PROPOSAL, {**PLUGIN_CHANGE, **SOURCE_EDIT},
                                    {**PLUGIN_CHANGE, **TEXT_PROPOSAL}],
                         ids=['direct-files', 'text-component', 'files-with-plugins', 'component-with-plugins'])
def test_improve_repairs_replies_that_attempt_to_edit_harness_files(invalid):
    client = Client([invalid, PLUGIN_CHANGE])
    context = {'plugin_options': {'install': [{'ref': 'weather@1.0.0'}], 'remove': []}}

    result = agents.invoke('improve', context, timeout=10, env=ENV, client=client)

    assert result['reply'] == PLUGIN_CHANGE
    assert len(result['contract_repairs']) == 1
    assert len({request['deadline'] for request in client.requests}) == 1
    repair = json.loads(client.requests[1]['messages'][1]['content'])['contract_repair']
    assert repair['previous_reply'] == invalid


def test_improve_accepts_an_explicit_no_change_without_repair():
    reply = {'no_change': 'The available plugins do not address this task.'}
    client = Client([reply])

    result = agents.invoke('improve', {}, timeout=10, env=ENV, client=client)

    assert result['reply'] == reply
    assert len(client.requests) == 1
