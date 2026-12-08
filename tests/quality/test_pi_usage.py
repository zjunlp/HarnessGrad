"""Synthetic native Pi events; no private transcript or model request is used."""
import json

import pytest
from methods import cli_improver, pi_improver

editor = cli_improver.editor


def final(identifier='response-1', *, reason='stop', usage=None, include_usage=True):
    message = {'role':'assistant', 'provider':'fixture', 'model':'fixture-model',
               'api':'openai-completions', 'responseId':identifier, 'stopReason':reason}
    if include_usage:
        message['usage'] = usage if usage is not None else {
            'input':100, 'output':20, 'cacheRead':30, 'cacheWrite':5, 'reasoning':10, 'totalTokens':155}
    return {'type':'message_end','message':message}


def stream(*rows):
    return '\n'.join(json.dumps(row) for row in rows)


def test_final_events_are_counted_without_streaming_or_agent_end_duplicates():
    first, second = final(), final('response-2', reason='length')
    body = stream({'type':'session','id':'fixture-session'},
        {'type':'message_update','usage':first['message']['usage']}, first,
        {'type':'message_update','usage':second['message']['usage']}, second,
        {'type':'agent_end','messages':[first['message'],second['message']]}, {'type':'agent_settled'})
    result = editor._cli_usage_observation(body)
    assert not result['complete'] and result['total_tokens'] is None
    assert result['lower_bounds'] == {'input':210,'output':40,'cache_read':60,'calls':2}
    records = pi_improver.usage_records(body)
    assert all(row[1]['call_count_basis']=='native_assistant_message_end_not_http_request_count' for row in records)


def test_duplicate_response_identity_is_not_added_twice():
    row = final()
    result = editor._cli_usage_observation(stream(row,row))
    assert result['lower_bounds']['calls'] == 1
    assert result['lower_bounds']['output'] == 20
    assert result['total_tokens'] is None and not result['complete']


@pytest.mark.parametrize('reason', ['length','error','aborted'])
def test_rejected_native_turns_keep_reported_usage(reason):
    result = editor._cli_usage_observation(stream(final(reason=reason)))
    assert result['lower_bounds']['calls'] == 1
    assert result['total_tokens'] is None
    assert result['lower_bounds']['output'] == 20


@pytest.mark.parametrize('row', [final(include_usage=False), final(usage={}),
    final(usage={'input':0,'output':0,'cacheRead':0,'cacheWrite':0,'totalTokens':0}),
    final(usage={'input':100,'output':20,'cacheRead':30,'cacheWrite':5,'totalTokens':154})])
def test_absent_or_unreliable_usage_is_unknown_but_response_is_observed(row):
    result = editor._cli_usage_observation(stream(row))
    assert result['lower_bounds']['calls'] == 1
    assert result['total_tokens'] is None
    assert not result['complete']


def test_interrupted_response_preserves_completed_lower_bound_and_unfinished_observation():
    start = {'type':'message_start','message':{key:value for key,value in final()['message'].items() if key!='usage'}}
    result = editor._cli_usage_observation(stream(start,final(),start), capture_complete=False)
    assert result['lower_bounds']['calls'] == 2
    assert result['reported_total_lower_bound'] == 0
    assert result['lower_bounds']['output'] == 20
    assert result['total_tokens'] is None


def test_accounting_updates_method_usage_before_failed_candidate_acceptance(monkeypatch):
    monkeypatch.setattr(editor, '_SPENT', dict(editor._SPENT))
    monkeypatch.setattr(editor, '_PAST_META_USAGE', {'reported_total':0, 'complete':True})
    editor.reset_spent()
    editor._account_cli_observation(stream(final(reason='length')))
    assert editor.spent()['calls'] == 1
    assert editor.method_usage()['total_tokens'] is None
    assert editor.spent()['output'] == 20


@pytest.mark.parametrize('payload', [[1], 'bad', 1, True, None])
def test_non_object_existing_usage_lines_remain_archivable(tmp_path, monkeypatch, payload):
    monkeypatch.setattr(editor, '_method_workspace', lambda: tmp_path)
    body = 'dsh-usage ' + json.dumps(payload)
    names = editor._keep_improver_audit({'transcript':body}, tmp_path/'ask')
    ledger = json.loads((tmp_path/names[1]).read_text())
    assert ledger['records'][0]['status'] == 'malformed'
    assert ledger['usage']['calls'] is None


def test_pi_usage_ledger_retains_native_source_and_call_basis(tmp_path, monkeypatch):
    monkeypatch.setattr(editor, '_method_workspace', lambda: tmp_path)
    names = editor._keep_improver_audit({'transcript':stream(final(reason='length'))}, tmp_path/'ask')
    ledger = json.loads((tmp_path/names[1]).read_text())
    assert ledger['observed_usage']['total_tokens'] is None
    assert ledger['records'][0]['usage_evidence']['raw']['totalTokens'] == 155
    assert ledger['records'][0]['usage_evidence']['fields']['totalTokens'] == 'derived'
    record = ledger['records'][0]
    assert record['event_source'] == 'pi-message-end'
    assert record['usage_evidence']['raw']['reasoning'] == 10
    assert record['call_count_basis'] == 'native_assistant_message_end_not_http_request_count'


def test_native_default_zero_cache_does_not_prove_wire_presence():
    row = final(usage={'input':100,'output':20,'cacheRead':0,'cacheWrite':0,'totalTokens':120})
    result = editor._cli_usage_observation(stream(row))
    assert not result['cache_read_complete'] and result['total_tokens'] is None
    assert result['lower_bounds'] == {'input':0,'output':20,'cache_read':0,'calls':1}


def test_untrusted_usage_extra_text_does_not_enter_ledger(tmp_path, monkeypatch):
    monkeypatch.setattr(editor, '_method_workspace', lambda: tmp_path)
    marker = 'SYNTHETIC_UNTRUSTED_DO_NOT_PUBLISH'
    names = editor._keep_improver_audit({'transcript':'dsh-usage '+json.dumps({'call_count_basis':marker})}, tmp_path/'ask')
    assert marker not in (tmp_path/names[1]).read_text()


def test_zero_normalized_fresh_input_remains_unknown_even_with_positive_cache():
    row = final(usage={'input':0,'output':20,'cacheRead':30,'cacheWrite':0,'totalTokens':50})
    result = editor._cli_usage_observation(stream(row))
    assert not result['input_complete'] and not result['canonical_complete']
    assert result['lower_bounds']['cache_read'] == 30
    assert result['lower_bounds']['output'] == 20
