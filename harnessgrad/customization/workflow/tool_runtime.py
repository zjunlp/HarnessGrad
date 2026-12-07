"""Run-scoped dependencies and job-scoped tools for customization Agents."""
from __future__ import annotations

from contextlib import ExitStack, contextmanager
from copy import deepcopy
import fcntl
import os
from pathlib import Path
import re
import selectors
import shutil
import signal
import stat
import subprocess
import tempfile
import time
from uuid import uuid4

from harnessgrad.core.source_tree import source_files
from harnessgrad.execution.bubblewrap import executable as bubblewrap_executable
from harnessgrad.plugins.library import _validate_path

from . import plugin_authoring, plugin_delivery, plugin_policy, timeline
from .activity import current_activity
from .contracts import CANDIDATE_FILE_ROLES, TOOL_ROLES, WEB_SEARCH_ROLES, ToolError, identifier, number, read_json
from .store import atomic
from .tool_tasks import WEB_ACQUISITION_TOOLS, ToolTasks, read_web_attempts
from .web_sources import ResearchSources, _admit_url, _read_text, configured_web_proxy, is_download_basename

PROJECT = Path(__file__).resolve().parents[1] / 'tool_environment'
CHECKOUT = PROJECT.parents[2]
MAX_OUTPUT_BYTES = 32 * 1024
PYPI = 'https://pypi.org/simple'
_PROJECT_FILES = ('.python-version', 'pyproject.toml', 'uv.lock')
_SYSTEM_DIRS = ('/usr', '/bin', '/sbin', '/lib', '/lib64')
_BASE_PYTHON = '/python/bin/python3'
_DEADLINE_ERROR = 'tool execution deadline exceeded'
_PACKAGE_NAME = r'[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9])?'
_VERSION_SPEC = r'(?:==|!=|~=|>=|<=|>|<)[0-9][a-zA-Z0-9_.+!-]*\*?'
_PACKAGE = re.compile(rf'{_PACKAGE_NAME}(?:\[{_PACKAGE_NAME}(?:,{_PACKAGE_NAME})*\])?'
                      rf'(?:{_VERSION_SPEC}(?:,{_VERSION_SPEC})*)?')
_PIN = re.compile(rf'{_PACKAGE_NAME}==[0-9][a-zA-Z0-9_.+!-]*')
_SEARCH_ID = re.compile(r'[0-9a-f]{32}')
_PAGING = {'offset': {'type': 'integer', 'minimum': 0}, 'length': {'type': 'integer', 'minimum': 1}}
_RESULT_PAGING = {'result_offset': {'type': 'integer', 'minimum': 0},
                  'result_count': {'type': 'integer', 'minimum': 1}}
_BACKGROUND_TOOLS = frozenset({'open_url', 'download_file', 'read_source', 'read_search_results',
                               'read_plugin', 'read_candidate_file', 'run_shell', 'install_packages',
                               'register_evidence'})
_TASK_SECONDS = {'type': 'number', 'exclusiveMinimum': 0}
_TASK_CONTROLS = {
    'start_tool': ('Start an authorized tool and return a task ID without waiting. '
                   'Use the named tool’s declared parameters as arguments. '
                   'Choose a maximum operation time with timeout_s or use your remaining role time.',
                   {'tool': {'type': 'string'}, 'arguments': {'type': 'object'}, 'timeout_s': _TASK_SECONDS},
                   ['tool', 'arguments']),
    'tool_status': ('Get a background task status and its saved result when finished. '
                    'Omit wait_s to check immediately or set wait_s to wait up to that many seconds.',
                    {'task_id': {'type': 'string'}, 'wait_s': _TASK_SECONDS}, ['task_id']),
    'cancel_tool': ('Cancel a background tool and keep any result or source already saved.',
                    {'task_id': {'type': 'string'}}, ['task_id']),
}
_USE_PROXY = {'type': 'boolean', 'description': 'Use the operator-configured HTTP proxy for this request. '
                                                'Omit or set false to connect directly.'}


def _object(properties, required):
    return {'type': 'object', 'properties': properties, 'required': list(required),
            'additionalProperties': False}


_TEXT = {'type': 'string'}
_TEXT_LIST = {'type': 'array', 'items': _TEXT}
_NUMBER = {'type': 'number'}
_CITATION = _object({
    'locator': {'type': 'string', 'description': 'Use the locator returned by read_source, or goal for the task brief.'},
    **_PAGING,
    'quote': {'type': 'string', 'description': 'Exact passage in the specified locator. Omit offset and length.'},
}, ('locator',))
_SCORING = _object({
    'kind': {'type': 'string', 'enum': ['exact', 'numeric', 'rubric', 'command']},
    'answers': {**_TEXT_LIST, 'description': 'Flat list of accepted answer strings for exact scoring.'},
    'case_sensitive': {'type': 'boolean'},
    'value': _NUMBER,
    'absolute_tolerance': _NUMBER,
    'relative_tolerance': _NUMBER,
    'reference': _TEXT,
    'criteria': {'type': 'array', 'items': {'anyOf': [_TEXT, _object({
        'kind': {'type': 'string', 'enum': ['content', 'absence']}, 'requirement': _TEXT, 'equivalents': _TEXT_LIST,
    }, ('kind', 'requirement', 'equivalents'))]}},
    'scorer': {'type': 'string', 'description': 'ID of a shared text scorer.'},
    'params': {'type': 'object'},
    'code': _TEXT,
}, ('kind',))
_SCORING['description'] = ('Use kind plus answers and case_sensitive for exact; value and both tolerances for '
                           'numeric; reference and criteria for rubric; scorer and params or inline code for command.')
