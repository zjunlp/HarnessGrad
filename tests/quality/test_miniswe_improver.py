import json
from pathlib import Path

import pytest

from harnessgrad.improvers import resolver
from methods import cli_improver, editor


def test_miniswe_editor(tmp_path, monkeypatch):
    launcher = tmp_path / 'editor'
    launcher.write_text('#!/bin/sh\necho mini-SWE-agent 2.4.6\n')
    launcher.chmod(0o700)
    monkeypatch.setenv('CODEX_HOME', str(tmp_path / 'unrelated'))
    (tmp_path / 'unrelated').mkdir()
    monkeypatch.delenv('HG_IMPROVER', raising=False)
    monkeypatch.delenv('HG_IMPROVER_ARGS', raising=False)
    entry = dict(name='miniswe', launcher=str(launcher), kind='cli', argv_style='miniswe',
                 model='fixture', base_url='http://localhost/v1', api_key_env='HG_IMPROVER_API_KEY')
    result = resolver.resolve({'default': 'miniswe', 'improvers': {'miniswe': entry}})
    assert result['ok'] and result['version'] == '2.4.6'
    assert result['runtime'] == [str(tmp_path)]
    request = {'improver': result}
    assert cli_improver._cli_argv(request, Path('.'), '--task') == [
        str(launcher), '--improve', '--base-url', 'http://localhost/v1', '--model', 'fixture', '--', '--task']
    env = {'HG_IMPROVER_API_KEY': 'fixture', 'OTHER_KEY': 'unrelated'}
    cli_improver._restrict_env(env, result)
    assert env == {'HG_IMPROVER_API_KEY': 'fixture'}
    result.pop('model')
    with pytest.raises(ValueError):
        cli_improver._cli_argv(request, Path('.'), 'prompt')
    usage = {'input_tokens': 5, 'output_tokens': 2, 'cache_read_tokens': 1, 'total_tokens': 7}
    assert editor.parse_usage_lines('miniswe-usage ' + json.dumps(usage)) == {
        'input': 4, 'output': 2, 'cache_read': 1, 'calls': 1}


@pytest.mark.parametrize('cached', [None, True, -1, 6, '1'])
def test_miniswe_unconfirmed_cache_split_preserves_total(cached):
    line = 'miniswe-usage ' + json.dumps(dict(input_tokens=5, output_tokens=2,
                                               cache_read_tokens=cached, total_tokens=7))
    assert editor.parse_usage_lines(line) is None
    assert editor._cli_usage_observation(line)['total_tokens'] == 7
