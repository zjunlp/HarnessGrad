"""Qualification of candidate resources through a real CLI editor and native probes.

This is an opt-in experimental tool, not a benchmark score or an RSI policy. Each
attempt has a fresh evidence directory; failures are never retried in place.
Credentials are supplied from a private file and never serialized in receipts.
"""
from __future__ import annotations

import argparse
import contextlib
import fnmatch
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import subprocess
import shlex
import re
import copy
import sys
import time
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
SCHEMA = 'harnessgrad.surface-qualification.v1'
IGNORED = {'.git', '__pycache__', '.venv', 'node_modules', '.state', 'evidence', '_harnessgrad', '.gitignore', '.codex-home'}
META_KEYS = {'HG_DSH_ROOT', 'HG_DSH_NODE', 'HG_IMPROVER_CONFIG',
             'HG_IMPROVER_DSH_HOME', 'HG_IMPROVER_MODEL', 'DEEPSEEK_API_KEY'}


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def save(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + '.new')
    with temporary.open('x', encoding='utf-8') as handle:
        os.chmod(temporary, 0o600)
        json.dump(value, handle, ensure_ascii=False, indent=2)
        handle.write('\n')
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)


def safe_relative(value: str) -> str:
    if (not isinstance(value, str) or not value or '\\' in value
            or PurePosixPath(value).is_absolute()
            or '..' in PurePosixPath(value).parts):
        raise ValueError(f'not a candidate-relative resource pattern: {value!r}')
    return value


def validate_plan(plan: dict) -> dict:
    if not isinstance(plan, dict) or plan.get('schema') != SCHEMA:
        raise ValueError('unsupported surface qualification plan')
    if not isinstance(plan.get('harness'), str) or not plan['harness']:
        raise ValueError('plan needs harness name')
    surfaces = plan.get('surfaces')
    if not isinstance(surfaces, list) or not surfaces:
        raise ValueError('plan needs one or more supported surfaces')
    names = set()
    for surface in surfaces:
        if not isinstance(surface, dict) or not isinstance(surface.get('id'), str) or not surface['id']:
            raise ValueError('surface needs an id')
        if surface['id'] in names:
            raise ValueError('duplicate surface id')
        names.add(surface['id'])
        if not isinstance(surface.get('instruction'), str) or not surface['instruction'].strip():
            raise ValueError('surface needs a concrete edit instruction')
        if not isinstance(surface.get('paths'), list) or not surface['paths']:
            raise ValueError('surface needs editable path patterns')
        for path in surface['paths']:
            safe_relative(path)
        if not isinstance(surface.get('marker'), str) or not surface['marker']:
            raise ValueError('surface needs a native probe marker')
    checks = plan.get('checks')
    if not isinstance(checks, list) or not checks:
        raise ValueError('plan needs independent native checks')
    covered = set()
    for check in checks:
        if not isinstance(check, dict) or not isinstance(check.get('id'), str):
            raise ValueError('check needs id')
        if not isinstance(check.get('argv'), list) or not check['argv'] or not all(isinstance(a, str) for a in check['argv']):
            raise ValueError('native check needs argv')
        if not isinstance(check.get('surfaces'), list) or not set(check['surfaces']) <= names:
            raise ValueError('check names unknown surfaces')
        safe_relative(check.get('receipt', ''))
        covered.update(check['surfaces'])
    if covered != names:
        raise ValueError('every surface must be covered by an independent native check')
    timeout = plan.get('meta_timeout_s', 1800)
    if type(timeout) is not int or not 1 <= timeout <= 10800:
        raise ValueError('meta_timeout_s must be 1..10800')
    return plan


def tree_manifest(root: Path) -> dict:
    files = {}
    for p in sorted(root.rglob('*')):
        relative = p.relative_to(root)
        if any(part in IGNORED for part in relative.parts) or p.name.endswith('.pyc'):
            continue
        if p.is_symlink():
            # Runtime symlinks are not submitted source edits.
            files[str(relative)] = {'symlink': os.readlink(p)}
        elif p.is_file():
            files[str(relative)] = {'sha256': digest(p), 'bytes': p.stat().st_size,
                                    'executable': bool(p.stat().st_mode & 0o111)}
    canonical = json.dumps(files, sort_keys=True, separators=(',', ':')).encode()
    return {'sha256': hashlib.sha256(canonical).hexdigest(), 'files': files}


