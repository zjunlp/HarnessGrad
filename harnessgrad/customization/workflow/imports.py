"""User development data: immutable originals, explicit purposes and reviewed mappings."""
from __future__ import annotations

from contextlib import closing, contextmanager
import csv
import hashlib
from io import DEFAULT_BUFFER_SIZE
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys
import tempfile
from threading import Lock

from harnessgrad.improvement.contracts import reject_json_constant, unique_json_object
from .contracts import digest, encode, identifier
from .store import atomic


_JSON_DECODER = json.JSONDecoder(object_pairs_hook=unique_json_object, parse_constant=reject_json_constant)
_JSON_SPACE = ' \t\r\n'
_JSON_CONTAINERS = ('questions', 'examples', 'data', 'items')
_CSV_FIELD_LIMIT_LOCK = Lock()


class _JSONInput:
    """Read JSON framing and decode one complete value at a time."""

    def __init__(self, stream):
        self.stream = stream
        self.buffer = ''
        self.position = 0
        self.eof = False

    def _fill(self, size):
        chunk = self.stream.read(size)
        self.eof = not chunk
        self.buffer = self.buffer[self.position:] + chunk
        self.position = 0

    def peek(self):
        while True:
            while self.position < len(self.buffer) and self.buffer[self.position] in _JSON_SPACE:
                self.position += 1
            if self.position < len(self.buffer):
                return self.buffer[self.position]
            if self.eof:
                return ''
            self._fill(DEFAULT_BUFFER_SIZE)

    def take(self, token):
        if self.peek() != token:
            return False
        self.position += 1
        return True

    def require(self, token):
        if not self.take(token):
            raise ValueError(f'invalid JSON import: expected {token!r}')

    def value(self, *, delimiters=',]}'):
        self.peek()
        size = DEFAULT_BUFFER_SIZE
        while True:
            try:
                value, end = _JSON_DECODER.raw_decode(self.buffer, self.position)
            except json.JSONDecodeError:
                if self.eof:
                    raise
            else:
                next_char = self.buffer[end:end + 1]
                if self.eof or (next_char and next_char in _JSON_SPACE + delimiters):
                    self.position = end
                    return value
                # A number may initially decode as an integer when its decimal
                # point or exponent straddles a read boundary.
                if next_char and (type(value) not in (int, float) or next_char not in '.eE'):
                    raise ValueError('invalid JSON import value separator')
            self._fill(size)
            size *= 2

    def array(self):
        self.require('[')
        if self.take(']'):
            return
        while True:
            if self.peek() != '{':
                raise ValueError('import needs a nonempty list of question records')
            yield self.value()
            if self.take(']'):
                return
            self.require(',')


def _json_records(stream):
    reader = _JSONInput(stream)
    if reader.peek() == '[':
        yield from reader.array()
    elif reader.take('{'):
        keys = set()
        found = False
        if not reader.take('}'):
            while True:
                key = reader.value(delimiters=':')
                if not isinstance(key, str):
                    raise ValueError('JSON import object keys must be strings')
                if key in keys:
                    raise ValueError('duplicate JSON key')
                keys.add(key)
                reader.require(':')
                if key in _JSON_CONTAINERS and reader.peek() == '[':
                    if found:
                        raise ValueError('JSON import needs an array or one questions/examples/data/items array')
                    found = True
                    yield from reader.array()
                else:
                    # Keep the same validation of ignored wrapper fields,
                    # including exponents that overflow into infinity.
                    encode(reader.value())
                if reader.take('}'):
                    break
                reader.require(',')
        if not found:
            raise ValueError('JSON import needs an array or one questions/examples/data/items array')
    else:
        raise ValueError('JSON import needs an array or one questions/examples/data/items array')
    if reader.peek():
        raise ValueError('unexpected content after JSON import')


def _csv_records(stream):
    # DictReader's field limit is process-global. Use the interpreter's
    # representable range for this streaming import and restore the setting.
    with _CSV_FIELD_LIMIT_LOCK:
        old_limit = csv.field_size_limit(sys.maxsize)
        try:
            reader = csv.DictReader(stream, strict=True)
            fields = reader.fieldnames
            if not fields or any(not field.strip() for field in fields) or len(set(fields)) != len(fields):
                raise ValueError('CSV import needs unique nonempty column names')
            for row in reader:
                if None in row or any(cell is None for cell in row.values()):
                    raise ValueError('CSV record has more or fewer fields than its header')
                yield row
        except csv.Error as exc:
            raise ValueError('invalid CSV import') from exc
        finally:
            csv.field_size_limit(old_limit)


