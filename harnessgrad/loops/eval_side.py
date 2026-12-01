"""The eval side: measure the state a train run left behind, and evolve nothing.

A run covers exactly one side (§2.6). This schedule takes a harness state out of a finished
train run's record, measures it on the tasks that side holds, and writes one point. There is
no method here and no rounds: an exam that can be retaken is not an exam. The join back to
the train point (`evaluated_from.harness_sha`) is what makes the train/eval pair
reconstructible from two records rather than assumed from two runs started close together.
"""

from __future__ import annotations

from pathlib import Path
import hashlib
import json
import os
import statistics
import time

from eval.ckpt.git_state import commit_state
from eval.observe.console import CONSOLE as console
from eval.run.runner import evaluate
from eval.observe.tracing import harness_usage_totals, environment_usage_totals
from harnessgrad.experiment import policies
from harnessgrad.provenance import measurement_components, scoring_identity
from harnessgrad.datasets import runtime_identity as dataset_runtime_identity_mod
from harnessgrad.provenance import verification_context as verification_context_mod
from eval.containers import external_runtime
from harnessgrad.execution import candidate_runtime
from harnessgrad.orchestration.historical_evidence import read_progress_results as _progress_results
from harnessgrad.orchestration.environments import _env_record
from harnessgrad.orchestration.environments import _report_harness_failed
from harnessgrad.orchestration.environments import _report_invalid
from harnessgrad.provenance.identity import _identity
from harnessgrad.experiment.records import _cost_of
from harnessgrad.experiment.records import _curve_point
from harnessgrad.experiment.records import level_fields as _level_fields
from harnessgrad.experiment.records import test_rate_fields as _test_rate_fields
from harnessgrad.experiment.records import _require_untampered
from harnessgrad.experiment.records import _save_traces
from harnessgrad.experiment.records import _save_verdicts
from harnessgrad.experiment.records import _scored
from harnessgrad.experiment.records import _write_curve
from harnessgrad.experiment.records import _write_run_meta

def _baseline_block(path: str, point: dict) -> dict:
    """What the frozen reference is, and why it may not describe this point.

    A missing or malformed file is recorded as a problem rather than raised: the measurement
    already happened and is valid, and it is the *comparison* that is unavailable. Raising here
    would throw away a real score because a side file moved.
    """
    block: dict = {"kind": "frozen", "path": path}
    if (point.get("scoring_identity") is not None or point.get('dataset_runtime_identity') is not None
            or point.get('measurement_components') is not None):
        block["comparable"] = False
    try:
        reference = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        block["problems"] = [f"the frozen reference could not be read: {exc}"]
        return block
    if not isinstance(reference, dict):
        block["problems"] = ["the frozen reference is not one curve-point object"]
        return block
    block["run_id"] = reference.get("run_id")
    block["round"] = reference.get("round")
    block["problems"] = policies.reference_problems(
        reference, point,
        reference_tasks=reference.get("per_task") or {},
        current_tasks=point.get("per_task") or {})
    for problem in dataset_runtime_identity_mod.problems(
            reference.get('dataset_runtime_identity'), point.get('dataset_runtime_identity')):
        if problem not in block['problems']:
            block['problems'].append(problem)
    try:
        reference_context = reference.get("verification_context")
        point_context = point.get("verification_context")
        if reference_context is None or point_context is None:
            problems = ["verification context missing"]
        else:
            ids = list(point.get("per_task") or {})
            problems = verification_context_mod.problems(
                verification_context_mod.project(reference_context, ids),
                verification_context_mod.project(point_context, ids))
    except (KeyError, TypeError, ValueError):
        problems = ["verification context unavailable"]
    for problem in problems:
        if problem not in block['problems']:
            block['problems'].append(problem)
    if (reference.get("scoring_identity") is not None or point.get("scoring_identity") is not None
            or reference.get('measurement_components') is not None or point.get('measurement_components') is not None
            or reference.get('dataset_runtime_identity') is not None
            or point.get('dataset_runtime_identity') is not None or problems):
        block["comparable"] = not bool(block["problems"])
    return block


