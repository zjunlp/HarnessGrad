"""Offline coverage of plugin proposals, provenance, and the recorded comparisons."""
import json

import pytest

from console.customization import improvements
from harnessgrad.customization.workflow.contracts import digest
from harnessgrad.plugins import archive, library

from test_domain_plugin_delivery import UNIT_CHECK_REF, save_drafts, skill_text, start_workflow


OLD_REF = 'upstream/tides@1.0.0'
NEW_REF = 'generated/tides@0.1.0'
ADDED_REF = 'units@1.0.0'


def _save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding='utf-8')


def _package(ref, files, **extra):
    name, version = library.parse_reference(ref)
    package = library._package(files, source={}, version=version, publisher=name.rpartition('/')[0] or None)
    return {**package.receipt(), **extra}


def _comparison(candidate, *, adopted, at):
    return {
        'kind': 'compare', 'status': 'completed', 'created_at': at,
        'inputs': {'candidate': {'job': candidate, 'sha256': 'snapshot'}},
        'result': {'adopted': adopted, 'attempt': at, 'baseline': {'score': 0.65},
                   'candidate': {'score': 0.90}, 'delta': 0.25, 'p_value': 0.03125},
    }


def _case(run):
    current = {'path': str(run / 'versions' / 'baseline'), 'sha256': 'baseline'}
    changes = {'install': [NEW_REF, ADDED_REF], 'remove': ['upstream/tides']}
    hypothesis = 'Use the signed station offset and check the measurement unit.'
    training = {'side': 'train', 'candidate_sha256': 'baseline', 'dataset_sha256': 'training-set'}
    assembly = {
        'id': 'assembly', 'kind': 'assemble', 'parent': 'improve', 'status': 'completed',
        'inputs': {'current': current, 'changes': changes, 'hypothesis': hypothesis},
        'result': {'candidate_id': 'assembly', 'sha256': 'snapshot', 'changes': changes},
    }
    common = {'unchanged.txt': (b'Measurement values in metres.\n', False)}
    old_files = {**common, 'SKILL.md': (skill_text('tides', 'Subtract the station offset.').encode(), False)}
    new_files = {**common, 'SKILL.md': (skill_text('tides', 'Add the signed station offset.').encode(), False)}
    added_files = {'SKILL.md': (skill_text('units', 'Normalize all units.').encode(), False),
                   'notes.dat': (b'\x00binary', False)}
    old_pkg = _package(OLD_REF, old_files, official=True,
                       upstream={'repository': 'https://example.org/tide-plugin', 'commit': 'd' * 40, 'path': 'tides'})
    new_pkg = _package(NEW_REF, new_files, source={
        'kind': 'generated', 'derived_from': {'ref': OLD_REF, 'sha256': old_pkg['sha256']},
    })
    added_pkg = _package(ADDED_REF, added_files, source={'kind': 'directory', 'path': '/private/local/catalog'})
    state = {
        'stage': 'frozen', 'current': {'sha256': 'snapshot'}, 'plugin_bundle': {'status': 'ready'},
        'plugin_catalog': [old_pkg, added_pkg],
        'work': {
            'assembly': assembly,
            'improve': {'kind': 'improve', 'inputs': {'task': 'Correct the tide datum conversion.',
                                                      'training': training}, 'created_at': 3},
            'train': {'id': 'train', 'kind': 'train', 'status': 'completed',
                      'created_at': 1, 'finished_at': 2, 'inputs': {'current': current},
                      'measurement_receipts': {'current': digest(training)},
                      'result': {'categories': {'datum': 0.2, 'units': 0.9}}},
            'z-retry': {'kind': 'compare', 'status': 'failed', 'created_at': 4,
                        'inputs': {'candidate': {'job': 'assembly'}}},
            'a-decision': _comparison('assembly', adopted=True, at=5),
            'other-compare': _comparison('other-assembly', adopted=False, at=6),
        },
    }
    _save(run / 'versions' / 'baseline' / library.RECEIPT,
          [{**old_pkg, 'files': {'skills/old/SKILL.md': '1' * 64}}])
    _save(run / 'jobs' / 'assembly' / 'candidate.json', {
        'binding': {'parent': 'baseline', 'changes': changes, 'hypothesis': hypothesis},
        'result': {'sha256': 'snapshot', 'plugin_changes': changes, 'authored_plugins': {NEW_REF: new_pkg},
                   'plugins': [{**new_pkg, 'files': {'skills/new/SKILL.md': '2' * 64}},
                               {**added_pkg, 'files': {'skills/units/SKILL.md': '3' * 64}}]},
    })
    pins = run / 'plugin-pins'
    pins.mkdir()
    for receipt, files in ((old_pkg, old_files), (new_pkg, new_files), (added_pkg, added_files)):
        archive.write_files(files, pins / f"{receipt['sha256']}.zip")
    return state, pins / f"{new_pkg['sha256']}.zip"


