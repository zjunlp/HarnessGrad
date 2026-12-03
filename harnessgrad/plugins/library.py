"""Content-addressed library of built-in and imported Harness plugins."""
from __future__ import annotations

import base64
from dataclasses import dataclass
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import tempfile
import zipfile

from harnessgrad.improvement.contracts import is_relative_path
from . import manifest

BUILTINS = {'unit-check': '1.0.0', 'delivery-check': '1.0.0'}
BUILTIN_ROOT = Path(__file__).with_name('builtin_plugins')
CATALOG_DIR = '.catalog'
RECEIPT = 'harnessgrad-plugins.json'
MAX_FILES = 128
MAX_BYTES = 2 * 1024 * 1024
MAX_RECORD_BYTES = 4 * MAX_BYTES
NAME = manifest.NAME
IDENTIFIER = re.compile(rf'(?:{NAME}/)?{NAME}')
REFERENCE = re.compile(r'([^@]+)@([0-9]+\.[0-9]+\.[0-9]+|[0-9a-f]{64})')
_SCOPE_SEPARATOR = '--'
BLOCKED_PATHS = {'.git', '.env', '__pycache__', '.state', '_harnessgrad',
                 '.venv', 'venv', 'node_modules'}
RECEIPT_FIELDS = {'ref', 'sha256', 'external_knowledge', 'network'}


def _json(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(',', ':'))


def plugin_identifier(value):
    if (not isinstance(value, str) or not IDENTIFIER.fullmatch(value)
            or any(len(part) > 64 for part in value.split('/'))):
        raise ValueError('plugin identifiers must be a portable name or publisher/name')
    return value


def identifier_slug(value):
    """Encode an identifier as one portable path component."""
    return plugin_identifier(value).replace('/', _SCOPE_SEPARATOR)


def parse_reference(ref):
    if not isinstance(ref, str) or not (match := REFERENCE.fullmatch(ref)):
        raise ValueError('plugin references must be name@version or publisher/name@version')
    return plugin_identifier(match[1]), match[2]


def reference_filename(ref, suffix):
    """Map a pinned reference to a flat filename, retaining legacy filenames."""
    parse_reference(ref)
    return ref.replace('/', _SCOPE_SEPARATOR) + suffix


def references(values, *, allow_versions=False):
    if not isinstance(values, list):
        raise ValueError('plugin install must be a list of references')
    names = [parse_reference(ref)[0] for ref in values]
    entries = values if allow_versions else names
    if len(entries) != len(set(entries)):
        raise ValueError('duplicate plugin reference' if allow_versions
                         else 'only one version of each plugin can be installed')
    return values


def _skill_name(content):
    lines = content.decode('utf-8-sig').splitlines()
    if not lines or lines[0] != '---' or '---' not in lines[1:]:
        raise ValueError('SKILL.md needs a delimited frontmatter block')
    fields = lines[1:lines.index('---', 1)]
    names = [re.split(r'\s+#', line.removeprefix('name:').strip(), maxsplit=1)[0]
             for line in fields if line.startswith('name:')]
    names = [value[1:-1] if value[:1] in ("'", '"') and value[-1:] == value[:1] else value
             for value in names]
    descriptions = [i for i, line in enumerate(fields) if line.startswith('description:')]
    if len(names) != 1 or not re.fullmatch(NAME, names[0]) or len(names[0]) > 64:
        raise ValueError('SKILL.md needs one portable name of at most 64 characters')
    if len(descriptions) != 1:
        raise ValueError('SKILL.md needs one nonempty description')
    index = descriptions[0]
    value = fields[index].removeprefix('description:').strip()
    if not value or value[:1] in '|>':
        continuation = []
        for line in fields[index + 1:]:
            if line and not line.startswith((' ', '\t')):
                break
            if line.strip() and not line.lstrip().startswith('#'):
                continuation.append(line)
        value = '\n'.join(continuation).strip()
    if not value or value in {"''", '""'} or value.startswith('#'):
        raise ValueError('SKILL.md needs one nonempty description')
    return names[0]