_DRAFT_FIELDS = {
    'sources': {**_TEXT_LIST, 'description': 'IDs of cited sources and file inputs. Omit to derive the list from '
                                           'source_locations and file inputs.'},
    'source_locations': {'type': 'object', 'additionalProperties': {
        'anyOf': [_CITATION, {'type': 'array', 'items': _CITATION}],
    }, 'description': 'Map a source ID to one citation or a list of citations from read_source.'},
    'evidence': {'type': 'string', 'description': 'Show how the sources or task premises support the expected answer.'},
    'turns': {'type': 'array', 'minItems': 1,
              'items': _object({'prompt': _TEXT, 'scoring': _SCORING}, ('prompt', 'scoring'))},
    'case': _object({
        'kind': {'type': 'string', 'enum': ['files']}, 'goal': _TEXT,
        'inputs': {'type': 'array', 'items': _object({'source': _TEXT, 'path': _TEXT}, ('source', 'path'))},
        'outputs': {**_TEXT_LIST, 'minItems': 1},
        'verifier': _object({'scorer': _TEXT, 'code': _TEXT, 'reference': {'description': 'Any private JSON value.'}},
                            ('reference',)),
    }, ('kind', 'goal', 'inputs', 'outputs', 'verifier')),
}
_DRAFT_FIELDS['case']['properties']['verifier']['description'] = 'Provide a shared files scorer ID or Python code.'
_DEFINITIONS = {
    'run_shell': ('Run a shell command in your job workspace. Python packages are shared in this run. '
                  'The shell has no network access. Files in the workspace persist across tool calls. '
                  'The working directory is /work. Write files you want to keep inside /work. '
                  'Assigned and acquired research files are mounted read-only under /sources.',
                  {'command': {'type': 'string'}}),
    'install_packages': ('Install Python wheels from PyPI into this run only. '
                         'Use package names and optional version constraints.',
                         {'packages': {'type': 'array', 'items': {'type': 'string'}, 'minItems': 1}}),
    'read_search_results': ('Read complete search hits including any snippets and provider metadata. '
                            'Choose result_count and follow next_result_offset using result_offset. '
                            'To inspect raw JSON text, use offset and length instead.',
                            {'search_id': _TEXT, **_PAGING, **_RESULT_PAGING}),
    'open_url': ('Open a public HTTPS URL and return its source ID, section outline and links. '
                 'Use offset and length to request a portion of the outline and links. '
                 'Set wait_s to specify how long you are willing to wait for this URL.',
                 {'url': {'type': 'string'}, **_PAGING, 'use_proxy': _USE_PROXY,
                  'wait_s': {'type': 'number', 'exclusiveMinimum': 0}}),
    'download_file': ('Save a public HTTPS file and return its source ID and read-only path under /sources. '
                      'The optional filename is used if the server and URL provide no usable name. '
                      'Use the returned path for local analysis.',
                      {'url': {'type': 'string'}, 'filename': {'type': 'string'}, 'use_proxy': _USE_PROXY}),
    'read_source': ('Omit section to list the source sections. Pass one of the returned locators as section to read text '
                    'and get a citation you can copy into source_locations. Offset and length count sections for the '
                    'outline and characters for section text.',
                    {'source_id': _TEXT, 'section': _TEXT, **_PAGING}),
    'save_draft': ('Save a complete question for one assigned scenario before continuing research. '
                   'Provide turns for a text scenario or case for a file scenario, along with evidence. '
                   'Include any new shared scorers this question uses. A successful save makes the draft durable.',
                   {'scenario_id': _TEXT, 'question': _object(_DRAFT_FIELDS, ('evidence',)),
                    'scorers': {'type': 'object', 'additionalProperties': _object({
                        'kind': {'type': 'string', 'enum': ['text', 'files']}, 'code': _TEXT,
                    }, ('kind', 'code'))}}),
    'register_evidence': ('Archive a file you created inside /work and return its source ID for read_source or citations. '
                          'Name the original assigned or acquired sources used and explain the extraction or calculation.',
                          {'path': {'type': 'string', 'description': 'A path starting with /work/ or relative to /work.'},
                           'source_ids': {'type': 'array', 'items': {'type': 'string'}, 'minItems': 1},
                           'method': {'type': 'string'}}),
    'search_plugins': ('Search the run catalog by keyword, domain, category, or component kind. '
                       'Results include saved private drafts, installability and any blockers. '
                       'Choose length to page through the results and follow next_offset.',
                       {'query': {'type': 'string'}, 'domain': {'type': 'string'},
                        'category': {'type': 'string'}, 'kind': {'type': 'string'}, **_PAGING}),
    'read_plugin': ('List the files in a pinned plugin by exact reference, or read its UTF-8 text '
                    'when a path is given. Offset and length count names for lists and characters for text.',
                    {'ref': {'type': 'string'}, 'path': {'type': 'string'}, **_PAGING}),
    'save_plugin_draft': ('Save a private plugin version and return its exact reference. '
                          'Set base to an exact existing version to revise it. A file edit sets one of '
                          'content (text), content_b64 (base64), or delete (true). Save does not install.',
                          {'name': {'type': 'string'}, 'base': {'type': 'string'},
                           'files': {'type': 'array', 'items': {'type': 'object', 'required': ['path'],
                               'properties': {'path': {'type': 'string'}, 'content': {'type': 'string'},
                                              'content_b64': {'type': 'string'}, 'delete': {'type': 'boolean'},
                                              'executable': {'type': 'boolean'}},
                               'additionalProperties': False}}}),
    'read_candidate_file': ('Read UTF-8 text from a path in candidate_paths. Choose a length in '
                            'characters and follow next_offset to continue.',
                            {'path': {'type': 'string'}, **_PAGING}),
}
_OPTIONAL_ARGUMENTS = {
    'open_url': ('offset', 'length', 'use_proxy', 'wait_s'),
    'download_file': ('filename', 'use_proxy'),
    'read_source': ('section', 'offset', 'length'),
    'save_draft': ('scorers',),
    'read_search_results': ('offset', 'length', 'result_offset', 'result_count'),
    'search_plugins': tuple(_DEFINITIONS['search_plugins'][1]),
    'read_plugin': ('path', 'offset', 'length'),
    'save_plugin_draft': ('base',),
    'read_candidate_file': ('offset',),
}


def _required_arguments(name, properties):
    return [key for key in properties if key not in _OPTIONAL_ARGUMENTS.get(name, ())]


def _pagination(arguments):
    offset = arguments.get('offset', 0)
    length = arguments.get('length')
    invalid_length = 'length' in arguments and (type(length) is not int or length < 1)
    if type(offset) is not int or offset < 0 or invalid_length:
        raise ToolError('offset must be a nonnegative integer and length must be a positive integer')
    return {'offset': offset, 'length': length}


def _tool_seconds(value, field):
    try:
        seconds = number(value, field)
    except (ValueError, OverflowError):
        raise ToolError(f'{field} must be a finite positive number') from None
    if seconds <= 0:
        raise ToolError(f'{field} must be positive')
    return seconds


def _open_wait(value):
    return _tool_seconds(value, 'web wait_s')


