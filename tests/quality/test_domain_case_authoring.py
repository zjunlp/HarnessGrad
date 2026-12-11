"""Executable cases use private verifiers and registered inputs."""

from copy import deepcopy
from types import SimpleNamespace

import pytest

from harnessgrad.customization.workflow import data, source_evidence
from harnessgrad.customization.workflow.web_sources import ResearchSources
from test_domain_customization import fixture_questions, fixture_scorer_tests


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


@pytest.mark.parametrize('outcome,pair', list(data.REVIEW_OUTCOMES.items()))
def test_single_outcome_expands_only_the_reviewers_explicit_choice(outcome, pair):
    row = fixture_questions(1)
    raw = {'reviews': [{'id': 'q0', 'family': 'f0', 'reason': 'Source-based review.', 'outcome': outcome,
                        'scorer_tests': fixture_scorer_tests(row[0])}]}
    original = deepcopy(raw)
    result = data.normalize_reviews(raw)
    review, = result['reviews']
    assert (review['verdict'], review['issue']) == pair
    assert raw == original


@pytest.mark.parametrize('fields', [{'outcome': 'reject:none'}, {'outcome': 'uncertain:none'},
    {'outcome': 'pass', 'verdict': 'pass', 'issue': 'none'}, {'outcome': None}])
def test_outcome_contract_cannot_hide_a_conflict_or_infer_an_answer(fields):
    with pytest.raises(ValueError):
        data.normalize_reviews({'reviews': [{'id': 'q0', **fields}]})


def test_joined_review_subject_is_rejected_with_exact_choices():
    rows = fixture_questions(1)
    raw = {'reviews': [{'id': 'q0', 'family': 'f0', 'reason': 'Question checked.',
                       'outcome': 'pass', 'subject': 'question|reference|unspecified',
                       'scorer_tests': fixture_scorer_tests(rows[0])}]}
    corrected = deepcopy(raw)
    corrected['reviews'][0]['subject'] = 'question'
    with pytest.raises(ValueError, match='choose exactly one of question, reference, conversion, scorer'):
        data.review_result(rows, raw, require_controls=True)
    assert data.review_result(rows, corrected, require_controls=True) == rows


def test_binary_source_location_refers_to_the_original_not_the_task_brief(tmp_path, monkeypatch):
    original = tmp_path / 'tides.nc'
    original.write_bytes(b'fixture')
    monkeypatch.setattr(source_evidence, 'ResearchSources',
                        lambda _: SimpleNamespace(original=lambda _: original))
    sources = {'tides': {'artifact': {'kind': 'file', 'id': 'tides'}}}
    row = {**fixture_questions(1)[0], 'sources': ['tides'],
           'source_locations': {'tides': [{'locator': 'station A, variable water_level'}]}}
    data.questions([row], sources=sources)
    assert source_evidence.excerpts([row], sources, run_root=tmp_path, goal='Test range.') == {}

    row['source_locations']['tides'] = [{'locator': 'goal', 'quote': 'Test range.'}]
    data.questions([row], sources=sources)
    with pytest.raises(ValueError, match='locator in the original file'):
        source_evidence.excerpts([row], sources, run_root=tmp_path, goal='Test range.')
