"""Wire external benchmark measurements into the existing RSI engine."""
from __future__ import annotations

from contextlib import ExitStack, contextmanager
import hashlib
import json
import os
from pathlib import Path
import secrets
import signal
import threading
import time

from eval.ckpt.git_state import stage_workspace, commit_state, manifest
from eval.observe.console import CONSOLE as console
from eval.run.integrity import PLATFORM_ROOT, workspace_is_outside_platform
from eval.run.metrics import select_task_set
from harnessgrad import config as platform_config
from harnessgrad.execution import run_namespace
from harnessgrad.execution.evaluation_provider import Measurement, open_provider, validate_catalog
from harnessgrad.experiment.records import (_curve_point, _cost_of, _save_round_state,
    _save_traces, _save_verdicts, _write_curve, _write_run_meta)
from harnessgrad.loops.mode_a import _run_mode_a
from harnessgrad.orchestration.source_lease import SourceLease, SourceRequest, select_source
from harnessgrad.orchestration import improver_readiness, readiness, run_completion
from harnessgrad.improvers.resolver import load_config, resolve
from harnessgrad.provenance.identity import _identity


def _admit(args):
    unsupported = ('scenario', 'check_only', 'prepare_only', 'resume', 'h0_from',
        'h0_agent_content', 'budget_profile', 'policy_evidence', 'visual_evidence',
        'authorize_unobserved_diagnostic', 'action_policy_socket', 'treatment_manifest',
        'harness_runtime_binding', 'reuse_identical', 'baseline', 'gpu_budget')
    selected = [name for name in unsupported if getattr(args, name, None)]
    if selected:
        raise ValueError('external evaluation does not yet support: ' + ', '.join(selected))
    if args.side == 'train' and args.rounds and not args.method_entrypoint:
        raise ValueError('external RSI training requires --method-entrypoint before H0')
    if getattr(args, 'round_task_selector', None) and (args.side != 'train' or args.sampling != 'all'):
        raise ValueError('round-task-selector requires train-side --sampling all')
    if args.sampling != 'all' and not args.sampling.startswith('random_'):
        raise ValueError('external evaluation requires --sampling all or random_N')
    if args.trials < 1 or args.jobs < 1 or args.rounds < 0:
        raise ValueError('trials/jobs must be positive and rounds nonnegative')
    if args.pool is not None and args.pool != args.side:
        raise ValueError('external benchmark task selection uses --split, --side and --tasks')


def _partition(args, catalog):
    ids = [task['task_id'] for task in catalog['tasks']]
    split = catalog.get('partitions')
    if args.split and args.split != 'official':
        if args.split == 'default':
            from data.scaffolds.registry import default_split
            split = default_split(catalog['tasks'])
        else:
            value = json.loads(Path(args.split).read_text())
            split = value.get('split', value)
    if split is not None:
        if not isinstance(split, dict) or set(split) != {'train', 'eval'}:
            raise ValueError('external split must contain train and eval task ID lists')
        assigned = []
        for side in ('train', 'eval'):
            if not isinstance(split[side], list) or any(not isinstance(x, str) for x in split[side]):
                raise ValueError('split sides must contain task IDs')
            assigned.extend(split[side])
        if len(assigned) != len(set(assigned)) or set(assigned) - set(ids):
            raise ValueError('split task IDs overlap or are absent from benchmark catalog')
        ids = split[args.side]
    elif args.split == 'official':
        raise ValueError('benchmark does not declare an official partition')
    if args.tasks:
        asked = [x.strip() for x in args.tasks.split(',') if x.strip()]
        if set(asked) - set(ids):
            raise ValueError('requested tasks are outside the selected partition')
        ids = [x for x in ids if x in set(asked)]
    if args.sampling.startswith('random_'):
        ids = select_task_set({}, args.sampling, within=ids)
    if not ids:
        raise ValueError('selected benchmark partition is empty')
    return [task for task in catalog['tasks'] if task['task_id'] in set(ids)], ids, split