@contextmanager
def _workspace_file(directory, relative):
    """Open an ordinary descendant without following workspace symlinks."""
    if not isinstance(relative, str) or '\\' in relative or '\0' in relative:
        raise ToolError('evidence path must refer to a file inside /work')
    relative = relative.removeprefix('/work/')
    parts = relative.split('/')
    if any(part in ('', '.', '..') for part in parts):
        raise ToolError('evidence path must refer to a file inside /work')
    with ExitStack() as opened:
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        fd = os.open(directory, flags)
        opened.callback(os.close, fd)
        for component in parts[:-1]:
            fd = os.open(component, flags, dir_fd=fd)
            opened.callback(os.close, fd)
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        stream = opened.enter_context(os.fdopen(fd, 'rb'))
        metadata = os.fstat(stream.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
            raise ToolError('evidence must be an ordinary file created in this job workspace')
        yield stream, parts[-1]


def _page(items, *, offset, length, field):
    end = offset + length if length is not None else len(items)
    return {field: items[offset:end], 'offset': offset, 'next_offset': end if end < len(items) else None}


def _remaining(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise ToolError(_DEADLINE_ERROR)
    return remaining


@contextmanager
def _tool_phase(event, **fields):
    with timeline.span(event, **fields) as outcome:
        try:
            yield outcome
        except ToolError as exc:
            if exc.args == (_DEADLINE_ERROR,):
                outcome.update(status='timeout', code='timeout')
            raise


@contextmanager
def _lock(path, deadline):
    with path.open('a') as stream:
        with _tool_phase('tool_setup', phase='workspace_lock'):
            while True:
                try:
                    fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    time.sleep(min(0.05, _remaining(deadline)))
        yield


def _prepared_seed():
    data_home = Path(os.environ.get('XDG_DATA_HOME') or Path.home() / '.local/share')
    return data_home / 'harnessgrad' / 'customization-tools' / '.venv'


def _capture(argv, deadline, *, stdout_file=None, task_owned=False):
    """Bound diagnostic output, with an optional file for machine-readable stdout."""
    _remaining(deadline)
    output = {stream: bytearray() for stream in ('stdout', 'stderr')}
    truncated = dict.fromkeys(output, False)

    def captured():
        return {**{name: data.decode('utf-8', errors='replace') for name, data in output.items()},
                **{f'{name}_truncated': value for name, value in truncated.items()}}

    stdout = subprocess.PIPE if stdout_file is None else stdout_file
    with subprocess.Popen(argv, cwd='/', env={'LANG': 'C.UTF-8'}, stdin=subprocess.DEVNULL,
                          stdout=stdout, stderr=subprocess.PIPE, start_new_session=not task_owned) as process:
        try:
            with selectors.DefaultSelector() as selector:
                for stream in output:
                    pipe = getattr(process, stream)
                    if pipe is not None:
                        selector.register(pipe, selectors.EVENT_READ, stream)
                while selector.get_map():
                    for key, _ in selector.select(_remaining(deadline)):
                        chunk = os.read(key.fd, 8192)
                        if not chunk:
                            selector.unregister(key.fileobj)
                            continue
                        buffer = output[key.data]
                        room = MAX_OUTPUT_BYTES - len(buffer)
                        buffer.extend(chunk[:room])
                        truncated[key.data] |= len(chunk) > room
            try:
                code = process.wait(timeout=_remaining(deadline))
            except subprocess.TimeoutExpired:
                raise ToolError(_DEADLINE_ERROR) from None
        except BaseException as exc:
            try:
                if task_owned:
                    # Bubblewrap terminates its PID namespace when killed.
                    process.kill()
                else:
                    os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            if isinstance(exc, ToolError) and exc.args == (_DEADLINE_ERROR,) and (activity := current_activity()) is not None:
                activity.write('local_process_output', status='timeout', **captured())
            raise
    return {'exit_code': code, **captured()}


def _sandbox(argv, *, runtime, base, deadline, workspace=None, installer=None, network=False, sources=(),
             stdout_file=None, task_owned=False):
    # Every host path that survives is explicit. The role sees /work, while uv sees
    # only its target environment and its cache. No checkout, worker, or job state.
    try:
        bwrap = bubblewrap_executable()
    except ValueError:
        raise ToolError('Bubblewrap is required to run customization tools') from None
    plan = [bwrap, '--clearenv', '--die-with-parent', '--new-session',
            '--unshare-all', '--cap-drop', 'ALL', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp']
    for name in _SYSTEM_DIRS:
        path = Path(name)
        if path.is_symlink():
            plan += ['--symlink', os.readlink(path), name]
        elif path.is_dir():
            plan += ['--ro-bind', name, name]
    plan += ['--ro-bind', str(base), '/python']
    if installer is None:
        plan += ['--ro-bind', str(runtime), '/venv', '--bind', str(workspace), '/work', '--chdir', '/work']
        for source_id, original in sources:
            plan += ['--ro-bind', str(original), f'/sources/{source_id}/{original.name}']
    else:
        uv, cache, project = installer
        plan += ['--bind', str(runtime), '/venv', '--bind', str(cache), '/cache',
                 '--ro-bind', str(uv), '/uv', '--chdir', '/tmp']
        if project is not None:
            plan += ['--ro-bind', str(project), '/project']
        if network:
            plan.append('--share-net')
            resolver = Path('/etc/resolv.conf').resolve(strict=True)
            plan += ['--ro-bind', str(resolver), '/etc/resolv.conf']
    variables = {'HOME': '/tmp', 'TMPDIR': '/tmp', 'XDG_CACHE_HOME': '/tmp', 'XDG_CONFIG_HOME': '/tmp',
                 'LANG': 'C.UTF-8', 'PATH': '/venv/bin:/usr/bin:/bin', 'VIRTUAL_ENV': '/venv',
                 'PYTHONDONTWRITEBYTECODE': '1', 'PYTHONNOUSERSITE': '1', 'OPENBLAS_NUM_THREADS': '1'}
    if installer is not None:
        variables['UV_PROJECT_ENVIRONMENT'] = '/venv'
        variables['PATH'] = '/usr/bin:/bin'
    for name, value in variables.items():
        plan += ['--setenv', name, value]
    return _capture([*plan, '--', *argv], deadline, stdout_file=stdout_file, task_owned=task_owned)


def _uv():
    executable = shutil.which('uv')
    if not executable:
        raise ToolError('uv is required to prepare customization tools')
    return Path(executable).resolve(strict=True)


def _rebase_seed(seed, runtime):
    """Copy the prepared wheels to an isolated venv and make its paths stable."""
    try:
        python = (seed / 'bin' / 'python').resolve(strict=True)
    except FileNotFoundError:
        raise ToolError('prepare the shared customization tool environment with uv sync first') from None
    base = python.parents[1]
    if (python.is_relative_to(seed.resolve()) or base.is_relative_to(CHECKOUT)
            or CHECKOUT.is_relative_to(base)):
        raise ToolError('the prepared tool environment needs a separate uv-managed interpreter')
    shutil.copytree(seed, runtime, symlinks=True, dirs_exist_ok=True)
    config = runtime / 'pyvenv.cfg'
    config.write_text(re.sub(r'^home = .*$', 'home = /python/bin', config.read_text(), flags=re.M))
    binary = runtime / 'bin' / 'python'
    binary.unlink()
    binary.symlink_to(f'/python/bin/{python.name}')
    _rebase_scripts(binary.parent, os.fsencode(seed / 'bin'), b'/venv/bin')
    return base


def _rebase_scripts(directory, source, target):
    for script in directory.iterdir():
        if script.is_symlink() or not script.is_file():
            continue
        with script.open('rb') as stream:
            first_line = stream.readline(4096)
            if first_line.startswith(b'#!') and source in first_line:
                with tempfile.NamedTemporaryFile(dir=directory, delete=False) as replacement:
                    path = Path(replacement.name)
                    try:
                        replacement.write(first_line.replace(source, target))
                        shutil.copyfileobj(stream, replacement)
                        replacement.close()
                        shutil.copymode(script, path)
                        path.replace(script)
                    finally:
                        path.unlink(missing_ok=True)


def _checked_tool_process(result, error):
    if result['exit_code']:
        raise ToolError(error)


def _research_receipts(directory):
    if not directory.is_symlink():
        yield from sorted(path for path in directory.glob('*.json') if not path.is_symlink() and path.is_file())


def read_draft_checkpoints(job_dir):
    """Read the durable, individually validated drafts of a planned Build job."""
    drafts = []
    for path in _research_receipts(Path(job_dir) / 'drafts'):
        try:
            record = read_json(path)
            if (not isinstance(record, dict) or record.get('scenario_id') != path.stem
                    or not isinstance(record.get('question'), dict)
                    or not isinstance(record.get('scorers'), dict)
                    or not isinstance(record.get('research_sources'), list)):
                raise ValueError('invalid saved construction checkpoint')
        except (OSError, ValueError):
            timeline.record('scenario', 'failed', directory=job_dir, operation='checkpoint',
                            scenario_id=path.stem, code='draft_checkpoint_invalid')
            continue
        drafts.append(record)
    return drafts


class ToolRuntime:
    def __init__(self, run_root, job_dir, role, *, web_policy=None, allow_install=False, source_ids=(),
                 source_aliases=None, plugin_access=None, candidate_path=None, research_jobs=(), build_context=None,
                 background_web=False):
        run_root = Path(run_root).resolve(strict=True)
        job_dir = Path(job_dir).resolve(strict=True)
        if job_dir.parent != run_root / 'jobs':
            raise ToolError('tool workspace requires a job in this run')
        if any(target.is_relative_to(Path(system).resolve())
               for target in (run_root, CHECKOUT) for system in _SYSTEM_DIRS):
            raise ToolError('tool workspace and checkout must be outside the sandbox system directories')
        self.root = run_root / 'tool-environment'
        self.run_root = run_root
        self.job_dir = job_dir
        self.role = role
        self.workspace = self.root / 'workspaces' / identifier(job_dir.name) / identifier(role)
        self.search_results = job_dir / 'search-results'
        self._source_receipts = job_dir / 'acquired-sources'
        self.web_policy = web_policy if role in WEB_SEARCH_ROLES else None
        self.can_acquire = role == 'build' and self.web_policy is not None
        self.background_web = background_web and self.can_acquire
        self.can_proxy = self.can_acquire and bool(configured_web_proxy(os.environ))
        self._workflow_tools = role in TOOL_ROLES
        self.allow_install = allow_install and self._workflow_tools
        self.sources = ResearchSources(run_root, self.web_policy)
        self.source_ids = {identifier(source_id) for source_id in source_ids} if self._workflow_tools else set()
        self._source_aliases = {identifier(alias): source_id for alias, source_id in (source_aliases or {}).items()
                                if source_id in self.source_ids}
        self._acquired = {}
        self._active_task = None
        self._tool_tasks = ToolTasks(job_dir)
        self._build_context = build_context if role == 'build' else None
        self._materials = {row['id']: row for row in (self._build_context or {}).get('sources', [])}
        self._draft_scope = {item['id']: item for item in (self._build_context or {}).get('planned_scenarios', [])}
        self._previous_search_files = {}
        self._research_jobs = tuple(research_jobs)
        self._previous_research = self._restore_research(job_dir, research_jobs) if role == 'build' else {}
        self._candidate = Path(candidate_path) if role in CANDIDATE_FILE_ROLES and candidate_path is not None else None
        self._candidate_files = None
        if self._candidate is not None and (self._candidate.parent != run_root / 'versions'
                                          or self._candidate.resolve(strict=True) != self._candidate):
            raise ToolError('candidate file access requires a version in this run')
        self._plugin_access = plugin_access if role == 'improve' else None
        if self._plugin_access is not None:
            self._plugin_root = run_root
            self._plugin_catalog = {row['ref']: row for row in plugin_access['catalog']}
            self._installable_plugins = set(plugin_access.get('installable', self._plugin_catalog))
            self._plugin_assessments = plugin_access.get('assessments', {})
            self._plugin_packages = {}

    def _restore_research(self, job_dir, research_jobs):
        if not research_jobs:
            return {}
        with timeline.span('web_archive', phase='restore') as activity:
            restored = self._read_research_receipts(job_dir, research_jobs)
            activity.update(status='reused' if restored else 'completed',
                            source_ids=[item['id'] for item in restored.get('sources', ())],
                            search_ids=[item['search_id'] for item in restored.get('searches', ())])
            return restored

    def _read_research_receipts(self, job_dir, research_jobs):
        sources, searches = [], []
        web_attempts = {}
        for job_id in dict.fromkeys(research_jobs):
            job = job_dir.parent / identifier(job_id)
            if job == job_dir or job.is_symlink():
                continue
            for attempt in read_web_attempts(job):
                key = (attempt['host'], attempt['network_route'])
                previous = web_attempts.get(key, {})
                summary = {**attempt, 'count': previous.get('count', 0) + 1}
                if source_id := attempt.get('source_id') or previous.get('last_source_id'):
                    summary['last_source_id'] = source_id
                if attempt['outcome'] in ('failed', 'timeout'):
                    summary['last_failure'] = {key: attempt[key] for key in ('outcome', 'phase', 'status_code')
                                               if key in attempt}
                elif 'last_failure' in previous:
                    summary['last_failure'] = previous['last_failure']
                web_attempts[key] = summary
            for receipt in _research_receipts(job / 'acquired-sources'):
                source_id = receipt.stem
                if source_id in self._acquired:
                    continue
                try:
                    record = self.sources.record(source_id)
                    artifact = record['artifact']
                    original = self.sources.original(source_id)
                    summary = {'id': source_id, 'filename': original.name,
                               'kind': artifact['kind'], 'path': artifact['path']}
                    if 'provenance' in record:
                        summary['provenance'] = record['provenance']
                        self.source_ids.update(record['provenance'].get('artifact_ids', ()))
                    else:
                        summary['url'] = record['web']['final_url']
                except (OSError, ValueError, KeyError, TypeError):
                    timeline.record('web_archive', 'skipped', phase='restore', source_id=source_id,
                                    code='receipt_unavailable')
                    continue
                sources.append(summary)
                self._acquired[source_id] = record
            for receipt in _research_receipts(job / 'search-results'):
                search_id = receipt.stem
                if not _SEARCH_ID.fullmatch(search_id) or search_id in self._previous_search_files:
                    continue
                try:
                    record = read_json(receipt)
                    summary = {key: record[key] for key in ('search_id', 'provider', 'queries')}
                except (OSError, ValueError, KeyError, TypeError):
                    timeline.record('web_archive', 'skipped', phase='restore', search_id=search_id,
                                    code='receipt_unavailable')
                    continue
                if summary['search_id'] != search_id:
                    timeline.record('web_archive', 'skipped', phase='restore', search_id=search_id,
                                    code='receipt_mismatch')
                    continue
                searches.append(summary)
                self._previous_search_files[search_id] = receipt
        self.source_ids.update(self._acquired)
        if not (sources or searches or web_attempts):
            return {}
        return {'sources': sources, 'searches': searches, 'web_attempts': list(web_attempts.values())}

    @property
    def previous_research(self):
        return self._previous_research

    @property
    def research_sources(self):
        self._refresh_sources()
        return list(self._acquired.values())

    def _refresh_sources(self):
        if self._active_task is None and not self._tool_tasks.active:
            return
        for receipt in _research_receipts(self._source_receipts):
            source_id = receipt.stem
            if source_id in self._acquired:
                continue
            try:
                record = self.sources.record(source_id)
                self.sources.original(source_id)
            except (OSError, ValueError, KeyError, TypeError):
                continue
            self.source_ids.add(source_id)
            self._acquired[source_id] = record

    @property
    def definitions(self):
        names = ['run_shell'] if self._workflow_tools else []
        if self.allow_install:
            names.append('install_packages')
        if self.web_policy is not None or self._previous_search_files:
            names.append('read_search_results')
        if self.can_acquire:
            names.extend(('open_url', 'download_file'))
        if self.can_acquire or self.source_ids:
            names.append('read_source')
        if self._draft_scope:
            names.append('save_draft')
        if self._build_context is not None:
            names.append('register_evidence')
        if self._plugin_access is not None:
            names.extend(('search_plugins', 'read_plugin'))
            if self._plugin_access.get('can_author'):
                names.append('save_plugin_draft')
        if self._candidate is not None:
            names.append('read_candidate_file')
        definitions = []
        for name in names:
            description, properties = _DEFINITIONS[name]
            properties = deepcopy(properties)
            if not self.can_proxy:
                properties.pop('use_proxy', None)
            if self.background_web and name in WEB_ACQUISITION_TOOLS:
                description += (' Starts in the background and returns a task ID. Check it with tool_status while '
                                'you continue other work.')
                if name == 'open_url':
                    properties['wait_s']['description'] = ('Maximum time for this fetch. Use tool_status to choose '
                                                          'whether to wait for its result.')
            if name == 'save_draft':
                properties['scenario_id']['enum'] = list(self._draft_scope)
                question = properties['question']
                kinds = {item.get('task_kind', 'text') for item in self._draft_scope.values()}
                if len(kinds) == 1:
                    field, other = ('case', 'turns') if kinds == {'files'} else ('turns', 'case')
                    question['properties'].pop(other)
                    question['required'].append(field)
                else:
                    question['oneOf'] = [{'required': ['turns']}, {'required': ['case']}]
            definitions.append({'name': name, 'description': description,
                                'parameters': {'type': 'object', 'properties': properties,
                                               'required': _required_arguments(name, properties),
                                               'additionalProperties': False}})
        if allowed := sorted(_BACKGROUND_TOOLS.intersection(names)):
            for name, (description, properties, required) in _TASK_CONTROLS.items():
                parameters = deepcopy(properties)
                if name == 'start_tool':
                    parameters['tool']['enum'] = allowed
                definitions.append({'name': name, 'description': description,
                                    'parameters': {'type': 'object', 'properties': parameters,
                                                   'required': required, 'additionalProperties': False}})
        return definitions

    def _check_arguments(self, name, arguments):
        if not isinstance(name, str):
            raise ToolError('tool is unavailable in this job')
        parameters = next((tool['parameters'] for tool in self.definitions if tool['name'] == name), None)
        if parameters is None:
            raise ToolError('tool is unavailable in this job')
        if not isinstance(arguments, dict):
            raise ToolError(f'{name} arguments must be an object')
        missing = set(parameters['required']) - arguments.keys()
        unexpected = arguments.keys() - parameters['properties'].keys()
        problems = []
        if missing:
            problems.append('missing ' + ', '.join(sorted(missing)))
        if unexpected:
            problems.append('unexpected ' + ', '.join(sorted(map(str, unexpected))))
        if problems:
            raise ToolError(f'{name} arguments: ' + '. '.join(problems))

    def call_for_model(self, name, arguments, *, timeout, pause_requested=None):
        if self.background_web and name in WEB_ACQUISITION_TOOLS:
            arguments = {'tool': name, 'arguments': arguments}
            name = 'start_tool'
        return self.call(name, arguments, timeout=timeout, pause_requested=pause_requested)

    def call(self, name, arguments, *, timeout, pause_requested=None):
        self._refresh_sources()
        self._check_arguments(name, arguments)
        try:
            deadline = time.monotonic() + number(timeout, 'tool timeout')
            if name == 'open_url' and 'wait_s' in arguments:
                deadline = min(deadline, time.monotonic() + _open_wait(arguments['wait_s']))
        except ValueError as exc:
            raise ToolError(str(exc)) from None
        if name in _TASK_CONTROLS:
            return self._control_task(name, arguments, deadline, pause_requested=pause_requested)
        if name == 'search_plugins':
            return self._search_plugins(arguments, deadline)
        if name == 'read_plugin':
            return self._read_plugin(arguments, deadline)
        if name == 'save_plugin_draft':
            return self._save_plugin_draft(arguments, deadline)
        if name == 'read_candidate_file':
            return self._read_candidate_file(arguments, deadline)
        if name == 'save_draft':
            return self._save_draft(arguments, deadline)
        if name == 'register_evidence':
            return self._register_evidence(arguments, deadline)
        with timeline.tags(tool=name):
            if name == 'read_search_results':
                return self._read_search_results(arguments, deadline)
            if name == 'open_url':
                return self._open(arguments['url'], deadline, use_proxy=arguments.get('use_proxy', False),
                                  **_pagination(arguments))
            if name == 'read_source':
                source_id = arguments['source_id']
                if not isinstance(source_id, str):
                    raise ToolError('source is unavailable in this job')
                artifact_id = self._source_aliases.get(source_id, source_id)
                if artifact_id not in self.source_ids:
                    raise ToolError('source is unavailable in this job')
                section = arguments.get('section')
                paging = _pagination(arguments)
                if 'section' not in arguments:
                    result = self.sources.outline(artifact_id, deadline=deadline, **paging)
                elif not isinstance(section, str) or not section.strip():
                    raise ToolError('section must be a nonempty source locator')
                else:
                    result = self.sources.read_section(artifact_id, section, deadline=deadline, **paging)
                return {**result, 'source_id': source_id}
            if name == 'download_file':
                return self._download(arguments['url'], arguments.get('filename'), deadline,
                                      use_proxy=arguments.get('use_proxy', False))
            # Shell and installation share this run's environment. Concurrent
            # retrieval can proceed without waiting for workspace mutation.
            self.root.mkdir(mode=0o700, exist_ok=True)
            with _lock(self.root / '.lock', deadline):
                _remaining(deadline)
                if name == 'install_packages':
                    return self._install(arguments['packages'], deadline)
                return self._shell(arguments['command'], deadline)

    def _control_task(self, action, arguments, deadline, *, pause_requested=None):
        if action == 'cancel_tool':
            receipt = self._tool_tasks.cancel(arguments['task_id'])
        elif action == 'tool_status':
            wait = None
            if 'wait_s' in arguments:
                wait = min(_remaining(deadline), _tool_seconds(arguments['wait_s'], 'tool wait_s'))
            receipt = self._tool_tasks.status(arguments['task_id'], wait_s=wait, pause_requested=pause_requested)
        else:
            tool = arguments['tool']
            if not isinstance(tool, str) or tool not in _BACKGROUND_TOOLS:
                raise ToolError('this tool cannot run in the background')
            inputs = arguments['arguments']
            self._check_arguments(tool, inputs)
            if 'timeout_s' in arguments:
                deadline = min(deadline, time.monotonic() + _tool_seconds(arguments['timeout_s'], 'tool timeout_s'))
            if tool == 'open_url' and 'wait_s' in inputs:
                deadline = min(deadline, time.monotonic() + _open_wait(inputs['wait_s']))
            _remaining(deadline)
            runtime = {'role': self.role, 'web_policy': self.web_policy, 'allow_install': self.allow_install,
                       'source_ids': sorted(self.source_ids)}
            if tool == 'read_search_results':
                runtime['research_jobs'] = self._research_jobs
            elif tool == 'read_source':
                runtime['source_aliases'] = self._source_aliases
            elif tool == 'read_plugin':
                runtime['plugin_access'] = self._plugin_access
            elif tool == 'read_candidate_file':
                runtime['candidate_path'] = str(self._candidate)
            elif tool == 'register_evidence':
                materials = self._acquired | self._materials
                runtime['build_context'] = {'sources': list(materials.values())}
            return self._tool_tasks.start(tool, inputs, runtime=runtime, deadline=deadline)
        self._refresh_sources()
        return receipt

    def close_background_tasks(self):
        self._tool_tasks.close()

    def _search_plugins(self, arguments, deadline):
        paging = _pagination(arguments)
        keys = ('query', 'domain', 'category', 'kind')
        filters = {key: arguments.get(key, '') for key in keys}
        if any(not isinstance(value, str) for value in filters.values()):
            raise ToolError('plugin search filters must be text')
        filters = {key: value.strip().casefold() for key, value in filters.items()}
        terms = filters.pop('query').split()
        matches = []
        for ref, row in sorted(self._plugin_catalog.items()):
            _remaining(deadline)
            tags = {
                'domain': row.get('domains', ()),
                'category': row.get('categories', ()),
                'kind': {component['kind'] for component in row['components']},
            }
            if any(value and value not in {tag.casefold() for tag in tags[key]}
                   for key, value in filters.items()):
                continue
            searchable = ' '.join([
                ref, row.get('description', ''), *tags['domain'], *tags['category'], *tags['kind'],
                *(component['name'] for component in row['components']),
            ]).casefold()
            if all(term in searchable for term in terms):
                matches.append({**plugin_policy._option(row),
                                'installable': ref in self._installable_plugins,
                                'blocked_by': self._plugin_assessments.get(ref, []),
                                **{key: row[key] for key in ('local', 'official', 'conflict', 'run_draft') if key in row}})
        return _page(matches, field='plugins', **paging)

    def _read_plugin(self, arguments, deadline):
        paging = _pagination(arguments)
        ref = arguments['ref']
        if not isinstance(ref, str) or ref not in self._plugin_catalog:
            raise ToolError('choose an exact plugin reference from this run catalog')
        entry = self._plugin_catalog[ref]
        if entry.get('conflict'):
            raise ToolError('the plugin reference conflicts with its catalog version')
        if not plugin_policy.download_available(entry, offline=self._plugin_access['offline'],
                                                pins=self._plugin_root / 'plugin-pins'):
            raise ToolError('the plugin is not cached and this run is offline')
        path = arguments.get('path')
        if 'path' in arguments:
            try:
                _validate_path(path)
            except (TypeError, ValueError):
                raise ToolError('choose an exact relative path listed in the plugin package') from None
        _remaining(deadline)
        package = self._plugin_packages.get(ref)
        if package is None:
            try:
                package = plugin_delivery.load_package(
                    self._plugin_root, self._plugin_catalog, ref, library_path=self._plugin_access['library'],
                    offline=self._plugin_access['offline'],
                )
            except (OSError, ValueError):
                raise ToolError('the pinned plugin package is unavailable') from None
            self._plugin_packages[ref] = package
        _remaining(deadline)
        if path is None:
            return {'ref': ref, **_page(sorted(package.files), field='files', **paging)}
        if path not in package.files:
            raise ToolError('file does not exist in the pinned plugin package')
        try:
            content = package.files[path][0].decode('utf-8')
        except UnicodeDecodeError:
            raise ToolError('the plugin file is not UTF-8 text') from None
        return {'ref': ref, 'path': path, **_page(content, field='text', **paging)}

    def _save_plugin_draft(self, arguments, deadline):
        _remaining(deadline)
        access = self._plugin_access
        try:
            record = plugin_authoring.save(self._plugin_root, self.job_dir, arguments, catalog=self._plugin_catalog,
                                           library_path=access['library'], offline=access['offline'])
        except OSError as exc:
            raise ToolError('could not save the plugin draft or read its base version') from exc
        except (ValueError, TypeError) as exc:
            raise ToolError(str(exc)) from exc
        refs, _, assessments = plugin_policy.selection(self._candidate, [record], access['protocol'],
                                                      protected=access['protected'], offline=access['offline'],
                                                      pins=self._plugin_root / 'plugin-pins')
        self._plugin_catalog[record['ref']] = record
        self._installable_plugins.update(refs)
        self._plugin_assessments.update(assessments)
        return {**plugin_policy._option(record), 'installable': bool(refs),
                'blocked_by': assessments[record['ref']], 'run_draft': True}

    def _read_candidate_file(self, arguments, deadline):
        paging = _pagination(arguments)
        path = arguments['path']
        if not isinstance(path, str):
            raise ToolError('choose an exact path from candidate_paths')
        _remaining(deadline)
        try:
            if self._candidate_files is None:
                self._candidate_files = source_files(self._candidate)
            file = self._candidate_files.get(path)
            if file is None:
                raise ToolError('choose an exact path from candidate_paths')
            offset, length = paging['offset'], paging['length']
            if file.resolve(strict=True) != file:
                raise ToolError('the candidate file is unavailable')
            with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'r', encoding='utf-8') as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise ToolError('the candidate file is unavailable')
                content, more = _read_text(stream, offset, length, deadline)
        except UnicodeDecodeError:
            raise ToolError('the candidate file is not UTF-8 text') from None
        except TimeoutError:
            raise ToolError('tool execution deadline exceeded') from None
        except OSError:
            raise ToolError('the candidate file is unavailable') from None
        return {'path': path, 'text': content, 'offset': offset,
                'next_offset': offset + len(content) if more else None}

    def _sandbox(self, argv, runtime, base, deadline, *, install=False, project=None, network=False,
                 stdout_file=None):
        installer = None
        if install:
            cache = self.root / 'uv-cache'
            cache.mkdir(exist_ok=True)
            installer = (_uv(), cache, project)
        sources = () if install else [(sid, self.sources.original(sid)) for sid in sorted(self.source_ids)]
        return _sandbox(argv, runtime=runtime, base=base, deadline=deadline, workspace=self.workspace,
                        installer=installer, network=network, sources=sources, stdout_file=stdout_file,
                        task_owned=self._active_task is not None)

    def _publish(self, runtime, base):
        atomic(self.root / 'current.json', {'generation': runtime.name, 'base': str(base)})

    def _generation(self):
        versions = self.root / 'versions'
        versions.mkdir(exist_ok=True)
        return Path(tempfile.mkdtemp(dir=versions))

    def _current(self, deadline):
        current = self.root / 'current.json'
        if current.exists():
            record = read_json(current)
            timeline.record('tool_setup', 'reused', phase='environment')
            return self.root / 'versions' / identifier(record['generation']), Path(record['base'])
        with _tool_phase('tool_setup', phase='environment') as setup:
            project = self.root / 'project'
            project.mkdir(exist_ok=True)
            for name in _PROJECT_FILES:
                shutil.copyfile(PROJECT / name, project / name)
            runtime = self._generation()
            try:
                base = _rebase_seed(_prepared_seed(), runtime)
                result = self._sandbox(['/uv', 'sync', '--project', '/project', '--locked', '--offline',
                    '--no-python-downloads', '--no-config', '--no-build', '--no-sources', '--link-mode', 'copy',
                    '--cache-dir', '/cache'], runtime, base, deadline, install=True, project=project)
                setup['exit_code'] = result['exit_code']
                _checked_tool_process(result, 'offline environment sync failed; prepare the shared environment from the current lock')
                self._publish(runtime, base)
            except BaseException:
                shutil.rmtree(runtime, ignore_errors=True)
                raise
            return runtime, base

    def _shell(self, command, deadline):
        if not isinstance(command, str) or not command.strip():
            raise ToolError('shell command must be nonempty text')
        if '\0' in command or len(command.encode('utf-8', errors='surrogatepass')) > 64 * 1024:
            raise ToolError('shell command is too large or contains a null character')
        if any(0xd800 <= ord(char) <= 0xdfff for char in command):
            raise ToolError('shell command contains invalid Unicode')
        self.workspace.mkdir(mode=0o700, parents=True, exist_ok=True)
        runtime, base = self._current(deadline)
        # Limit resource use by the shell and its children. The
        # namespace and parent deadline also contain descendants of the shell.
        with _tool_phase('shell', phase='execute') as executed:
            result = self._sandbox(['/usr/bin/prlimit', '--as=2147483648', '--nproc=1024',
                '--nofile=256', '--', '/bin/sh', '-c', command], runtime, base, deadline)
            executed['exit_code'] = result['exit_code']
            if result['exit_code'] != 0:
                executed.update(status='failed', code='nonzero_exit')
            return result

    def _install(self, packages, deadline):
        if (not isinstance(packages, list) or not 1 <= len(packages) <= 16 or
                any(not isinstance(spec, str) or len(spec) > 200 or not _PACKAGE.fullmatch(spec)
                    for spec in packages)):
            raise ToolError('use up to 16 named Python packages with optional versions and extras')
        current, base = self._current(deadline)
        runtime = self._generation()
        try:
            with timeline.span('package_install', phase='prepare'):
                shutil.copytree(current, runtime, symlinks=True, dirs_exist_ok=True)
            common = ['/uv', 'pip']
            # The networked installer probes the trusted base interpreter only.
            # A run wheel may contain .pth hooks in /venv, outside that Python's site.
            options = ['--python', _BASE_PYTHON, '--prefix', '/venv',
                       '--no-python-downloads', '--no-config', '--cache-dir', '/cache']
            with tempfile.NamedTemporaryFile(mode='w+', encoding='utf-8', errors='replace',
                                             dir=runtime, prefix='.pins-', suffix='.txt') as inventory:
                with _tool_phase('package_install', phase='inventory') as inspected:
                    present = self._sandbox([*common, 'freeze', '--offline', *options], runtime, base, deadline,
                                            install=True, stdout_file=inventory)
                    inspected['exit_code'] = present['exit_code']
                    _checked_tool_process(present, 'could not read the installed tool package versions')
                    inventory.seek(0)
                    if any(not _PIN.fullmatch(line.rstrip('\n')) for line in inventory):
                        raise ToolError('cannot preserve the installed tool package versions')
                # Pass the complete inventory as requirements so the resolver preserves every existing pin.
                with _tool_phase('package_install', phase='install') as installed:
                    result = self._sandbox([*common, 'install', *options, '--default-index', PYPI,
                        '--only-binary', ':all:', '--no-sources', '--link-mode', 'copy',
                        '--requirements', '/venv/' + Path(inventory.name).name, '--', *packages],
                        runtime, base, deadline, install=True, network=True)
                    installed['exit_code'] = result['exit_code']
                    _checked_tool_process(result, 'package installation failed; check PyPI wheel availability and compatibility with installed versions')
            with timeline.span('package_install', phase='publish'):
                _rebase_scripts(runtime / 'bin', b'/python/bin/', b'/venv/bin/')
                self._publish(runtime, base)
        except BaseException:
            shutil.rmtree(runtime, ignore_errors=True)
            raise
        shutil.rmtree(current, ignore_errors=True)
        return {'packages': packages, 'installed': True}

    def record_search(self, result):
        """Save sources reported by the job's native search tool for later paging."""
        if self.web_policy is None:
            raise ToolError('search results are unavailable in this job')
        candidates = []
        for candidate in result['results']:
            try:
                _admit_url(candidate['url'], self.web_policy)
            except ValueError:
                continue
            candidates.append(candidate)
        search_id = uuid4().hex
        public = {'search_id': search_id, 'provider': result['provider'], 'queries': result['queries'],
                  'results': candidates}
        atomic(self.search_results / f'{search_id}.json', public)
        return public

    def _read_search_results(self, arguments, deadline):
        search_id = arguments['search_id']
        if not isinstance(search_id, str) or not _SEARCH_ID.fullmatch(search_id):
            raise ToolError('search result is unavailable in this job')
        path = self._previous_search_files.get(search_id)
        if path is None and self.web_policy is not None and not self.search_results.is_symlink():
            path = self.search_results / f'{search_id}.json'
        if path is None or path.is_symlink():
            raise ToolError('search result is unavailable in this job')
        raw = 'length' in arguments or 'offset' in arguments
        if raw and ('result_count' in arguments or 'result_offset' in arguments):
            raise ToolError('choose result_offset and result_count for whole hits, or offset and length for raw JSON')
        try:
            record = path.read_text(encoding='utf-8') if raw else read_json(path)
        except (OSError, ValueError):
            raise ToolError('search result is unavailable in this job') from None
        _remaining(deadline)
        if raw:
            return {'search_id': search_id, **_page(record, field='text', **_pagination(arguments))}
        pagination = {target: arguments[key] for key, target in (('result_offset', 'offset'), ('result_count', 'length'))
                      if key in arguments}
        page = _page(record['results'], field='results', **_pagination(pagination))
        return {'search_id': search_id, 'provider': record['provider'], 'queries': record['queries'],
                'results': page['results'], 'result_offset': page['offset'], 'next_result_offset': page['next_offset']}

    def _acquire(self, url, deadline, *, use_proxy, fallback_filename=None):
        if not isinstance(url, str) or not url.strip():
            raise ToolError('source URL must be nonempty text')
        source = self.sources.acquire(url, timeout=_remaining(deadline),
                                      fallback_filename=fallback_filename, use_proxy=use_proxy)
        self._remember_source(source)
        return source

    def _remember_source(self, source):
        source_id = source['artifact']['id']
        receipt = self._source_receipts / f'{source_id}.json'
        if not receipt.exists():
            atomic(receipt, {'source_id': source_id})
        if self._active_task is not None:
            self._active_task.progress(source_id=source_id, path=source['artifact']['path'])
        self.source_ids.add(source_id)
        self._acquired[source_id] = source

    def _save_draft(self, arguments, deadline):
        from . import data, data_plan, scorers, source_evidence

        sid = arguments['scenario_id']
        if not isinstance(sid, str) or sid not in self._draft_scope:
            raise ToolError('save a draft only for a scenario assigned to this job')
        context = self._build_context
        sources = {**self._acquired, **self._materials}
        existing = context.get('scorers', {})
        try:
            catalog = dict(existing)
            for checkpoint in read_draft_checkpoints(self.job_dir):
                catalog = scorers.register(catalog, checkpoint['scorers'])
        except ValueError as exc:
            raise ToolError(str(exc)) from None

        def validate(row):
            nonlocal catalog
            catalog = scorers.register_for_task(catalog, arguments.get('scorers', {}), row)
            data.questions([row], sources=sources, scorer_catalog=catalog)
            data.assert_scoring_protocol([row], context['protocol'])
            source_evidence.excerpts([row], sources, run_root=self.run_root, goal=context['goal'])

        with timeline.tags(scenario_id=sid), timeline.span('scenario', operation='checkpoint'):
            _remaining(deadline)
            draft = arguments['question']
            accepted, issues = data_plan.bind_drafts({'questions': {sid: draft}}, [self._draft_scope[sid]],
                                                     validate=validate)
            if sid in issues:
                raise ToolError(issues[sid])
            row = accepted[sid]
            used = scorers.used([row], catalog)
            research_sources = [sources[key] for key in source_evidence.related_sources(row['sources'], sources)
                                if key not in self._materials]
            _remaining(deadline)
            atomic(self.job_dir / 'drafts' / f'{sid}.json', {
                'scenario_id': sid,
                'question': draft,
                'scorers': {key: value for key, value in used.items() if key not in existing},
                'research_sources': research_sources,
            })
        return {'scenario_id': sid, 'saved': True}

    def _register_evidence(self, arguments, deadline):
        source_ids = arguments['source_ids']
        if (not isinstance(source_ids, list) or not source_ids
                or any(not isinstance(item, str) for item in source_ids)):
            raise ToolError('evidence needs one or more original source IDs')
        source_ids = list(dict.fromkeys(source_ids))
        available = {**self._acquired, **self._materials}
        if any(item not in available for item in source_ids):
            raise ToolError('evidence refers to a source unavailable in this job')
        method = arguments['method']
        if not isinstance(method, str) or not method.strip():
            raise ToolError('evidence method must be nonempty text')
        artifact_ids = []
        for item in source_ids:
            record = available[item]
            if artifact := record.get('artifact'):
                artifact_ids.append(artifact['id'])
            artifact_ids.extend(record.get('provenance', {}).get('artifact_ids', ()))
        with timeline.span('web_archive', phase='derive', source_ids=source_ids) as archive:
            try:
                with _workspace_file(self.workspace, arguments['path']) as (source, filename):
                    record = self.sources.derived(source, filename, source_ids=source_ids,
                                                  artifact_ids=list(dict.fromkeys(artifact_ids)), method=method,
                                                  deadline=deadline)
            except FileNotFoundError:
                raise ToolError('evidence file was not found. Write it inside /work before registering it') from None
            except OSError:
                raise ToolError('evidence workspace file could not be read or archived') from None
            self._remember_source(record)
            archive['source_id'] = record['id']
        return {'source_id': record['id'], 'path': record['artifact']['path'], 'kind': record['artifact']['kind']}

    def _open(self, url, deadline, *, offset, length, use_proxy):
        source = self._acquire(url, deadline, use_proxy=use_proxy)
        source_id = source['artifact']['id']
        if self._active_task is not None:
            self._active_task.progress(phase='outline', phase_status='started')
        try:
            outline = self.sources.outline(source_id, offset=offset, length=length, deadline=deadline)
        except TimeoutError:
            outline = {'source_id': source_id, 'status': 'timeout'}
        except (OSError, ValueError):
            outline = {'source_id': source_id, 'status': 'unavailable'}
        return {'source_id': source_id, 'source': source, 'outline': outline}

    def _download(self, url, filename, deadline, *, use_proxy):
        if filename is not None and not is_download_basename(filename):
            raise ToolError('download filename must be a basename')
        source = self._acquire(url, deadline, use_proxy=use_proxy, fallback_filename=filename)
        web = source['web']
        return {'filename': source['artifact'].get('filename', 'original'),
                'source_id': source['id'], 'path': source['artifact']['path'], 'kind': source['artifact']['kind'],
                'url': web['final_url'], 'content_type': web['content_type'], 'bytes': web['bytes'],
                'network_route': web['network_route']}