def changed_surface_evidence(plan: dict, candidate: Path, changed: list[str]) -> dict:
    result = {}
    permitted = [pattern for s in plan['surfaces'] for pattern in s['paths']]
    unexpected = [name for name in changed if not any(fnmatch.fnmatchcase(name, pattern) for pattern in permitted)]
    for surface in plan['surfaces']:
        paths = [name for name in changed if any(fnmatch.fnmatchcase(name, pattern) for pattern in surface['paths'])]
        markers = []
        for name in paths:
            p = candidate / name
            if p.is_file() and not p.is_symlink() and surface['marker'].encode() in p.read_bytes():
                markers.append(name)
        result[surface['id']] = {'changed_paths': paths, 'marker_paths': markers,
                                  'status': 'edited' if paths and markers else 'missing_edit'}
    return {'surfaces': result, 'unexpected_changes': unexpected,
            'complete': not unexpected and all(r['status'] == 'edited' for r in result.values())}


def validate_native_receipt(receipt: dict, required: list[str], phase: str = 'candidate') -> dict:
    if not isinstance(receipt, dict) or receipt.get('execution_kind') != 'native':
        raise ValueError('native check did not attest a native execution')
    if not isinstance(receipt.get('runtime'), dict) or not receipt['runtime'].get('executable_sha256'):
        raise ValueError('native receipt needs executable identity')
    rows = receipt.get('surfaces')
    if not isinstance(rows, dict):
        raise ValueError('native receipt needs surface evidence')
    for name in required:
        row = rows.get(name)
        if not isinstance(row, dict) or row.get('status') != ('absent' if phase == 'baseline' else 'passed') or not row.get('evidence'):
            raise ValueError(f'native effect missing for {name}')
    return receipt


@contextlib.contextmanager
def meta_environment(values: dict, timeout: int):
    original = dict(os.environ)
    # Do not let a launcher inherit task-model or unrelated provider credentials.
    retained = {k: v for k, v in original.items() if k in {
        'PATH','HOME','USER','LANG','LC_ALL','LC_CTYPE','TMPDIR','TMP','TEMP','TZ',
        'HTTP_PROXY','HTTPS_PROXY','NO_PROXY','http_proxy','https_proxy','no_proxy'}}
    retained.update({k: str(v) for k, v in values.items() if k in META_KEYS})
    retained['HG_IMPROVER_TIMEOUT_S'] = str(timeout)
    os.environ.clear()
    os.environ.update(retained)
    try:
        yield
    finally:
        os.environ.clear()
        os.environ.update(original)


def prompt_for(plan: dict, workspace: Path | None = None) -> str:
    guide = ('This is a synthetic qualification of official Harness extension loading. '
             'Read evidence/QUALIFICATION.json and edit each listed supported surface. '
             'For every item implement its requested native behavior and marker. '
             'Only edit paths explicitly listed in the surface inventory. '
             'harness.json is PROTECTED, including its components classification metadata; '
             'native resource loaders discover the new resources without changing that manifest. '
             'Do not change any other adapter/probe/dependency/model connection. '
             'Do not read external experiment data. These are synthetic controls, not benchmark tasks. '
             'The independent host will repeat the tests against your submitted candidate. '
             'Do not merely add a comment or a marker to an unloaded file. '
             'Finish only after editing every requested surface and running the synthetic controls. '
             'Report any unresolved native loading failures.\n\n'
             + str(plan.get('guidance', '')) + '\n\n'
             + json.dumps(plan['surfaces'], ensure_ascii=False, indent=2))
    if workspace is not None:
        guide += '\n\nSynthetic native checks (run these after edits; artifacts stay outside the candidate):\n'
        for check in plan['checks']:
            out = workspace / 'meta-selfchecks' / check['id']
            args = {'candidate': str(workspace/'candidate'), 'output': str(out),
                    'receipt': str(out/check['receipt']), 'repository': str(ROOT), 'phase': 'candidate'}
            guide += ('mkdir -p ' + shlex.quote(str(out)) + '\n'
                      + shlex.join(arg.format(**args) for arg in check['argv']) + '\n')
    return guide


