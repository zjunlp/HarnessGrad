"""Two-step end-to-end pipeline: Step 1 (Domain Agent) -> Step 2 (Domain Frontend + Live WebUI)."""
from __future__ import annotations

import json
from pathlib import Path

from .materialize import launch_webui, prepare_workspace
from .profile import default_webui_root, inspect_domain_agent
from .scaffold import generate_frontend

PIPELINE_SCHEMA = 'harnessgrad.domain-end-to-end-pipeline.v1'


def run_step1_agent(
    run_dir: Path,
    *,
    config_path: Path | None = None,
    env_file: Path | None = None,
    env: dict | None = None,
) -> dict:
    """Run or reuse Step 1 (HarnessGrad domain agent customization workflow)."""
    from harnessgrad.entrypoints.domain_customization import main as workflow_main

    run_dir = Path(run_dir).resolve()
    state_path = run_dir / 'state.json'
    if state_path.is_file():
        state = json.loads(state_path.read_text(encoding='utf-8'))
        if state.get('stage') == 'frozen':
            return {'status': 'reused_frozen', 'run_dir': str(run_dir), 'stage': 'frozen'}
        argv = ['resume', '--run-dir', str(run_dir)]
    else:
        if config_path is None:
            raise ValueError('Step 1 requires --config when --run-dir has not been initialized yet')
        argv = ['run', '--config', str(Path(config_path).resolve()), '--run-dir', str(run_dir)]

    if env_file is not None:
        argv.extend(['--env-file', str(Path(env_file).resolve())])

    code = workflow_main(argv, env=env)
    if code != 0:
        raise RuntimeError(f'Step 1 domain agent customization failed with exit code {code}')

    state = json.loads(state_path.read_text(encoding='utf-8'))
    stage = state.get('stage')
    if stage != 'frozen':
        raise RuntimeError(f'Step 1 ended in stage={stage!r}; freeze the domain agent before Step 2')
    return {'status': 'completed', 'run_dir': str(run_dir), 'stage': stage}


def run_pipeline(
    *,
    run_dir: Path | None = None,
    candidate: Path | None = None,
    config_path: Path | None = None,
    env_file: Path | None = None,
    env: dict | None = None,
    workspace_dir: Path | None = None,
    mode: str = 'scaffold',
    version: str = '0.1.0',
    workbench_id: str | None = None,
    title: str | None = None,
    webui_root: Path | None = None,
    auth_from: Path | None = None,
    codex_bin: str | None = None,
    activate_plugins: bool = True,
    overwrite: bool = True,
    serve: bool = False,
    port: int | None = None,
    default_cwd: Path | None = None,
) -> tuple[dict, object | None]:
    """Execute the complete two-step domain agent + domain frontend workflow."""
    if run_dir is None and candidate is None:
        raise ValueError('Provide --run-dir (Step 1 workflow) or --candidate (prepared Codex harness)')

    webui = Path(webui_root).resolve() if webui_root else default_webui_root()

    # Step 1: Domain Agent Customization (run or reuse frozen run / direct candidate)
    step1_receipt: dict
    if run_dir is not None and config_path is not None:
        step1_receipt = run_step1_agent(run_dir, config_path=config_path, env_file=env_file, env=env)
    elif run_dir is not None:
        state_path = Path(run_dir).resolve() / 'state.json'
        if not state_path.is_file():
            raise ValueError(f'Run directory is not initialized ({state_path}); pass --config to run Step 1')
        state = json.loads(state_path.read_text(encoding='utf-8'))
        step1_receipt = {
            'status': 'reused',
            'run_dir': str(Path(run_dir).resolve()),
            'stage': state.get('stage'),
        }
    else:
        step1_receipt = {'status': 'direct_candidate', 'candidate': str(Path(candidate).resolve())}

    # Step 2.1: Inspect Domain Agent Profile
    profile = inspect_domain_agent(
        run_dir=run_dir,
        candidate=candidate,
        workbench_id=workbench_id,
        title=title,
    )

    if workspace_dir is None:
        if run_dir is not None:
            workspace_dir = Path(run_dir).resolve() / 'frontend'
        else:
            workspace_dir = Path(candidate).resolve().parent / f"{profile['recommendation']['workbench_id']}-webui"
    workspace_dir = Path(workspace_dir).resolve()
    workspace_dir.mkdir(parents=True, exist_ok=True)

    profile_path = workspace_dir / 'agent-profile.json'
    profile_path.write_text(json.dumps(profile, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')

    # Step 2.2: Generate & verify domain-workbench.v1 sidebar package
    workbench_output = workspace_dir / 'workbench' / profile['recommendation']['workbench_id']
    gen_receipt = generate_frontend(
        profile,
        workbench_output,
        mode=mode,
        version=version,
        webui_root=webui,
        codex_bin=codex_bin,
        overwrite=overwrite,
    )

    # Step 2.3: Materialize isolated CODEX_HOME & install workbench into it
    prep_receipt = prepare_workspace(
        profile,
        workspace_dir,
        workbench_package=workbench_output,
        auth_from=auth_from,
        codex_bin=codex_bin,
        activate_plugins=activate_plugins,
        webui_root=webui,
    )

    # Step 2.4: Optional launch of codex-webui-lite
    proc = None
    live_info = None
    if serve:
        proc, live_info = launch_webui(
            workspace_dir,
            port=port,
            default_cwd=default_cwd,
            webui_root=webui,
        )

    receipt = {
        'schema': PIPELINE_SCHEMA,
        'step1_agent': step1_receipt,
        'step2_frontend': {
            'profile_path': str(profile_path),
            'generation': gen_receipt,
            'workspace': prep_receipt,
            'live': live_info,
        },
    }
    (workspace_dir / 'pipeline-receipt.json').write_text(
        json.dumps(receipt, ensure_ascii=False, indent=2) + '\n',
        encoding='utf-8',
    )
    return receipt, proc
