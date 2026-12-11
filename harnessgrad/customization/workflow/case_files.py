"""Resolve file cases to the shared sandboxed task and verifier contract."""
from __future__ import annotations

from base64 import b64decode
from binascii import Error as Base64Error
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from eval.run.task_contract import ANSWER_FILE
from harnessgrad.improvement.contracts import is_relative_path

from . import grading, scorers
from .contracts import digest, encode, identifier, number, text
from .runtime_contract import public_task
from .web_sources import ResearchSources


_PRIVATE = '.harnessgrad-case'
_RESERVED = {_PRIVATE, 'verifier', 'task.json', '.harnessgrad-home', '.responses', 'trace.jsonl'}
_ENV = {'kind': 'files'}
_CHECK = '''
import json
import math
import re
import runpy
import stat
from pathlib import Path


def artifact_status(root, relative):
    parts = relative.split('/')
    for index, part in enumerate(parts):
        root = root / part
        try:
            info = root.lstat()
        except FileNotFoundError:
            return 'missing'
        if index == len(parts) - 1:
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                return 'invalid'
        elif not stat.S_ISDIR(info.st_mode):
            return 'invalid'
    return 'present'


root = Path.cwd()
private = Path(__file__).parent
spec = json.loads((private / 'case.json').read_text(encoding='utf-8'))
statuses = {path: artifact_status(root, path) for path in spec['outputs']}
missing = [path for path, status in statuses.items() if status == 'missing']
invalid = [path for path, status in statuses.items() if status == 'invalid']
checks = []
if missing or invalid:
    score = 0.0
    reason = 'invalid_outputs' if invalid else 'missing_outputs'
else:
    scorer = runpy.run_path(str(private / 'score.py'))
    result = scorer['score'](root, spec['reference'])
    score = result
    if isinstance(result, dict):
        if set(result) != {'score', 'checks'} or not isinstance(result['checks'], list):
            raise ValueError('structured file score requires score and checks')
        names = set()
        for check in result['checks']:
            if not isinstance(check, dict) or set(check) != {'requirement', 'passed'}:
                raise ValueError('file check requires requirement and passed')
            name = check['requirement']
            if (not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,95}', name)
                    or name in names or type(check['passed']) is not bool):
                raise ValueError('file check requires a unique portable ID and boolean verdict')
            names.add(name)
        score, checks = result['score'], result['checks']
    if type(score) not in (int, float) or not math.isfinite(score) or not 0 <= score <= 1:
        raise ValueError('file verifier must return a finite score from 0 to 1')
    reason = 'requirements_met' if score == 1 else 'requirements_not_met'
evidence = {'measured': True, 'reason': reason, 'missing_outputs': missing,
            'invalid_outputs': invalid, 'checks': checks}
(root / 'verifier' / 'evidence.json').write_text(json.dumps(evidence), encoding='utf-8')
(root / 'verifier' / 'reward.txt').write_text(str(score), encoding='utf-8')
'''


def _path(path):
    if not is_relative_path(path) or path.split('/')[0] in _RESERVED:
        raise ValueError('case paths must be relative workdir paths outside platform-owned files')
    return path