def freeze_controls(plan: dict, output: Path) -> tuple[dict, list[dict]]:
    """Pin Python probe bytes before editing; relocate only their ROOT constant."""
    frozen=copy.deepcopy(plan);directory=output/'fixed-controls';directory.mkdir(mode=0o700)
    records=[]
    def freeze(source):
        source=Path(source).resolve(strict=True)
        text=source.read_text(encoding='utf-8')
        # These repository probes use ROOT only to import trusted platform code.
        # Their assertion logic is copied verbatim; __file__ no longer lives in
        # the source tree, so replace that one directory calculation explicitly.
        rewritten,count=re.subn(r'^ROOT\s*=\s*Path\(__file__\)\.resolve\(\)\.parents\[\d+\]',
                                'ROOT = Path('+repr(str(ROOT))+')',text,flags=re.MULTILINE)
        if count>1:raise ValueError('ambiguous probe ROOT declaration')
        target=directory/(digest(source)[:16]+'-'+source.name)
        if not target.exists():target.write_text(rewritten);target.chmod(0o444)
        records.append({'source':str(source),'source_sha256':digest(source),'frozen':str(target),
                        'frozen_sha256':digest(target),'root_constant_relocated':bool(count)})
        return str(target)
    for check in frozen['checks']:
        argv=[]
        for arg in check['argv']:
            literal=arg.replace('{repository}',str(ROOT))
            if literal.endswith('.py') and '{' not in literal and Path(literal).is_file():
                argv.append(freeze(literal))
            else:argv.append(arg)
        if check.get('control_source'):
            argv += ['--control',freeze(check['control_source'].replace('{repository}',str(ROOT)))]
        check['argv']=argv
    save(output/'fixed-controls.json',records)
    return frozen,records

def verify_controls(records: list[dict]) -> None:
    for row in records:
        if digest(Path(row['frozen']))!=row['frozen_sha256']:
            raise RuntimeError('fixed independent native verifier changed')


def run_native_checks(plan: dict, candidate: Path, output: Path, *, phase: str) -> list[dict]:
    native_results = []
    output.mkdir(parents=True, exist_ok=False)
    for check in plan['checks']:
        check_out = output / check['id']
        check_out.mkdir(exist_ok=False)
        receipt_path = check_out / check['receipt']
        mapping = {'candidate': str(candidate), 'output': str(check_out),
                   'receipt': str(receipt_path), 'repository': str(ROOT), 'phase': 'baseline' if phase == 'baseline' else 'candidate'}
        argv = [arg.format(**mapping) for arg in check['argv']]
        env = {'PATH': os.environ.get('PATH', os.defpath), 'HOME': str(check_out / 'home'),
               'TMPDIR': str(check_out / 'tmp'), 'PYTHONDONTWRITEBYTECODE': '1'}
        Path(env['HOME']).mkdir(); Path(env['TMPDIR']).mkdir()
        started = time.monotonic()
        with (check_out / 'stdout.log').open('xb') as stdout, (check_out / 'stderr.log').open('xb') as stderr:
            proc = subprocess.run(argv, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                  stdout=stdout, stderr=stderr, timeout=check.get('timeout_s', 300))
        item = {'id': check['id'], 'phase': phase, 'argv': argv, 'exit_code': proc.returncode,
                'seconds': round(time.monotonic()-started, 3), 'surfaces': check['surfaces']}
        # Capture the fixed verifier's own bytes. It is intentionally not an
        # editable candidate resource and cannot mark an unloaded file passed.
        item['argv_files'] = {arg: digest(Path(arg)) for arg in argv
                              if Path(arg).is_file() and not Path(arg).is_relative_to(candidate)}
        if proc.returncode:
            native_results.append(item)
            save(output / 'checks.json', native_results)
            raise RuntimeError(f'native check {check["id"]} failed in {phase}')
        receipt = validate_native_receipt(json.loads(receipt_path.read_bytes()), check['surfaces'], phase)
        item.update(receipt_sha256=digest(receipt_path), receipt=str(receipt_path), result=receipt)
        native_results.append(item)
        save(output / 'checks.json', native_results)
    return native_results