def _eval_source(args, runs_root: Path) -> tuple[Path, int]:
    """The harness state an `--side eval` run measures, and which round it was.

    An eval run has no evolution in it: it takes a state a **train** run produced and
    puts a number on it. The state is `round<N>_base/` inside that run's record, which
    is a complete harness tree -- measured: 16 files including `harness.json` -- so the
    rest of the run (staging, the manifest, the header, the sandbox) works on it with no
    special case at all.

    Refuses with the rounds that *are* available, because "round 3 of a run that stopped
    at 1" is a typo a reader can fix in one second and a silent fallback would hide.
    """
    if not args.from_run:
        raise SystemExit(
            "--side eval measures a harness state, so it needs --from-run <train run id>. "
            "There is nothing to evaluate otherwise: an eval run does not evolve anything.")
    src = Path(runs_root) / args.from_run
    if not src.is_dir():
        raise SystemExit(f"no run {args.from_run!r} under {runs_root}")
    # `state_after_round<N>` is the current name and `round<N>_base` is the older one:
    # records made before states were kept in the run directory used that, and an eval
    # run should be able to point at them too. Both are complete harness trees.
    def _rounds(pattern: str) -> dict[int, Path]:
        out: dict[int, Path] = {}
        for p in src.glob(pattern):
            if not p.is_dir():
                continue
            digits = "".join(c for c in p.name if c.isdigit())
            if digits:
                out[int(digits)] = p
        return out

    found = _rounds("state_after_round*") or _rounds("round*_base")
    if not found:
        raise SystemExit(
            f"run {args.from_run!r} keeps no harness state to evaluate. Every round "
            f"should leave one as `state_after_round<N>/`; a record without one predates "
            f"that, and there is nothing to measure.")
    want = args.from_round if args.from_round is not None else max(found)
    if want not in found:
        raise SystemExit(
            f"run {args.from_run!r} has no round {want}; it has {sorted(found)}")
    # **A round the platform refused has a state and no measurement.** The state was kept as
    # evidence -- so its manifest may not parse -- and pointing an eval run at it would send
    # an unadmitted tree through admission, which raises somewhere deep instead of saying
    # what happened. Naming it is a reader's mistake the record can answer directly.
    refused = _unmeasured_rounds(src)
    if want in refused:
        raise SystemExit(
            f"round {want} of run {args.from_run!r} was rejected: the candidate was not a "
            f"harness the platform could measure, so there is nothing to evaluate. The "
            f"reason is on its one curve point (`unmeasured.problems`); the state is kept "
            f"as evidence and is not admitted.")
    return found[want], want


def _unmeasured_rounds(run_dir: Path) -> dict[int, dict]:
    """The rounds in a train run's curve that carry an `unmeasured` record, by round."""
    out: dict[int, dict] = {}
    curve = Path(run_dir) / "curve.jsonl"
    try:
        lines = curve.read_text(encoding="utf-8").splitlines()
    except OSError:
        return out
    for line in lines:
        if not line.strip():
            continue
        try:
            point = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(point, dict) and point.get("unmeasured"):
            out[int(point.get("round") or 0)] = point["unmeasured"]
    return out

def _eval_from_record(runs_root: Path, run_id: str, round_no: int, *,
                      source: Path | None = None) -> dict:
    """What the train run's own record says about the state being measured.

    Read rather than recomputed: the link has to survive on the record, and a reader of
    the eval run should be able to follow it to the train run's point without running
    anything. `harness_sha` is the join key and it is on both points already.
    """
    run_dir = Path(runs_root) / run_id
    curve = run_dir / "curve.jsonl"
    point = None
    for line in reversed(curve.read_text().splitlines() if curve.exists() else []):
        if not line.strip():
            continue
        try:
            p = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(p, dict) and p.get("round") == round_no:
            point = p
            break
    binding = (point or {}).get("harness_runtime_identity")
    if source is not None and candidate_runtime.has_python(source):
        if point is None:
            raise ValueError("the selected managed checkpoint has no original curve point")
        # A trained candidate must keep its exact actor artifact. Missing provenance
        # cannot turn eval into preparation of the current publication for these deps.
        binding = candidate_runtime.checkpoint_binding(run_dir, point)
        if binding is None:
            raise ValueError("harness_runtime_identity is missing from the selected managed checkpoint")
        binding = candidate_runtime.admit(source, binding)
    if source is not None:
        # Selecting source for a fresh eval is not reusing its historical score.
        external_runtime.identities(source)
    if point is None:
        return {"run_id": run_id, "round": round_no}
    return {"run_id": run_id, "round": round_no,
            **candidate_runtime.fields(binding),
            "harness_sha": (point.get("identity") or {}).get("harness_sha"),
            "train_score": point.get("score") if point.get("side") != "eval" else None}



