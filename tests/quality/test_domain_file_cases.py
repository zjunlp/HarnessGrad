import pytest

from eval.verification.verifier import _verify
from harnessgrad.customization.workflow import case_files, grading, runtime_contract
from harnessgrad.customization.workflow.web_sources import ResearchSources


def file_case(source_id='observations'):
    return {'id': 'monthly', 'case': {
        'kind': 'files', 'goal': 'Summarize the monthly observations.',
        'inputs': [{'source': source_id, 'path': 'inputs/observations.nc'}],
        'outputs': ['monthly.csv', 'figures/monthly.png'],
        'verifier': {'reference': {'fixture': '2026-01,15.2\n'}, 'code': '''
def score(workdir, reference):
    assert (workdir / 'inputs' / 'observations.nc').read_bytes() == b'CDF\\x01'
    matches = (workdir / 'monthly.csv').read_text() == reference['fixture']
    renders = (workdir / 'figures' / 'monthly.png').read_bytes() == b'PNG'
    return {'score': float(matches and renders), 'checks': [
        {'requirement': 'monthly_values', 'passed': matches},
        {'requirement': 'plot', 'passed': renders},
    ]}
'''},
    }}


def test_file_case_restores_pinned_data_and_scores_actual_artifacts(tmp_path):
    asset = tmp_path / 'observations.nc'
    asset.write_bytes(b'CDF\x01')
    archive = ResearchSources(tmp_path / 'run')
    record = archive.snapshot(asset)
    sources = {'observations': {**record, 'id': 'observations'}}
    row = file_case()
    case_files.validate(row['case'], sources=sources)
    asset.write_bytes(b'unsnapshotted host changes')
    declaration = case_files.compile_case(row, root=tmp_path / 'run', sources=sources)
    step, = declaration['steps']
    assert 'reference' not in repr(step['task'])
    assert 'scoring' not in step
    assert step['task']['submission'] == {'kind': 'files', 'paths': declaration['outputs']}
    assert declaration['binding'] == {'observations': record['artifact']['sha256']}

    workdir = tmp_path / 'evaluation' / 'task'
    (workdir / 'inputs').mkdir(parents=True)
    (workdir / 'inputs' / 'observations.nc').write_bytes(b'actor changed this copy')
    (workdir / 'monthly.csv').write_text('2026-01,15.2\n')
    (workdir / 'figures').mkdir()
    (workdir / 'figures' / 'monthly.png').write_bytes(b'PNG')

    # The same native verifier keeps the check offline even if the actor has a network.
    verdict = _verify(workdir, step['verifier'], '', sandbox=True, timeout_s=10, env={'kind': 'files'})
    assert verdict['score'] == 1, verdict
    assert verdict['evidence']['reason'] == 'requirements_met'
    assert verdict['evidence']['checks'] == [{'requirement': 'monthly_values', 'passed': True},
                                            {'requirement': 'plot', 'passed': True}]
    assert not (workdir / 'answer.txt').exists()

    (workdir / 'monthly.csv').unlink()
    verdict = _verify(workdir, step['verifier'], '', sandbox=True, timeout_s=10, env={'kind': 'files'})
    assert verdict['score'] == 0, verdict
    assert verdict['evidence']['missing_outputs'] == ['monthly.csv']

    (workdir / 'monthly.csv').symlink_to(asset)
    verdict = _verify(workdir, step['verifier'], '', sandbox=True, timeout_s=10, env={'kind': 'files'})
    assert verdict['score'] == 0, verdict
    assert verdict['evidence']['invalid_outputs'] == ['monthly.csv']


def test_dialogue_turns_compile_as_file_steps_without_public_scores(tmp_path):
    row = {'id': 'private-id', 'turns': [
        {'prompt': 'How many observations?', 'scoring': {'kind': 'numeric', 'value': 17}},
        {'prompt': 'What is the unit?', 'scoring': {'kind': 'exact', 'answers': ['Celsius']}},
    ]}
    plan = case_files.compile_case(row, root=tmp_path, sources={})
    assert plan['outputs'] == ['answer.txt']
    assert plan['setup'] == {'files': []}
    first, second = plan['steps']
    assert first['task']['goal'] == row['turns'][0]['prompt']
    assert first['scoring'] is row['turns'][0]['scoring']
    assert second['scoring'] is row['turns'][1]['scoring']
    assert second['verifier']['expected'] is None
    dialogue = [{'role': 'user', 'content': first['task']['goal']}, {'role': 'assistant', 'content': '17'}]
    rendered = runtime_contract.with_dialogue(second['task'], dialogue)
    assert rendered['task_id'] == second['task']['task_id']
    assert rendered['submission'] == {'kind': 'text'}
    assert set(rendered) == {'task_id', 'goal', 'submission'}
    assert runtime_contract.decode_goal(rendered['goal']) == (dialogue, row['turns'][1]['prompt'])
    assert 'private-id' not in repr(rendered)


def test_file_case_controls_run_actual_checker_and_preserve_unmeasured(tmp_path):
    asset = tmp_path / 'observations.nc'
    asset.write_bytes(b'CDF\x01')
    root = tmp_path / 'run'
    source = ResearchSources(root).snapshot(asset)
    sources = {'observations': {**source, 'id': 'observations'}}
    row = file_case()
    files = [{'path': 'monthly.csv', 'content': '2026-01,15.2\n'},
             {'path': 'figures/monthly.png', 'content_b64': 'UE5H'}]
    bad_files = [{**files[0], 'content': '2026-01,99.0\n'}, files[1]]
    tests = [{'files': files, 'score': 1}, {'files': bad_files, 'score': 0}]
    assert case_files.check_controls(row, tests, root=root, sources=sources, timeout=10) == {
        'id': 'monthly', 'cases': 2, 'kind': 'files'}

    row['case']['verifier']['code'] = 'def score(workdir, reference):\n    raise ValueError("test failure")'
    with pytest.raises(grading.CalibrationControlIssue, match='exited without a score') as failed:
        case_files.check_controls(row, tests, root=root, sources=sources, timeout=10)
    assert failed.value.code == 'scorer_process_failed'


def test_file_case_rejects_escaping_paths_and_changed_input(tmp_path):
    row = file_case()
    row['case']['outputs'] = ['../escape']
    with pytest.raises(ValueError, match='relative workdir paths'):
        case_files.validate(row['case'])
    row['case']['outputs'] = ['inputs']
    with pytest.raises(ValueError, match='must not overlap'):
        case_files.validate(row['case'])

    root = tmp_path / 'run'
    asset = tmp_path / 'observations.nc'
    asset.write_bytes(b'CDF\x01')
    archive = ResearchSources(root)
    record = archive.snapshot(asset)
    archived = archive.original(record['id'])
    archived.chmod(0o600)
    archived.write_bytes(b'changed since archive')
    with pytest.raises(ValueError, match='input changed'):
        case_files.compile_case(file_case(), root=root, sources={'observations': record})
