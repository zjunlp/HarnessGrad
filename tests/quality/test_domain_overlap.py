"""Different case inputs can share boilerplate; true duplicates remain hard constraints."""
from copy import deepcopy
import json

import pytest

from harnessgrad.customization.workflow import data, imports, overlap
from harnessgrad.customization.workflow.contracts import configuration, digest
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import atomic
from test_domain_customization import endpoint, fixture_config, fixture_questions, drive


def similar_cases():
    rows = fixture_questions(3)
    for index, row in enumerate(rows):
        row['turns'][0]['prompt'] = (
            'An independently observed production incident concerns the same monitored service. '
            'Use the supplied first-match operations policy and retain all exact input values. '
            f'Affected users: {index * 100}. Duration: {index + 30} minutes. State its priority.')
        row['turns'].append({'prompt': 'Now give the response target for that same incident, in minutes only.',
                            'scoring': {'kind': 'numeric', 'value': 720 - index * 100,
                                        'absolute_tolerance': 0, 'relative_tolerance': 0}})
    assert data.overlaps(rows[0], rows[1])
    return rows


def independent_reply(groups):
    return {'verdict': 'pass', 'reason': 'The cases supply different incident inputs.',
            'components': [{'id': c['id'], 'groups': [{'ids': [q['id']], 'reason': 'Different case facts.'}
                for q in c['questions']]} for c in overlap.context(groups)['components']]}


def test_similarity_proposal_does_not_merge_different_multiturn_cases():
    rows = similar_cases(); groups = overlap.components(rows)
    with pytest.raises(ValueError, match='cross declared'):
        imports.assign(rows, {'q0': 'train', 'q1': 'validation', 'q2': 'train'}, fraction=.5, seed='x')
    membership = overlap.review(groups, independent_reply(groups))
    result, excluded = imports.assign(rows, {'q0': 'train', 'q1': 'validation', 'q2': 'train'},
                                       fraction=.5, seed='x', reviewed_groups=membership)
    assert not excluded
    assert {r['id'] for r in result['train']} == {'q0', 'q2'}
    assert {r['id'] for r in result['validation']} == {'q1'}
    assert {r['id']: r['turns'] for part in result.values() for r in part} == {r['id']: r['turns'] for r in rows}


@pytest.mark.parametrize('fault', ['missing', 'duplicate', 'unknown', 'uncertain'])
def test_relatedness_review_requires_complete_resolved_coverage(fault):
    groups = overlap.components(similar_cases()); reply = independent_reply(groups)
    cases = reply['components'][0]['groups']
    if fault == 'missing': cases.pop()
    elif fault == 'duplicate': cases.append(cases[0])
    elif fault == 'unknown': cases[0]['ids'] = ['invented-question']
    else: reply['verdict'] = 'uncertain'
    with pytest.raises(ValueError): overlap.review(groups, reply)


@pytest.mark.parametrize('relation', ['exact', 'declared_family'])
def test_reviewer_cannot_separate_hard_relations(relation):
    rows = similar_cases()
    if relation == 'exact': rows[1]['turns'] = deepcopy(rows[0]['turns'])
    else: rows[1]['family'] = rows[0]['family']
    groups = overlap.components(rows)
    with pytest.raises(ValueError, match='cannot split'):
        overlap.review(groups, independent_reply(groups))
    with pytest.raises(ValueError, match='crosses declared|cross declared'):
        imports.assign(rows, {'q0': 'train', 'q1': 'validation', 'q2': 'train'},
                       fraction=.5, seed='x', reviewed_groups={r['id']: r['id'] for r in rows})


def test_semantic_same_case_still_blocks_declared_split_without_repartitioning():
    rows = similar_cases(); groups = overlap.components(rows); reply = independent_reply(groups)
    cases = reply['components'][0]['groups']; cases[0]['ids'].extend(cases.pop()['ids'])
    membership = overlap.review(groups, reply)
    ids = [r['id'] for r in groups[0]]
    purposes = {qid: 'train' for qid in ids}; purposes[ids[-1]] = 'validation'
    with pytest.raises(ValueError, match='cross declared'):
        imports.assign(rows, purposes, fraction=.5, seed='x', reviewed_groups=membership)


def test_relatedness_context_hides_original_ids_answers_categories_and_partition():
    rows = similar_cases(); rows[0]['id'] = 'private-training-id'; rows[0]['category'] = 'private-gold-category'
    rows[0]['turns'][0]['scoring']['answers'] = ['private-reference']
    content = json.dumps(overlap.context(overlap.components(rows)))
    for hidden in ('private-training-id', 'private-gold-category', 'private-reference', 'scoring'):
        assert hidden not in content
    assert 'question-1' in content and 'family-1' in content


def test_import_worker_reviews_fuzzy_relations_and_repairs_missing_ids_before_publication(tmp_path, endpoint):
    env, requests, mode = endpoint; mode.update(bad_overlap_once=True, retry_errors=True)
    rows = fixture_questions(4)
    for row in rows:
        row['turns'][0]['prompt'] = ('This is an independent label processing case from a separate observation. '
            'The common question wording specifies the same operation without making these observations '
            'copies or paraphrases of each other. The operation is deterministic and applies to '
            'the full literal input rather than a class inferred from the surrounding instructions. '
            'Preserve upper and lower case and all characters while producing only the resulting '
            'label without commentary, punctuation, quotation marks or an explanatory preface. '
            'This shared presentation convention does not identify the underlying record or its '
            'relationship to any previously seen input. ' + row['turns'][0]['prompt'])
    assert data.overlaps(rows[0], rows[2])
    config = fixture_config(tmp_path); declarations = []
    for purpose, assigned in [('train', rows[:2]), ('validation', rows[2:])]:
        path = tmp_path / (purpose + '.json'); atomic(path, assigned)
        declarations.append({'path': str(path), 'purpose': purpose})
    config['data'].update(questions=0, batch_size=2, imports=declarations)
    flow = Workflow(tmp_path / 'run', env=env); flow.initialize(configuration(config, base=tmp_path))
    state = drive(flow, timeout=100)
    assert state['stage'] == 'frozen', state.get('error')
    assert len(state['dataset']['train']) == len(state['dataset']['validation']) == 2
    assert state['import_overlap_review']['input_sha256'] == digest(state['import_accepted'])
    contexts = [json.loads(r['messages'][1]['content']) for r in requests
                if 'independent data verifier reviewing possible shared cases' in r['messages'][0]['content']]
    assert len(contexts) == 2 and 'previous_review' in contexts[1]['repair']
    assert not any(e['kind'] == 'imports_review_restarted' for e in state['events'])
    assert any(e['kind'] == 'execution_failed' and e['operation']['awaiting'] == 'review_import_overlap'
               for e in state['events'])
    state['import_accepted'][0]['turns'][0]['prompt'] += ' altered after review'
    with pytest.raises(ValueError, match='changed after relatedness review'):
        flow._publish_imports(state)
