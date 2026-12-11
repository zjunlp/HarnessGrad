"""Offline coverage of the operator's read-only research library."""

import json

import pytest

from console.customization import sources
from harnessgrad.customization.workflow import timeline
from harnessgrad.customization.workflow.store import atomic
from harnessgrad.customization.workflow.web_sources import ResearchSources


def _block(record, label):
    return next(block for block in record['blocks']
                if (block['label']['en'] if isinstance(block['label'], dict) else block['label']) == label)


def _links(record):
    return {(item['section'], item['id']) for item in record['links']}


def _archive(root, *, suffix='a', filename='guide.html', kind='html', encoding='utf-8'):
    archive_id = 'web-' + suffix * 32
    folder = root / archive_id
    folder.mkdir(parents=True)
    artifact = {'id': archive_id, 'kind': kind, 'filename': filename, 'encoding': encoding}
    source = {'id': archive_id, 'title': 'Water level manual', 'artifact': artifact}
    atomic(folder / 'record.json', source)
    return source, folder


def test_query_links_only_matching_requests_and_acquisition_keeps_transfers_and_redirects(tmp_path):
    target = 'https://data.example/query?token=private-source-token'
    final = 'https://archive.example/manual?access=another-private-token'
    source, folder = _archive(tmp_path / 'research-sources')
    source.update(origin=target, web={'final_url': final, 'redirects': [target], 'network_route': 'proxy',
                                      'status': 200, 'bytes': 1024, 'content_type': 'text/html'})
    (folder / 'guide.html').write_text('<script>unsafe markup</script>')
    atomic(folder / 'document' / 'index.json', {
        'sections': [{'locator': 'section-1', 'title': 'Datum', 'level': 1}],
        'links': [{'title': 'Appendix', 'url': 'https://archive.example/appendix#detail'}],
    })
    (folder / 'document' / 'section-1.txt').write_text('Water levels use the local datum.')
    jobs = {
        'search-a': {'kind': 'search', 'status': 'completed', 'parent': 'builder',
                     'inputs': {'query': 'local datum',
                                'search_service': {'provider': 'zhipu', 'engine': 'search_pro_quark'}},
                     'result': {'results': [
                         {'title': 'Datum reference', 'url': target + '#local', 'content': 'Reference datum notes.'},
                         {'title': 'A distinct search match', 'url': 'https://data.example/query?edition=other'},
                         {'title': 'Private result', 'url': 'https://who:private-password@ignored.example/'},
                     ]}},
        'direct': {'kind': 'fetch', 'status': 'failed', 'inputs': {'url': target, 'use_proxy': False},
                   'error': 'Could not connect.', 'started_at': 1, 'finished_at': 3},
        'proxy': {'kind': 'fetch', 'status': 'completed', 'inputs': {'url': target, 'use_proxy': True},
                  'result': {'source_id': source['id'], 'network_route': 'proxy'}, 'started_at': 4, 'finished_at': 6},
        'builder': {'kind': 'build', 'status': 'completed'},
    }
    state = {'work': jobs, 'sources': [source]}
    timeline.record('web_connect', 'failed', directory=tmp_path, job='direct', url=target, route='direct')
    timeline.record('web_download', 'completed', directory=tmp_path, job='proxy', url=final, route='proxy',
                    bytes_received=1024, bytes_total=1024)
    timeline.record('web_response', 'completed', directory=tmp_path, job='another-job', status_code=999)

    listed = {row['id']: row for row in sources.rows(tmp_path, state)}
    assert set(listed) == {'search-a', 'direct', source['id']}
    assert listed['search-a']['role'] == 'build'
    assert listed['search-a']['subtitle'].endswith('(Search-Pro-Quark)')
    assert listed['search-a']['tag']['en'] == '3 results, 1 with acquired sources'
    assert listed['direct']['tag']['en'] == 'Direct · Later acquired'
    assert all('blocks' not in row for row in listed.values())
    query = sources.detail(tmp_path, state, 'search-a')
    matching, distinct, private = _block(query, 'Search results')['rows']
    assert matching[1:5] == ['https://data.example/query', 'Reference datum notes.', 2, 1]
    assert matching[5]['id'] == source['id']
    assert distinct[3:] == [0, 0, None]
    assert private[1] is None
    assert ('sources', 'direct') in _links(query)

    acquired = sources.detail(tmp_path, state, source['id'])
    assert sources.detail(tmp_path, state, 'proxy') == acquired
    assert ('sources', 'search-a') in _links(acquired)
    assert ('activity', 'proxy') in _links(acquired)
    assert _block(acquired, 'Datum')['text'] == 'Water levels use the local datum.'
    assert [item[0]['id'] for item in _block(acquired, 'Fetch and load attempts')['rows']] == ['direct', 'proxy']
    phases = _block(acquired, 'Network and archive events')['rows']
    assert [item[0]['id'] for item in phases] == ['direct', 'proxy']
    assert phases[1][7:9] == [1024, 1024]
    assert [1, 'https://data.example/query'] in _block(acquired, 'Observed redirect history')['rows']

    failed = sources.detail(tmp_path, state, 'direct')
    assert ('sources', source['id']) in _links(failed)
    assert _block(failed, 'Fetch and load attempts')['rows'][0][-1] == 'Could not connect.'
    rendered = json.dumps([listed, query, acquired, failed])
    for private_text in ('private-source-token', 'another-private-token', 'private-password', 'unsafe markup'):
        assert private_text not in rendered


