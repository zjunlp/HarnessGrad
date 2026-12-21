"""Mode A: the platform owns the round loop and calls the method once per round.

One round is one exchange -- hand the method the current harness, take back the one
candidate it names, measure it with the platform's own scorer, and continue from what was
measured. The method is external so that the same method can be applied to any base harness,
and so two methods can be compared from one starting point.

The loop is where "a round that did not complete is not a point" is enforced: the edit and
its measurement both have to happen, or the step is retried and eventually recorded as a
failed step rather than drawn on the curve.
"""

from __future__ import annotations

from eval.ckpt.source_tree import copy_harness, copy_rejected_harness, runtime_spec

from contextlib import ExitStack
from pathlib import Path
import json
import math
import os
import shlex
import shutil
import sys
import tempfile
import time

from eval.ckpt.git_state import commit_state
from eval.ckpt.git_state import reset_hard
from eval.observe.console import CONSOLE as console
from eval.run.runner import evaluate, run_one
from harnessgrad.execution import parent_editor
from harnessgrad import PLATFORM_API_VERSION
from harnessgrad.experiment.method_attempts import MethodAttempts
from methods.stop_status import TerminalStop, terminal_stop
from harnessgrad.core import code_metrics
from harnessgrad.core import components
from harnessgrad.orchestration import submission_journal
from harnessgrad import config as platform_config
from harnessgrad.experiment import policies
from harnessgrad.provenance import measurement_components, scoring_identity
from harnessgrad.datasets import runtime_identity as dataset_runtime_identity_mod
from harnessgrad.provenance import verification_context as verification_context_mod
from eval.containers import external_runtime
from harnessgrad.execution import candidate_runtime
from harnessgrad.core import snapshot
from harnessgrad.experiment.channel import _stage_for_method
from harnessgrad.orchestration.environments import _env_record
from harnessgrad.orchestration.environments import _report_harness_failed
from harnessgrad.orchestration.environments import _report_invalid
from harnessgrad.provenance.identity import _identity, _improver_identity, _improver_runtime
from harnessgrad.execution.method_runner import _call_method
from harnessgrad.execution.method_runner import _touched_paths
from harnessgrad.orchestration import round_tasks
from harnessgrad.orchestration.historical_evidence import reused_measurement
from harnessgrad.experiment.records import _cost_of
from harnessgrad.experiment.records import _curve_point
from harnessgrad.experiment.records import _keep_method_logs
from harnessgrad.experiment.records import _require_untampered
from harnessgrad.experiment.records import _save_round_diff
from harnessgrad.experiment.records import _save_round_state
from harnessgrad.experiment.records import _save_traces
from harnessgrad.experiment.records import _save_verdicts
from harnessgrad.experiment.records import _scored
from harnessgrad.experiment.records import level_fields as _level_fields
from harnessgrad.experiment.records import test_rate_fields as _test_rate_fields
from harnessgrad.experiment.records import _write_curve
from harnessgrad.experiment.records import _write_run_meta
import eval.run.candidate as candidate


def _no_loadable_change(changed: list[str], unreachable: list[str]) -> dict | None:
    """Flag changes not found in the entrypoint's static Python import closure.

    `unreachable` is `code_metrics.measure()`'s `unreachable_modules`: the `.py` files that
    are not in the entrypoint's transitive import closure. The entrypoint itself is never in
    that list (it is the root of the closure), so a candidate that edited the entrypoint --
    or any module it imports -- comes back clean without needing to be named here, and a
    non-Python change (a dependency, a config file) is not in the list either and therefore
    also comes back clean. The historical field name is retained for compatibility;
    its presence is not proof that the changed files cannot execute.

    Measured (`v9-dgm`, 2026-10-05): round 1 scored **0.200 against H0's 0.100** and the
    candidate was `agent.py` byte-identical to H0 plus `agent_backup.py` (a 635-line copy of
    the original) and `agent_new.py` (an 88-line fragment nothing imports). The score could
    not have moved because of the edit. A curve point that does not say so reads as a real
    gain, and this platform has already published one false `+0.200` from an unedited tree
    (`docs/experiment_noise.md`).

    Recorded rather than enforced: native hooks, tools, runpy and plugin loaders may
    execute these files without static imports. Runtime loading is therefore unknown
    from this analysis alone; task traces or native loading receipts supply that evidence.
    """
    if not changed or not unreachable:
        return None
    dead = set(unreachable)
    if not all(path in dead for path in changed):
        return None
    return {
        "changed": sorted(changed),
        "basis": "static_python_import_graph",
        "runtime_loading": "unknown",
        "why": ("every changed file is outside the entrypoint's static Python import "
                "closure; dynamic hooks, tools or plugins may still load these files. "
                "Runtime loading and the effect of this edit require execution evidence"),
    }


def _has_measurable_submission(steps: list[dict]) -> bool:
    """An error-only trajectory has no candidate to reserve as pending work."""
    return any(not ((step.get('method_reported') or {}).get('error') or step.get('error'))
               for step in steps)


def _matching_verification_context(point, current):
    """Compare only the current task set; absent or malformed evidence is not reusable."""
    # A rejected attempt may retain its planned input identity, but has no
    # measurement to reuse even if a record also claims a score.
    if (point.get("shared_from") or {}).get("comparability") == "published":
        # Subsequent candidates use the current model and scoring deployment.
        return False
    if point.get("unmeasured") or point.get("measured_by_platform") is False:
        return False
    if current is None or point.get("verification_context") is None:
        return False
    try:
        ids = list(current["tasks"])
        return not verification_context_mod.problems(
            verification_context_mod.project(point["verification_context"], ids), current)
    except (KeyError, TypeError, ValueError):
        return False


def _identical_prior(curve: list[dict], sha: str, trials: int, *, repo: Path | None = None,
                     dataset_runtime_identity: dict | None = None,
                     harness_runtime_identity: dict | None = None,
                     verification_context: dict | None = None,
                     components: dict | None = None) -> dict | None:
    """The earlier point that already measured **this exact harness**, or None.

    `identity.harness_sha` is a *content address* -- `ckpt.git_state.commit_state`
    returns the tree hash, not the commit sha, precisely so that "the same harness" has
    one name. So equality here means the candidate carries byte-identical content to a
    state this run already measured, and measuring it again would buy a replicate of a
    number the record already holds.

    The trials count is part of the question: a single measurement is not the mean of
    three, and reusing one for the other would answer something the run did not ask.
    """
    try:
        dataset_runtime_identity_mod.admit(dataset_runtime_identity)
        actor_identity = candidate_runtime.admit(repo, harness_runtime_identity) if repo is not None else harness_runtime_identity
        current = external_runtime.identities(repo)
    except (OSError, TypeError, ValueError):
        # Let normal evaluation report the unavailable runtime; never reuse scores
        # to bypass preparation or a changed compatibility transport.
        return None
    for point in reversed(curve):
        if (point.get("identity") or {}).get("harness_sha") != sha:
            continue
        if (point.get("sampling") or {}).get("trials", trials) != trials:
            continue
        if dataset_runtime_identity_mod.problems(
                point.get('dataset_runtime_identity'), dataset_runtime_identity):
            continue
        if measurement_components.bundle_problems(point.get('measurement_components'), components):
            continue
        if candidate_runtime.problems(point.get("harness_runtime_identity"), actor_identity):
            continue
        if not _matching_verification_context(point, verification_context):
            continue
        try:
            external_runtime.require_records(current, point)
        except external_runtime.RuntimeUnavailable:
            continue
        return point
    return None


def _runtime_declaration_problems(source: Path) -> list[str]:
    """What stops this candidate's runtime declaration from being admitted, if anything.

    Read before the candidate is copied into the workspace, because the strict copier parses
    the same declaration and would raise instead of leaving a refusal on the record -- the
    difference between "this candidate was rejected" and "the round died".

    `OSError` is caught beside `ValueError` on purpose: `source` is a path the *method* named,
    so it can be a symlink to something unreadable, or a file that was deleted between the
    manifest check and the read. A path the method controls must not be able to end a run
    with an exception, and there is nothing to learn from the difference: both mean the
    declaration was not admitted.
    """
    try:
        runtime_spec(source)
    except ValueError as exc:
        return [str(exc)]
    except OSError as exc:
        return [f"the candidate's harness.json could not be read: {exc}"]
    return []


def _declared_no_change(step: dict, curve: list[dict], sha: str, trials: int, *,
                        has_manifest: bool) -> tuple[dict | None, dict | None]:
    """The point a step's `decision: "no_change"` claim is allowed to reuse, and the note.

    A method may end a round by saying the candidate *is* the incumbent. The platform does
    not take that on faith -- a wrong claim would put a number on the curve for a tree
    nobody measured -- so three things are checked before any reuse:

    * the round it names exists in this curve;
    * that round's tree is byte-identical to the one just committed (`harness_sha` is a
      content address, so equality means the same files, not the same commit message);
    * the measurement it would reuse used the same `trials`, because one sample is not the
      mean of three.

    Returns `(point, None)` when the claim holds and `(None, note)` when it does not. The
    note is recorded on the round's point: a method that claims *no change* while handing
    over a changed tree is a fact about that method, and silencing it would leave a curve
    that looks like the method stopped when it did not.
    """
    declared = step.get("decision")
    if declared != "no_change":
        return None, None
    if not has_manifest:
        return None, {"decision": declared,
                      "ignored": "the candidate is not a harness the platform can measure"}
    claimed = step.get("incumbent_round")
    try:
        claimed_round = int(claimed)
    except (TypeError, ValueError):
        return None, {"decision": declared,
                      "ignored": f"incumbent_round {claimed!r} is not a round number"}
    prior = next((q for q in curve if q.get("round") == claimed_round), None)
    if prior is None:
        return None, {"decision": declared,
                      "ignored": f"round {claimed_round} is not in this curve"}
    prior_sha = (prior.get("identity") or {}).get("harness_sha")
    if prior_sha != sha:
        return None, {"decision": declared, "kept_round": claimed_round,
                      "ignored": (f"the candidate is not byte-identical to round "
                                  f"{claimed_round} ({sha[:12]} against "
                                  f"{str(prior_sha)[:12]})")}
    if (prior.get("sampling") or {}).get("trials", trials) != trials:
        return None, {"decision": declared, "kept_round": claimed_round,
                      "ignored": (f"round {claimed_round} was measured with a different "
                                  f"trials count")}
    return prior, None


def _trials_of(res: dict | None, planned: int) -> int:
    """How many task trials this round actually spent.

    Zero when the round reused an earlier measurement: those trials belong to the round the
    number came from, and `reused_from` already names it. Everything else spends the whole
    planned set, because a round that ran tasks runs all of them.
    """
    if res is None:
        return 0
    if res.get("reused_from") is not None:
        return 0
    return planned


def _copy_round_traces(run_dir: Path, source_round: int, target_round: int) -> None:
    """Give the reused round its predecessor's traces, so the record stays complete.

    The method's own channel is staged from the base traces (`_stage_for_method`), so this
    is about the run directory a reader inspects -- a round that says "reused" and has no
    traces at all would look like a round that failed to produce any.
    """
    src = run_dir / f"round{source_round}_traces"
    dst = run_dir / f"round{target_round}_traces"
    if src.is_dir() and not dst.exists():
        shutil.copytree(src, dst)


