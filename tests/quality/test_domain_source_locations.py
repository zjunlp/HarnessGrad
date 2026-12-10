"""Normalize equivalent generated citation shapes through normal draft validation."""

from copy import deepcopy

import pytest

from eval.service.web_gateway import DownloadedPage
from harnessgrad.customization.workflow import data, data_plan, source_evidence, web_sources
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.tool_runtime import ToolRuntime


def test_single_location_is_normalized_and_incorrect_citations_get_per_question_feedback(tmp_path):
    location = {'locator': 'content', 'offset': 0, 'length': 4}
    draft = {
        'sources': ['provided'],
        'evidence': 'Use the value in the reference.',
        'turns': [{'prompt': 'What fruit is listed?', 'scoring': {
            'kind': 'exact', 'answers': ['Pear'], 'case_sensitive': True,
        }}],
    }
    reply = {'questions': {
        'scenario-1': {**draft, 'source_locations': {'provided': location}},
        'scenario-2': {**draft, 'source_locations': {'not-cited': location}},
        'scenario-3': {**draft, 'source_locations': {'provided': [location]}},
        'scenario-4': {**draft, 'source_locations': {'provided': {'locator': 'missing'}}},
    }}
    original = deepcopy(reply)
    scenarios = [{'id': qid, 'capability': 'Read sources'} for qid in reply['questions']]
    sources = {'provided': {'text': 'Pear'}}

    def validate(row):
        data.questions([row], sources=sources)
        source_evidence.excerpts([row], sources, run_root=tmp_path, goal='')

    accepted, issues = data_plan.bind_drafts(reply, scenarios, validate=validate)

    assert list(accepted) == ['scenario-1', 'scenario-3']
    assert all(row['source_locations'] == {'provided': [location]} for row in accepted.values())
    assert issues == {
        'scenario-2': 'source_locations must reference cited source IDs',
        'scenario-4': 'question source provided needs locator content',
    }
    assert reply == original


def test_downloaded_html_can_list_sections_and_reuse_a_read_citation(tmp_path, monkeypatch):
    url = 'https://docs.example/guide'
    body = b'<head><title>Guide</title></head><h2>Acoustic methods</h2><p>The pulse travels both ways.</p>'

    def offline_download(self, url, original, deadline, *, proxy):
        original.write_bytes(body)
        return DownloadedPage(200, url, 'text/html', len(body)), []

    monkeypatch.setattr(web_sources.ResearchSources, '_download', offline_download)
    job = tmp_path / 'jobs' / 'builder'
    job.mkdir(parents=True)
    tools = ToolRuntime(tmp_path, job, 'build', web_policy={})
    source_id = tools.call('download_file', {'url': url}, timeout=5)['source_id']

    outline = tools.call('read_source', {'source_id': source_id}, timeout=5)
    section, = outline['sections']
    assert section['title'] == 'Acoustic methods'
    args = {'source_id': source_id, 'section': section['locator'], 'length': 1000}
    read = tools.call('read_source', args, timeout=5)
    assert 'The pulse travels both ways.' in read['text']
    assert read['citation']['length'] == len(read['text'])

    source = tools.sources.record(source_id)
    row = {'sources': [source_id], 'source_locations': {source_id: [read['citation']]}}
    resolved = source_evidence.excerpts([row], {source_id: source}, run_root=tmp_path, goal='')
    assert resolved[source_id][0]['text'] == read['text']


def test_registered_plain_text_resolves_an_exact_quote_across_read_chunks(tmp_path, monkeypatch):
    monkeypatch.setattr(web_sources, '_CHUNK_CHARS', 8)
    path = tmp_path / 'derived.txt'
    path.write_text('Prefix. 潮位 rises. Suffix. Suffix.', encoding='utf-8')
    archive = web_sources.ResearchSources(tmp_path)
    with path.open('rb') as stream:
        source = archive.derived(stream, path.name, source_ids=['original'], artifact_ids=['original'],
                                 method='Transcribed a synthetic report.', deadline=None)
    source_id = source['id']
    assert source['artifact']['kind'] == 'text'
    assert archive.outline(source_id)['sections'][0]['locator'] == 'content'
    assert archive.original(source_id).read_bytes() == path.read_bytes()

    def question(quote):
        return {'sources': [source_id], 'source_locations': {source_id: [{'locator': 'content', 'quote': quote}]}}

    def resolve(row):
        return source_evidence.excerpts([row], {source_id: source}, run_root=tmp_path, goal='')

    row = question('潮位 rises.')
    resolved = resolve(row)
    excerpt = resolved[source_id][0]
    assert excerpt['text'] == '潮位 rises.'
    assert excerpt['offset'] == len('Prefix. ')
    trial_sources = Workflow(tmp_path, env={})._draft_sources(
        {'sources': [source], 'draft_source_excerpts': resolved}, trial_rows=[row])
    assert trial_sources[0]['excerpts'][0]['text'] == '潮位 rises.'
    with pytest.raises(ValueError, match='more than once'):
        resolve(question('Suffix.'))
    with pytest.raises(ValueError, match='not found'):
        resolve(question('Invented facts.'))