def test_user_references_and_derived_evidence_link_to_current_and_historical_citations(tmp_path):
    local = tmp_path / 'operators' / 'readings.csv'
    local.parent.mkdir()
    local.write_text('station,depth\nstation-a,32\n', encoding='utf-16')
    archive = ResearchSources(tmp_path)
    original = {**archive.snapshot(local), 'id': 'depth-table'}
    pointer = tmp_path / 'selected.csv'
    pointer.write_bytes(b'\r\n32\r\n')
    with pointer.open('rb') as data:
        derived = archive.derived(data, 'selected.csv', source_ids=['depth-table'],
                                  artifact_ids=[original['artifact']['id']],
                                  method='Select the row for station A.', deadline=None)
    sid = derived['id']
    positions = {sid: [{'locator': 'content', 'offset': 1, 'length': 2}]}
    state = {
        'config': {'goal': 'Determine the station depth.', 'sources': [{'id': 'depth-table', 'path': str(local)}]},
        'sources': [original, derived, {'id': 'task-brief', 'title': 'Task brief', 'text_from': 'goal'},
                    {'id': 'note', 'title': 'Operator note', 'text': 'The full record is required.', 'sha256': 'new'}],
        'drafts': {'depth': {'revision': 3, 'version': 'case-3',
                             'row': {'sources': [sid], 'source_locations': positions}}},
        'draft_history': {'depth': [
            {'revision': 1, 'version': 'case-1', 'sources': [sid], 'source_locations': positions},
            {'revision': 2, 'version': 'case-2', 'sources': ['note'], 'source_versions': {'note': 'old'}},
        ]},
        'dataset': {'train': [{'id': 'published', 'sources': ['depth-table'],
                               'source_locations': {'depth-table': [{'locator': 'rows 2 to 3'}]},
                               'case': {'inputs': [{'source': 'depth-table', 'path': 'measurements.csv'}]}}]},
    }
    local.write_text('Local file edited after archival.')
    original_record = sources.detail(tmp_path, state, 'depth-table')
    assert original_record['status'] == 'acquired' and original_record['kind'] == 'reference'
    assert original_record['purpose'] == 'cited' and original_record['tag']['en'] == '2 citing cases'
    assert _block(original_record, 'Read-only text preview')['text'] == 'station,depth\nstation-a,32\n'
    assert str(local.parent) not in json.dumps(original_record)
    assert {('tasks', 'depth@3'), ('tasks', 'depth@1'), ('tasks', 'published')} <= _links(original_record)
    uses = _block(original_record, 'Cases citing this source')['rows']
    assert any(item[2] == 'rows 2 to 3' for item in uses)
    assert any(item[2] == 'measurements.csv' for item in uses)
    assert _block(original_record, 'Derived evidence')['rows'][0][0]['id'] == sid

    analysis = sources.detail(tmp_path, state, sid)
    assert analysis['kind'] == 'analysis' and analysis['tag']['en'] == '1 citing case'
    assert _block(analysis, 'Analysis method')['text'] == 'Select the row for station A.'
    assert _block(analysis, 'Input sources')['rows'][0][0]['id'] == 'depth-table'
    assert {entry[-1] for entry in _block(analysis, 'Cases citing this source')['rows']} == {'32'}
    assert _block(sources.detail(tmp_path, state, 'task-brief'),
                  'Read-only text preview')['text'] == state['config']['goal']
    assert 'purpose' not in sources.detail(tmp_path, state, 'note')