def _keep_endpoint_records(source: Path, run_dir: Path, round_no: int) -> None:
    """Move the endpoint conversations into the run's record, beside the CLI transcripts.

    The method wrote them under `method_root` (its sandbox does not mount the run
    directory); this is the same trip the trajectory takes. Best-effort: a run whose
    records cannot be kept is still a run that ran, so a failure here is logged, never
    raised.
    """
    if not source.is_dir():
        return
    dest = run_dir / "method_logs" / f"round-{round_no}" / "endpoint"
    try:
        dest.mkdir(parents=True, exist_ok=True)
        # Recursive: `editor.ask` writes under `<dir>/endpoint/`, so a flat glob here
        # copied nothing -- the same silent-empty record the move exists to prevent.
        for path in sorted(source.rglob("*.json")):
            shutil.copy2(path, dest / path.name)
    except OSError as exc:
        console.note(f"could not keep the endpoint records of round {round_no}: {exc}",
                     level="warn")
        return
    shutil.rmtree(source, ignore_errors=True)


def _copy_method_round_input(work: Path, base_dir: Path, *,
                             rejected_candidate: bool = False) -> None:
    """Copy source plus the freshly staged public channel for this method call.

    Candidate snapshots deliberately exclude the channel for Bun. A round input has
    a different purpose: the method needs its skill, improver identity and training
    evidence as well as source. Copy that channel separately, preserving the source
    snapshot rules and keeping archive paths inside the method's readable input.
    """
    copier = copy_rejected_harness if rejected_candidate else copy_harness
    copier(work, base_dir, ignore=shutil.ignore_patterns(".git", "_harnessgrad"))
    channel = base_dir / "_harnessgrad"
    shutil.copytree(work / "_harnessgrad", channel, symlinks=True)
    index_path = channel / "states" / "index.json"
    index = json.loads(index_path.read_text())
    for name in index["kept"]:
        index[name]["harness_dir"] = str(channel / "states" / name)
    index_path.write_text(json.dumps(index, indent=1))


def _snapshot_round(run_dir: Path, round_no: int, work: Path, *, run_id: str,
                    harness_sha: str, parent_id: str | None = None) -> str | None:
    """Write the round's portable snapshot; a failure must never abort the run.

    A run always keeps a round's diff and only sometimes its full tree, so "open round
    N" could fail with `round-not-stored` for a round the run had measured. The
    snapshot closes that hole as one self-verifying JSON file beside the round's diff.
    It is added to the record, never in place of it: the round is already committed and
    measured by the time this runs, and losing that over a missing artifact would be
    the worse failure. So the error is printed once and the run continues.
    """
    try:
        stored = snapshot.write(run_dir, round_no, work, run_id=run_id,
                                harness_sha=harness_sha, parent_id=parent_id)
        return snapshot.load(stored)["id"]
    except Exception as exc:  # noqa: BLE001 -- see the docstring: never fatal
        print(f"harnessgrad: run {run_id} round {round_no}: snapshot not written: {exc}",
              file=sys.stderr)
        return None