def _eval_resume_seed(run_dir: Path, tasks, verifiers, trials, requested_seed) -> str | None:
    """Resolve ordinary archive seeds before the driver records effective config."""
    from eval.run import repeated_trials, trial_evidence

    path = run_dir / 'trial-evidence/ordinary/round-0/resume-plan.json'
    ordinary = (repeated_trials.protocol_for(tasks, verifiers, trials) is None
                and any(trial_evidence.enabled(verifiers.get(t['task_id'])) for t in tasks))
    if not ordinary:
        if path.exists():
            raise ValueError('the original ordinary archive configuration was removed')
        return None
    if not path.is_file():
        raise ValueError('ordinary evidence resume requires its original full manifest')
    saved = json.loads(path.read_text())
    configuration = saved.get('configuration') if isinstance(saved, dict) else None
    if (not isinstance(configuration, dict) or configuration.get('version') != 1
            or configuration.get('execution') != 'ordinary'):
        raise ValueError('invalid ordinary evidence resume configuration')
    seed = configuration.get('run_seed')
    if not isinstance(seed, str) or not seed:
        raise ValueError('ordinary evidence resume requires a nonempty saved seed')
    if requested_seed is not None and requested_seed != seed:
        raise ValueError('requested seed differs from the original ordinary evidence seed')
    return seed


