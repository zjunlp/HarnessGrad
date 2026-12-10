"""Executable cases use private verifiers and registered inputs."""

import pytest

from harnessgrad.customization.workflow import data
from harnessgrad.customization.workflow.web_sources import ResearchSources


def file_case(case_id, source='input'):
    return {
        'id': case_id, 'family': case_id, 'category': 'analysis', 'sources': [source],
        'evidence': 'The source supplies the values specified by the user.',
        'case': {'kind': 'files', 'goal': 'Write the source mean.',
                 'inputs': [{'source': source, 'path': 'input.csv'}], 'outputs': ['mean.txt'],
                 'verifier': {'code': 'def score(workdir, reference):\n'
                                      '    return float((workdir / "mean.txt").read_text() == str(reference))\n',
                              'reference': 123}},
    }


def test_case_review_applies_independent_file_reference_and_hides_it_from_public_projection():
    file = file_case('file')
    rows = data.questions([file], sources={'input': {'text': '3,5'}})
    reviews = {'reviews': [
        {'id': 'file', 'family': 'same-source', 'reason': 'Independently calculated mean.',
         'outcome': 'pass', 'file_reference': 4, 'file_tests': [
             {'files': [{'path': 'mean.txt', 'content': '4'}], 'score': 1},
             {'files': [{'path': 'mean.txt', 'content': '5'}], 'score': 0},
         ]},
    ]}
    accepted_file, = data.review_result(rows, reviews)
    assert accepted_file['case']['verifier']['reference'] == 4
    assert file['case']['verifier']['reference'] == 123
    assert accepted_file['family'] == file['family']
    assert 'verifier' not in data.public_question(accepted_file)['case']

    reviews['reviews'][0].pop('file_reference')
    with pytest.raises(ValueError, match='independent file_reference'):
        data.review_result(rows, reviews)


def test_executable_cases_need_registered_inputs_and_do_not_use_text_scoring():
    row = file_case('file')
    with pytest.raises(ValueError, match='source'):
        data.questions([row], sources={})
    assert data.questions([row], sources={'input': {'text': 'data'}}) == [row]
    with pytest.raises(ValueError, match='applies to text QA'):
        data.assert_scoring_protocol([row], {'turn_scoring': [{'kind': 'exact', 'case_sensitive': True}]})


def test_local_binary_source_is_snapshotted_for_native_case_inputs(tmp_path):
    path = tmp_path / 'fixture.nc'
    original = b'\x89HDF\x00binary fixture'
    path.write_bytes(original)
    run_root = tmp_path / 'run'
    source = data.load_source({'id': 'input', 'path': str(path)}, timeout=5, run_root=run_root)
    path.write_bytes(b'changed after snapshot')

    assert source['id'] == 'input' and 'text' not in source
    assert source['artifact']['kind'] == 'file'
    assert ResearchSources(run_root).original(source['artifact']['id']).read_bytes() == original
