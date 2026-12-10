"""Per-source snapshot storage with synthetic development data."""

import csv
import hashlib
from io import StringIO
import json
from pathlib import Path

import pytest

from harnessgrad.customization.workflow import imports


@pytest.mark.parametrize('kind', ['json', 'jsonl', 'csv'])
def test_large_import_preserves_original_and_exposes_ordered_batches(tmp_path, kind):
    source = tmp_path / f'input.{kind}'
    rows = [{'id': str(index), 'text': '海洋, "潮位"\n' * 1000} for index in range(180)]
    with source.open('w', encoding='utf-8-sig', newline='') as stream:
        if kind == 'json':
            json.dump({'sample_rate': 1e-99, 'questions': rows, 'items': 'release-1'},
                      stream, ensure_ascii=False)
        elif kind == 'jsonl':
            for row in rows:
                stream.write(json.dumps(row, ensure_ascii=False) + '\r\n')
        else:
            writer = csv.DictWriter(stream, fieldnames=['id', 'text'])
            writer.writeheader()
            writer.writerows(rows)
    assert source.stat().st_size > 2 * 1024 * 1024
    (receipt,) = imports.snapshot([{'id': 'input', 'path': str(source), 'purpose': 'train',
                                    'format': kind}], tmp_path / 'run')
    assert Path(receipt['snapshot']).read_bytes() == source.read_bytes()
    assert receipt['records'] == len(rows)
    assert [row['content'] for row in imports.iter_records(receipt)] == rows
    assert [row['content'] for row in imports.read_batch(receipt, 46, 2)] == rows[46:48]
    assert [row['record_id'] for row in imports.read_examples(receipt, 3)] == [
        'input-0', 'input-89', 'input-179']


def test_json_yields_before_reading_tail_and_keeps_strict_wrapper_validation(monkeypatch):
    monkeypatch.setattr(imports, 'DEFAULT_BUFFER_SIZE', 4)
    source = StringIO('{"metadata": 12.5e-13, "items": [{"n": 1}, {"n": 2}], "data": [{"n": 3}]}')
    records = imports._json_records(source)
    assert next(records) == {'n': 1}
    assert source.tell() < len(source.getvalue())
    assert next(records) == {'n': 2}
    with pytest.raises(ValueError, match='one questions/examples/data/items array'):
        next(records)


def test_csv_large_field_is_read_without_changing_interpreter_setting(tmp_path):
    old_limit = csv.field_size_limit()
    field = 'a' * (old_limit + 1)
    source = tmp_path / 'input.csv'
    source.write_text('text\n' + field + '\n')
    (receipt,) = imports.snapshot([{'id': 'input', 'path': str(source), 'purpose': 'pool',
                                    'format': 'csv'}], tmp_path / 'run')
    assert imports.read_batch(receipt, 0, 1)[0]['content'] == {'text': field}
    assert csv.field_size_limit() == old_limit


def test_malformed_later_source_does_not_publish_staged_files(tmp_path):
    first, second = [tmp_path / f'{name}.json' for name in ('first', 'second')]
    first.write_text('[{"text": "first"}]')
    second.write_text('{"questions":[{"text":"second"}],"notes":{"x":1,"x":2}}')
    declarations = [{'id': path.stem, 'path': str(path), 'purpose': 'pool', 'format': 'json'}
                    for path in (first, second)]
    run = tmp_path / 'run'
    with pytest.raises(ValueError, match='duplicate JSON key'):
        imports.snapshot(declarations, run)
    assert not list(run.iterdir())
    second.write_text('[{"text":"valid second source"}]')
    assert len(imports.snapshot(declarations, run)) == 2


def test_cached_snapshot_check_rehashes_modified_index(tmp_path, monkeypatch):
    source = tmp_path / 'input.json'
    source.write_text('[{"name": "tide"}]')
    (receipt,) = imports.snapshot([{'id': 'input', 'path': str(source), 'purpose': 'pool',
                                    'format': 'json'}], tmp_path / 'run')
    files_hashed = []
    real_hash = hashlib.file_digest

    def digest(stream, algorithm):
        files_hashed.append(stream.fileno())
        return real_hash(stream, algorithm)

    monkeypatch.setattr(hashlib, 'file_digest', digest)
    cache = {}
    imports.check_snapshots([receipt], cache=cache)
    imports.check_snapshots([receipt], cache=cache)
    assert len(files_hashed) == 2
    with Path(receipt['snapshot']).with_name('records.sqlite3').open('ab') as stream:
        stream.write(b'changed')
    with pytest.raises(ValueError, match='import record index changed'):
        imports.check_snapshots([receipt], cache=cache)
    assert len(files_hashed) == 3