def test_list_does_not_open_artifacts_and_ids_cannot_read_paths(tmp_path, monkeypatch):
    registered, _ = _archive(tmp_path / 'research-sources')
    state = {
        'sources': [registered],
        'config': {'sources': [{'id': 'pending', 'path': '/private/run/source.txt'}]},
        'work': {'pending': {'kind': 'search', 'status': 'running', 'inputs': {'query': 'depth'}}},
    }

    def unexpected_read(*args, **kwargs):
        pytest.fail('the library attempted an unregistered file read')

    monkeypatch.setattr(sources, 'read_json', unexpected_read)
    monkeypatch.setattr(sources, 'safe_open', unexpected_read)
    monkeypatch.setattr(timeline, 'events', unexpected_read)
    listed = {row['id']: row for row in sources.rows(tmp_path, state)}
    assert set(listed) == {registered['id'], 'pending', 'job@pending'}
    assert listed['pending']['title'] == 'source.txt'
    assert sources.detail(tmp_path, state, 'job@pending')['title'] == 'depth'
    assert sources.detail(tmp_path, state, '../private/run/source.txt') is None


def test_replaced_reference_does_not_claim_original_search_hit(tmp_path):
    previous = {'id': 'guide', 'url': 'https://docs.example/guide'}
    current = {'id': 'guide', 'text': 'Replacement guide.'}
    state = {
        'config': {'sources': [previous]},
        'reference_replacements': {'guide': current},
        'sources': [{'id': 'guide', 'title': 'Guide', 'text': current['text'], 'origin': 'provided text'}],
        'work': {
            'load-web': {'kind': 'reference', 'status': 'completed', 'inputs': {'source': previous},
                         'result': {'source_id': 'guide'}, 'started_at': 1, 'finished_at': 2},
            'load-text': {'kind': 'reference', 'status': 'completed', 'inputs': {'source': current},
                          'result': {'source_id': 'guide'}, 'started_at': 3, 'finished_at': 4},
            'search': {'kind': 'search', 'status': 'completed', 'inputs': {'query': 'Guide'},
                       'result': {'results': [{'url': previous['url']}]}},
        },
    }
    source = sources.detail(tmp_path, state, 'guide')
    assert ('sources', 'search') not in _links(source)
    search = sources.detail(tmp_path, state, 'search')
    assert _block(search, 'Search results')['rows'][0][3:] == [1, 0, None]
    assert ('sources', 'load-web') in _links(search)
    assert sources.detail(tmp_path, state, 'load-web')['id'] == 'load-web'
    assert sources.detail(tmp_path, state, 'load-text')['id'] == 'guide'


@pytest.mark.parametrize('symlink_component', ['archive', 'directory', 'record', 'text', 'hardlink'])
def test_preview_refuses_untrusted_archive_links(tmp_path, symlink_component):
    root = tmp_path / 'run'
    root.mkdir()
    archive = root / 'research-sources'
    if symlink_component == 'archive':
        external = tmp_path / 'other-archive'
        source, folder = _archive(external, filename='evidence.txt', kind='text')
        archive.symlink_to(external, target_is_directory=True)
        (folder / 'evidence.txt').write_text('DO NOT SHOW')
    else:
        source, folder = _archive(archive, filename='evidence.txt', kind='text')
        outside = tmp_path / 'outside.txt'
        outside.write_text('DO NOT SHOW')
        if symlink_component == 'directory':
            external = tmp_path / 'external'
            folder.rename(external)
            folder.symlink_to(external, target_is_directory=True)
            (external / 'evidence.txt').write_text('DO NOT SHOW')
        elif symlink_component == 'record':
            (folder / 'record.json').rename(outside)
            (folder / 'record.json').symlink_to(outside)
            (folder / 'evidence.txt').write_text('DO NOT SHOW')
        elif symlink_component == 'text':
            (folder / 'evidence.txt').symlink_to(outside)
        else:
            (folder / 'evidence.txt').hardlink_to(outside)
    rendered = sources.detail(root, {'sources': [source]}, source['id'])
    assert _block(rendered, 'Read-only text preview')['text']['en'] == 'The registered file preview is unavailable.'
    assert 'DO NOT SHOW' not in json.dumps(rendered)


