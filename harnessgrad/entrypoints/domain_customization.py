"""Run, inspect and resume a persistent multi-agent domain customization."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import time


def main(argv=None):
    from harnessgrad.customization.workflow.contracts import configuration, read_json
    from harnessgrad.customization.workflow.engine import Workflow, TERMINAL
    from harnessgrad.env_file import read_env_file
    parser = argparse.ArgumentParser(prog='harnessgrad customize workflow', description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    for command in ('run', 'init', 'resume', 'step', 'status', 'test'):
        item = sub.add_parser(command)
        item.add_argument('--run-dir', type=Path, required=True)
        if command != 'status':
            item.add_argument('--env-file', type=Path, help='explicit dotenv file; never copied into run state')
        if command in ('run', 'init'):
            item.add_argument('--config', type=Path, required=True)
        if command == 'test':
            item.add_argument('--dataset', type=Path, required=True,
                              help='explicit final-test file; read only after the run is frozen')
            item.add_argument('--resume', action='store_true',
                              help='resume an incomplete final test with exactly the original inputs')
        if command in ('run', 'resume', 'test'):
            item.add_argument('--detach', action='store_true', help='submit one durable job and return')
        if command == 'resume':
            item.add_argument('--recovery-note', help='new external-state evidence for the main agent')
    args = parser.parse_args(argv)
    try:
        env = dict(os.environ)
        if getattr(args, 'env_file', None):
            # Explicit file selection overrides ambient role settings. No eval/source.
            env.update(read_env_file(args.env_file))
        flow = Workflow(args.run_dir, env=env)
        if args.command in ('init', 'run'):
            config = configuration(read_json(args.config), base=args.config.resolve().parent)
            flow.initialize(config)
        if args.command in ('init', 'status'):
            print(json.dumps(flow.status(), ensure_ascii=False, indent=2))
            return 0
        if args.command == 'resume':
            flow.resume(recovery_note=args.recovery_note)
        if args.command == 'test':
            from harnessgrad.customization.workflow import final_test
            report = final_test.launch(flow, args.dataset, resume=args.resume)
            while report['status'] == 'running' and not args.detach:
                time.sleep(0.5)
                report = final_test.poll(flow)
            print(json.dumps(report, ensure_ascii=False, indent=2))
            return 0 if report['status'] in ('running', 'completed') else 1
        if args.command == 'step' or getattr(args, 'detach', False):
            flow.step()
        else:
            previous = None
            while True:
                stage = flow.step()
                if stage != previous:
                    print(json.dumps({'stage': stage}, ensure_ascii=False), file=sys.stderr, flush=True)
                    previous = stage
                if stage in TERMINAL:
                    break
                if stage == 'running':
                    time.sleep(0.5)
        report = flow.status()
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 1 if report['stage'] == 'incomplete' else 0
    except (ValueError, OSError, RuntimeError, TypeError, KeyError) as exc:
        print(f'domain customization failed: {exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
