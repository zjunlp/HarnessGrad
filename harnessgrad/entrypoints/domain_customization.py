"""Run, inspect and resume a persistent multi-agent domain customization."""
from __future__ import annotations

import argparse
from contextlib import contextmanager, suppress
import fcntl
import json
import os
from pathlib import Path
import sys
import time
import uuid


_RECOVERABLE_STOPS = {'incomplete', 'scoring_blocked', 'main_blocked'}


@contextmanager
def _controller(run_dir):
    """Exclude another controller, including Console when it registered the run."""
    run_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    console = run_dir / 'jobs' / '.console' / 'controller.lock'
    path = console if console.exists() else run_dir / '.controller.lock'
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CREAT, 0o600)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('another controller is active for this run') from None
        yield
    finally:
        os.close(descriptor)


def advance(flow, *, command, recovery_note=None, workflow_model_change=False, detach=False, pause_requested=None):
    """Drive a prepared workflow and distinguish its outcome from command errors."""
    from harnessgrad.customization.workflow.engine import TERMINAL

    if command == 'resume':
        report = flow.resume(recovery_note=recovery_note, workflow_model_change=workflow_model_change)
        if report['stage'] == 'frozen':
            return 'completed', report
    paused = False
    if command == 'step' or detach:
        paused = flow.step(pause_requested=pause_requested) == 'paused'
    else:
        previous = None
        while True:
            stage = flow.step(pause_requested=pause_requested)
            if stage != previous:
                print(json.dumps({'stage': stage}, ensure_ascii=False), file=sys.stderr, flush=True)
                previous = stage
            if stage == 'paused':
                paused = True
                break
            if stage in TERMINAL:
                break
            if stage == 'running':
                time.sleep(0.5)
    report = flow.status()
    if paused:
        return 'paused', report
    stage = report['stage']
    return (stage if stage in _RECOVERABLE_STOPS else 'completed'), report


def _probe_actor(flow, harness, config, *, pause_requested):
    from harnessgrad.customization.workflow.actor_preflight import probe_harness

    execution = config['execution']
    result = probe_harness(harness, flow.env, platform=Path(__file__).resolve().parents[2],
                           network=config['protocol']['network'], timeout=execution['actor_timeout_s'],
                           request_timeout=execution['request_timeout_s'], pause_requested=pause_requested)
    if not result['ok']:
        http = f" (HTTP {result['status']})" if 'status' in result else ''
        raise ValueError(f"Codex task model preflight failed: {result['code']}{http}")


def _actor_preflight_receipt(flow, state):
    from harnessgrad.customization.workflow.contracts import digest

    binding = digest({'run': state['run_id'], 'base': state['base_harness'], 'config': state['config_sha256'],
                      'actor': state['models']['AGENT']})
    return flow.store.root / 'jobs' / '.cli-actor-preflight.json', {'binding': binding}


def _preflight_initialized_actor(flow, environment, *, command):
    from harnessgrad.customization.workflow.actor_preflight import requires_probe
    from harnessgrad.customization.workflow.contracts import digest, missing_actor_settings, model_change_message
    from harnessgrad.customization.workflow.contracts import model_identity, read_json
    from harnessgrad.customization.workflow.engine import TERMINAL
    from harnessgrad.customization.workflow.store import atomic

    state = flow.store.read()
    paused = flow.store.pause_requested()
    if state['stage'] == 'frozen' or (command == 'step' and (paused or state['stage'] in TERMINAL)):
        return
    harness = flow.store.root / 'versions' / 'baseline'
    if not requires_probe(harness, flow.env):
        return
    path, receipt = _actor_preflight_receipt(flow, state)
    with suppress(FileNotFoundError, ValueError):
        if read_json(path) == receipt:
            return
    config = state['config']
    if digest(config) != state['config_sha256']:
        raise ValueError('run configuration changed; comparisons cannot resume')
    if missing := missing_actor_settings(environment):
        raise ValueError('Missing customization actor settings: ' + ', '.join(missing))
    if model_identity(flow.env)['AGENT'] != state['models']['AGENT']:
        raise ValueError(model_change_message('agent'))
    # An explicit resume can continue from an old pause without clearing that
    # checkpoint until the answer model is ready.
    _probe_actor(flow, harness, config, pause_requested=None if paused else flow.store.pause_requested)
    atomic(path, receipt)


