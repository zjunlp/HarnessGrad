"""CLI for Step 2: generate, materialize, and serve domain-specific Codex WebUI frontends."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import signal
import sys


def _default_auth_home() -> Path | None:
    raw = os.environ.get('CODEX_HOME')
    home = Path(raw) if raw else Path.home() / '.codex'
    return home if home.is_dir() else None


def _add_target_args(parser: argparse.ArgumentParser, *, required: bool = True) -> None:
    parser.add_argument('--run-dir', type=Path, help='HarnessGrad domain workflow run directory')
    parser.add_argument('--candidate', type=Path, help='Standalone Codex Base/Candidate Harness directory')
    if required:
        parser.set_defaults(_require_target=True)


def _validate_target(args: argparse.Namespace) -> None:
    if getattr(args, '_require_target', False) and args.run_dir is None and args.candidate is None:
        raise ValueError('Provide --run-dir or --candidate')


def main(argv: list[str] | None = None, *, prog: str = 'harnessgrad customize frontend') -> int:
    from harnessgrad.customization.frontend.materialize import launch_webui, prepare_workspace
    from harnessgrad.customization.frontend.pipeline import run_pipeline
    from harnessgrad.customization.frontend.profile import inspect_domain_agent
    from harnessgrad.customization.frontend.scaffold import generate_frontend, qa_workbench

    parser = argparse.ArgumentParser(prog=prog, description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)

    p_inspect = sub.add_parser('inspect', help='extract a public Domain Agent Profile from a run or candidate')
    _add_target_args(p_inspect)
    p_inspect.add_argument('--workbench-id', help='override derived workbench identifier')
    p_inspect.add_argument('--title', help='override derived workbench title')
    p_inspect.add_argument('--output', type=Path, help='optional JSON output file path')

    p_gen = sub.add_parser('generate', help='generate, compile, and verify a domain-workbench.v1 sidebar package')
    _add_target_args(p_gen)
    p_gen.add_argument('--output', type=Path, required=True, help='output package directory')
    p_gen.add_argument('--mode', choices=('scaffold', 'codex'), default='scaffold',
                       help='scaffold (deterministic offline) or codex (AI-authored via $codex-workbench-sidebar)')
    p_gen.add_argument('--version', default='0.1.0', help='semantic version for plugin.json')
    p_gen.add_argument('--workbench-id', help='override workbench identifier')
    p_gen.add_argument('--title', help='override workbench title')
    p_gen.add_argument('--webui-root', type=Path, help='path to codex-webui-lite checkout')
    p_gen.add_argument('--codex-bin', help='explicit codex CLI path (for --mode codex)')
    p_gen.add_argument('--overwrite', action='store_true', help='replace existing output directory')

    p_prep = sub.add_parser('prepare', help='materialize an isolated CODEX_HOME and install the domain workbench')
    _add_target_args(p_prep)
    p_prep.add_argument('--workspace', type=Path, required=True, help='output workspace directory')
    p_prep.add_argument('--workbench', type=Path, help='domain-workbench.v1 package directory to install as default')
    p_prep.add_argument('--auth-from', type=Path, help='source CODEX_HOME to copy auth/provider settings from')
    p_prep.add_argument('--no-auth-copy', action='store_true', help='do not copy user auth.json/provider settings')
    p_prep.add_argument('--codex-bin', help='explicit codex CLI path')
    p_prep.add_argument('--skip-plugin-activation', action='store_true',
                        help='skip calling `codex plugin marketplace add` during materialization')
    p_prep.add_argument('--webui-root', type=Path, help='path to codex-webui-lite checkout')

    p_serve = sub.add_parser('serve', help='launch codex-webui-lite bound to a prepared domain workspace')
    p_serve.add_argument('--workspace', type=Path, required=True, help='prepared workspace directory')
    p_serve.add_argument('--port', type=int, help='loopback HTTP port (default: free port starting at 8765)')
    p_serve.add_argument('--default-cwd', type=Path, help='default workspace directory for new Codex threads')
    p_serve.add_argument('--webui-root', type=Path, help='path to codex-webui-lite checkout')

    p_qa = sub.add_parser('qa', help='run live headless-browser visual & interactive QA on a workbench package')
    p_qa.add_argument('--workbench', type=Path, required=True, help='domain-workbench.v1 package directory')
    p_qa.add_argument('--out', type=Path, help='directory to save qa-report.json and Retina PNG screenshots')
    p_qa.add_argument('--strict', action='store_true', help='return exit code 1 on layout/UX warnings as well as hard failures')
    p_qa.add_argument('--browser', help='explicit Chromium/Chrome executable path')
    p_qa.add_argument('--webui-root', type=Path, help='path to codex-webui-lite checkout')

    p_pipe = sub.add_parser('pipeline', help='run Step 1 (domain agent) -> Step 2 (domain frontend + WebUI)')
    _add_target_args(p_pipe)
    p_pipe.add_argument('--config', type=Path, help='Step 1 task config JSON (runs workflow if run-dir is not frozen)')
    p_pipe.add_argument('--env-file', type=Path, help='dotenv file for Step 1 workflow')
    p_pipe.add_argument('--workspace', type=Path, help='Step 2 workspace output directory (default: <run-dir>/frontend)')
    p_pipe.add_argument('--mode', choices=('scaffold', 'codex'), default='scaffold')
    p_pipe.add_argument('--version', default='0.1.0')
    p_pipe.add_argument('--workbench-id', help='override workbench identifier')
    p_pipe.add_argument('--title', help='override workbench title')
    p_pipe.add_argument('--auth-from', type=Path, help='source CODEX_HOME for user auth/provider settings')
    p_pipe.add_argument('--no-auth-copy', action='store_true')
    p_pipe.add_argument('--codex-bin', help='explicit codex CLI path')
    p_pipe.add_argument('--skip-plugin-activation', action='store_true')
    p_pipe.add_argument('--webui-root', type=Path)
    p_pipe.add_argument('--serve', action='store_true', help='launch codex-webui-lite after preparation')
    p_pipe.add_argument('--port', type=int, help='loopback port when --serve is set')
    p_pipe.add_argument('--default-cwd', type=Path, help='default project cwd for new WebUI threads')

    args = parser.parse_args(argv)
    try:
        _validate_target(args)

        if args.command == 'inspect':
            profile = inspect_domain_agent(
                run_dir=args.run_dir,
                candidate=args.candidate,
                workbench_id=args.workbench_id,
                title=args.title,
            )
            rendered = json.dumps(profile, ensure_ascii=False, indent=2)
            if args.output:
                args.output.parent.mkdir(parents=True, exist_ok=True)
                args.output.write_text(rendered + '\n', encoding='utf-8')
            print(rendered)
            return 0

        if args.command == 'generate':
            profile = inspect_domain_agent(
                run_dir=args.run_dir,
                candidate=args.candidate,
                workbench_id=args.workbench_id,
                title=args.title,
            )
            result = generate_frontend(
                profile,
                args.output,
                mode=args.mode,
                version=args.version,
                webui_root=args.webui_root,
                codex_bin=args.codex_bin,
                overwrite=args.overwrite,
            )
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0

        if args.command == 'prepare':
            profile = inspect_domain_agent(run_dir=args.run_dir, candidate=args.candidate)
            auth_from = None if args.no_auth_copy else (args.auth_from or _default_auth_home())
            result = prepare_workspace(
                profile,
                args.workspace,
                workbench_package=args.workbench,
                auth_from=auth_from,
                codex_bin=args.codex_bin,
                activate_plugins=not args.skip_plugin_activation,
                webui_root=args.webui_root,
            )
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0

        if args.command == 'qa':
            report = qa_workbench(
                args.workbench,
                out_dir=args.out,
                strict=args.strict,
                browser_path=args.browser,
                webui_root=args.webui_root,
            )
            print(json.dumps(report, ensure_ascii=False, indent=2))
            return int(report.get('exit_code', 0))

        if args.command == 'serve':
            proc, info = launch_webui(
                args.workspace,
                port=args.port,
                default_cwd=args.default_cwd,
                webui_root=args.webui_root,
            )
            print(json.dumps(info, ensure_ascii=False, indent=2), flush=True)
            def _stop(_signum, _frame):
                proc.terminate()
            signal.signal(signal.SIGINT, _stop)
            signal.signal(signal.SIGTERM, _stop)
            return proc.wait()

        if args.command == 'pipeline':
            auth_from = None if args.no_auth_copy else (args.auth_from or _default_auth_home())
            receipt, proc = run_pipeline(
                run_dir=args.run_dir,
                candidate=args.candidate,
                config_path=args.config,
                env_file=args.env_file,
                workspace_dir=args.workspace,
                mode=args.mode,
                version=args.version,
                workbench_id=args.workbench_id,
                title=args.title,
                webui_root=args.webui_root,
                auth_from=auth_from,
                codex_bin=args.codex_bin,
                activate_plugins=not args.skip_plugin_activation,
                serve=args.serve,
                port=args.port,
                default_cwd=args.default_cwd,
            )
            print(json.dumps(receipt, ensure_ascii=False, indent=2), flush=True)
            if proc is not None:
                def _stop(_signum, _frame):
                    proc.terminate()
                signal.signal(signal.SIGINT, _stop)
                signal.signal(signal.SIGTERM, _stop)
                return proc.wait()
            return 0
    except Exception as exc:
        print(f'error: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