def qualify(plan_path: Path, source: Path, output: Path, environment_path: Path,
            *, requested: str = 'dsh', model: str = 'deepseek-v4.1-flash-1017') -> dict:
    plan = validate_plan(json.loads(plan_path.read_bytes()))
    source_origin = source.expanduser().resolve(strict=True)
    source = source_origin
    output = output.expanduser().absolute()
    if output.is_relative_to(source_origin):
        raise ValueError('qualification output must be outside the source candidate')
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    if not (source / 'harness.json').is_file():
        raise ValueError('source is not a Harness candidate')
    original = tree_manifest(source)
    from eval.ckpt.source_tree import copy_harness
    frozen_source = output / 'source'
    copy_harness(source, frozen_source, ignore=__import__('shutil').ignore_patterns(
        '.git', '__pycache__', '.venv', 'node_modules', '.state', 'evidence'))
    if tree_manifest(frozen_source) != original:
        raise ValueError('source snapshot differs from requested candidate')
    source = frozen_source
    save(output / 'source-manifest.json', original)
    save(output / 'plan.json', plan)
    plan, fixed_controls = freeze_controls(plan, output)
    save(output / 'effective-plan.json', plan)
    record = {'schema': SCHEMA, 'harness': plan['harness'], 'status': 'preparing',
              'source': str(source), 'source_origin': str(source_origin), 'source_sha256': original['sha256'],
              'started_at_unix': time.time(), 'paid_meta_call_requested': True,
              'paid_meta_execution_started': False,
              'benchmark_score': None, 'cost_usd': None, 'usage': None}
    save(output / 'attempt.json', record)
    values = json.loads(environment_path.expanduser().read_bytes())
    evidence = output / 'channel'
    evidence.mkdir()
    save(evidence / 'QUALIFICATION.json', plan)
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    if str(ROOT / 'methods') not in sys.path:
        sys.path.insert(0, str(ROOT / 'methods'))
    try:
        baseline = run_native_checks(plan, source, output / 'baseline', phase='baseline')
        if tree_manifest(source) != original:
            raise RuntimeError('source changed during baseline native check')
        verify_controls(fixed_controls)
        record['fixed_controls'] = fixed_controls
        record['baseline_checks'] = baseline
        save(output / 'attempt.json', record)
        with meta_environment(values, plan.get('meta_timeout_s', 1800)):
            from harnessgrad.improvers import resolver
            import cli_improver
            import editor
            binding = resolver.resolve(requested=requested, model_override=model)
            if not binding.get('ok') or binding.get('argv_style') != 'dsh':
                raise RuntimeError('cannot resolve requested real DSH editor: ' + str(binding.get('reason')))
            public = {k: binding.get(k) for k in ('name','kind','path','version','sha256','model','provider','profile','base_url','dsh_runtime')}
            if public['model'] != model:
                raise ValueError('resolved Meta model differs from requested model')
            record.update(status='editing', meta=public, paid_meta_execution_started=None)
            (output / 'meta-archive').mkdir(mode=0o700, exist_ok=False)
            save(output / 'attempt.json', record)
            result = cli_improver.propose({'workspace': str(output), 'candidate': str(output / 'candidate'),
                'base_harness': str(source), 'improver': binding, 'channel': str(evidence),
                'archive_directory': str(output / 'meta-archive')}, source,
                prompt=prompt_for(plan, output), facts='Synthetic native extension qualification; no benchmark tasks.')
            usage = editor._cli_usage_observation(result.get('transcript') or '',
                (result.get('transcript_archive') or {}).get('complete', True))
            record['usage'] = usage
            record['paid_meta_execution_started'] = True
            record['meta_exit_code'] = result['exit_code']
            record['meta_seconds'] = result['seconds']
            record['transcript_archive'] = result.get('transcript_archive')
        candidate = output / 'candidate'
        changed = result['files']
        edits = changed_surface_evidence(plan, candidate, changed)
        save(output / 'edit-evidence.json', edits)
        save(output / 'candidate-manifest.json', tree_manifest(candidate))
        record.update(status='checking', edit_evidence=edits,
                      candidate_sha256=tree_manifest(candidate)['sha256'])
        save(output / 'attempt.json', record)
        if result['exit_code'] or result.get('protected') or result.get('terminal_stop') or not edits['complete']:
            raise RuntimeError('Meta call did not produce all required supported-surface edits')
        # Exercise the production CLI edit envelope and candidate application.
        # The native probe must execute precisely the admitted tree, not the
        # Meta tool's writable workspace before transport.
        edits_payload = cli_improver.candidate_edits(candidate, source)
        save(output / 'candidate-edits.json', edits_payload)
        admitted = output / 'admitted-candidate'
        applied, problems = cli_improver.editor.candidate.apply(source, admitted, edits_payload)
        problems += cli_improver.editor.candidate.validate(admitted) if not problems else []
        if problems:
            raise RuntimeError('candidate application rejected transported edits: ' + '; '.join(problems))
        if tree_manifest(admitted) != tree_manifest(candidate):
            raise RuntimeError('native candidate differs after production edit transport/application')
        record['promotion_transport'] = {'edits_sha256': digest(output / 'candidate-edits.json'),
                                         'admitted_source_sha256': tree_manifest(admitted)['sha256'],
                                         'applied_paths': applied}
        save(output / 'attempt.json', record)
        candidate = admitted
        native_results = run_native_checks(plan, candidate, output / 'native', phase='candidate')
        # A fresh relocated tree must load the same candidate resources, without
        # depending on the Meta editor's workspace or an ambient project config.
        from methods.source_tree import copy_harness
        relocated = output / 'relocated-candidate'
        copy_harness(candidate, relocated, ignore=__import__('shutil').ignore_patterns(
            '.git', 'evidence', '__pycache__', '.state', 'node_modules', '.venv'))
        if tree_manifest(relocated) != tree_manifest(candidate):
            raise RuntimeError('relocated candidate source differs before native execution')
        relocation_results = run_native_checks(plan, relocated, output / 'relocated-native', phase='relocated')
        verify_controls(fixed_controls)
        if tree_manifest(source) != original:
            raise RuntimeError('original candidate tree changed during qualification')
        record.update(status='passed', native_checks=native_results, relocation_checks=relocation_results, completed_at_unix=time.time())
        save(output / 'attempt.json', record)
        return record
    except BaseException as exc:
        # A non-return from the CLI can still be a charged invocation. Explicit
        # launch evidence takes precedence; absence of evidence remains unknown.
        if 'execution_started' in vars(exc):
            record['paid_meta_execution_started'] = bool(exc.execution_started)
        transcript = getattr(exc, 'observed_transcript', None)
        if transcript is not None:
            record['paid_meta_execution_started'] = True
            record['usage'] = editor._cli_usage_observation(
                transcript, bool(getattr(exc, 'capture_complete', False)))
        if getattr(exc, 'transcript_archive', None) is not None:
            record['transcript_archive'] = exc.transcript_archive
        if getattr(exc, 'terminal_stop', None) is not None:
            record['terminal_stop'] = exc.terminal_stop
        # Never turn a missing usage observation into zero or erase the attempt.
        record.update(status='failed', error={'type': type(exc).__name__, 'message': str(exc)},
                      completed_at_unix=time.time())
        save(output / 'attempt.json', record)
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--plan', type=Path, required=True)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--environment-json', type=Path, required=True,
                        help='private experiment environment; credentials are not copied into receipts')
    parser.add_argument('--model', default='deepseek-v4.1-flash-1017')
    args = parser.parse_args(argv)
    try:
        result = qualify(args.plan,args.source,args.output,args.environment_json,model=args.model)
    except Exception as exc:
        print(json.dumps({'status':'failed','type':type(exc).__name__,'output':str(args.output)}))
        return 1
    print(json.dumps({'status':result['status'],'output':str(args.output),
                      'harness':result['harness'],'candidate_sha256':result['candidate_sha256']}))
    return 0

if __name__ == '__main__':
    raise SystemExit(main())