def main(argv=None, *, env=None):
    from harnessgrad.customization.workflow.actor_preflight import requires_probe
    from harnessgrad.customization.workflow.contracts import configuration, missing_actor_settings, read_json
    from harnessgrad.customization.workflow.engine import TERMINAL, Workflow
    from harnessgrad.customization.workflow.store import atomic
    from harnessgrad.env_file import read_env_file
    parser = argparse.ArgumentParser(prog='harnessgrad customize workflow', description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    for command in ('run', 'init', 'resume', 'step', 'status', 'pause', 'add-reference', 'retry-reference'):
        item = sub.add_parser(command)
        item.add_argument('--run-dir', type=Path, required=True)
        if command not in ('status', 'pause'):
            item.add_argument('--env-file', type=Path, help='explicit dotenv file; never copied into run state')
        if command in ('run', 'init'):
            item.add_argument('--config', type=Path, required=True)
        if command in ('run', 'resume'):
            item.add_argument('--detach', action='store_true', help='submit one durable job and return')
        if command == 'resume':
            item.add_argument('--recovery-note', help='new external-state evidence for the main agent')
            item.add_argument('--change-workflow-model', action='store_true',
                              help='use the configured workflow model for future jobs')
        if command in ('add-reference', 'retry-reference'):
            item.add_argument('--id', required=command == 'retry-reference', help='reference ID')
            source = item.add_mutually_exclusive_group(required=command == 'add-reference')
            source.add_argument('--text', help='reference text')
            source.add_argument('--path', help='path to a reference on this machine')
            source.add_argument('--url', help='public HTTPS reference URL')
    args = parser.parse_args(argv)
    try:
        env = dict(os.environ if env is None else env)
        if getattr(args, 'env_file', None):
            # Explicit file selection overrides ambient role settings. No eval/source.
            env.update(read_env_file(args.env_file))
        run_dir = args.run_dir.resolve()
        flow = Workflow(run_dir, env=env)
        if args.command == 'status':
            print(json.dumps(flow.status(), ensure_ascii=False, indent=2))
            return 0
        if args.command == 'pause':
            state = flow.store.read()
            if state['stage'] in TERMINAL:
                raise ValueError('this run is already at a stopping point')
            flow.store.request_pause()
            print(json.dumps({'stage': state['stage'], 'pause_requested': True}))
            return 0
        if args.command in ('init', 'run'):
            config = configuration(read_json(args.config), base=args.config.resolve().parent)
        with _controller(run_dir):
            if args.command == 'run' and (missing := missing_actor_settings(env)):
                raise ValueError('Missing customization actor settings: ' + ', '.join(missing))
            checked_actor = args.command == 'run' and requires_probe(config['harness'], flow.env)
            if checked_actor:
                if (run_dir / 'state.json').exists():
                    raise ValueError('run already exists; resume it explicitly')
                _probe_actor(flow, config['harness'], config, pause_requested=flow.store.pause_requested)
            if args.command in ('init', 'run'):
                flow.initialize(config)
                if checked_actor:
                    atomic(*_actor_preflight_receipt(flow, flow.store.read()))
            elif args.command in ('step', 'resume'):
                _preflight_initialized_actor(flow, env, command=args.command)
            if args.command in ('add-reference', 'retry-reference'):
                source = {key: value for key in ('path', 'url', 'text') if (value := getattr(args, key)) is not None}
                if args.command == 'add-reference':
                    flow.add_reference({'id': args.id or 'source-' + uuid.uuid4().hex, **source}, base=Path.cwd())
                else:
                    flow.retry_reference(args.id, replacement=source or None, base=Path.cwd())
                while flow.step() == 'running':
                    time.sleep(0.5)
                outcome, report = 'completed', flow.status()
            elif args.command == 'init':
                outcome, report = 'completed', flow.status()
            else:
                outcome, report = advance(flow, command=args.command, recovery_note=getattr(args, 'recovery_note', None),
                                          workflow_model_change=getattr(args, 'change_workflow_model', False),
                                          detach=getattr(args, 'detach', False), pause_requested=flow.store.pause_requested)
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return int(outcome in _RECOVERABLE_STOPS)
    except (ValueError, OSError, RuntimeError, TypeError, KeyError) as exc:
        print(f'domain customization failed: {exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