def _validate_path(path):
    if (not is_relative_path(path) or any(part in BLOCKED_PATHS or part.startswith('.env.')
                                         or part.endswith('.pyc') for part in path.split('/'))):
        raise ValueError('skill contains an unsupported file path')
    if len(path.encode('utf-8')) > 512:
        raise ValueError('skill file path is too long')


def _validate_files(files):
    if not files:
        raise ValueError('plugin package is empty')
    if len(files) > MAX_FILES or sum(len(content) for content, _ in files.values()) > MAX_BYTES:
        raise ValueError('skill exceeds the file count or size limit')
    paths = set()
    for path in files:
        _validate_path(path)
        folded = path.casefold()
        if folded in paths:
            raise ValueError('skill contains colliding file paths')
        paths.add(folded)
    if any(parent.as_posix() in paths for path in paths for parent in PurePosixPath(path).parents):
        raise ValueError('skill paths cannot be both files and directories')


def _read_bytes(path, limit, *, allow_hardlinks=False):
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    with os.fdopen(os.open(path, flags), 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or (info.st_nlink != 1 and not allow_hardlinks):
            raise ValueError('skill inputs must be regular files without links')
        content = stream.read(limit + 1)
        if len(content) > limit:
            raise ValueError('skill exceeds the size limit')
        return content, bool(info.st_mode & 0o111)


def _directory_files(root, *, skip_bytecode=False):
    if root.is_symlink() or not root.is_dir():
        raise ValueError('plugin source must be a regular directory')
    files, size = {}, 0
    for path in root.rglob('*'):
        relative = path.relative_to(root)
        if skip_bytecode and ('__pycache__' in relative.parts or relative.suffix == '.pyc'):
            continue
        rel = relative.as_posix()
        _validate_path(rel)
        info = path.lstat()
        if stat.S_ISDIR(info.st_mode):
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('skill inputs must be regular files without links')
        if len(files) >= MAX_FILES:
            raise ValueError('skill exceeds the file count limit')
        files[rel] = _read_bytes(path, MAX_BYTES - size)
        size += len(files[rel][0])
    return files


def _archive_files(raw):
    files, size = {}, 0
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            seen = set()
            for member in archive.infolist():
                path = member.orig_filename.removesuffix('/')
                _validate_path(path)
                if path.casefold() in seen:
                    raise ValueError('archive contains duplicate paths')
                seen.add(path.casefold())
                mode = member.external_attr >> 16
                kind = stat.S_IFMT(mode)
                if member.is_dir() and kind in (0, stat.S_IFDIR):
                    continue
                if member.is_dir() or kind not in (0, stat.S_IFREG):
                    raise ValueError('skill archive contains a link or special file')
                if len(files) >= MAX_FILES or size + member.file_size > MAX_BYTES:
                    raise ValueError('skill exceeds the file count or size limit')
                with archive.open(member) as stream:
                    content = stream.read(MAX_BYTES - size + 1)
                files[path] = (content, bool(mode & 0o111))
                size += len(content)
                if size > MAX_BYTES:
                    raise ValueError('skill exceeds the size limit')
    except (zipfile.BadZipFile, NotImplementedError, RuntimeError) as exc:
        raise ValueError('skill source must be a readable ZIP archive') from exc
    roots = {path.split('/')[0] for path in files}
    if not {'SKILL.md', manifest.MANIFEST} & files.keys() and len(roots) == 1 and all('/' in path for path in files):
        files = {path.split('/', 1)[1]: value for path, value in files.items()}
    return files


@dataclass(frozen=True)
class PluginPackage:
    name: str
    version: str
    sha256: str
    files: dict
    source: dict
    components: list[dict]
    external_knowledge: bool = False
    network: bool = False
    publisher: str | None = None

    @property
    def identifier(self):
        return f'{self.publisher}/{self.name}' if self.publisher is not None else self.name

    def receipt(self):
        return {'ref': f'{self.identifier}@{self.version}', 'sha256': self.sha256,
                'external_knowledge': self.external_knowledge, 'network': self.network}

    def describe(self):
        return {**self.receipt(), 'source': self.source, 'components': self.components}


def _package(files, *, source, external_knowledge=False, network=False, version=None, publisher=None):
    _validate_files(files)
    name, components, requirements = manifest.parse(files, _skill_name)
    if publisher is not None:
        manifest.name(publisher)
    if type(external_knowledge) is not bool or type(network) is not bool:
        raise ValueError('invalid plugin capability requirements')
    network = network or requirements.get('network', False)
    external_knowledge = external_knowledge or requirements.get('external_knowledge', False)
    if network and not external_knowledge:
        raise ValueError('network-dependent plugins must also declare external knowledge')
    sha = hashlib.sha256(_json({
        'files': {path: [hashlib.sha256(content).hexdigest(), executable]
                  for path, (content, executable) in files.items()},
        'external_knowledge': external_knowledge, 'network': network,
    }).encode()).hexdigest()
    return PluginPackage(name, version or sha, sha, files, source, components, external_knowledge, network,
                         publisher=publisher)


def _read_record(path, ref):
    if path.is_symlink():
        raise ValueError('plugin library entries cannot be links')
    raw, _ = _read_bytes(path, MAX_RECORD_BYTES, allow_hardlinks=True)
    record = manifest.decode(raw)
    if (not isinstance(record, dict) or set(record) != {'schema', 'files', 'source', *RECEIPT_FIELDS}
            or record['schema'] != 1 or not isinstance(record['files'], dict)
            or not isinstance(record['source'], dict) or record['ref'] != ref):
        raise ValueError('invalid plugin library record')
    return record


def _record_files(entries):
    files = {}
    for name, entry in entries.items():
        if not isinstance(entry, list) or len(entry) != 2 or type(entry[1]) is not bool:
            raise ValueError('invalid plugin file record')
        files[name] = (base64.b64decode(entry[0], validate=True), entry[1])
    return files


def _read_package(path, ref):
    record = _read_record(path, ref)
    files = _record_files(record['files'])
    identifier, _ = parse_reference(ref)
    result = _package(files, source=record['source'], external_knowledge=record['external_knowledge'],
                      network=record['network'], publisher=identifier.rpartition('/')[0] or None)
    if result.receipt() != {key: record[key] for key in RECEIPT_FIELDS}:
        raise ValueError('plugin library content does not match its pinned identity')
    return result


def load(ref, library=None):
    identifier, version = parse_reference(ref)
    if BUILTINS.get(identifier) == version:
        package = _package(_directory_files(BUILTIN_ROOT / identifier, skip_bytecode=True),
                           source={'kind': 'builtin'}, version=version)
        if package.name != identifier:
            raise ValueError('built-in plugin name does not match its directory')
        return package
    if library is None:
        raise ValueError(f'plugin {ref} is not built in; specify a library directory')
    return _read_package(Path(library) / reference_filename(ref, '.json'), ref)


def _check_description(description, ref, digest):
    if (not isinstance(description, dict) or set(description) != RECEIPT_FIELDS | {'source', 'components'}
            or description['ref'] != ref or description['sha256'] != digest
            or not re.fullmatch(r'[0-9a-f]{64}', digest)
            or type(description['external_knowledge']) is not bool or type(description['network']) is not bool
            or (description['network'] and not description['external_knowledge'])
            or not isinstance(description['source'], dict)
            or not isinstance(description['components'], list)
            or not description['components']):
        raise ValueError('invalid plugin catalog entry')
    for component in description['components']:
        if (not isinstance(component, dict)
                or not isinstance(kind := component.get('kind'), str) or kind not in manifest.FORMATS
                or not isinstance(fmt := component.get('format'), str) or fmt not in manifest.FORMATS[kind]
                or not isinstance(name := component.get('name'), str) or not manifest.COMPONENT_NAME.fullmatch(name)):
            raise ValueError('invalid plugin catalog component')


def _cache_description(path, description):
    try:
        if path.parent.is_symlink():
            return
        path.parent.mkdir(exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            tmp = Path(stream.name)
        try:
            tmp.write_text(_json(description) + '\n', encoding='utf-8')
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)
    except OSError:
        # The cache is derived. Read-only libraries can still list existing packages.
        pass


def _library_description(path, ref, identifier, digest):
    if path.is_symlink():
        raise ValueError('plugin library entries cannot be links')
    cached = path.parent / CATALOG_DIR / path.name
    if not cached.parent.is_symlink():
        try:
            description = manifest.decode(_read_bytes(cached, MAX_RECORD_BYTES)[0])
            _check_description(description, ref, digest)
            return description
        except (OSError, ValueError):
            pass

    # Older records store the identity and source with the payload. Recover the
    # component metadata once. Loading or installing still verifies the payload.
    record = _read_record(path, ref)
    package_name, components, _ = manifest.parse(_record_files(record['files']), _skill_name)
    if package_name != identifier.rpartition('/')[2]:
        raise ValueError('plugin library record does not match its catalog name')
    description = {key: record[key] for key in RECEIPT_FIELDS | {'source'}}
    description['components'] = components
    _check_description(description, ref, digest)
    _cache_description(cached, description)
    return description


def list_plugins(library=None):
    packages = {row['ref']: row for row in manifest.decode((BUILTIN_ROOT / 'index.json').read_bytes())}
    if library is not None:
        for path in Path(library).glob('*.json'):
            ref = path.stem.replace(_SCOPE_SEPARATOR, '/')
            try:
                identifier, digest = parse_reference(ref)
            except ValueError:
                continue
            if ref not in packages:
                packages[ref] = _library_description(path, ref, identifier, digest)
    return [packages[ref] for ref in sorted(packages)]


def _git_files(root, commit, subdir):
    if not root.is_dir() or not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', commit):
        raise ValueError('Git imports require a local checkout and the full commit hash')
    tree = commit
    if subdir is not None:
        _validate_path(subdir)
        tree += ':' + subdir
    env = {key: value for key, value in os.environ.items() if not key.startswith('GIT_')}
    env['GIT_NO_LAZY_FETCH'] = '1'
    with tempfile.TemporaryFile() as archive:
        try:
            subprocess.run(['git', '-C', str(root), 'cat-file', '-e', commit + '^{commit}'],
                           check=True, timeout=20, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
            subprocess.run(['git', '-C', str(root), 'archive', '--format=zip', tree],
                           check=True, timeout=20, stdout=archive, stderr=subprocess.DEVNULL, env=env)
        except subprocess.SubprocessError as exc:
            raise ValueError('could not read skill from the pinned Git revision') from exc
        archive.seek(0)
        raw = archive.read(MAX_RECORD_BYTES + 1)
    if len(raw) > MAX_RECORD_BYTES:
        raise ValueError('skill archive exceeds the size limit')
    return _archive_files(raw)


def import_package(source, library, *, commit=None, subdir=None, external_knowledge=False, network=False,
                   publisher=None):
    source, library = Path(source), Path(library)
    if source.is_symlink():
        raise ValueError('skill source cannot be a link')
    provenance = {'kind': 'directory' if source.is_dir() else 'zip', 'path': str(source.resolve())}
    if commit is not None:
        files = _git_files(source, commit, subdir)
        provenance.update(kind='git', commit=commit, subdir=subdir)
    elif subdir is not None:
        raise ValueError('a Git subdirectory requires a pinned commit')
    elif source.is_dir():
        files = _directory_files(source)
    else:
        files = _archive_files(_read_bytes(source, MAX_RECORD_BYTES)[0])
    from . import importer
    files, converted = importer.convert(files, _skill_name)
    if converted is not None:
        provenance['converted_from'] = converted
    package = _package(files, source=provenance, external_knowledge=external_knowledge, network=network,
                       publisher=publisher)
    receipt = package.receipt()
    record = {'schema': 1, **receipt, 'source': package.source,
              'files': {path: [base64.b64encode(content).decode('ascii'), executable]
                        for path, (content, executable) in files.items()}}
    library.mkdir(parents=True, exist_ok=True)
    dest = library / reference_filename(receipt['ref'], '.json')
    with tempfile.NamedTemporaryFile(dir=library, delete=False) as stream:
        tmp = Path(stream.name)
    try:
        tmp.write_text(_json(record) + '\n', encoding='utf-8')
        try:
            os.link(tmp, dest)
        except FileExistsError:
            package = _read_package(dest, receipt['ref'])
    finally:
        tmp.unlink()
    _cache_description(library / CATALOG_DIR / dest.name, package.describe())
    return package