def _resume_mismatch(run_dir: Path, args, pool: str, sha: str) -> str | None:
    """Why this run cannot be resumed, or None when it can.

    A resumed point must describe **one** measurement: same pool, same state, same
    task set. Anything else would silently concatenate two different measurements into a
    single number.
    """
    meta_path = run_dir / "run_meta.json"
    if not meta_path.is_file():
        return f"{run_dir.name} has progress files but no run_meta.json; cannot verify it"
    try:
        meta = json.loads(meta_path.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        return f"{run_dir.name}/run_meta.json is unreadable: {exc}"
    errors = scoring_identity.problems(meta.get("scoring_identity"), getattr(args, "scoring_identity", None))
    errors += measurement_components.bundle_problems(
        meta.get("measurement_components"), getattr(args, "measurement_components", None))
    errors += dataset_runtime_identity_mod.problems(
        meta.get('dataset_runtime_identity'), getattr(args, 'dataset_runtime_identity', None))
    errors += candidate_runtime.problems(
        meta.get("harness_runtime_identity"), getattr(args, "current_harness_runtime_identity", None))
    current_context = getattr(args, "verification_context", None)
    if meta.get("verification_context") is None or current_context is None:
        errors.append("verification context missing")
    else:
        errors += verification_context_mod.problems(meta["verification_context"], current_context)
    if errors:
        return "; ".join(errors)
    recorded_from = meta.get("from_run") or meta.get("evaluated_from") or {}
    if isinstance(recorded_from, dict):
        was_run, was_round = recorded_from.get("run_id"), recorded_from.get("round")
    else:
        was_run, was_round = recorded_from, None
    # Runs created before `evaluated_from` was written record nothing to verify against.
    # Treating that absence as "no mismatch" would resume a state nobody can name.
    if not was_run:
        return (f"{run_dir.name}/run_meta.json records no evaluated_from; "
                f"which state this run was measuring cannot be verified")
    if was_run != args.from_run:
        return f"the interrupted run measured {was_run!r}, this invocation --from-run {args.from_run!r}"
    if was_round is not None and args.from_round is not None and was_round != args.from_round:
        return (f"the interrupted run measured round {was_round}, this invocation "
                f"--from-round {args.from_round}")
    was_pool = (meta.get("env") or {}).get("pool") if isinstance(meta.get("env"), dict) else None
    if was_pool and was_pool != pool:
        return f"the interrupted run measured pool {was_pool!r}, this invocation {pool!r}"
    return None


def _resume_runtime_mismatch(work: Path, prior: dict[str, dict], *,
                             dataset_runtime_identity: dict | None = None,
                             harness_runtime_identity: dict | None = None,
                             verification_context: dict | None = None,
                             components: dict | None = None) -> str | None:
    """Resume may not bypass external actor admission or mix old trials."""
    try:
        dataset_runtime_identity_mod.admit(dataset_runtime_identity)
        candidate_runtime.admit(work, harness_runtime_identity)
        task_runtimes = dataset_runtime_identity_mod.project_many(dataset_runtime_identity, prior)
        for task_id, record in prior.items():
            expected = task_runtimes[task_id]
            errors = measurement_components.bundle_problems(record.get('measurement_components'), components)
            if errors:
                return f"{task_id}: " + '; '.join(errors)
            recorded = record.get("verification_context")
            if recorded is None or verification_context is None:
                return f"{task_id}: verification context missing"
            errors = verification_context_mod.problems(recorded, verification_context_mod.project(verification_context, [task_id]))
            if errors:
                return f"{task_id}: " + '; '.join(errors)
            errors = dataset_runtime_identity_mod.problems(record.get('dataset_runtime_identity'), expected)
            if errors:
                return f"{task_id}: " + '; '.join(errors)
            errors = candidate_runtime.problems(record.get("harness_runtime_identity"), harness_runtime_identity)
            if errors:
                return f"{task_id}: " + "; ".join(errors)
        current = external_runtime.identities(work)
        for task_id, record in prior.items():
            try:
                external_runtime.require_records(current, record, services=True)
            except external_runtime.RuntimeUnavailable as exc:
                return f'{task_id}: {exc}; use a fresh run ID'
    except (OSError, TypeError, ValueError) as exc:
        return str(exc)
    return None


def _merge_prior(res: dict, prior: dict[str, dict], *,
                 dataset_runtime_identity: dict | None = None) -> dict:
    """Fold the already-scored tasks back into a fresh `evaluate()` result.

    Counts of invalid and harness-failed tasks come from the same records, so the merged
    point's `n_invalid`/`n_harness_failed` describe the whole pool rather than the half that
    this process re-measured.
    """
    from eval.verification.isolation import observed_class

    merged = dict(res)
    merged.update(dataset_runtime_identity_mod.fields(dataset_runtime_identity))
    per_task = dict(merged.get("per_task") or {})
    usage_by_task = dict(merged.get("harness_usage_by_task") or {})
    for task_id in per_task:
        usage_by_task.setdefault(task_id, [])  # Legacy aggregate sums prove no per-task coverage.
    environment_by_task = dict(merged.get("environment_usage_by_task") or {})
    for task_id in per_task:
        environment_by_task.setdefault(task_id, [{"coverage_unknown": True}])
    multiple_trials = merged.get("trials", 1) > 1
    trial_scores = dict(merged.get("per_task_trials") or {})
    per_task_std = dict(merged.get("per_task_std") or {})
    missing_trial_scores = False
    isolation = dict(merged.get("per_task_scorer_isolation") or {})
    invalid = dict(merged.get("invalid") or {})
    failed = dict(merged.get("harness_failed") or {})
    # Merge runtime identities and per-task service diagnostics so resumed receipts
    # describe both completed and newly evaluated tasks.
    runtimes = list(merged.get("harness_runtime") or [])
    diagnostics = dict(merged.get("runtime_diagnostics") or {})
    for task_id, record in prior.items():
        if task_id in per_task:
            continue
        usage_by_task[task_id] = record.get("trial_usage") or []
        environment_by_task[task_id] = record.get("trial_env_usage") or [{"coverage_unknown": True}]
        for services in record.get("runtime_services") or []:
            if services:
                diagnostics[task_id] = services
                runtime = {kind: (services.get(kind) or {})['identity']
                           for kind in external_runtime.KINDS
                           if (services.get(kind) or {}).get('identity') is not None}
                if runtime and runtime not in runtimes:
                    runtimes.append(runtime)
        outcome = record.get("process_outcome")
        if outcome in ("invalid", "unmeasured"):
            invalid.setdefault(task_id, {'stage': 'resume', 'detail': record.get('detail') or outcome})
        else:
            # A scored artifact can outlive an actor crash or its declared budget.
            # Reuse the platform's measurement, keeping process failure separate.
            if record.get("score") is not None:
                per_task[task_id] = float(record["score"])
                isolation[task_id] = observed_class(record)
                if multiple_trials:
                    scores = record.get("trial_scores")
                    if scores:
                        trial_scores[task_id] = list(scores)
                        per_task_std[task_id] = statistics.pstdev(scores)
                    else:
                        missing_trial_scores = True
            if outcome != "completed" or record.get("score") is None:
                failed.setdefault(task_id, {'reason': record.get('detail') or str(outcome),
                                            'exit_code': record.get('exit_code')})
    merged["per_task"] = per_task
    if multiple_trials:
        merged["per_task_trials"] = trial_scores
        merged["per_task_std"] = per_task_std
        if missing_trial_scores:
            # Legacy means alone cannot establish the full pool's trial spread.
            merged.pop("score_std", None)
        elif trial_scores:
            # Match the runner: spread of trial-wise task means, using the common
            # measured width when ordinary provider failures discarded attempts.
            width = min(len(scores) for scores in trial_scores.values())
            merged["score_std"] = statistics.pstdev([
                sum(scores[i] for scores in trial_scores.values()) / len(trial_scores)
                for i in range(width)])
    merged["per_task_scorer_isolation"] = isolation
    merged["invalid"] = invalid
    merged["harness_failed"] = failed
    merged["harness_runtime"] = runtimes
    merged["runtime_diagnostics"] = diagnostics
    merged["harness_usage_by_task"] = usage_by_task
    merged["environment_usage_by_task"] = environment_by_task
    usage_trials = merged.get("trials") or max(
        [1, *[record["n_trials"] for record in prior.values()
              if type(record.get("n_trials")) is int and record["n_trials"] > 0]])
    merged["tokens"] = harness_usage_totals(usage_by_task, trials=usage_trials)
    merged["env_usage"] = environment_usage_totals(
        report for reports in environment_by_task.values() for report in reports)
    return merged


def _checked_verification_context(tasks, scorable, setups, verifiers, envs, expected, *, sandbox=True):
    current = verification_context_mod.capture(tasks, scorable, setups, verifiers, envs, sandbox=sandbox)
    if expected is None or verification_context_mod.problems(
            verification_context_mod.project(expected, [task['task_id'] for task in tasks]), current):
        raise ValueError('verification context changed after preflight')
    return current


def _run_eval_side(*, work: Path, man: dict, run_id: str, run_dir: Path, tasks: list[dict],
                   scorable: dict, setups, verifiers, envs, side_ids, split, args,
                   eval_from: dict | None, improver: dict | None = None,
                   after_evaluation=None) -> int:
    """Measure one harness state on the exam side. INTERFACE.md §2.6.

    No method, no rounds, one point: an eval run does not evolve anything, so there is
    nothing for a method to do and nothing to iterate. It exists so that a train run can
    stop carrying the exam at all -- the eval traces are then not a field this platform
    withholds from the method channel, they are a side that is not in the train run.

    The state is staged and committed like any harness, so the point carries the
    `harness_sha` of what was measured and a reader can join it to the train run's point
    for the same round. That join is the train-vs-eval pair, reconstructed from two
    records instead of living on one point.
    """
    cache: dict = {}
    planned_ids = [t["task_id"] for t in tasks]
    try:
        actor_binding = candidate_runtime.admit(
            work, getattr(args, "current_harness_runtime_identity", None),
            envs=envs, setups=setups, sandbox=args.sandbox)
        current_runtime_identity = dataset_runtime_identity_mod.for_evaluation(
            getattr(args, 'dataset_runtime_identity', None), tasks, setups, verifiers, envs)
    except (OSError, TypeError, ValueError) as exc:
        console.note(f'refusing dataset runtime identity: {exc}', level='error')
        return 2
    try:
        current_verification_context = _checked_verification_context(
            tasks, scorable, setups, verifiers, envs, getattr(args, 'verification_context', None), sandbox=args.sandbox)
    except (OSError, TypeError, ValueError) as exc:
        console.note(f'refusing verification context: {exc}', level='error')
        return 2

    cumulative = {"evaluation_trials": 0, "generation_tokens": 0,
                  "env_generation_tokens": 0, "wall_clock_s": 0.0}
    preparation = getattr(args, "harness_preparation", None)
    preparation_seconds = float((preparation or {}).get("seconds") or 0.0)
    if preparation is not None:
        cumulative["harness_preparation_wall_clock_s"] = preparation_seconds
    try:
        sha = commit_state(work, f"eval of {args.from_run} round "
                                 f"{(eval_from or {}).get('round')}", check_source=True)
    except ValueError as exc:
        console.note(f'refusing evaluation checkpoint: {exc}', level='error')
        return 2
    t0 = time.time()
    # **--resume: finish what was interrupted, do not re-measure what was not.** The
    # per-task progress files are the evidence of which tasks are done; a task that was
    # scored once must not be scored again, because two measurements of one task are two
    # numbers and picking either is a choice the record cannot defend.

    prior: dict[str, dict] = {}
    from eval.run import repeated_trials, trial_evidence
    protocol = repeated_trials.protocol_for(tasks, verifiers or {}, args.trials)
    evidence_tasks = {t['task_id'] for t in tasks
                      if trial_evidence.enabled((verifiers or {}).get(t['task_id']))}
    ordinary_plan_path = run_dir / 'trial-evidence/ordinary/round-0/resume-plan.json'
    ordinary_plan = None
    old_evidence_rows = []
    if protocol is None and evidence_tasks:
        ordinary_plan = trial_evidence.ordinary_plan(
            [task for task in tasks if task['task_id'] in evidence_tasks], trials=args.trials,
            run_seed=os.environ['HARNESSGRAD_SEED'], run_id=run_id, round_no=0, harness_sha=sha)
    elif getattr(args, 'resume', False) and ordinary_plan_path.exists():
        console.note('refusing ordinary evidence resume: the original archive configuration was removed', level='error')
        return 2
    trial_plan = None
    old_trial_rows = []
    plan_path = run_dir / 'protocols/round-0/resume-plan.json'
    if getattr(args, 'resume', False) and plan_path.exists() and protocol is None:
        console.note('refusing repeated-trial resume: the original trial protocol was removed', level='error')
        return 2
    if protocol:
        trial_plan = repeated_trials.plan(tasks, protocol, run_id=run_id,
                                         round_no=0, harness_sha=sha)
    execution_plan = trial_plan or ordinary_plan
    if execution_plan:
        execution_plan.update(dataset_runtime_identity_mod.fields(current_runtime_identity))
        execution_plan.update(candidate_runtime.fields(actor_binding))
        # Bind the selected declarations too: same seeds with a different user,
        # judge, task input or endpoint are not the same measurement.
        declarations = {'tasks': tasks, 'scorable': {t['task_id']: scorable[t['task_id']] for t in tasks},
                        'setups': {t['task_id']: (setups or {}).get(t['task_id']) for t in tasks},
                        'verifiers': {t['task_id']: (verifiers or {}).get(t['task_id']) for t in tasks},
                        'envs': {t['task_id']: (envs or {}).get(t['task_id']) for t in tasks},
                        'sandbox': args.sandbox, 'jobs': args.jobs,
                        'models': {k: os.environ.get(k) for k in (
                            'HG_AGENT_BACKEND', 'HG_AGENT_MODEL', 'HG_AGENT_BASE_URL',
                            'HG_ENV_BASE_URL', 'HG_JUDGE_BASE_URL')}}
        # Protocol seeds or the ordinary run seed are already bound in the plan.
        execution_plan['declarations_sha256'] = hashlib.sha256(json.dumps(
            declarations, sort_keys=True, default=str).encode()).hexdigest()
        selected_plan_path = plan_path if trial_plan else ordinary_plan_path
        plan_label = 'repeated-trial' if trial_plan else 'ordinary evidence'
        try:
            if getattr(args, 'resume', False) and not selected_plan_path.is_file():
                raise ValueError(f'{plan_label} resume requires its original full manifest')
            repeated_trials.immutable_json(selected_plan_path, execution_plan)
        except (OSError, ValueError) as exc:
            console.note(f'refusing {plan_label} resume: {exc}', level='error')
            return 2
    if getattr(args, "resume", False):
        prior = _progress_results(run_dir)
        if trial_plan:
            try:
                old_trial_rows = repeated_trials.resume_rows(
                    repeated_trials.report_root(run_dir, 0, sha), trial_plan, prior,
                    evidence_tasks={t['task_id'] for t in tasks
                                    if trial_evidence.enabled((verifiers or {}).get(t['task_id']))},
                    progress_dir=run_dir)
            except (OSError, ValueError, KeyError, TypeError) as exc:
                console.note(f'refusing repeated-trial resume: {exc}', level='error')
                return 2
        if ordinary_plan:
            try:
                old_evidence_rows = trial_evidence.resume_ordinary(run_dir, ordinary_plan, prior)
            except (OSError, ValueError, KeyError, TypeError) as exc:
                console.note(f'refusing ordinary evidence resume: {exc}', level='error')
                return 2
        if prior:
            why = _resume_mismatch(run_dir, args,
                                   os.environ.get("HG_ALFWORLD_POOL", ""), sha)
            why = why or _resume_runtime_mismatch(
                work, prior, dataset_runtime_identity=current_runtime_identity,
                verification_context=current_verification_context,
                components=getattr(args, 'measurement_components', None),
                harness_runtime_identity=actor_binding)
            if why:
                console.note(f"refusing --resume: {why}", level="error")
                return 2
            before = len(tasks)
            tasks = [t for t in tasks if str(t.get("task_id")) not in prior]
            console.note(f"--resume: {before - len(tasks)} of {before} tasks already carry "
                         f"a result; scoring the remaining {len(tasks)}", level="info")
    if prior and not tasks:
        console.note("--resume: every task in this pool already has a result; writing the "
                     "point from the progress files alone", level="info")
        res = {"per_task": {}, "trials": args.trials, "identity_declared": None}
    else:
        res = evaluate(work, tasks, scorable, cache, harness_sha=sha, sandbox=args.sandbox,
                       progress_dir=run_dir,
                       trials=args.trials, jobs=args.jobs,
                       setups=setups, verifiers=verifiers, envs=envs, run_id=run_id,
                       **dataset_runtime_identity_mod.fields(current_runtime_identity),
                       **measurement_components.fields(getattr(args, 'measurement_components', None)),
                       verification_context=current_verification_context,
                       **candidate_runtime.fields(actor_binding),
                       run_seed=os.environ["HARNESSGRAD_SEED"],
                       recordings_root=run_dir / "recordings", round_no=0,
                       **({'persist_trial_report': False} if execution_plan else {}),
                       **({'task_budget_context': args.task_budget_context}
                          if getattr(args, 'task_budget_context', None) is not None else {}))
    if prior:
        res = _merge_prior(res, prior, dataset_runtime_identity=current_runtime_identity)
    res.update(candidate_runtime.fields(actor_binding))
    if trial_plan:
        fresh_rows = (res.get('repeated_trials') or {}).get('results', [])
        report = repeated_trials.aggregate(trial_plan['manifest'], old_trial_rows + fresh_rows,
                                           protocol['ks'])
        report.update({k: v for k, v in trial_plan.items() if k != 'manifest'})
        try:
            repeated_trials.persist(repeated_trials.report_root(run_dir, 0, sha), report)
        except (OSError, ValueError) as exc:
            console.note(f'refusing repeated-trial publication: {exc}', level='error')
            return 2
        res['repeated_trials'] = report
        if not report['complete']:
            console.note('refusing repeated-trial curve: full manifest contains missing or unmeasured trials', level='error')
            return 2
        scores = {tid: [r['score'] for r in report['results'] if r['task_id'] == tid]
                  for tid in report['per_task']}
        # A normally completed scorer may measure an artifact left by a nonzero
        # actor. Keep that score and the separate harness_failed attribution.
        res['per_task'] = {tid: sum(values) / len(values) for tid, values in scores.items()}
        res['per_task_trials'] = scores
        res['per_task_std'] = {tid: statistics.pstdev(values) for tid, values in scores.items()}
        res['score_std'] = statistics.pstdev([
            sum(values[i] for values in scores.values()) / len(scores)
            for i in range(protocol['trials'])])
    if ordinary_plan:
        rows = old_evidence_rows + (res.get('trial_evidence') or {}).get('results', [])
        report = trial_evidence.ordinary_index(ordinary_plan, rows)
        try:
            trial_evidence.persist_ordinary(run_dir, report)
        except (OSError, ValueError) as exc:
            console.note(f'refusing ordinary evidence publication: {exc}', level='error')
            return 2
        res['trial_evidence'] = report
    complete_measurement = after_evaluation(res) if after_evaluation is not None else True
    _require_untampered(res)
    _report_invalid(res, args.dataset)
    _report_harness_failed(res, args.dataset)
    if res.get('task_budget_stop'):
        _save_verdicts(run_dir, 0, res, planned_ids)
        _save_traces(run_dir, 0, res.get('traces') or {}, None, split,
                     trial_traces=res.get('trial_traces'))
        _write_run_meta(run_dir, task_budget_stop=res['task_budget_stop'],
                        task_budget_usage=res.get('task_budget_usage'))
        (run_dir / 'task-budget-stop.json').write_text(json.dumps({
            'task_budget_stop': res['task_budget_stop'],
            'task_budget_usage': res.get('task_budget_usage'),
            'score': None, 'complete_measurement': False}, indent=2) + '\n')
        console.note('task budget stopped evaluation; partial evidence preserved without a curve point',
                     level='error')
        return 2
    if not complete_measurement:
        console.note("refusing staged curve: lifecycle publication gate or measurement incomplete; "
                     "invalid/unmeasured outcomes are preserved in the receipt",
                     level="error")
        return 2

    scored = _scored(res, side_ids)
    if not scored:
        console.note(
            f"refusing to write a point: none of the {len(tasks)} eval tasks produced a "
            f"scoreable result, so there is no exam score to record.", level="error")
        return 2

    cumulative["evaluation_trials"] = len(tasks)
    cumulative["wall_clock_s"] = time.time() - t0 + preparation_seconds
    cumulative["env_generation_tokens"] = _cost_of(res, len(tasks), 0)["env_generation_tokens"]

    point = _curve_point(
        run_id=run_id, round_index=0,
        identity=_identity(man, sha, args.mode, improver=improver,
                           declared=res.get("identity_declared"),
                           jobs=args.jobs, trials=args.trials,
                           gpu_budget=getattr(args, "gpu_budget", None)),
        sampling={"dataset": args.dataset, "policy": "all", "task_ids": planned_ids,
                  "selection_basis_round": 0, "selected_within": "eval"},
        scores=[res["per_task"][t] for t in scored], task_ids=scored,
        scoring_identity=getattr(args, "scoring_identity", None),
        measurement_components=getattr(args, "measurement_components", None),
        dataset_runtime_identity=current_runtime_identity,
        harness_runtime_identity=actor_binding,
        verification_context=current_verification_context,
        train_scores=None, train_ids=None, split=split,
        env_record=_env_record(envs, scored),
        invalid=res.get("invalid"),
        harness_failed=res.get("harness_failed"),
        model_gateway=res.get("model_gateway"),
        harness_runtime=res.get("harness_runtime"),
        evaluation_protocols=res.get("evaluation_protocols"),
        cost=_cost_of(res, len(tasks), cumulative["wall_clock_s"]),
        cumulative=cumulative, label="exam", side="eval",
        evaluated_from=eval_from, n_trials=res.get("trials"),
        score_std=res.get("score_std"), per_task_std=res.get("per_task_std"),
        per_task_trials=res.get("per_task_trials"),
        **_test_rate_fields(res),
        **_level_fields(res, scored))
    if preparation is not None:
        point["harness_preparation"] = preparation
        point["cost"]["harness_preparation_wall_clock_s"] = preparation_seconds
    point["measured_by_platform"] = True
    point["verifier_kinds"] = sorted({(verifiers.get(t) or {}).get("kind", "answer")
                                      for t in scored})
    # **The frozen reference's comparability belongs on the exam point too.** `mode_a` has
    # written `baseline.problems` since the frozen-reference protocol existed; the eval side
    # -- whose whole purpose is to be compared against that reference -- wrote nothing.
    # Measured 2026-10-18: all eleven published exam points carry no `baseline` block, so the
    # one fact a reader could not see is that every frozen reference was measured at
    # `jobs=13` while these exams ran at `jobs=12`-`40`, and `jobs` is precisely the axis
    # `policies.REFERENCE_MEASUREMENT` exists to keep visible: contention does not show up in
    # a score.
    if getattr(args, "baseline", None):
        point["baseline"] = _baseline_block(args.baseline, point)
    _save_verdicts(run_dir, 0, res, [t["task_id"] for t in tasks])
    _save_traces(run_dir, 0, res.get("traces") or {}, None, split,
                 trial_traces=res.get("trial_traces"))
    _write_curve(run_dir / "curve.jsonl", [point])
    console.results([point], split=split)
    return 0