def validate(spec, *, sources=None, scorer_catalog=None):
    if not isinstance(spec, dict) or set(spec) != {'kind', 'goal', 'inputs', 'outputs', 'verifier'} \
            or spec['kind'] != 'files':
        raise ValueError('file case requires kind, goal, inputs, outputs and verifier')
    text(spec['goal'], 'case goal')
    if not isinstance(spec['inputs'], list) or not isinstance(spec['outputs'], list) or not spec['outputs']:
        raise ValueError('file case requires an input list and at least one required output')
    paths = [_path(path) for path in spec['outputs']]
    for entry in spec['inputs']:
        if not isinstance(entry, dict) or set(entry) != {'source', 'path'}:
            raise ValueError('case inputs need a registered source ID and a workdir path')
        source = identifier(entry['source'])
        if sources is not None and source not in sources:
            raise ValueError('case input references an unregistered source')
        paths.append(_path(entry['path']))
    path_set = {Path(path) for path in paths}
    if len(path_set) != len(paths) or any(set(path.parents) & path_set for path in path_set):
        raise ValueError('case input and output paths must be distinct and must not overlap')
    verifier = spec['verifier']
    if not isinstance(verifier, dict) or set(verifier) not in ({'code', 'reference'}, {'scorer', 'reference'}):
        raise ValueError('file verifier requires a private reference and code or a shared scorer ID')
    if 'scorer' in verifier:
        scorer_id = identifier(verifier['scorer'])
        if scorer_catalog is not None:
            scorers.code(scorer_catalog, scorer_id, 'files')
    else:
        try:
            compile(text(verifier['code'], 'file verifier code'), '<file case verifier>', 'exec')
        except SyntaxError as exc:
            raise ValueError('file verifier code has invalid syntax') from exc
    encode(verifier['reference'])
    return spec


def _inputs(spec, root, sources, cache):
    archive = ResearchSources(root)
    files, binding = [], {}
    for entry in spec['inputs']:
        source_id = entry['source']
        source = sources.get(source_id)
        if source is None:
            raise ValueError('case input references an unregistered source')
        if 'artifact' in source:
            artifact = identifier(source['artifact']['id'])
            if artifact not in cache:
                cache[artifact] = archive.case_input(artifact)
            path, checksum = cache[artifact]
            setup = {'from': str(path)}
        else:
            content = source.get('text')
            if not isinstance(content, str):
                raise ValueError('case input must contain snapshotted text or an archived file')
            checksum = source.get('sha256') or digest(content)
            setup = {'content': content}
        files.append({'path': entry['path'], **setup})
        binding[source_id] = checksum
    return files, binding


def compile_case(row, *, root, sources, source_cache=None, scorer_catalog=None):
    """Prepare the required files and executable steps for one development task."""
    if 'turns' in row:
        prompts = []
        steps = []
        for turn in row['turns']:
            prompts.append(turn['prompt'])
            steps.append({'task': public_task(prompts, []),
                          'scoring': scorers.bind_text(turn['scoring'], scorer_catalog),
                          'verifier': {'kind': 'answer', 'expected': None, 'trial_evidence': {'version': 1}}})
        return {'steps': steps, 'setup': {'files': []}, 'env': dict(_ENV),
                'outputs': [ANSWER_FILE], 'binding': {}}

    spec = row['case']
    files, binding = _inputs(spec, root, sources, {} if source_cache is None else source_cache)
    file_scorer = spec['verifier']
    code = (scorers.code(scorer_catalog, file_scorer['scorer'], 'files')
            if 'scorer' in file_scorer else file_scorer['code'])
    verifier = {
        'kind': 'command',
        'argv': ['/usr/bin/python3', '-I', '-B', f'{_PRIVATE}/check.py'],
        # Restore the pinned input files with the referee's private materials.
        # The actor's workdir is writable; its copies cannot define the reference.
        'inputs': [*files, {'path': f'{_PRIVATE}/check.py', 'content': _CHECK},
                   {'path': f'{_PRIVATE}/score.py', 'content': code},
                   {'path': f'{_PRIVATE}/case.json', 'content': encode({
                       'outputs': spec['outputs'], 'reference': spec['verifier']['reference']})}],
        'network': 'none',
        'reward_file': '/verifier/reward.txt',
        'evidence_file': '/verifier/evidence.json',
        'result_contract': {'version': 1, 'score_range': [0, 1], 'require_exit_zero': True},
    }
    task = {'task_id': row['id'], 'goal': spec['goal'],
            'submission': {'kind': 'files', 'paths': spec['outputs']}}
    return {'steps': [{'task': task, 'verifier': verifier}], 'setup': {'files': files},
            'env': dict(_ENV), 'outputs': spec['outputs'], 'binding': binding}


