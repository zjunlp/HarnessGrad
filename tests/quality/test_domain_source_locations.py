"""Validate citations at case submission and resolve the original source for review."""
import json

import pytest

from eval.service.web_gateway import DownloadedPage
from harnessgrad.customization.workflow import cases, source_evidence, web_sources
from harnessgrad.customization.workflow.research import Research


def test_draft_rejects_incorrect_citations_and_accepts_local_correction(tmp_path):
    location = {'locator': 'content', 'offset': 0, 'length': 4}
    draft = {
        'id': 'fruit', 'category': 'Read sources', 'family': 'fruit-selection',
        'sources': ['provided'],
        'evidence': 'Use the value in the reference.',
        'turns': [{'prompt': 'What fruit is listed?', 'scoring': {
            'kind': 'exact', 'answers': ['Pear'], 'case_sensitive': True,
        }}],
    }
    sources = {'provided': {'text': 'Pear'}}

    def submit(locations):
        row = {**draft, 'source_locations': locations}
        (tmp_path / 'draft.json').write_text(json.dumps(row))
        return cases.read_draft(tmp_path, 'draft.json', purpose='train', sources=sources,
                                protocol={}, run_root=tmp_path, goal='')

    with pytest.raises(ValueError, match='source_locations must reference cited source IDs'):
        submit({'not-cited': [location]})
    with pytest.raises(ValueError, match='question source provided needs locator content'):
        submit({'provided': [{'locator': 'missing'}]})
    assert submit({'provided': [location]})['source_locations'] == {'provided': [location]}


def test_downloaded_html_can_list_sections_and_reuse_a_read_citation(tmp_path, monkeypatch):
    url = 'https://docs.example/guide'
    body = b'<head><title>Guide</title></head><h2>Acoustic methods</h2><p>The pulse travels both ways.</p>'

    def offline_download(self, url, original, deadline, *, proxy):
        original.write_bytes(body)
        return DownloadedPage(200, url, 'text/html', len(body)), []

    monkeypatch.setattr(web_sources.ResearchSources, '_download', offline_download)
    service = Research(tmp_path, env={}, timeout=5)
    source = service.fetch(url)['source']
    source_id = source['id']
    outline = service.read(source)
    section, = outline['sections']
    assert section['title'] == 'Acoustic methods'
    read = service.read(source, section['locator'], length=1000)
    assert 'The pulse travels both ways.' in read['text']
    assert read['citation']['length'] == len(read['text'])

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
    with pytest.raises(ValueError, match='more than once'):
        resolve(question('Suffix.'))
    with pytest.raises(ValueError, match='not found'):
        resolve(question('Invented facts.'))