def test_records_show_one_bound_candidate_with_comparison_training_and_real_file_diff(tmp_path):
    state, _ = _case(tmp_path)
    compact, = improvements.rows(tmp_path, state)
    assert compact['id'] == 'assembly' and compact['status'] == 'delivered'
    assert {item['id'] for item in compact['links']} == {'a-decision', 'report'}
    assert 'blocks' not in compact
    assert NEW_REF in compact['title'] and ADDED_REF in compact['title']

    detail = improvements.detail(tmp_path, state, 'assembly')
    assert {(item['section'], item['id']) for item in detail['links']} == {
        ('evaluation', 'a-decision'), ('evaluation', 'train'), ('activity', 'improve'), ('delivery', 'report'),
    }
    encoded = json.dumps(detail)
    assert 'Correct the tide datum conversion.' in encoded
    assert 'Use the signed station offset and check the measurement unit.' in encoded
    assert 'https://example.org/tide-plugin' in encoded and 'Local directory' in encoded
    assert 'Installed files' not in encoded and '/private/local/catalog' not in encoded
    assert str(tmp_path) not in encoded
    assert 'Replaced' in encoded and 'Added' in encoded
    assert 'Validation results for the full change' in encoded and '0.03125' in encoded
    assert '-Subtract the station offset.' in encoded and '+Add the signed station offset.' in encoded
    assert '+Normalize all units.' in encoded and 'unchanged.txt' not in encoded
    assert 'notes.dat' in encoded and 'binary' not in encoded


def test_listing_reads_no_artifacts_and_attempts_keep_distinct_statuses(tmp_path, monkeypatch):
    def forbidden(*args, **kwargs):
        raise AssertionError('listing should not open artifacts')

    monkeypatch.setattr(improvements, 'read_json', forbidden)
    monkeypatch.setattr(improvements, 'read_bytes', forbidden)
    state = {
        'work': {
            'failed': {'kind': 'assemble', 'status': 'failed', 'error': 'Fixture assembly failure'},
            'withdrawn': {'kind': 'assemble', 'status': 'completed'},
            'assembled': {'kind': 'assemble', 'status': 'completed'},
            'comparing': {'kind': 'assemble', 'status': 'completed'},
            'rejected': {'kind': 'assemble', 'status': 'completed'},
            'compare-running': {'kind': 'compare', 'status': 'running',
                                'inputs': {'candidate': {'job': 'comparing'}}},
            'compare-rejected': _comparison('rejected', adopted=False, at=1),
        },
        'events': [{'kind': 'candidate_withdrawn', 'job': 'withdrawn'}],
    }
    assert {record['id']: record['status'] for record in improvements.rows(tmp_path, state)} == {
        name: name for name in ('failed', 'withdrawn', 'assembled', 'comparing', 'rejected')
    }
    assert 'Fixture assembly failure' in json.dumps(improvements.detail(tmp_path, state, 'failed'))
    for key in ('compare-rejected', '../../etc/passwd', 'unknown'):
        assert improvements.detail(tmp_path, state, key) is None


def test_linked_pin_preserves_changes_without_showing_off_run_content(tmp_path):
    run = tmp_path / 'run'
    state, pin = _case(run)
    outside = tmp_path / 'outside.zip'
    pin.rename(outside)
    pin.symlink_to(outside)
    state['plugin_bundle'] = {'status': 'package_unavailable'}
    state['work']['assembly'].pop('parent')
    detail = improvements.detail(run, state, 'assembly')
    encoded = json.dumps(detail)
    assert detail['status'] == 'adopted'
    assert {'id': 'report', 'section': 'delivery', 'label': improvements.pair('最终交付', 'Final delivery')} in detail['links']
    assert 'Replaced' in encoded and 'Installed files' in encoded
    assert 'skills/new/SKILL.md' in encoded and 'skills/old/SKILL.md' in encoded
    assert '+Add the signed station offset.' not in encoded
    assert 'The full file diff is unavailable' in encoded


def test_valid_zip_with_wrong_contents_is_not_shown_as_the_pinned_version(tmp_path):
    state, pin = _case(tmp_path)
    wrong_files = {'SKILL.md': (skill_text('tides', 'WRONG VERSION IN THE EXPECTED LOCATION').encode(), False)}
    pin.unlink()
    archive.write_files(wrong_files, pin)
    # The misplaced ZIP describes the same plugin and parses as a valid package.
    misplaced = _package(NEW_REF, wrong_files)
    assert archive.load(pin, misplaced).receipt() == misplaced

    encoded = json.dumps(improvements.detail(tmp_path, state, 'assembly'))
    assert 'WRONG VERSION IN THE EXPECTED LOCATION' not in encoded
    assert 'The full file diff is unavailable' in encoded
    assert 'skills/new/SKILL.md' in encoded
    assert '+Normalize all units.' in encoded


@pytest.mark.usefixtures('offline_pi_runtime')
def test_real_assembly_receipt_shows_the_pinned_derived_skill(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)})
    ref, = save_drafts(flow, state, 'improve', [{
        'name': 'fixture-station-units', 'base': UNIT_CHECK_REF,
        'files': [{'path': 'SKILL.md',
                   'content': skill_text('fixture-station-units', 'Convert soundings to metres first.')}],
    }])
    flow.store.save(state)
    job = flow.jobs.submit('assemble', {
        'current': state['current'], 'changes': {'install': [ref], 'remove': []},
        'hypothesis': 'Normalize the sounding units before checking depth.',
    }, parent='improve')
    flow.jobs.join()
    state = flow.store.read()
    assert state['work'][job['id']]['status'] == 'completed'
    detail = improvements.detail(flow.root, state, job['id'])
    encoded = json.dumps(detail)
    assert detail['status'] == 'assembled'
    assert ref in detail['title'] and UNIT_CHECK_REF in encoded
    assert 'Derived' in encoded and '+Convert soundings to metres first.' in encoded