def test_preview_only_reads_matching_archive_metadata_and_supported_types(tmp_path):
    external = tmp_path / 'verified-operator-archive'
    source, folder = _archive(external, filename='note.txt', kind='text')
    (folder / 'note.txt').write_text('Archived note.')
    (folder / 'unknown.txt').write_text('Unregistered file belongs outside this view.')
    state = {'sources': [source]}
    assert _block(sources.detail(tmp_path, state, source['id'], archive_root=external),
                  'Read-only text preview')['text'] == 'Archived note.'
    corrupted = {**source, 'artifact': {**source['artifact'], 'filename': 'unknown.txt'}}
    rendered = sources.detail(tmp_path, {'sources': [corrupted]}, source['id'], archive_root=external)
    assert 'Unregistered file belongs outside this view.' not in json.dumps(rendered)

    binary, _ = _archive(external, suffix='b', filename='record.bin', kind='file', encoding=None)
    result = sources.detail(tmp_path, {'sources': [binary]}, binary['id'], archive_root=external)
    assert _block(result, 'Read-only text preview')['text']['en'] == 'This file has no text preview.'


def test_html_uses_prebuilt_text_and_never_follows_section_traversals(tmp_path):
    source, folder = _archive(tmp_path / 'research-sources')
    (folder / 'guide.html').write_text('<p>Raw markup should remain unopened.</p>')
    atomic(folder / 'document' / 'index.json', {'sections': [
        {'locator': '../hidden', 'title': 'Traversal'},
        {'locator': 'section-1', 'title': 'Broken section'},
    ]})
    (folder / 'hidden.txt').write_text('Stored private text.')
    state = {'sources': [source]}
    before = sorted(path.relative_to(tmp_path) for path in tmp_path.rglob('*'))
    data = sources.detail(tmp_path, state, source['id'])
    after = sorted(path.relative_to(tmp_path) for path in tmp_path.rglob('*'))
    assert before == after
    section, target = _block(data, 'Document sections')['rows'][0]
    assert section == 'section-1' and target['label'] == 'Broken section'
    assert sources.detail(tmp_path, state, target['id'])['id'] == target['id']
    assert 'Raw markup should remain unopened' not in json.dumps(data)
    assert 'Stored private text' not in json.dumps(data)


def _next_link(record, label):
    return next((item['id'] for item in record.get('links', ())
                 if isinstance(item['label'], dict) and item['label']['en'] == label), None)


def test_archived_text_pages_keep_unicode_and_normalized_newlines(tmp_path, monkeypatch):
    monkeypatch.setattr(sources, '_PREVIEW_BYTES', 64)
    monkeypatch.setattr(sources, '_PREVIEW_LINES', 2)
    source, folder = _archive(tmp_path / 'research-sources', filename='text.csv', kind='text', encoding='utf-16')
    text = '一,🌊\r\n二,🧭\r\n' + '深度' * 18 + '\r\n结束'
    (folder / 'text.csv').write_bytes(text.encode('utf-16'))
    state = {'sources': [source]}
    detail = sources.detail(tmp_path, state, source['id'])
    collected = []
    target_ids = []
    while True:
        content = _block(detail, 'Read-only text preview')['text']
        assert len(content.encode('utf-8')) <= 64
        assert content.count('\n') <= 2
        collected.append(content)
        if (target := _next_link(detail, 'Next text page')) is None:
            break
        assert target not in target_ids
        target_ids.append(target)
        detail = sources.detail(tmp_path, state, target)
        assert detail['id'] == target
        assert _next_link(detail, 'Back to source') == source['id']
    assert collected[0] == '一,🌊\n二,🧭\n'
    assert len(collected) > 2
    assert ''.join(collected) == text.replace('\r\n', '\n')
    assert _next_link(detail, 'Previous text page') == target_ids[-2]

    changed = {**source, 'id': 'different-source'}
    assert sources.detail(tmp_path, {'sources': [changed]}, target_ids[0]) is None
    invalid_locator = target_ids[0].replace('@content@', '@record.json@')
    invalid_page = target_ids[0].rsplit('@', 1)[0] + '@0'
    assert _block(sources.detail(tmp_path, state, invalid_locator),
                  'Read-only text preview')['text'] == sources._FILE_UNAVAILABLE
    assert sources.detail(tmp_path, state, invalid_page) is None