def _records(path, kind):
    with path.open(encoding='utf-8-sig', newline='') as stream:
        if kind == 'json':
            yield from _json_records(stream)
        elif kind == 'jsonl':
            for line in stream:
                if line.strip():
                    yield _JSON_DECODER.decode(line.lstrip(_JSON_SPACE))
        else:
            yield from _csv_records(stream)


@contextmanager
def _ordinary_file(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as stream:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('import must be an ordinary file')
        yield stream


def _file_identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _copy_original(source, destination):
    sha = hashlib.sha256()
    with _ordinary_file(source) as stream, destination.open('xb') as output:
        original = _file_identity(os.fstat(stream.fileno()))
        while chunk := stream.read(DEFAULT_BUFFER_SIZE):
            sha.update(chunk)
            output.write(chunk)
        if original != _file_identity(os.fstat(stream.fileno())):
            raise ValueError('import changed while being copied')
        output.flush()
        os.fsync(output.fileno())
    return sha.hexdigest()


def _sha256(path):
    with _ordinary_file(path) as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def _index_records(original, kind, index_path):
    count = 0
    try:
        with closing(sqlite3.connect(index_path)) as db, db, closing(_records(original, kind)) as rows:
            db.execute('CREATE TABLE records (position INTEGER PRIMARY KEY, content TEXT NOT NULL)')
            for position, row in enumerate(rows):
                if not isinstance(row, dict):
                    raise ValueError('import needs a nonempty list of question records')
                # Encoding also rejects exponents that overflow to infinity.
                db.execute('INSERT INTO records VALUES (?, ?)', (position, encode(row)))
                count += 1
            if not count:
                raise ValueError('import needs a nonempty list of question records')
    except sqlite3.Error as exc:
        raise ValueError('unable to create import record index') from exc
    return count


def snapshot(declarations, root):
    """Validate and index each input before publishing any of the originals."""
    if not declarations:
        return []
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    imports = root / 'imports'
    if imports.is_symlink():
        raise ValueError('import snapshot directory must be an ordinary directory')
    receipts = []
    with tempfile.TemporaryDirectory(prefix='.imports-', dir=root) as temporary:
        staged = Path(temporary)
        for declaration in declarations:
            sid = identifier(declaration['id'])
            directory = staged / sid
            directory.mkdir(mode=0o700)
            original = directory / 'original'
            index_path = directory / 'records.sqlite3'
            sha = _copy_original(Path(declaration['path']), original)
            count = _index_records(original, declaration['format'], index_path)
            destination = imports / sid / 'original'
            if destination.parent.is_symlink():
                raise ValueError('import snapshot directory must be an ordinary directory')
            if (destination.exists() or destination.is_symlink()) and _sha256(destination) != sha:
                raise ValueError('original import snapshot already exists with different content')
            receipt = {**declaration, 'snapshot': str(destination), 'sha256': sha, 'records': count,
                       'records_sha256': _sha256(index_path)}
            atomic(directory / 'receipt.json', receipt)
            receipts.append(receipt)
        if not imports.exists():
            staged.rename(imports)
        else:
            for receipt in receipts:
                directory = staged / receipt['id']
                destination = imports / receipt['id']
                if not destination.exists():
                    directory.rename(destination)
                else:
                    if not (destination / 'original').exists():
                        (directory / 'original').rename(destination / 'original')
                    (directory / 'records.sqlite3').replace(destination / 'records.sqlite3')
                    atomic(destination / 'receipt.json', receipt)
    return receipts


def _index_path(receipt):
    return Path(receipt['snapshot']).with_name('records.sqlite3')


def check_snapshots(receipts, *, cache=None):
    for receipt in receipts:
        files = [(Path(receipt['snapshot']), receipt['sha256'], 'original imported data snapshot changed')]
        if 'records_sha256' in receipt:
            files.append((_index_path(receipt), receipt['records_sha256'], 'import record index changed'))
        for path, expected, error in files:
            with _ordinary_file(path) as stream:
                details = _file_identity(os.fstat(stream.fileno()))
                identity = (details, expected)
                if cache is not None and cache.get(path) == identity:
                    continue
                measured = hashlib.file_digest(stream, 'sha256').hexdigest()
                if measured != expected or details != _file_identity(os.fstat(stream.fileno())):
                    raise ValueError(error)
                if cache is not None:
                    cache[path] = identity


@contextmanager
def _read_index(receipt):
    uri = _index_path(receipt).absolute().as_uri() + '?mode=ro'
    try:
        with closing(sqlite3.connect(uri, uri=True)) as db:
            yield db
    except sqlite3.Error as exc:
        raise ValueError('unable to read import record index') from exc


def _record(receipt, position, content):
    return {'record_id': f"{receipt['id']}-{position}", 'source_id': receipt['id'],
            'purpose': receipt['purpose'], 'content': json.loads(content)}


def _read_range(receipt, start, stop):
    with _read_index(receipt) as db:
        rows = db.execute('SELECT position, content FROM records WHERE position >= ? AND position < ? '
                          'ORDER BY position', (start, stop))
        expected = start
        for position, content in rows:
            if position != expected:
                break
            yield _record(receipt, position, content)
            expected += 1
        if expected != stop:
            raise ValueError('import record index is missing expected rows')


def iter_records(receipt):
    return _read_range(receipt, 0, receipt['records'])


def read_batch(receipt, start, limit):
    stop = min(start + limit, receipt['records'])
    return list(_read_range(receipt, start, stop)) if start < stop else []


def read_examples(receipt, count):
    total = receipt['records']
    count = min(count, total)
    if count <= 1:
        return read_batch(receipt, 0, count)
    samples = []
    with _read_index(receipt) as db:
        for index in range(count):
            position = index * (total - 1) // (count - 1)
            row = db.execute('SELECT content FROM records WHERE position = ?', (position,)).fetchone()
            if row is None:
                raise ValueError('import record index is missing expected rows')
            samples.append(_record(receipt, position, row[0]))
    return samples


def mapping(records, rows, reply):
    items = reply.get('mappings')
    if not isinstance(items, list) or len(items) != len(records) or len(rows) != len(records):
        received = len(items) if isinstance(items, list) else 'missing/non-list'
        raise ValueError('import conversion must map every original record exactly once; '
                         f'assigned={len(records)}, questions={len(rows)}, mappings={received}')
    originals = {row['record_id']: row for row in records}
    result, assigned = {}, set()
    for item in items:
        if not isinstance(item, dict) or set(item) != {'record_id', 'question_id', 'changes', 'source_status'}:
            raise ValueError('import mapping needs record_id, question_id, changes and source_status')
        rid, qid = item['record_id'], item['question_id']
        if rid not in originals or rid in result or qid in assigned:
            raise ValueError('duplicate or unknown import mapping')
        identifier(qid)
        if not isinstance(item['changes'], list) or any(not isinstance(x, str) for x in item['changes']):
            raise ValueError('import changes must be a list of explicit explanations')
        if item['source_status'] not in ('provided', 'not_provided'):
            raise ValueError('import source status must be explicit')
        result[rid] = {**item, 'purpose': originals[rid]['purpose'], 'source_id': originals[rid]['source_id']}
        assigned.add(qid)
    if assigned != {row['id'] for row in rows}:
        raise ValueError('import mapping does not match converted questions')
    return list(result.values())


def assign(rows, purposes, *, fraction, seed):
    """Preserve declared purposes and allocate the pool by declared family."""
    dataset = {'train': [], 'validation': []}
    unassigned = {}
    for row in rows:
        purpose = purposes.get(row['id'], 'pool')
        if purpose == 'pool':
            unassigned.setdefault(row['family'], []).append(row)
        else:
            dataset[purpose].append(row)

    # Fixed validation defines the comparison set. Allocate the remaining rows
    # to training, including unassigned members of a declared training family.
    fixed_validation = 'validation' in purposes.values()
    train_families = {row['family'] for row in dataset['train']}
    validation_families = {row['family'] for row in dataset['validation']}
    if overlap := train_families & validation_families:
        raise ValueError(f'import family {min(overlap)} cannot span training and validation')
    if overlap := unassigned.keys() & validation_families:
        raise ValueError(f'import family {min(overlap)} appears in the pool and fixed validation; '
                         'assign the whole family to one partition')
    pool = []
    for family, group in unassigned.items():
        if fixed_validation or family in train_families:
            dataset['train'].extend(group)
        else:
            pool.append(group)
    if not pool:
        return dataset
    if fraction is None:
        raise ValueError('splitting an unassigned question pool requires a validation fraction')
    pool.sort(key=lambda group: digest([seed, sorted(row['id'] for row in group)]))
    count = max(1, round(len(pool) * fraction))
    if not dataset['train']:
        count = min(len(pool) - 1, count)
    for index, group in enumerate(pool):
        dataset['validation' if index < count else 'train'].extend(group)
    return dataset