def _run_mode_a(args, work, man, run_id, mode, curve, h0_sha, base, tasks,
                task_ids, scorable, sampling, cache, cumulative,
                train_ids=None, split=None, setups=None,
                verifiers=None, verifier_kinds=None, envs=None,
                improver=None, start_steps: int = 0,
                resumed_from: int | None = None, *, measurement=None) -> list[dict]:
    """Mode A: the platform owns the loop and calls an EXTERNAL method each round.

    One round = hand the method the current harness, take back the one candidate
    it produced, measure it, and continue from there. The method is external for
    the same reason it is in mode B: so the same method can be applied to any base
    harness, and so two methods can be compared from one starting point.

    Mode A and mode B differ only in who owns the schedule. Here the platform
    decides how many rounds to run and what each starts from; the method decides
    what one step is. A method that owns its own search -- RRSI with its annealed
    budget, DGM with its archive -- runs in mode B, because re-wiring its
    schedule would change the thing being measured.
    """
    measure = measurement or evaluate
    if args.rounds <= start_steps:
        return curve  # An H0-only harness smoke needs no optimizer process.
    argv = args.method_entrypoint
    if not argv:
        print("mode A needs --method-entrypoint pointing at an external method",
              file=sys.stderr)
        return curve
    if isinstance(argv, str):
        argv = shlex.split(argv)

    # The method contract's version is the platform's to declare. A harness has
    # nothing to do with methods any more, so asking a harness for it would be
    # asking the wrong artifact -- and after round 1 the workspace holds a
    # candidate anyway.
    api_version = PLATFORM_API_VERSION
    run_dir = Path(args.runs_root) / run_id
    selector = getattr(args, "round_selector", None)
    plan_tasks, plan_ids, plan_scorable = tasks, task_ids, scorable
    plan_train, plan_sampling = train_ids, sampling
    journal_enabled = selector is not None or os.environ.get("HG_EXPERIMENTAL_ROUND_JOURNAL") == "1"
    if selector is not None:
        # Most native runs retain the H0 state directory without a portable snapshot.
        h0_snapshot = snapshot.path_for(run_dir, 0)
        if not h0_snapshot.exists():
            snapshot.write(run_dir, 0, run_dir / "state_after_round0", run_id=run_id, harness_sha=h0_sha)
    if start_steps:
        # Resume's initial base describes H0; the next method invocation needs the
        # latest recorded source's evidence, not H0 traces under a later label.
        base = reused_measurement(run_dir, curve[-1], curve)
    # Where the method's inputs go: outside the platform **and outside the work root**.
    #
    # Two moves, for two different reasons, and both were forced by trying to sandbox
    # a method:
    #
    #   * out of the run directory, because that is inside the platform and hiding the
    #     platform would have hidden the method's own inputs;
    #   * out of the work root, because the sandbox re-binds the work root read-only
    #     *after* opening the writable hole -- and a read-only bind of a parent wins
    #     over a writable bind of its child. Measured: a method got `Read-only file
    #     system` writing its own trajectory.
    #
    # A temporary directory has neither property, and `task_dir` re-binds it after the
    # hides, which is the same mechanism the harness's own working directory uses.
    method_root = Path(tempfile.mkdtemp(prefix=f"hg-method-{run_id}-")).resolve()
    # **The pristine tree, for the whole run.** Mode B handed the method H0 and nothing else;
    # mode A hands the current incumbent. Those are two different search strategies and both
    # are legitimate -- DGM samples parents from an archive, RRSI builds on the state it
    # decided to keep -- so the request now carries *both* and the method chooses. One copy
    # per run, made before any step, because it must not move as the run goes on.
    pristine = method_root / "base_harness"
    original = run_dir / "state_after_round0"
    pristine_source = original if start_steps and original.is_dir() else work
    (copy_rejected_harness if pristine_source == work and curve and curve[-1].get("unmeasured")
     else copy_harness)(pristine_source, pristine, ignore=shutil.ignore_patterns(".git"))

    #: Rounds whose step did not finish -- the edit sequence never applied. Recorded
    #: rather than only printed: "3 rounds but 2 steps" is a fact a reader comparing two
    #: curves needs, and the console's scrollback is not a record.
    failed_steps: list[dict] = []
    terminal_state: dict = {}
    task_budget_state: dict = {}
    latest_invocation: dict = {}
    unpublished_attempts = {'generation_tokens_lower_bound': 0, 'complete': True,
                            'generation_s': 0.0, 'generation_s_complete': True}
    attempt_ledger = MethodAttempts(run_dir, run_id,
        round_limit=os.environ.get('HG_META_ROUND_TOKEN_LIMIT'),
        run_limit=os.environ.get('HG_META_RUN_TOKEN_LIMIT'))
    inherited_usage_unknown = bool(getattr(args, 'resume', False)
        and any(v is not None for v in attempt_ledger.limits.values())
        and not attempt_ledger.path.exists())
    if getattr(args, 'resume', False):
        if attempt_ledger.path.exists():
            prior_attempts = attempt_ledger.round_usage(start_steps + 1)
            unpublished_attempts.update(generation_tokens_lower_bound=prior_attempts['generation_tokens_lower_bound'],
                                        complete=prior_attempts['complete'],
                                        generation_s_complete=prior_attempts['attempt_count'] == 0)
        else:
            # A legacy run has no ledger establishing whether earlier attempts occurred.
            unpublished_attempts.update(complete=False, generation_s_complete=False)

    #: How many times **one step** may be attempted before the run gives up on it.
    #:
    #: A step is two phases (propose, then apply) and **only a step that finished both
    #: advances the counter** -- `r` is always `steps_done + 1`, so the curve's rounds
    #: stay contiguous and the method's own round index keeps matching the record.
    #:
    #: Measured, and the reason this is a retry rather than a `break`: a 5-round run
    #: ended after one round because a single reply came back as prose instead of JSON.
    #: `editor.fail` deliberately passes `stop=False` for exactly this reason -- "ending
    #: a run on one transient blip would cost a method the rest of its budget" -- and a
    #: driver that broke out of the loop contradicted the method's own intent.
    #:
    #: **Per step, not per run.** The first version of this bound the *total* attempts at
    #: `rounds * STEP_ATTEMPTS` while the comment claimed it was per step. Measured: a run
    #: whose step 4 kept hitting `APITimeoutError` had spent 1h31m and was still going,
    #: because steps 1-3 needed one attempt each and left the whole remaining quota to one
    #: stuck step. A budget that one step can consume is not a budget for the step.
    STEP_ATTEMPTS = 3
    #: **The budget counts *measured states*, not method calls.**
    #:
    #: `--rounds N` used to mean "call the method N times, one candidate each". That is the
    #: one shape an RSI rule cannot use: its content is *how to spend a budget under noise*
    #: (RRSI's annealed `b_t`, DGM's child counts, SICA's confidence bound). Mode B went the
    #: other way -- the method owned the schedule, handed over a whole sequence, and got no
    #: scores to spend the budget on. Two halves of one loop, and neither could express a
    #: selection rule.
    #:
    #: Now one engine: a submission carries one or more steps, every step is measured in
    #: order, and the method is called again **iff** the budget has room and it did not
    #: stop. One step per call is the old mode A (feedback between candidates); ten steps in
    #: one call is the old mode B (a batch, no feedback inside it); three and then three
    #: more is what neither mode could say.
    def _invoke_method(r: int):
        """One method call: stage the evidence, hand over a pristine base, parse the reply.

        Returns `(reply, trajectory)`, or `(None, None)` when the call itself failed -- the
        caller reads that as "no submission this attempt" and retries, bounded by
        `STEP_ATTEMPTS`. Kept out of the loop body so the loop can be about the *budget*.
        """
        task_context = getattr(args, 'task_budget_context', None)
        if task_context is not None:
            try:
                refused = task_context.admission_stop()
            except (OSError, ValueError, RuntimeError):
                refused = {'reason': 'budget_state_unavailable'}
            if refused:
                task_budget_state.update(scope='task', split=task_context.split,
                    stage='before_method_dispatch', **refused)
                failed_steps.append({'round': r, 'why': 'task budget stopped before method dispatch',
                                     'task_budget_stop': dict(task_budget_state)})
                return None, None, 0.0
        if inherited_usage_unknown:
            terminal_state.update(schema='harnessgrad.terminal-stop.v1',
                code='budget_usage_unknown', retryable=False, scope='meta_run')
            failed_steps.append({'round': r, 'why': 'budget_usage_unknown',
                                 'terminal_stop': dict(terminal_state)})
            return None, None, 0.0
        try:
            invocation_id = attempt_ledger.begin(r)
        except TerminalStop as exc:
            terminal_state.update(exc.terminal_stop)
            failed_steps.append({'round': r, 'why': terminal_state['code'],
                                 'terminal_stop': dict(terminal_state)})
            return None, None, 0.0
        latest_invocation['id'] = invocation_id
        invocation_allowance = attempt_ledger.allowance(invocation_id)
        prior = curve[-1]
        # The whole curve so far, not just the incumbent: a method whose contribution
        # is its selection rule needs the series, and the cheap way to give it is the
        # points already recorded rather than a new mechanism.
        #
        # Traces, but only the train half. Everything about the split is
        # bookkeeping except this line: a method that can read an eval trace can
        # edit the harness against the tasks it is about to be scored on, and the
        # curve that results is indistinguishable from improvement.
        visual_root = (run_dir / 'visual-evidence' / 'train'
                       if getattr(args, 'visual_evidence', False) else None)
        _stage_for_method(work, prior, base["traces"], history=curve,
                          task_ids=plan_train, run_dir=run_dir,
                          tasks=plan_tasks, setups=setups, verifiers=verifiers,
                          result=base, **({'visual_root': visual_root} if visual_root is not None else {}))

        base_dir = (method_root / f"round{r}_base").resolve()
        if base_dir.exists():
            shutil.rmtree(base_dir)
        _copy_method_round_input(work, base_dir,
                                 rejected_candidate=bool(prior.get("unmeasured")))

        method_ws = (method_root / f"round{r}_ws").resolve()
        method_ws.mkdir(parents=True, exist_ok=True)
        traj_path = (method_root / f"round{r}_trajectory.json").resolve()

        t_gen = time.time()
        # The method call is the other long silence in a round, and it is the one where
        # "is it thinking or is it dead?" is hardest to answer from outside: the method
        # is an external process the platform does not log. A phase record here is the
        # difference between a 20-minute blank and "RRSI is still generating".
        visual_images = visual_root / 'images' if visual_root is not None else None
        evidence_roots = ((visual_images.resolve(),)
                          if visual_images is not None and visual_images.is_dir() else ())
        with ExitStack() as session, console.reporter.phase(
                "agent", round_no=r, task_id="method", budget_s=args.method_timeout):
            light = round_tasks.light_settings(args)
            attempts = light["attempts"] if light else 1
            editor_request = {}
            if (improver or {}).get("kind") == "self":
                if not args.sandbox:
                    raise ValueError("parent editing requires a sandbox")
                executor = parent_editor.ParentEditor(
                    base_dir, run_one=run_one, timeout=args.method_timeout,
                    limit=args.rounds - steps_done, model=improver["model"], attempts=attempts,
                    selection_method=improver["selection_method"],
                    seed=os.environ.get("HARNESSGRAD_SEED", args.seed),
                    receipts=run_dir / "editor_calls" / invocation_id)
                socket = session.enter_context(parent_editor.serve(executor))
                evidence_roots = (*evidence_roots, socket.parent)
                editor_request["parent_editor_socket"] = str(socket)
            reply = _call_method(work, argv, {
                "platform_api_version": api_version,
                "mode": "A",
                "base_harness": str(base_dir),
                **({"lightrsi": light} if light else {}),
                # H0, unchanged since the run started. A method whose rule picks its own
                # parent (DGM's archive, HyperAgents' population, Meta-Harness's frontier)
                # needs this; one that always refines the incumbent ignores it.
                "pristine_harness": str(pristine),
                "workspace": str(method_ws),
                "round_index": r,
                **({'method_invocation_id': invocation_id,
                    'meta_invocation_token_limit': invocation_allowance}
                   if invocation_allowance is not None else {}),
                "incumbent_score": prior["score"],
                # How many states this run will still measure. A method that plans its own
                # budget -- RRSI's `b_t`, DGM's child counts -- needs the size of the pot,
                # and until now the only number it got was "which round this is".
                "epochs_total": args.rounds,
                "epochs_measured": steps_done,
                "task_ids": plan_ids,
                "train_task_ids": list(plan_train or []),
                "trajectory_out": str(traj_path),
                # **The improver the platform resolved, by path as well as by name.**
                # A method cannot look it up for itself: its sandbox hides the platform,
                # so `tools/improver.py` is not on its disk and neither is
                # `improvers/skill.md` (which travels in the channel). Handing it over
                # is also what keeps the record honest -- this is the same resolution the
                # curve point names, so the method cannot run a different one.
                "improver": _improver_identity(improver),
                **editor_request,
            }, args.method_timeout, sandboxed=args.sandbox,
                scratch=method_root, cwd=method_ws, readonly=(base_dir, *evidence_roots),
                runtime=_improver_runtime(improver), improver=improver,
                rejected_candidate=bool(prior.get("unmeasured")),
                admission_receipt=run_dir / 'training-window-status.json')
        # Reconcile before copying artifacts: a copy-out failure must not erase
        # a completed (possibly paid) invocation or make its cost look like zero.
        attempt_ledger.finish(invocation_id, reply)
        declared_terminal = terminal_stop(reply)
        if declared_terminal:
            terminal_state.update(declared_terminal)
        gen_s = time.time() - t_gen
        reported_tokens = reply.get('generation_tokens')
        usage = reply.get('method_usage') or {}
        usage = usage if isinstance(usage, dict) else {}
        reported = reply.get('method_reported') or {}
        reported = reported if isinstance(reported, dict) else {}
        reported_total = usage.get('total_tokens')
        unknown_transport = reported.get('method_unknown_transport_attempts')
        lower_bound = 0
        if type(reported_tokens) is int and reported_tokens >= 0:
            lower_bound = reported_tokens
        else:
            if type(reported_total) is int and reported_total >= 0:
                lower_bound = reported_total
            unpublished_attempts['complete'] = False
        unpublished_attempts['generation_tokens_lower_bound'] += lower_bound
        if (type(reported_total) is not int or reported_total != reported_tokens or
                usage.get('complete') is False or
                (type(unknown_transport) is int and unknown_transport > 0)):
            unpublished_attempts['complete'] = False
        unpublished_attempts['generation_s'] += gen_s
        cumulative["wall_clock_s"] += gen_s
        cumulative["generation_tokens"] += lower_bound
        if not unpublished_attempts['complete']:
            cumulative['generation_tokens_status'] = 'reported_lower_bound'
        # Before anything is decided about this round: the method's own log is evidence
        # either way, and the directory holding it is deleted when the round ends.
        try:
            _keep_method_logs(method_ws, run_dir, r)
        except OSError:
            terminal_state.update(schema='harnessgrad.terminal-stop.v1',
                code='artifact_persistence_failed', retryable=False, scope='meta_session')
            attempt_ledger.stop(invocation_id, dict(terminal_state))
        if terminal_state:
            failed_steps.append({'round': r, 'why': terminal_state['code'],
                                 'terminal_stop': dict(terminal_state),
                                 'method_invocation_id': invocation_id})
            console.note(f"round {r}: terminal method stop: {terminal_state['code']}", level='error')
            return None, None, gen_s

        if "_error" in reply:
            # The stderr tail goes in the *note*, not only in the `detail` event beside
            # it. Both are recorded, but a reader of `console.log` sees the notes and not
            # the details -- measured on the first `--improver codex` run, whose three
            # failures read as a bare `exit 1` in the log while the reason
            # ("no usable improver") sat one event away.
            stderr = " ".join((reply.get("_stderr") or "").split())
            why = reply["_error"] + (f" -- {stderr[-400:]}" if stderr else "")
            console.note(f"round {r}: method entrypoint failed: {why}", level="error")
            console.detail(**{k: reply.get(k) for k in ("_stderr", "_stdout")})
            console.round_line(r, "entrypoint failed", level="error",
                               note=stderr[-120:])
            failed_steps.append({"round": r, "why": f"entrypoint failed: {why}"[:400]})
            return None, None, 0.0
        if not traj_path.exists():
            console.note(f"round {r}: method wrote no trajectory", level="error")
            console.round_line(r, "no trajectory", level="error")
            failed_steps.append({"round": r, "why": "the method wrote no trajectory"})
            return None, None, 0.0

        try:
            traj = json.loads(traj_path.read_text())
        except (OSError, ValueError) as exc:
            console.note(f"round {r}: the trajectory is unreadable: {exc}", level="error")
            failed_steps.append({"round": r,
                                 "why": f"unreadable trajectory: {exc}"[:400]})
            return None, None, 0.0
        # A terminal control on any batch member stops the submission before
        # scheduling, even when it carries no ordinary error or no-change prose.
        statuses = [terminal_stop(traj)]
        if isinstance(traj, dict) and isinstance(traj.get('steps'), list):
            statuses.extend(terminal_stop(step) for step in traj['steps'])
        declared_terminal = next((status for status in statuses if status), None)
        if declared_terminal:
            terminal_state.update(declared_terminal)
            attempt_ledger.stop(invocation_id, declared_terminal)
            failed_steps.append({'round': r, 'why': declared_terminal['code'],
                                 'terminal_stop': dict(declared_terminal),
                                 'method_invocation_id': invocation_id})
            return None, None, gen_s
        if editor_request:
            try:
                parent_editor.verify_submission(
                    traj.get("steps") or [], changed=reply.get("changed", True),
                    records=executor.records, method=executor.selection_method)
            except (ValueError, TypeError, AttributeError) as exc:
                failed_steps.append({"round": r, "why": f"invalid editor evidence: {exc}"})
                console.note(f"round {r}: invalid editor evidence: {exc}", level="error")
                return None, None, gen_s
        return reply, traj, gen_s

    #: What the method said about its own search, recorded from the first trajectory that
    #: declares it. Mode B read these from the trajectory; with one engine there is no mode
    #: to imply them, so they come from the method -- which is where they were always true.
    declared_shape: dict = {}
    # **A resumed run continues the count, it does not restart it.** `--rounds` is the
    # total number of measured rounds, so re-running the same command after a crash picks
    # up at `last + 1` instead of appending a second set of rounds.
    steps_done, step_attempts = start_steps, 0
    #: Each round's snapshot chains to the one before it, so the artifact carries the same
    #: lineage the curve does. A fresh run starts the chain; a resumed one picks up the
    #: newest snapshot already on disk.
    snapshot_parent = (snapshot.load(snapshot.path_for(run_dir, start_steps))["id"]
                       if selector is not None else snapshot.last_id(run_dir))
    pending: list[dict] = []      # steps of the current submission, not yet measured
    submission_stop = False       # that submission asked to finish
    steps_in_submission = 0
    steps_truncated = 0
    submission_attempt_usage = None
    recovered_measurement = None
    recovered = None
    if (start_steps or getattr(args, 'resume', False) or
            callable(getattr(args, '_recovered_measurement_loader', None))) and \
            journal_enabled:
        recovered = submission_journal.pending(run_dir, curve, method_root / 'restored-submission')
        if recovered is None and callable(getattr(args, '_recovered_measurement_loader', None)):
            raise submission_journal.SubmissionJournalError('no pending submission for recovered measurement')
        if recovered is not None:
            submission_attempt_usage = recovered.get('attempt_usage')
            batch_loaders = getattr(args, '_batch_recovery_loaders', {})
            allowed_batch_rounds = set(range(steps_done + 2,
                recovered['start_round'] + recovered['accepted_step_count']))
            if not set(batch_loaders).issubset(allowed_batch_rounds):
                raise submission_journal.SubmissionJournalError('batch supplement is not in the saved submission')
            # A partial evaluation needs sample-level reconciliation before it
            # can be published. Never restart the method or silently rerun its
            # samples while that reconciliation is unavailable.
            next_round = steps_done + 1
            progress = run_dir / 'progress' / f'round-{next_round}'
            if progress.exists() and any(progress.iterdir()):
                for final_path in (run_dir / f'round{next_round}_traces',
                                   run_dir / 'verdicts' / f'round-{next_round}'):
                    if os.path.lexists(final_path):
                        raise submission_journal.SubmissionJournalError(
                            f'round {next_round} already has final evidence; reconcile it before resume')
                loader = getattr(args, '_recovered_measurement_loader', None)
                if not callable(loader):
                    raise submission_journal.SubmissionJournalError(
                        f'round {next_round} has partial evaluation evidence requiring reconciliation')
                recovered_measurement = loader(run_dir, next_round)
                if (not isinstance(recovered_measurement, dict) or
                        recovered_measurement.get('status') != 'recovered_evaluation_not_published'):
                    raise submission_journal.SubmissionJournalError('invalid recovered measurement')
            reply = recovered['reply']
            traj = recovered['trajectory']
            if recovered['consumed_steps'] == 0:
                saved_usage = recovered.get('attempt_usage')
                if saved_usage is not None and (
                        not isinstance(saved_usage, dict) or
                        type(saved_usage.get('generation_tokens_lower_bound')) is not int or
                        saved_usage['generation_tokens_lower_bound'] < 0 or
                        type(saved_usage.get('complete')) is not bool or
                        ('generation_s_complete' in saved_usage and type(saved_usage['generation_s_complete']) is not bool) or
                        isinstance(saved_usage.get('generation_s'), bool) or
                        not isinstance(saved_usage.get('generation_s'), (int, float)) or
                        not math.isfinite(saved_usage['generation_s']) or saved_usage['generation_s'] < 0):
                    raise submission_journal.SubmissionJournalError('pending attempt usage invalid')
                tokens = (saved_usage['generation_tokens_lower_bound'] if saved_usage is not None
                          else reply.get('generation_tokens'))
                if type(tokens) is not int or tokens < 0:
                    raise submission_journal.SubmissionJournalError(
                        'pending submission generation usage is unknown; reconcile before resume')
                if type(cumulative.get('generation_tokens')) is not int:
                    raise submission_journal.SubmissionJournalError('cumulative generation usage is unknown')
                cumulative['generation_tokens'] += tokens
                cumulative['wall_clock_s'] += (saved_usage['generation_s'] if saved_usage is not None
                                               else recovered['generation_s'])
                if saved_usage is None or not saved_usage.get('generation_s_complete', False):
                    cumulative['wall_clock_s_status'] = 'reported_lower_bound'
                provenance = reply.get('recovery_provenance') or {}
                # Legacy journals contain only the final reply, so earlier failed
                # attempts cannot be assumed absent from the interrupted round.
                if (saved_usage is None or not saved_usage['complete'] or
                        provenance.get('generation_tokens_status') == 'reported_lower_bound'):
                    cumulative['generation_tokens_status'] = 'reported_lower_bound'
            pending = recovered['remaining_steps']
            unpublished_attempts.update(generation_tokens_lower_bound=0, complete=True,
                                        generation_s=0.0, generation_s_complete=True)
            steps_in_submission = recovered['accepted_step_count']
            gen_share = recovered['generation_s'] / steps_in_submission
            changed = bool(reply.get('changed', True))
            submission_stop = bool(reply.get(
                'stop', True if len(traj['steps']) > 1 else not changed))
            console.note(f'round {next_round}: restored saved method submission', level='info')
    if selector is not None and getattr(args, "resume", False) and recovered is None:
        next_round = start_steps + 1
        if (snapshot.path_for(run_dir, next_round).exists()
                or (run_dir / "round_tasks" / f"round-{next_round}.json").exists()):
            raise submission_journal.SubmissionJournalError(
                "cannot regenerate a frozen candidate without its matching submission")
    if getattr(args, 'resume', False) and recovered is None:
        cumulative['generation_tokens'] += unpublished_attempts['generation_tokens_lower_bound']
        if not unpublished_attempts['complete']:
            cumulative['generation_tokens_status'] = 'reported_lower_bound'
        if not unpublished_attempts['generation_s_complete']:
            cumulative['wall_clock_s_status'] = 'reported_lower_bound'
    while steps_done < args.rounds:
        if pending:
            r = steps_done + 1
            step = pending.pop(0)
            step_index = steps_in_submission - len(pending)
        else:
            if submission_stop:
                break
            r = steps_done + 1
            step_attempts += 1
            if step_attempts > STEP_ATTEMPTS:
                console.note(
                    f"step {r}: gave up after {STEP_ATTEMPTS} attempts", level="error")
                console.round_line(r, "gave up", level="error")
                failed_steps.append({
                    "round": r,
                    "why": f"no completion in {STEP_ATTEMPTS} attempts; the run stops here "
                           f"because a step that cannot finish is not a step"})
                break
            # **Where an endpoint call keeps its conversation.** The CLI improver's
            # transcript already lands in this round's `method_logs`; a proposal that goes
            # through the chat endpoint has no such transcript, so the method is told where
            # to write one. Cleared afterwards so a later call cannot inherit a stale path.
            # **The record is written where the method can actually write.** Its sandbox
            # does not mount the run directory -- the trajectory travels the same way, into
            # `method_root` under /tmp -- so pointing this at `runs/...` made every write
            # fail silently (measured 2026-10-18: zero endpoint records for a run whose
            # design call is `endpoint_only=True`). It lands beside the trajectory and is
            # copied into the run's own `method_logs` right after the call.
            call_log_dir = method_root / f"round{r}_endpoint"
            os.environ["HG_CALL_LOG_DIR"] = str(call_log_dir)
            try:
                reply, traj, gen_s = _invoke_method(r)
            finally:
                os.environ.pop("HG_CALL_LOG_DIR", None)
                _keep_endpoint_records(call_log_dir, run_dir, r)
            if reply is None:
                if terminal_state or task_budget_state:
                    break
                continue
            # **The declared rule is nested, and this loop looked at the top level.** The
            # producer is `methods/editor.py:report`, which writes
            # `trajectory["provenance"]["acceptance_rule"] = {"text", "source",
            # "calibrated"}`; the consumer here read `trajectory["acceptance_rule"]`. So the
            # key was never found, `run_meta.acceptance_rule` was written by nothing, and
            # because the trajectory lives in a scratch directory the driver deletes at the
            # end of the round, **the rule a method declared reached no durable record at
            # all**. Measured 2026-10-06: `grep -l acceptance_rule runs/*/run_meta.json` is
            # empty across 84 runs, including the ones whose method declared one.
            #
            # Both spellings are accepted rather than moving the writer: a trajectory from a
            # method that put it at the top level is not wrong, and the record is more useful
            # than the convention.
            provenance = traj.get("provenance")
            provenance = provenance if isinstance(provenance, dict) else {}
            for key in ("trajectory_shape", "curve_drawn", "nominated",
                        "selection_pool_size"):
                if key in traj and key not in declared_shape:
                    declared_shape[key] = traj[key]
            rule = traj.get("acceptance_rule") or provenance.get("acceptance_rule")
            if rule and "acceptance_rule" not in declared_shape:
                declared_shape["acceptance_rule"] = rule
            submitted = list(traj.get("steps") or [])
            if not submitted:
                console.note(f"round {r}: the trajectory has no steps", level="error")
                console.round_line(r, "no steps", level="error")
                failed_steps.append({"round": r, "why": "the trajectory has no steps"})
                continue
            # A single-step submission keeps the old default (`stop` = "nothing changed");
            # a **batch** is a statement that the method had its say, so it stops unless it
            # says otherwise. Without that rule the ports that hand over one step per call
            # would be re-invoked for the rest of the budget.
            changed = bool(reply.get("changed", True))
            submission_stop = bool(reply.get(
                "stop", True if len(submitted) > 1 else not changed))
            room = args.rounds - steps_done
            if len(submitted) > room:
                steps_truncated += len(submitted) - room
                console.note(
                    f"round {r}: the submission carried {len(submitted)} steps and the "
                    f"budget has room for {room}; the rest were not measured (recorded as "
                    f"`steps_truncated`)", level="warn")
                submitted = submitted[:room]
            if (journal_enabled
                    and _has_measurable_submission(submitted)):
                previous_tree = ((curve[-1].get('identity') or {}).get('harness_sha'))
                # Fail before scoring if an opted-in submission cannot be saved.
                # The private journal contains the exact reply and every source
                # step; it must never be treated as a public export.
                submission_journal.capture(
                    run_dir, method_root, run_id=run_id, round_no=r,
                    previous_tree=previous_tree, reply=reply, trajectory=traj,
                    generation_s=gen_s, accepted_step_count=len(submitted),
                    attempt_usage=dict(unpublished_attempts))
            if _has_measurable_submission(submitted):
                submission_attempt_usage = dict(unpublished_attempts)
                unpublished_attempts.update(generation_tokens_lower_bound=0, complete=True,
                                            generation_s=0.0, generation_s_complete=True)
            pending = submitted
            steps_in_submission = len(submitted)
            # One method call can buy several measurements, so its generation time is
            # shared across them: charging it to each step would multiply the method's
            # cost by the batch size, and a cost-aware rule (RRSI's `Delta C`) reading a
            # number four times too large is worse than reading none.
            gen_share = gen_s / max(1, len(submitted))
            step_index = 0
            continue
        # **The method's own name, from where it actually is.** It travels in the
        # trajectory's `provenance`, beside `steps` -- not in a step, and not in the
        # method's stdout (`emit` carries only the platform's own fields). Measured the
        # hard way: the first version of this read `step["method"]` and every point came
        # back with no method at all, which is the gap this is meant to close.
        step_method = ((traj.get("provenance") or {}).get("method")
                       or (step.get("provenance") or {}).get("method")
                       or step.get("method") or reply.get("method"))
        src = step.get("harness_dir")
        if not src or not Path(src).is_dir():
            console.note(f"round {r}: method named no readable harness_dir "
                         f"({src!r})", level="error")
            console.round_line(r, "no readable harness_dir", level="error")
            failed_steps.append({"round": r,
                                 "why": f"no readable harness_dir ({src!r})"})
            continue

        # **A step is two phases, and a half-finished step is not a measurement.**
        #
        # `editor.fail` writes a trajectory whose one step points at the pristine base and
        # carries `method_reported.error`. Measuring that used to produce an ordinary
        # curve point whose label said "method error" and whose score was the base
        # harness's -- a number about a candidate the method never produced. Measured:
        # `UnparseableReply` (the model answered with prose instead of the JSON envelope)
        # was recorded as `round 1  method error  train 0.000`, which reads as a weak
        # harness rather than as a lost round.
        step_error = ((step.get("method_reported") or {}).get("error")
                      or step.get("error"))
        if step_error:
            console.note(f"round {r}: the step did not finish -- {step_error}",
                         level="error")
            console.round_line(r, "step failed", level="error", note=str(step_error)[:120])
            failed_steps.append({"round": r, "why": str(step_error)[:400]})
            reported = step.get("method_reported") or {}
            cli = reported.get("improver_run") or reported
            limit = cli.get("dsh_output_limit") if isinstance(cli, dict) else None
            if type(limit) is int and limit > 0:
                failed_steps[-1]["dsh_output_limit"] = limit
            declared_terminal = terminal_stop(step)
            if declared_terminal:
                terminal_state.update(declared_terminal)
                failed_steps[-1]['terminal_stop'] = dict(terminal_state)
                break
            continue

        # The channel belongs in the method's input tree and nowhere else. `base_dir` is
        # already a copy of it, so `work` -- the tree that gets committed and measured --
        # can be rid of it immediately rather than at the swap. Before this, a run whose
        # last attempt failed ended with the goal and the verifier's gold sitting in its
        # final workspace.
        shutil.rmtree(work / "_harnessgrad", ignore_errors=True)

        # Check before replacing the current tree: strict source copying parses
        # the runtime declaration and would raise before a malformed candidate
        # reached the platform's refusal record. Rejected trees are evidence only.
        candidate_problems = _runtime_declaration_problems(Path(src))
        copier = copy_rejected_harness if candidate_problems else copy_harness
        # Swap the candidate in so its actual source and diff can be recorded.
        reset_hard(work, h0_sha)
        for child in list(work.iterdir()):
            if child.name == ".git":
                continue
            shutil.rmtree(child) if child.is_dir() else child.unlink()
        copier(Path(src), work, dirs_exist_ok=True)
        # **The channel is never part of a measured tree.** `src` is method-supplied, so
        # it can name anything -- and on the error path `editor.fail` names the pristine
        # `base_dir`, which is a copy of `work` taken *after* staging and therefore
        # carries `_harnessgrad/`. Measured: a failed round put the channel back into
        # `work`, and from there into `state_after_round<N>` -- which is the tree an eval
        # run starts from. The harness runs inside `work`, so that put the instruction and
        # the verifier's gold inside the subject's own reach; §4.7's boundary is the
        # channel **to the method**, not a directory the artifact can read.
        shutil.rmtree(work / "_harnessgrad", ignore_errors=True)

        # **The platform re-checks the candidate, because the method is not trusted.**
        # The method validates its own output too (`methods/editor.py`), which is what
        # lets it re-propose before reporting -- but a check performed by the thing being
        # measured is a claim, and this is the platform's own. A candidate that is not a
        # harness is recorded as **unmeasured** rather than scored: there is no
        # measurement to report, and a `0.000` here would be indistinguishable from a
        # harness that ran and was weak (§2.5.7's distinction, one level up).
        # Validate the copied source, after runtime-generated state was filtered.
        # A runtime declaration rejected before copying remains a named refusal.
        for problem in candidate.validate(work, base_manifest=man):
            if problem not in candidate_problems:
                candidate_problems.append(problem)
        message = f"round {r}: {step.get('label', 'method step')}"
        if not candidate_problems:
            try:
                sha = commit_state(work, message, check_source=True)
            except ValueError as exc:
                candidate_problems.append(str(exc))
        checkpoint_rejected = bool(candidate_problems)
        if checkpoint_rejected:
            sha = commit_state(work, message, rejected_candidate=True)
        has_manifest = not checkpoint_rejected
        batch_loader = (getattr(args, '_batch_recovery_loaders', {}) or {}).get(r)
        if batch_loader is not None and recovered_measurement is None:
            existing = (run_dir / 'snapshots' / f'round-{r}.json',
                        run_dir / f'state_after_round{r}',
                        run_dir / 'diffs' / f'round-{r}.json',
                        run_dir / f'round{r}_traces', run_dir / 'verdicts' / f'round-{r}')
            if any(os.path.lexists(path) for path in existing):
                raise submission_journal.SubmissionJournalError('batch candidate already has evidence requiring review')
        if recovered_measurement is not None:
            if (recovered_measurement.get('candidate_tree_sha') != sha or
                    recovered_measurement.get('verification_context') != getattr(args, 'verification_context', None) or
                    set(recovered_measurement.get('per_task') or {}) != set(task_ids)):
                raise submission_journal.SubmissionJournalError('recovered measurement identity mismatch')
            try:
                old_snapshot = run_dir / 'snapshots' / f'round-{r}.json'
                snapshot.verify(old_snapshot, work)
                recovered_diff = _save_round_diff(run_dir, r, work, curve[-1]['identity']['harness_sha'],
                                                  sha, verify_existing=True)
                recovered_snapshot_id = snapshot.load(old_snapshot)['id']
            except (OSError, ValueError, KeyError, snapshot.SnapshotInvalid) as exc:
                raise submission_journal.SubmissionJournalError('saved candidate evidence mismatch') from exc
        preparation = None
        actor_binding = None
        preparation_started = time.monotonic()
        if has_manifest:
            try:
                prior_binding = next((point.get("harness_runtime_identity") for point in reversed(curve)
                                      if (point.get("identity") or {}).get("harness_sha") == sha
                                      and not point.get("unmeasured")), None)
                if prior_binding is not None and not candidate_runtime.matches_source(work, prior_binding):
                    prior_binding = None
                preparation = candidate_runtime.prepare(
                    work, binding=prior_binding, envs=envs, setups=setups, sandbox=args.sandbox)
                actor_binding = None if preparation is None else preparation["identity"]
                if getattr(args, "harness_runtime_identity", None) is not None and actor_binding is None:
                    raise ValueError("a managed Python run cannot drop or switch its runtime declaration")
                actor_binding = candidate_runtime.admit(
                    work, actor_binding, envs=envs, setups=setups, sandbox=args.sandbox)
            except (OSError, TypeError, ValueError) as exc:
                preparation = getattr(exc, "receipt", None) or {
                    "status": "failed", "error": str(exc),
                    "seconds": round(time.monotonic() - preparation_started, 6)}
                candidate_problems.append(f"harness runtime preparation: {exc}")
                has_manifest = False
                actor_binding = None
            if preparation is not None and recovered_measurement is None:
                candidate_runtime.record_preparation(run_dir, r, preparation)
        preparation_seconds = float((preparation or {}).get("seconds") or 0.0)
        if preparation is not None:
            cumulative["harness_preparation_wall_clock_s"] = (
                cumulative.get("harness_preparation_wall_clock_s", 0.0) + preparation_seconds)
            cumulative["wall_clock_s"] += preparation_seconds
        args.current_harness_runtime_identity = actor_binding
        diff = (recovered_diff if recovered_measurement is not None else
                _save_round_diff(run_dir, r, work, curve[-1]["identity"]["harness_sha"], sha))
        # **What changed, measured -- as opposed to what the method said it changed.**
        #
        # `edits_applied` used to be the method's own `files` list, and on `B2-llm`
        # (2026-10-04) that list said `["agent.py"]` for two rounds whose patch was
        # **0 bytes** and whose `harness_sha` never moved: the local model rewrote the
        # same broken file with the same broken content, and the record read as two new
        # candidates that were never new. The diff is the platform's own, it is already
        # computed for the panel, and it cannot be wrong about whether the tree moved.
        # The method's claim is kept beside it (`files_claimed`) rather than dropped: a
        # method that names a file it did not change is itself a finding.
        changed_files = [f["path"] for f in (diff.get("files") or [])]
        if recovered_measurement is None:
            _save_round_state(run_dir, r, work, rejected_candidate=not has_manifest)
        # The round's committed state as one portable, git-free JSON artifact, so the
        # round stays openable even when `state_after_roundN` was not kept. Its own
        # failure is reported and swallowed inside `_snapshot_round`.
        # Managed snapshots carry owned source only, including rejected candidates
        # of a managed run; method channels and generated environments are not source.
        managed_source = (actor_binding is not None
                          or getattr(args, "harness_runtime_identity", None) is not None)
        snapshot_source = run_dir / f"state_after_round{r}" if managed_source else work
        snapshot_parent = (recovered_snapshot_id if recovered_measurement is not None else
                           (_snapshot_round(run_dir, r, snapshot_source, run_id=run_id,
                                            harness_sha=sha, parent_id=snapshot_parent)
                            or snapshot_parent))
        decision = None
        if selector is not None:
            tasks, task_ids, train_ids = plan_tasks, plan_ids, plan_train
            scorable, sampling = plan_scorable, plan_sampling
            if has_manifest:
                decision = round_tasks.select_round(
                    run_dir, run_id=run_id, round_no=r, candidate_sha=sha, curve=curve,
                    method_base_round=r - step_index, treatment_sha256=args.round_selector_sha,
                    method_reported=step.get("method_reported"), select=selector,
                    missing_h0=getattr(args, "lightrsi_missing_h0", None))
                task_ids = decision["selected"]
                train_ids = task_ids
                by_id = {task["task_id"]: task for task in plan_tasks}
                tasks = [by_id[tid] for tid in task_ids]
                scorable = {tid: plan_scorable[tid] for tid in task_ids if tid in plan_scorable}
                sampling = {**plan_sampling, "policy": "round_task_selector",
                            "pool_policy": plan_sampling["policy"], "selection_basis_round": r,
                            "task_ids": list(task_ids),
                            "round_task_selection_sha256": decision["sha256"]}
        # **An identical candidate costs nothing to measure.** A method without an early
        # stop that has nothing left to change still has to spend its remaining rounds,
        # and re-running 100 task evaluations to learn a number the record already holds
        # is the most expensive way to say "no change". The point is still written -- the
        # round happened, the method's budget moves, and the curve keeps its shape -- but
        # it carries `reused_from` and the same per-task scores instead of a fresh sample.
        # **A round the method decided not to measure.** Its reply may declare
        # `decision: "no_change"` -- "this candidate is the incumbent". The claim is
        # checked rather than trusted (`_declared_no_change`), and when it holds the round
        # reuses that round's measurement instead of spending a task-set run. Same record
        # shape as `--reuse-identical`, but the trigger is the method's own declaration, so
        # two arms of one comparison do not differ by a command-line option.
        declared_point, declaration = _declared_no_change(
            step, curve, sha, args.trials, has_manifest=has_manifest)
        if declaration is not None:
            console.note(
                f"round {r}: the method declared no change, but {declaration['ignored']}; "
                f"measuring the candidate instead", level="warn")
        # **When the task set was actually run.** Both reuse paths below skip the `evaluate`
        # call, so `t0` used to be assigned only on the measured path and the `dt` below then
        # raised `UnboundLocalError` -- latent for as long as `--reuse-identical` was its only
        # trigger, because no run had ever passed the flag. Measured 2026-10-29: the first run
        # that reused a measurement (`s1-verify`, a method's declared no-change) crashed here
        # after committing the round, so the round had a state and a diff and no curve point.
        # A reused round spends no evaluation time, which is what `dt` should then say.
        t0 = time.time()
        reuse_identity, runtime_reuse_error = None, False
        reuse_context = None
        if has_manifest and (declared_point is not None or getattr(args, 'reuse_identical', False)):
            try:
                reuse_context = verification_context_mod.capture(tasks, scorable, setups, verifiers, envs, sandbox=args.sandbox)
            except (OSError, TypeError, ValueError):
                runtime_reuse_error = True
        if has_manifest and (declared_point is not None or getattr(args, 'reuse_identical', False)):
            try:
                reuse_identity = dataset_runtime_identity_mod.for_evaluation(
                    getattr(args, 'dataset_runtime_identity', None), tasks, setups, verifiers, envs)
                if getattr(args, 'dataset_runtime_identity', None) is not None:
                    # Curve points describe the fixed run plan, including H0's full pool.
                    reuse_identity = args.dataset_runtime_identity
                    dataset_runtime_identity_mod.admit(reuse_identity)
            except (OSError, TypeError, ValueError):
                runtime_reuse_error = True
        if declared_point is not None and (runtime_reuse_error or dataset_runtime_identity_mod.problems(
                declared_point.get('dataset_runtime_identity'), reuse_identity)):
            declared_point = None
        if declared_point is not None and not _matching_verification_context(declared_point, reuse_context):
            declared_point = None
        if declared_point is not None and measurement_components.bundle_problems(
                declared_point.get('measurement_components'), getattr(args, 'measurement_components', None)):
            declared_point = None
        if declared_point is not None and candidate_runtime.problems(
                declared_point.get("harness_runtime_identity"), actor_binding):
            declared_point = None
        if declared_point is not None:
            try:
                external_runtime.admit_reuse(work, declared_point)
            except external_runtime.RuntimeUnavailable:
                declared_point = None
        reusable_history = curve
        if decision is not None:
            reusable_history = [point for point in curve
                                if args.trials == 1 and point.get("reused_from") is None
                                and (point.get("round_task_selection") or {}).get("evidence_sha256")
                                and (point.get("sampling") or {}).get("task_ids") == task_ids
                                and set(point.get("per_task") or {}) == set(task_ids)]
            if declared_point is not None and declared_point not in reusable_history:
                declaration = {"decision": "no_change", "ignored": "different measured task set"}
                declared_point = None
        prior_point = declared_point
        if prior_point is None:
            prior_point = (_identical_prior(reusable_history, sha, args.trials, repo=work,
                                           dataset_runtime_identity=reuse_identity,
                                           harness_runtime_identity=actor_binding,
                                           components=getattr(args, 'measurement_components', None),
                                           verification_context=reuse_context)
                           if (has_manifest and not runtime_reuse_error
                               and getattr(args, "reuse_identical", False))
                           else None)
        admitted_evidence = None
        if decision is not None and prior_point is not None:
            # Upstream verification projects a larger cohort onto this one. Whole-point
            # reuse also carries aggregate statistics, so require exact coverage here.
            committed = prior_point["round_task_selection"]["evidence_sha256"]
            if round_tasks.evidence_digest(run_dir, prior_point) == committed:
                admitted_evidence = reused_measurement(run_dir, prior_point, curve)
            complete = (admitted_evidence is not None
                        and set(admitted_evidence["traces"]) == set(task_ids)
                        and set(admitted_evidence["verdicts"]) == set(task_ids)
                        and round_tasks.evidence_digest(run_dir, prior_point) == committed)
            if not complete:
                if declared_point is not None:
                    declaration = {"decision": "no_change", "ignored": "incomplete source evidence"}
                declared_point = prior_point = None
                admitted_evidence = None
        if batch_loader is not None and recovered_measurement is None:
            recovered_measurement = batch_loader(run_dir, r)
        if recovered_measurement is not None:
            if (recovered_measurement.get('candidate_tree_sha') != sha or
                    recovered_measurement.get('verification_context') != getattr(args, 'verification_context', None) or
                    set(recovered_measurement.get('per_task') or {}) != set(task_ids)):
                raise submission_journal.SubmissionJournalError('recovered measurement identity mismatch')
            if prior_point is not None or not has_manifest:
                raise submission_journal.SubmissionJournalError('recovered measurement conflicts with candidate state')
            res = recovered_measurement
            recovered_measurement = None
        elif prior_point is not None:
            reused_from = prior_point.get("round")
            if decision is None:
                _copy_round_traces(run_dir, reused_from, r)
            console.note(
                f"round {r}: the candidate is byte-identical to round {reused_from} "
                f"({sha[:12]}); reusing that measurement instead of spending "
                f"{len(tasks)} task runs", level="info")
            res = {**(admitted_evidence or reused_measurement(run_dir, prior_point, curve)),
                   "per_task": dict(prior_point.get("per_task") or {}),
                   **dataset_runtime_identity_mod.fields(reuse_identity),
                   **candidate_runtime.fields(actor_binding),
                   **verification_context_mod.fields(reuse_context),
                   "trials": (prior_point.get("sampling") or {}).get("trials", args.trials),
                   "reused_from": reused_from,
                   "harness_runtime": (prior_point.get("env") or {}).get("harness_runtime", []),
                   "cached_tasks": sorted(prior_point.get("per_task") or {})}
        else:
            t0 = time.time()
            # An overlapping cohort has no whole-point provenance. Re-execute this
            # selection rather than charging a partial cache replay as fresh trials.
            measurement_cache = cache if decision is None else None
            res = (measure(work, tasks, scorable, measurement_cache, harness_sha=sha, jobs=args.jobs,
                            trials=args.trials, progress_dir=run_dir,
                            sandbox=args.sandbox, setups=setups, verifiers=verifiers,
                            **dataset_runtime_identity_mod.fields(getattr(args, 'dataset_runtime_identity', None)),
                            **measurement_components.fields(getattr(args, 'measurement_components', None)),
                            verification_context=getattr(args, 'verification_context', None),
                            **candidate_runtime.fields(actor_binding),
                            envs=envs, run_id=run_id, run_seed=os.environ["HARNESSGRAD_SEED"],
                            recordings_root=run_dir / "recordings",
                            round_no=r,
                            **({'visual_evidence': True} if getattr(args, 'visual_evidence', False) else {}),
                            **({'task_budget_context': args.task_budget_context}
                               if getattr(args, 'task_budget_context', None) is not None else {}))
                   if has_manifest else None)
        _require_untampered(res)
        if res is not None and res.get("reused_from") is not None:
            from eval.observe.trial_dispatch import whole_reuse
            res["actor_execution"] = whole_reuse(len(tasks), args.trials)
        _report_invalid(res, args.dataset)
        _report_harness_failed(res, args.dataset)
        # **Say it about the round, not only about each task.** `_report_harness_failed`
        # prints one line per task, and the curve then still carried an ordinary `0.000`.
        # Measured (`codex-dgm`, 2026-10-05): two rounds whose candidate could not be
        # invoked at all were indistinguishable, on the curve, from two rounds that ran
        # and lost. The distinction decides what a reader does next -- a weak harness is a
        # result, a harness that cannot start is a candidate to reject.
        startup_failure = (res or {}).get("startup_failure")
        if startup_failure:
            skipped = startup_failure.get("not_run") or []
            console.note(
                f"round {r}: the harness never started on any task "
                f"({startup_failure['tasks']} measured, first "
                f"{startup_failure['first_task']}, exit {startup_failure['exit_code']}) -- "
                f"the score stands but it is not evidence about the harness: "
                f"{startup_failure.get('reason')}"
                + (f"; {len(skipped)} task(s) left unrun" if skipped else ""),
                level="error")
        dt = time.time() - t0
        # **A reused measurement is not a trial of this round.** The tasks ran at the round
        # named by `reused_from`; charging them here as well would make a free round look
        # paid for, and a cost table that cannot tell the two apart is the first thing a
        # reader of "we saved 29%" would have to distrust. Same reason the point's own
        # `evaluation_trials` is 0 below.
        measured_trials = _trials_of(res, len(tasks))
        if res is not None:
            cumulative["evaluation_trials"] += measured_trials
            environment_tokens = (0 if decision is not None and res.get("reused_from") is not None
                                  else _cost_of(res, len(tasks), dt)["env_generation_tokens"])
            previous_environment_tokens = cumulative.get("env_generation_tokens")
            cumulative["env_generation_tokens"] = (
                previous_environment_tokens + environment_tokens
                if previous_environment_tokens is not None and environment_tokens is not None else None)
        cumulative["wall_clock_s"] += dt

        point = _curve_point(
            run_id=run_id, round_index=r,
            identity=_identity(man, sha, mode,
                               method_model=reply.get("method_model") or "n/a",
                               declared=(res or {}).get("identity_declared"),
                               improver=improver,
                               method=step_method,
                               jobs=args.jobs, trials=args.trials,
                               gpu_budget=getattr(args, "gpu_budget", None)),
            sampling=sampling,
            scoring_identity=getattr(args, "scoring_identity", None),
            measurement_components=getattr(args, "measurement_components", None),
            dataset_runtime_identity=(getattr(args, 'dataset_runtime_identity', None)
                if getattr(args, 'dataset_runtime_identity', None) is not None
                else (res or {}).get('dataset_runtime_identity')),
            harness_runtime_identity=actor_binding,
            # Pre-execution refusals still belong to this run's planned input
            # identity. This does not supply evidence for a missing measurement:
            # any actual result must provide its own verified context.
            verification_context=verification_context_mod.project(
                res.get("verification_context") if res is not None
                else getattr(args, "verification_context", None), task_ids),
            scores=[res["per_task"][t] for t in _scored(res, task_ids)],
            task_ids=_scored(res, task_ids),
            train_scores=[res["per_task"][t] for t in _scored(res, train_ids)],
            train_ids=_scored(res, train_ids),
            invalid=(res or {}).get("invalid"),
            timeouts=(res or {}).get("timeouts"),
            harness_failed=(res or {}).get("harness_failed"),
            model_gateway=(res or {}).get("model_gateway"),
            harness_runtime=(res or {}).get("harness_runtime"),
            evaluation_protocols=(res or {}).get("evaluation_protocols"),
            split=split,
            env_record=_env_record(envs, task_ids if res else []),
            cost=_cost_of(res, measured_trials, dt + gen_share + preparation_seconds,
                          step.get("claimed_cost")),
            cumulative=cumulative,
            n_trials=(res or {}).get("trials"), score_std=(res or {}).get("score_std"),
            per_task_std=(res or {}).get("per_task_std"),
            per_task_trials=(res or {}).get("per_task_trials"),
            cached_tasks=(res or {}).get("cached_tasks"),
            **_test_rate_fields(res),
            **_level_fields(res, _scored(res, task_ids)),
            label=step.get("label", ""),
            hypothesis=reply.get("hypothesis"),
            edits_applied=changed_files,
            files_claimed=reply.get("files"),
            candidate_problems=candidate_problems,
            method_reported=step.get("method_reported") or {})
        if preparation is not None:
            point["harness_preparation"] = preparation
            point["cost"]["harness_preparation_wall_clock_s"] = preparation_seconds
        recovery_provenance = reply.get('recovery_provenance') or {}
        if submission_attempt_usage is not None:
            total = submission_attempt_usage['generation_tokens_lower_bound']
            complete = (submission_attempt_usage['complete'] and
                        recovery_provenance.get('generation_tokens_status') != 'reported_lower_bound')
            point['cost']['generation_tokens'] = total
            point['cost']['generation_tokens_status'] = 'observed' if complete else 'reported_lower_bound'
            point['cost']['method_generation_tokens'] = total if complete else None
            point['cost']['method_generation_tokens_lower_bound'] = total
            point['cost']['method_spend_source'] = 'method_attempts_ledger'
            point['cost']['method_usage_detail_scope'] = 'last_attempt_only'
            point['cost']['method_usage_submission_steps'] = steps_in_submission
        elif recovery_provenance.get('generation_tokens_status') == 'reported_lower_bound':
            point['cost']['generation_tokens'] = reply.get('generation_tokens')
            point['cost']['generation_tokens_status'] = 'reported_lower_bound'
            point['cost']['method_generation_tokens'] = None
            point['cost']['method_generation_tokens_lower_bound'] = reply.get('generation_tokens')
            point['cost']['method_spend_source'] = 'recovered_reported_lower_bound'
            point['cost']['method_usage_detail_scope'] = 'last_attempt_only'
        if decision is not None:
            point["round_task_selection"] = round_tasks.measurement_summary(decision, res, curve[0])
            if (res or {}).get("reused_from") is not None:
                # A complete whole-point replay dispatched no task or environment service.
                for key in ("harness_tokens", "harness_model_calls", "env_generation_tokens",
                            "env_model_calls", "env_model_attempts", "harness_tokens_lower_bound",
                            "harness_model_calls_lower_bound", "env_generation_tokens_lower_bound"):
                    point["cost"][key] = 0
                point["cost"]["harness_usage_scope"] = point["cost"]["env_usage_scope"] = "no_execution"
                donor_cost = prior_point.get("cost") or {}
                point["round_task_selection"]["measurement_cost_source"] = {
                    "kind": "whole_point_reuse", "run_id": prior_point["run_id"],
                    "round": prior_point["round"],
                    "donor_task_cost": {key: donor_cost.get(key) for key in (
                        "harness_tokens", "harness_model_calls", "env_generation_tokens", "env_model_calls")},
                    "current_round_task_execution": "none",
                }
        point["edit_kind"] = step.get("edit_kind")
        # **A reused measurement says so.** The score is the earlier state's score, so a
        # reader -- or a statistic like "best of N rounds" -- must be able to tell a
        # replicate from an independent observation. `measured_by_platform` stays true:
        # the platform did measure this harness, just at an earlier round.
        if resumed_from is not None:
            # Every point this invocation writes came after a resume; the marker keeps a
            # stitched curve readable as stitched.
            point["resumed_from"] = resumed_from
        if (res or {}).get("reused_from") is not None:
            point["reused_from"] = res["reused_from"]
            point["reused_reason"] = "candidate content identical to an already-measured state"
            point["reused_evidence"] = res["reused_evidence"]
        if (res or {}).get("reused_from") is not None:
            # **A reused point inherits how the measurement was taken.** The round did not
            # run, so the facts that say *how* it was measured cannot be re-derived: the
            # scorer's isolation class, the check's own tally, the verifier kinds. Left
            # empty they say "unknown", and `eval/verification/isolation.py` then refuses the
            # whole curve for mixing `actor-workdir` with `unknown` -- measured 2026-10-29 on
            # the first run that reused a measurement, after the round had been committed.
            for key in ("scorer_isolation_class", "scorer_isolation_comparable",
                        "per_task_scorer_isolation", "per_task_test_rate", "test_rate",
                        "test_rate_n_tasks", "per_task_test_rate_trials", "tests_passed",
                        "tests_total", "per_level", "verifier_kinds", "per_task_std",
                        "per_task_trials", "score_std"):
                if key in prior_point:
                    point[key] = prior_point[key]
        if declared_point is not None:
            # Who ended this round, and why. `reused_from` alone says the number came from
            # an earlier measurement; it does not say the *method* asked for that, which is
            # the difference between a cache hit and a stop rule.
            point["decision"] = "no_change"
            point["reused_reason"] = (
                f"the method declared no change; the candidate is byte-identical to round "
                f"{declared_point.get('round')}")
        if declaration is not None:
            point["declaration_ignored"] = declaration
        # **The shape of the submission this step came from.** `steps_in_submission > 1`
        # means the method handed over a batch and therefore saw no score between these
        # states -- the one thing that separates "used the feedback" from "guessed a
        # path", and neither mode A nor mode B could record it before.
        point["step_index"] = step_index
        point["steps_in_submission"] = steps_in_submission
        # **Which state the method decided to keep.** A selection rule's whole content is
        # accept-or-keep, and the platform already let a method act on it (hand back an
        # earlier tree from `states/`, which is what `harnessx`'s port does). What was
        # missing is the record: `score` is the *candidate's* measurement, so a curve of
        # candidate scores cannot show what the rule kept. A step may name
        # `incumbent_round`; the point then carries that round and its score, and the
        # "kept" series can be read beside the measured one.
        kept = step.get("incumbent_round")
        if kept is None:
            point["kept_round"] = r
            point["kept_score"] = point.get("score")
        else:
            try:
                kept_round = int(kept)
            except (TypeError, ValueError):
                kept_round = r
            kept_point = next((q for q in curve if q.get("round") == kept_round), None)
            point["kept_round"] = kept_round
            point["kept_score"] = (kept_point or {}).get("score")
        # **What the round says about the *harness*, not about the tasks.** `None` unless
        # no task in the round got the harness started at all (`eval/run/runner.py` decides).
        # On the point because "the candidate never ran" and "the candidate ran and lost"
        # are both `score 0.000` and only one of them is a measurement of quality.
        point["startup_failure"] = startup_failure
        if (res or {}).get('integrity_status') == 'unknown_interrupted_process':
            point['integrity_status'] = 'unknown_interrupted_process'
            point['measurement_provenance'] = res['measurement_provenance']
            # The legacy curve builder defaults missing test tallies to zero.
            # Recovery cannot turn unavailable evidence into an observed zero.
            for field in ('tests_passed', 'tests_total'):
                if res.get(field) is None:
                    point[field] = None
        point["measured_by_platform"] = res is not None
        point["checkpoint_rejected"] = checkpoint_rejected
        if res is None:
            # Named problems, not "no harness.json": a candidate can be rejected for a
            # manifest that no longer parses, an entrypoint that is gone, Python that does
            # not compile, or a widened `env_kinds`. The old single sentence covered one
            # of those four, so the other three reached a reader as `score 0.000`.
            point["unmeasured"] = {
                "reason": "the candidate harness is not one the platform can measure, so "
                          "there is no measurement to report",
                "problems": candidate_problems,
                "harness_dir": src,
            }
        point["verifier_kinds"] = verifier_kinds
        # Against the **previous round**, not against H0. Measured: with H0 as the
        # baseline, rounds 4 and 5 reported `touched: ["agent.py"]` while their tree was
        # byte-identical to round 3's -- a reader concludes "the method edited something"
        # from a round where nothing moved. `_save_round_diff` already got this right
        # (`from:` is the previous point's tree); this field did not, and it is the one
        # the method-facing page quotes as "what moved this round".
        point["editable_surface_touched"] = _touched_paths(
            work, curve[-1]["identity"]["harness_sha"], sha)
        # **Which component moved, when the harness says which is which.** `components` in
        # `harness.json` is a map for reading, never a fence: the platform's design is that a
        # harness is *entirely* editable -- `INTERFACE.md` §4.1-4.3 draws the boundary around
        # a harness's `method/` directory and its `accept` rule and nowhere else -- so a path
        # the map does not name is recorded as `unattributed` rather than refused. Without
        # this, "the harness evolved" has no referent: `editable_surface_touched: ["agent.py"]`
        # says a file moved but not which of the ten components improved.
        #
        # Read from `work`. `harness.json` is a protected file (`cli_improver.propose` reports
        # it, and every method prompt forbids editing it), so the map cannot legitimately
        # change under a round's feet; if a method changes it anyway, the path appears in
        # `editable_surface_touched` and in `unattributed` where a reader can see it.
        try:
            point["editable_surface_components"] = components.attribute(
                point["editable_surface_touched"], components.declared_components(work))
        except components.ComponentDeclarationError as exc:
            # A malformed declaration is a fact about the harness, not a reason to lose the
            # round's measurement. The raw paths are already on the point above.
            point["editable_surface_components"] = {
                "components": [], "unattributed": point["editable_surface_touched"],
                "declaration_error": str(exc)}
        # ------------------------------------------------------------------
        # Anthropic's two evaluator-side policies, **recorded rather than enforced**
        # (`harnessgrad/experiment/policies.py` states why): a geometric mean whose lowest term binds,
        # and the capability-floor check that disqualifies a candidate "whatever its score"
        # when its interval on any task lies entirely below the baseline's. This platform has
        # no acceptance rule -- the method owns that -- so the numbers go on the point and a
        # method that wants the gate reads them from there.
        #
        # The baseline is the run's own H0 point by default: it is measured on the same task
        # set, by the same platform, and it is the thing "did this edit help" is already
        # about. `--baseline` replaces it with a **frozen reference** -- one point, measured
        # once and reused by every method that follows. That is what cross-method comparison
        # needs: a per-run H0 puts every method on its own axis, which is the confounding this
        # platform exists to remove. The price is that nothing re-measures the frozen
        # reference, so this run checks and records whether it still describes the run in
        # front of it (`reference_problems`) rather than assuming it does.
        #
        # Recorded only where a baseline exists and both sides have the studied breakdown, so
        # H0 itself and an eval-side point carry neither field rather than a null.
        studied = policies.studied_per_task(point)
        if args.baseline:
            try:
                baseline_point = json.loads(Path(args.baseline).read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                console.note(f"--baseline {args.baseline!r} is not a readable curve point: "
                             f"{exc}", level="error")
                return 2
            if not isinstance(baseline_point, dict):
                console.note(f"--baseline {args.baseline!r} must hold one curve-point object",
                             level="error")
                return 2
            baseline_kind = "frozen"
        else:
            baseline_point = curve[0] if curve else None
            baseline_kind = "same-run"
        baseline_studied = (policies.studied_per_task(baseline_point)
                            if baseline_point else {})
        if decision is not None:
            usable = round_tasks.usable_scores(point)
            studied = {tid: score for tid, score in studied.items() if tid in usable}
            if baseline_point:
                usable_baseline = round_tasks.usable_scores(baseline_point)
                baseline_studied = {tid: score for tid, score in baseline_studied.items() if tid in usable_baseline}
        if res is not None and studied and baseline_studied:
            # One description of the reference, so the two statistics below name the same
            # thing and a reader does not have to reconcile them.
            point["baseline"] = {
                "kind": baseline_kind,
                "run_id": baseline_point.get("run_id"),
                "round": baseline_point.get("round"),
                "path": args.baseline or None,
                "problems": policies.reference_problems(
                    baseline_point, point,
                    reference_tasks=baseline_studied, current_tasks=studied),
            }
            point["score_geomean"] = round(policies.geomean(list(studied.values())), 6)
            scoring_problems = scoring_identity.problems(
                baseline_point.get("scoring_identity"), point.get("scoring_identity"))
            scoring_problems += measurement_components.bundle_problems(
                baseline_point.get("measurement_components"), point.get("measurement_components"))
            runtime_problems = dataset_runtime_identity_mod.problems(
                baseline_point.get('dataset_runtime_identity'), point.get('dataset_runtime_identity'))
            context_problems = []
            try:
                left, right = baseline_point.get("verification_context"), point.get("verification_context")
                if left is None or right is None:
                    context_problems = ["verification context missing"]
                else:
                    ids = list(studied)
                    context_problems = verification_context_mod.problems(
                        verification_context_mod.project(left, ids), verification_context_mod.project(right, ids))
            except (KeyError, TypeError, ValueError):
                context_problems = ["verification context unavailable"]
            if (decision is not None and baseline_kind == "same-run"
                    and not decision["h0_source"]["comparable"]):
                runtime_problems.append("historical H0 is a selection reference under another protocol")
            runtime_problems.extend(context_problems)
            for problem in runtime_problems:
                if problem not in point['baseline']['problems']:
                    point['baseline']['problems'].append(problem)
            if (baseline_point.get("scoring_identity") is not None or point.get("scoring_identity") is not None
                    or baseline_point.get("measurement_components") is not None or point.get("measurement_components") is not None
                    or baseline_point.get('dataset_runtime_identity') is not None
                    or point.get('dataset_runtime_identity') is not None or context_problems):
                point["baseline"]["comparable"] = not bool(point["baseline"]["problems"])
            # **The other direction.** `capability_floor` records only where a candidate is
            # *below* the baseline, because Anthropic's criterion is a disqualification.
            # Nothing asked where it is above, and `score_ci95` cannot answer it: that interval
            # is computed over *tasks*, so it does not shrink when a run repeats them -- on
            # alfworld's 134 tasks at a mean of 0.47 it is roughly +/-0.09 wide, which is
            # wider than the effect a harness edit produces. The same tasks appear on both
            # points, so the comparison is paired and the discordant pairs are the signal.
            # Recorded beside the floor, not instead of it: one says "this candidate is
            # safely no worse", the other says "this candidate is better than chance allows".
            if not scoring_problems and not runtime_problems:
                point["capability_floor"] = {
                    "baseline": f"round-{baseline_point.get('round', 0)}",
                    **policies.floor_violations(
                        studied, baseline_studied,
                        candidate_std=(res.get("per_task_std") or {}),
                        baseline_std=(baseline_point.get("per_task_std") or {})),
                }
                point["improvement"] = {
                    "baseline": f"round-{baseline_point.get('round', 0)}",
                    **policies.improvement(studied, baseline_studied),
                }
        # **What the candidate is, as code.** HarnessDev measured this on the harnesses
        # their creators wrote: "of 169 new functions or classes, 113 are reachable from
        # the entry point, 31 are reachable only through dead code, and 25 have no caller"
        # (§4.3). Without it, a candidate that appended 25 uncalled functions scores
        # exactly like one that changed nothing -- and dead code that never runs looks
        # like work in a diff, in a token count, and in "14 edits this round". Recorded
        # from the tree the platform is about to measure, including when the candidate was
        # rejected (`src` is set before validation), because "what did the method actually
        # do" is the question a rejected candidate raises. A diagnostic, never a score:
        # `harnessgrad/core/code_metrics.py` states the three ways static analysis is wrong.
        if src:
            point["candidate_code"] = code_metrics.measure(Path(src))
            # **Changes outside static Python imports.** Measured (`v9-dgm`, 2026-10-05):
            # round 1 scored 0.200 against H0's 0.100 -- a `+0.100` improvement -- and the
            # candidate was `agent.py` **byte-identical to H0** plus two new files nothing
            # imports (`agent_backup.py`, a 635-line copy of the original, and
            # `agent_new.py`, an 88-line fragment). This warrants checking whether the
            # edit executes before attributing the score movement. HarnessDev counted
            # this class of potentially dead work at file
            # granularity, from an analysis the platform already runs.
            #
            # Recorded, not enforced: a harness may load a module by scanning a directory,
            # which no static import graph sees. The legacy field name is retained,
            # but this diagnostic makes no claim about actual runtime loading.
            unloadable = _no_loadable_change(
                changed_files, (point["candidate_code"] or {}).get("unreachable_modules") or [])
            if unloadable:
                point["no_loadable_change"] = unloadable
        if (res or {}).get('task_budget_stop'):
            task_budget_state.update(res['task_budget_stop'])
            # The method session may already have incurred cost. Make this stop
            # durable before writing further evidence, so a failed copy-out and
            # later resume cannot buy the same session again.
            attempt_ledger.stop(latest_invocation['id'], {
                'schema': 'harnessgrad.terminal-stop.v1',
                'code': 'task_budget_stopped', 'scope': 'task_run', 'retryable': False})
            # Preserve the attempted candidate and its real partial evidence, but
            # do not publish a partial cohort mean as a completed round.
            partial = dict(point)
            partial['observed_partial_score'] = partial.get('score')
            partial['score'] = None
            partial['measured_by_platform'] = False
            partial['task_budget_stop'] = dict(task_budget_state)
            partial['task_budget_usage'] = res.get('task_budget_usage')
            (run_dir / f'round{r}-task-budget-stop.json').write_text(
                json.dumps(partial, indent=2) + '\n')
            _save_verdicts(run_dir, r, res, task_ids)
            _save_traces(run_dir, r, res.get('traces') or {}, train_ids, split,
                         trial_traces=res.get('trial_traces'))
            failed_steps.append({'round': r, 'why': 'task budget stopped evaluation',
                                 'task_budget_stop': dict(task_budget_state)})
            break
        if decision is not None and res is not None:
            _save_verdicts(run_dir, r, res, task_ids)
            _save_traces(run_dir, r, res.get("traces") or {}, train_ids, split,
                         trial_traces=res.get("trial_traces"))
            if args.trials == 1 and res.get("reused_from") is None:
                digest = round_tasks.evidence_digest(run_dir, point)
                if digest:
                    point["round_task_selection"]["evidence_sha256"] = digest
        curve.append(point)
        _write_curve(run_dir / "curve.jsonl", curve)
        # The step finished both phases, so it counts -- and the next step starts with a
        # fresh attempt budget rather than inheriting this step's leftovers.
        steps_done += 1
        step_attempts = 0

        if res is not None:
            base = res
            if decision is None:
                _save_verdicts(run_dir, r, res, task_ids)
                _save_traces(run_dir, r, res.get("traces") or {}, train_ids, split,
                             trial_traces=res.get("trial_traces"))
        # `changed: false` was doing two jobs, and mode A conflated them:
        #
        #   "I have nothing more to say"   a method that is finished
        #   "I reject this candidate"      a method whose contribution IS a filter
        #
        # The second must not end the run. RRSI screen-rejects a candidate and then
        # retries after bounded repair; TTHE's rollback gate keeps the incumbent and
        # waits for the next batch. Under the old rule both lost the rest of their
        # budget to a single rejection -- measured: `methods/rrsi` and
        # `methods/tthe` stopped after one method round on a base harness scoring
        # 0.0, while every eager method got three. A platform whose promise is a
        # fair comparison cannot score cautious methods on fewer rounds than eager
        # ones.
        #
        # `stop` was decided when the submission was read, because it is a statement about
        # the *submission*, not about this step: a batch of three is finished when all
        # three are measured, and each of them is still a step. The note is per step.
        note = reply.get("note")
        if note is not None:
            note = str(note)[:160]
        elif submission_stop and not pending:
            note = "no change reported" if not changed else "method asked to stop"
        elif not changed:
            note = "no change this round; continuing"
        console.round_line(r, step.get("label") or "method step", point, note=note)
        if submission_stop and not pending:
            break

    reset_hard(work, h0_sha)
    shutil.rmtree(method_root, ignore_errors=True)
    _write_run_meta(
        Path(args.runs_root) / run_id,
        # The run's final write carries the same effective configuration as the
        # driver's first write. Written here too because this is the write that
        # completes the record; a reader of the finished file must not have to know
        # which call site happened to include it. Credentials are present/absent only.
        config=platform_config.dump(
            run=platform_config.run_config(
                args, run_id, seed=os.environ.get("HARNESSGRAD_SEED"), mode=mode)),
        trajectory_shape=declared_shape.get("trajectory_shape", "sequence"),
        curve_drawn=declared_shape.get("curve_drawn", "per_round"),
        # Who nominated which state, when the method says. `None` means it did not say --
        # which is a fact, and now the *method's* answer rather than the mode's default.
        nominated=declared_shape.get("nominated"),
        **({"acceptance_rule": declared_shape["acceptance_rule"]}
           if declared_shape.get("acceptance_rule") else {}),
        **({"selection_pool_size": declared_shape["selection_pool_size"]}
           if "selection_pool_size" in declared_shape else {}),
        improver=improver or None,
        failed_steps=failed_steps,
        method_terminal_stop=dict(terminal_state) or None,
        **({'method_attempt_ledger': 'method_attempts.json'} if attempt_ledger.path.exists() else {}),
        task_budget_stop=dict(task_budget_state) or None,
        method_stopped=bool(submission_stop and not pending),
        rounds_measured=len([p for p in curve if p.get("measured_by_platform")]),
        # A submission larger than the remaining budget is truncated, and that is a fact a
        # reader needs: the method asked for more states than the run paid for.
        steps_truncated=steps_truncated,
        steps_measured=steps_done,
        final_score=curve[-1].get("score") if curve else None,
        # Both sides of the last measured point. `final_score` alone is the exam
        # only, and a run whose train side moved while this did not is the finding
        # most worth being able to see from the run directory.
        final_train_score=curve[-1].get("train_score") if curve else None,
        split=split,
        wall_clock_s=round(cumulative["wall_clock_s"], 1))
    return curve