def test_inline_text_uses_bound_preview_links_and_rejects_replaced_versions(tmp_path, monkeypatch):
    monkeypatch.setattr(sources, '_PREVIEW_BYTES', 32)
    source = {'id': 'note', 'title': 'Note', 'text': '0123456789', 'sha256': 'old'}
    state = {'sources': [source]}
    detail = sources.detail(tmp_path, state, 'note')
    target = _next_link(detail, 'Next text page')
    assert _block(detail, 'Read-only text preview')['text'] == '01234567'
    assert _block(sources.detail(tmp_path, state, target), 'Read-only text preview')['text'] == '89'
    assert sources.detail(tmp_path, {'sources': [{**source, 'sha256': 'new'}]}, target) is None


def test_html_sections_are_read_when_selected_and_huge_outline_has_sequential_links(tmp_path, monkeypatch):
    source, folder = _archive(tmp_path / 'research-sources')
    document = folder / 'document'
    index = {'sections': [{'locator': 'section-1', 'title': 'First'},
                          {'locator': 'section-2', 'title': 'Second'}], 'links': []}
    atomic(document / 'index.json', index)
    (document / 'section-1.txt').write_text('Opening remarks.')
    (document / 'section-2.txt').write_text('Longer second section.')
    state = {'sources': [source]}
    detail = sources.detail(tmp_path, state, source['id'])
    assert not any(part['label'] == 'Second' for part in detail['blocks'])
    _, second = _block(detail, 'Document sections')['rows'][1]
    assert _block(sources.detail(tmp_path, state, second['id']), 'Second')['text'] == 'Longer second section.'

    monkeypatch.setattr(sources, '_PREVIEW_BYTES', 64)
    detail = sources.detail(tmp_path, state, source['id'])
    assert _block(detail, 'Document sections')['text']['en'].startswith('This outline is too large')
    assert _next_link(detail, 'Next document section') == second['id']
    section = sources.detail(tmp_path, state, second['id'])
    assert _block(section, 'section-2')['text'] == 'Longer second se'
    assert _block(sources.detail(tmp_path, state, _next_link(section, 'Next text page')),
                  'section-2')['text'] == 'ction.'
    invalid = second['id'].replace('@section-2@', '@../record@')
    assert _block(sources.detail(tmp_path, state, invalid), 'Read-only text preview')['text'] == sources._FILE_UNAVAILABLE


def test_later_acquisition_is_indexed_once_for_many_same_url_failures(tmp_path, monkeypatch):
    source = {'id': 'source', 'title': 'Acquired reference', 'text': 'Known text.'}
    url = 'https://example.com/reference'
    work = {
        f'failed-{i}': {'kind': 'fetch', 'status': 'failed', 'inputs': {'url': url},
                        'started_at': i, 'finished_at': i + 1}
        for i in range(100)
    }
    work['recovered'] = {'kind': 'fetch', 'status': 'completed', 'inputs': {'url': url},
                         'started_at': 50, 'result': {'source_id': 'source'}}
    checked = 0
    original = sources._Library.acquired_source

    def count(self, job):
        nonlocal checked
        checked += 1
        return original(self, job)

    monkeypatch.setattr(sources._Library, 'acquired_source', count)
    listed = list(sources.rows(tmp_path, {'sources': [source], 'work': work}))
    assert checked <= len(work) * 2
    failed = [item for item in listed if item['status'] == 'failed']
    assert sum('Later acquired' in item['tag']['en'] for item in failed) == 50


