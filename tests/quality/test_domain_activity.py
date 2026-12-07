"""Offline checks for the private per-job activity journal."""
import json
import os
import stat

from harnessgrad.customization.workflow.activity import current_activity, record_activity


def _records(directory):
    return [json.loads(line) for line in (directory / 'activity.jsonl').read_text('ascii').splitlines()]


def test_activity_is_scoped_and_written_in_order(tmp_path):
    nested = tmp_path / 'nested'
    nested.mkdir()
    assert current_activity() is None
    text = '海洋资料\nResponse with lone surrogate: \ud800'
    with record_activity(tmp_path, env={}) as journal:
        assert current_activity() is journal
        invocation = journal.next_invocation()
        journal.write('model_request', invocation=invocation, name='fixture-model')
        assert _records(tmp_path)[0]['event'] == 'model_request'
        with record_activity(nested, env={}) as other:
            assert current_activity() is other
            other.write('tool_call')
        assert current_activity() is journal
        journal.write('model_reply', invocation=invocation, text=text)
        journal.write('model_request', invocation=journal.next_invocation())

    assert current_activity() is None
    events = _records(tmp_path)
    assert [row['sequence'] for row in events] == [1, 2, 3]
    assert [row['invocation'] for row in events] == [1, 1, 2]
    assert all(row['schema'] == 'harnessgrad.workflow.activity.v1' for row in events)
    assert all(row['timestamp'] > 0 for row in events)
    assert events[1]['text'] == text
    assert _records(nested)[0]['sequence'] == 1
    assert stat.S_IMODE((tmp_path / 'activity.jsonl').stat().st_mode) == 0o600


def test_activity_redacts_configured_credentials_before_serialization(tmp_path):
    short = 'synthetic-token'
    long = 'synthetic-token-with-suffix'
    escaped = 'synthetic-credential"\\海'
    environment = {'HG_CUSTOMIZATION_API_KEY': short, 'HF_TOKEN': long,
                   'FAKE_PASSWORD': escaped, 'HG_MAX_TOKENS': '16000'}
    with record_activity(tmp_path, env=environment) as journal:
        journal.write('model_reply', text=f'{long} {short} {escaped} 16000',
                      payload=[{short: json.dumps(escaped)},
                               {long: json.dumps(escaped, ensure_ascii=False)}])
    saved = _records(tmp_path)[0]
    assert saved['text'] == '<redacted> <redacted> <redacted> 16000'
    assert saved['payload'] == [{'<redacted>': '"<redacted>"'}, {'<redacted>': '"<redacted>"'}]


def test_activity_rejects_symlink_and_recovers_after_a_write_failure(tmp_path, caplog):
    target = tmp_path / 'other.jsonl'
    target.write_text('unrelated record\n')
    journal_path = tmp_path / 'activity.jsonl'
    journal_path.symlink_to(target)
    with record_activity(tmp_path, env={}) as journal:
        journal.write('model_reply', text='private reply')
        journal.write('model_reply', text='private reply')
        assert target.read_text() == 'unrelated record\n'
        journal_path.unlink()
        journal.write('model_reply', text='saved normally')
    assert _records(tmp_path)[0]['sequence'] == 3
    assert _records(tmp_path)[0]['text'] == 'saved normally'
    assert caplog.text.count('Could not record workflow activity') == 1
    assert 'private reply' not in caplog.text


def test_activity_ignores_unserializable_payload_and_keeps_other_events(tmp_path, caplog):
    with record_activity(tmp_path, env={}) as journal:
        journal.write('unserializable', data=object(), text='private reply')
        journal.write('tool_result', result={'saved': True})
    assert [row['event'] for row in _records(tmp_path)] == ['tool_result']
    assert 'Could not record workflow activity (TypeError).' in caplog.text
    assert 'private reply' not in caplog.text


def test_activity_does_not_reuse_sequence_after_partial_append(tmp_path, monkeypatch):
    original_write = os.write
    attempts = 0

    def interrupt_append(fd, data):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return original_write(fd, data[:-1])
        if attempts == 2:
            raise OSError('simulated append error')
        return original_write(fd, data)

    with record_activity(tmp_path, env={}) as journal:
        with monkeypatch.context() as patch:
            patch.setattr(os, 'write', interrupt_append)
            journal.write('model_reply', text='saved before the write error')
        journal.write('tool_result', result={'saved': True})

    assert [(row['sequence'], row['event']) for row in _records(tmp_path)] == [
        (1, 'model_reply'), (2, 'tool_result')]