def _file_bytes(entry):
    if 'content' in entry:
        if not isinstance(entry['content'], str):
            raise ValueError('control file content must be text')
        return entry['content'].encode('utf-8')
    try:
        return b64decode(entry['content_b64'], validate=True)
    except (Base64Error, TypeError, ValueError) as exc:
        raise ValueError('control file content_b64 must be valid base64') from exc


def validate_controls(spec, tests):
    if not isinstance(tests, list):
        raise ValueError('file case requires positive and negative verifier controls')
    outputs = set(spec['outputs'])
    has_full_score = has_wrong_content = False
    examples = set()
    for control in tests:
        if not isinstance(control, dict) or set(control) != {'files', 'score'} \
                or not isinstance(control['files'], list):
            raise ValueError('file verifier control needs a file list and expected score')
        score = number(control['score'], 'expected file control score', maximum=1)
        files = {}
        for entry in control['files']:
            if not isinstance(entry, dict) or set(entry) not in ({'path', 'content'}, {'path', 'content_b64'}):
                raise ValueError('file control needs a path and one representation of its content')
            path = _path(entry['path'])
            if path in files or path not in outputs:
                raise ValueError('file controls may only populate distinct declared output paths')
            files[path] = _file_bytes(entry)
        if score == 1:
            if files.keys() != outputs:
                raise ValueError('successful file control must provide every required output')
            has_full_score = True
        elif files.keys() == outputs:
            has_wrong_content = True
        example = tuple(sorted(files.items()))
        if example in examples:
            raise ValueError('file verifier controls must supply distinct output fixtures')
        examples.add(example)
    if not has_full_score or not has_wrong_content:
        raise ValueError('file case requires a full-score control and a control with all output files '
                         'present but a score below one')
    return tests


def check_controls(row, tests, *, root, sources, timeout, source_cache=None, scorer_catalog=None,
                   scratch=None, implementation=None, pause_requested=None, control_results=None):
    from eval.verification.verifier import _verify

    try:
        tests = validate_controls(row['case'], tests)
    except (ValueError, KeyError, TypeError) as exc:
        # Keep the detailed server-authored validation error for question repair.
        raise grading.CalibrationControlIssue(str(exc), code='control_invalid') from exc
    case = compile_case(row, root=root, sources=sources, source_cache=source_cache,
                        scorer_catalog=scorer_catalog)
    work_root = Path(os.environ.get('HARNESSGRAD_WORK_ROOT') or Path(root) / 'runtime')
    work_root.mkdir(parents=True, exist_ok=True)
    for index, control in enumerate(tests, 1):
        def evaluate():
            with TemporaryDirectory(prefix='hg-file-control-', dir=work_root) as directory:
                workdir = Path(directory) / 'task'
                workdir.mkdir()
                for entry in control['files']:
                    output = workdir / entry['path']
                    output.parent.mkdir(parents=True, exist_ok=True)
                    output.write_bytes(_file_bytes(entry))
                verdict = _verify(workdir, case['steps'][0]['verifier'], '', sandbox=True,
                                  timeout_s=timeout, env=case['env'])
                if verdict.get('unmeasured'):
                    if type(verdict.get('exit_code')) is int and verdict['exit_code'] != 0:
                        raise grading.CalibrationControlIssue('file verifier command exited without a score',
                                                               control=index, code='scorer_process_failed')
                    if verdict.get('outcome') == 'timeout':
                        raise grading.CalibrationControlIssue('file verifier exceeded the control deadline',
                                                               control=index, code='scorer_timeout')
                    raise ValueError('file verifier did not complete calibration: ' + verdict['unmeasured'])
                return verdict.get('score')

        identity = None if implementation is None else {'implementation': implementation, 'case': case,
            'control': control, 'index': index, 'timeout_s': timeout}
        grading.run_control(evaluate, expected=control['score'], scratch=scratch, identity=identity,
            task_id=row['id'], operation='files', control=index, total=len(tests), pause_requested=pause_requested,
            control_results=control_results,
            mismatch=lambda: grading.CalibrationControlIssue('file verifier failed its independently reviewed controls',
                                                               control=index))
    return {'id': row['id'], 'cases': len(tests), 'kind': 'files'}