def _split_protocol(args, split):
    if not split or not args.split or args.split == 'official':
        return None
    raw = (json.dumps(split, sort_keys=True).encode() if args.split == 'default'
           else Path(args.split).read_bytes())
    return {'kind': 'custom-heldout', 'schema': 'harnessgrad.external-split/1',
        'file_sha256': hashlib.sha256(raw).hexdigest(), 'manifest': split,
        'counts': {side: len(ids) for side, ids in split.items()},
        'official_eval_reused_for_train': None, 'official_score_comparable': False}


@contextmanager
def _cancel_on_term():
    if threading.current_thread() is not threading.main_thread():
        yield lambda: None
        return
    previous = signal.getsignal(signal.SIGTERM)
    cancelling = False
    def begin_cleanup():
        nonlocal cancelling
        cancelling = True
    def terminate(signum, frame):
        if not cancelling:
            begin_cleanup()
            raise KeyboardInterrupt('external evaluation cancelled by SIGTERM')
    signal.signal(signal.SIGTERM, terminate)
    try:
        yield begin_cleanup
    finally:
        signal.signal(signal.SIGTERM, previous)


def run(args, *, roots, named_source):
    if args.rounds is None:
        args.rounds = 3
    _admit(args)
    config = json.loads(args.evaluation_config.read_text()) if args.evaluation_config else {}
    if not isinstance(config, dict):
        raise ValueError('evaluation configuration must be a JSON object')
    with ExitStack() as scope:
        begin_cleanup = scope.enter_context(_cancel_on_term())
        provider = open_provider(args.evaluation_provider, config)
        scope.callback(provider.close)
        scope.callback(begin_cleanup)
        try:
            catalog = validate_catalog(provider.catalog(args.dataset))
            if catalog['metric']['direction'] != 'maximize':
                raise ValueError('the current RSI engine requires a maximize benchmark metric; no implicit score conversion is applied')
            tasks, ids, split = _partition(args, catalog)
            source = select_source(SourceRequest(
                args.harness, args.harness_path, args.side, args.run_id,
                args.runs_root, args.work_root, args.from_run, args.from_round,
                args.expected_harness_sha256, args.expected_harness_filesystem_sha256),
                scope.enter_context(SourceLease()), roots=roots, named_source=named_source)
            args.harness, args.run_id = source.harness, source.run_id or f'external-{secrets.token_hex(6)}'
            run_id = args.run_id
            work = (Path(args.work_root) / run_id / 'workspace').resolve()
            if not workspace_is_outside_platform(work, PLATFORM_ROOT):
                raise ValueError('candidate workspace must be outside the HarnessGrad platform')
            for check in readiness.method_checks(args):
                if check.required and not check.ok:
                    raise ValueError(f'{check.name}: {check.detail}')
            request = improver_readiness.ImproverRequest(
                args.improver or platform_config.current().improver.name,
                args.improver_model, args.improver_effort)
            for key, value in request.environment_patch().items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value
            ready = improver_readiness.resolve_readiness(request, reporter=console,
                load_config=load_config, resolve_config=resolve)
            if ready.refused:
                raise ValueError('improver readiness failed')
            improver = ready.declaration
            if readiness.needs_cli_editor(args) and (not improver.get('ok') or improver.get('kind') != 'cli'):
                raise ValueError('experiment edits require a resolved CLI Meta-Harness')
            scope.enter_context(run_namespace.driver_lock(args, run_id))
            run_dir = run_namespace.claim(args, run_id, run_namespace.fingerprint(vars(args)))
            console.attach(run_dir / 'events.jsonl')
            stage_workspace(source.path, work)
            man = manifest(work)
            for key in ('scoring_identity', 'measurement_components', 'dataset_runtime_identity',
                        'verification_context', 'harness_runtime_identity', 'current_harness_runtime_identity',
                        'harness_preparation', 'task_budget_context', 'round_selector', 'round_selector_sha'):
                setattr(args, key, None)
            from harnessgrad.orchestration.round_tasks import load_policy
            args.round_selector_sha, args.round_selector = load_policy(getattr(args, 'round_task_selector', None))
            args.harness_dir = str(source.path)
            args.external_evaluation = True
            args.external_evaluation_context = {
                'benchmark': catalog['benchmark'],
                'aggregate': {'value': None, 'metric': catalog['metric']},
                'validity': {'valid': False, 'reason': 'candidate was not measured'},
                'execution': {'status': 'not_run'}, 'cleanup': {'complete': True}}
            os.environ['HARNESSGRAD_WORK_ROOT'] = str(work.parent.parent)
            os.environ['HARNESSGRAD_SEED'] = args.seed or secrets.token_hex(8)
            _write_run_meta(run_dir, fresh=True, run_id=run_id, dataset=args.dataset,
                side=args.side, evaluation_provider=args.evaluation_provider,
                benchmark=catalog['benchmark'], metric=catalog['metric'], split=split,
                split_protocol=_split_protocol(args, split),
                source=source.provenance, seed=os.environ['HARNESSGRAD_SEED'],
                round_task_selector_sha256=args.round_selector_sha)
            measure = Measurement(provider, catalog, run_dir,
                dataset=args.dataset, side=args.side, jobs=args.jobs)
            sha = commit_state(work, 'H0 candidate')
            started = time.monotonic()
            result = measure(work, tasks, trials=args.trials, run_id=run_id,
                             run_seed=os.environ['HARNESSGRAD_SEED'], round_no=0)
            elapsed = time.monotonic() - started
            cumulative = {'evaluation_trials': len(ids) * args.trials,
                          'generation_tokens': 0, 'env_generation_tokens': None, 'wall_clock_s': elapsed}
            sampling = {'dataset': args.dataset, 'policy': args.sampling, 'task_ids': ids,
                        'selection_basis_round': 0, 'selected_within': args.side if split else 'all'}
            score_ids = [tid for tid in ids if tid in result['per_task']]
            point = _curve_point(run_id=run_id, round_index=0,
                identity=_identity(man, sha, 'A', improver=improver, jobs=args.jobs, trials=args.trials),
                sampling=sampling, scores=[result['per_task'][tid] for tid in score_ids], task_ids=score_ids,
                cost=_cost_of(result, len(ids) * args.trials, elapsed), cumulative=cumulative,
                split=split, side=args.side, label='H0 (external benchmark)',
                invalid=result.get('invalid'), n_trials=args.trials,
                per_task_trials=result.get('per_task_trials'),
                benchmark_evaluation=result['benchmark_evaluation'])
            point['measured_by_platform'] = result['benchmark_evaluation']['validity']['valid']
            _save_round_state(run_dir, 0, work)
            _save_traces(run_dir, 0, result['traces'], ids, split, result.get('trial_traces'))
            _save_verdicts(run_dir, 0, result, ids)
            curve = [point]
            _write_curve(run_dir / 'curve.jsonl', curve)
            if not result['benchmark_evaluation']['validity']['valid']:
                return 2
            if args.side == 'train':
                curve = _run_mode_a(args, work, man, run_id, 'A', curve, sha, result,
                    tasks, ids, {}, sampling, {}, cumulative, train_ids=ids, split=split,
                    setups={}, verifiers={}, verifier_kinds=[], envs={}, improver=improver,
                    measurement=measure)
                _write_curve(run_dir / 'curve.jsonl', curve)
            summary = run_completion.SummaryOptions(args.no_summary, args.summary_dir)
            if args.side == 'train':
                return run_completion.finish_train(run_completion.TrainFinishOptions(
                    args.rounds, args.fail_on_incomplete, summary), run_dir,
                    run_dir / 'curve.jsonl', curve, split, work, console)
            return run_completion.finish_eval(run_completion.EvalFinishOptions(
                args.fail_on_incomplete, summary), run_dir, 0, console)
        except BaseException:
            begin_cleanup()
            provider.cancel()
            raise