@pytest.mark.parametrize(('operation', 'route'), [('fetch', 'proxy'), ('reference', 'direct')])
def test_live_network_progress_reads_current_event_during_worker_request(tmp_path, monkeypatch, operation, route):
    from console.customization import network_progress
    from eval.service.web_gateway import DownloadedPage
    from harnessgrad.customization.workflow import web_sources
    from harnessgrad.customization.workflow.research import worker

    job = tmp_path / 'jobs' / 'fetch-job'
    atomic(job / 'started.json', {'at': 1})
    url = 'https://docs.example/reference?token=private-fixture'
    seen = []

    def read_progress(event, status, **known):
        saved = network_progress.current(tmp_path, job.name)['network']
        assert saved.pop('at') > 1
        assert saved == {'event': event, 'status': status, 'route': route, **known}
        seen.append(event)

    def download(target, output, *, admit, timeout, proxy, progress):
        assert target == url
        assert bool(proxy) == (route == 'proxy')
        admit(url)
        expected = {'host': 'docs.example'}
        progress('web_dns', 'started', **expected)
        read_progress('web_dns', 'started', **expected)
        progress('web_tls', 'started', **expected)
        read_progress('web_tls', 'started', **expected)
        progress('web_download', 'progress', bytes_received=3, bytes_total=7, **expected)
        read_progress('web_download', 'progress', bytes_received=3, bytes_total=7, **expected)
        contents = b'Know me'
        output.write(contents)
        return DownloadedPage(200, target, 'text/plain; charset=utf-8', len(contents))

    def no_scan(*args, **kwargs):
        pytest.fail('live network progress must not read the timeline')

    monkeypatch.setenv('HG_CUSTOMIZATION_WEB_PROXY', 'http://127.0.0.1:17890')
    monkeypatch.setattr(web_sources, 'download_page', download)
    monkeypatch.setattr(timeline, 'events', no_scan)
    monkeypatch.setattr(timeline, 'latest', no_scan)
    arguments = ({'url': url, 'use_proxy': route == 'proxy'} if operation == 'fetch'
                 else {'source': {'id': 'reference', 'url': url}})
    worker._execute({'run_root': str(tmp_path), 'staging': None, 'job_id': job.name,
                     'operation': operation, 'arguments': arguments, 'timeout': 5, 'policy': {}})
    assert seen == ['web_dns', 'web_tls', 'web_download']
    assert network_progress.current(tmp_path, job.name)['network']['event'] == 'web_archive'
    assert 'private-fixture' not in (job / 'network-current.json').read_text()
    atomic(job / 'started.json', {'at': network_progress.current(tmp_path, job.name)['network']['at'] + 1})
    assert network_progress.current(tmp_path, job.name) == {}


def test_network_snapshot_only_exposes_safe_bound_fields(tmp_path):
    from console.customization import network_progress

    job = tmp_path / 'jobs' / 'wanted'
    atomic(job / 'started.json', {'at': 1})
    saved = {'job': job.name, 'kind': 'fetch',
             'network': {'event': 'web_download', 'status': 'progress', 'at': 2,
                         'host': 'https://user:secret@private/path', 'route': '/private/proxy',
                         'bytes_received': 3, 'bytes_total': -4, 'secret': 'private'}}
    atomic(job / 'network-current.json', saved)
    assert network_progress.current(tmp_path, job.name) == {
        'network': {'event': 'web_download', 'status': 'progress', 'at': 2, 'bytes_received': 3},
    }
    atomic(job / 'network-current.json', {**saved, 'kind': 'build'})
    assert network_progress.current(tmp_path, job.name) == {}
    atomic(job / 'network-current.json', {**saved, 'job': 'other'})
    assert network_progress.current(tmp_path, job.name) == {}
    assert network_progress.current(tmp_path, '../wanted') == {}


def test_network_snapshot_does_not_follow_job_symlinks_or_record_other_jobs(tmp_path):
    from console.customization import network_progress
    from harnessgrad.customization.workflow.network_progress import observe

    run = tmp_path / 'run'
    elsewhere = tmp_path / 'outside'
    elsewhere.mkdir()
    (run / 'jobs').mkdir(parents=True)
    (run / 'jobs' / 'alias').symlink_to(elsewhere, target_is_directory=True)
    with observe(run, 'alias', 'fetch') as observer:
        assert observer is None
    assert not list(elsewhere.iterdir())

    job = run / 'jobs' / 'operator'
    job.mkdir()
    with observe(run, job.name, 'search') as observer:
        assert observer is None
    with observe(run, job.name, 'fetch') as observer:
        with timeline.bind(run, job='different', operation='fetch', on_record=observer):
            timeline.record('web_tls', 'started')
    assert not (job / 'network-current.json').exists()

    atomic(elsewhere / 'network-current.json',
           {'job': 'alias', 'kind': 'fetch', 'network': {'event': 'web_tls', 'status': 'started', 'at': 2}})
    assert network_progress.current(run, 'alias') == {}
    (job / 'network-current.json').symlink_to(elsewhere / 'network-current.json')
    assert network_progress.current(run, job.name) == {}
