"""Offline checks for workflow diagnostics and the Pi activity timeline."""
import json
import os
import stat

from harnessgrad.customization.workflow import timeline
from harnessgrad.customization.workflow.activity import _redact, _secret_pattern
from harnessgrad.customization.workflow.runs import Workflow


def test_workflow_errors_and_evaluation_details_redact_configured_secrets(tmp_path):
    short = 'synthetic-token'
    long = 'synthetic-token-with-suffix'
    escaped = 'synthetic-credential"\\海'
    environment = {'HG_CUSTOMIZATION_API_KEY': short, 'HF_TOKEN': long,
                   'FAKE_PASSWORD': escaped, 'HG_MAX_TOKENS': '16000'}
    message = f'{long} {short} {escaped} 16000'
    flow = Workflow(tmp_path, env=environment)
    assert flow.safe_error(ValueError(message)) == '[redacted] [redacted] [redacted] 16000'
    failure = {'error': message, 'details': [{short: json.dumps(escaped)},
                                             {long: json.dumps(escaped, ensure_ascii=False)}]}
    saved = _redact(failure, _secret_pattern(environment))
    assert saved['error'] == '<redacted> <redacted> <redacted> 16000'
    assert saved['details'] == [{'<redacted>': '"<redacted>"'}, {'<redacted>': '"<redacted>"'}]


def test_nested_activity_keeps_job_scope_and_filters_private_fields(tmp_path):
    secret = 'synthetic-key'
    with timeline.bind(tmp_path / 'jobs' / 'build-task', env={'HG_CUSTOMIZATION_API_KEY': secret}, role='build'):
        timeline.record('job', 'started')
        with timeline.bind(tmp_path / 'jobs' / 'fetch-task', role='fetch'):
            timeline.record('web_archive', 'completed', filename='海洋资料.nc',
                            url=f'https://example.org/{secret}/data.nc', source_ids=['data', secret])
        timeline.record('job', 'completed', model=secret, result='private model response')
    timeline.record('job', 'failed')

    path = tmp_path / timeline.FILENAME
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    raw = path.read_text()
    assert secret not in raw and 'private model response' not in raw
    events = list(reversed(timeline.page(tmp_path)['events']))
    assert [(event['job'], event['status']) for event in events] == [
        ('build-task', 'started'), ('fetch-task', 'completed'), ('build-task', 'completed')]
    assert events[1]['fields'] == {'role': 'fetch', 'filename': '海洋资料.nc', 'source_ids': ['data']}
    assert events[2]['fields'] == {'role': 'build'}


def test_interrupted_timeline_write_marks_run_incomplete_and_later_events_survive(tmp_path, monkeypatch, caplog):
    original_write = os.write
    partial = False

    def interrupt_append(fd, data):
        nonlocal partial
        if not partial:
            partial = True
            return original_write(fd, data[:10])
        raise OSError('private worker detail')

    with timeline.bind(tmp_path, env={}):
        timeline.record('job', 'started')
        with monkeypatch.context() as patch:
            patch.setattr(os, 'write', interrupt_append)
            timeline.record('pi_activity', 'started')
            timeline.record('pi_activity', 'completed')
        timeline.record('job', 'completed')

    page = timeline.page(tmp_path)
    assert page['incomplete'] is True
    assert [(event['event'], event['status']) for event in page['events']] == [
        ('job', 'completed'), ('job', 'started')]
    assert caplog.text.count('Could not record customization timeline') == 1
    assert 'private worker detail' not in caplog.text
