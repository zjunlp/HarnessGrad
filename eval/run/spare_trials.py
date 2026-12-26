"""Optional extra trial workers, bounded by unused task capacity."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from contextvars import copy_context
from threading import Event, Lock

from harnessgrad import config
from harnessgrad.execution import slots


def independent(setup, env, verifier):
    """Only sandboxed file tasks and local command scorers with no shared service."""
    return (not (set(setup) - {'files'})
            and env.get('kind') == 'files' and env.get('network') == 'none'
            and not (set(env) - {'kind', 'network', 'timeout_s', 'verify_timeout_s', 'limits'})
            and verifier.get('kind') == 'command'
            and not (set(verifier) - {'kind', 'argv', 'inputs', 'timeout_s', 'reward_file',
                                      'evidence_file', 'runtime_paths', 'result_contract'}))


def configure(options, jobs, *, task_budget, executor, repeated):
    width = min(config.current().runtime.trial_parallelism, jobs, options.trials)
    if (width == 1 or task_budget is not None or slots.current() is not None
            or executor is not None or repeated or not options.sandbox
            or options.authorization is not None or options.private_paths or options.visual_evidence):
        return None
    return Capacity(jobs, options.task_count, width)


class Capacity:
    """Reserve one slot for EVERY unfinished task, including pending tasks.

    A negative balance is a queue. Once the queue drains, any still-running
    task can borrow spare slots without blocking its own progress.
    """
    def __init__(self, jobs, tasks, width):
        self._free = jobs - tasks
        self._lock = Lock()
        self._stopped = Event()
        self.width = width
        self.peak = 1
        self.after_stop = 0

    def stop(self):
        self._stopped.set()

    def track(self, measure):
        def wrapped(index, task):
            result = measure(index, task)
            with self._lock:
                self._free += 1
            return result
        return wrapped

    @contextmanager
    def borrow(self, remaining):
        with self._lock:
            extra = min(max(0, self._free), remaining - 1, self.width - 1)
            self._free -= extra
            self.peak = max(self.peak, extra + 1)
        try:
            yield extra + 1
        finally:
            with self._lock:
                self._free += extra

    def discarded(self):
        with self._lock:
            self.after_stop += 1

    def receipt(self):
        return {'limit': self.width, 'max_wave': self.peak, 'after_stop': self.after_stop}

    @staticmethod
    def accepts(plan, inputs, journal):
        return (not journal.archive and not journal.protocol and not plan.protocol
                and plan.observation is None and plan.native is None
                and independent(inputs.read('setup') or {}, inputs.read('environment') or {},
                                inputs.read('verifier') or {}))

    def run(self, worker, plan, inputs, journal, state):
        trial = 0
        while trial < worker.options.trials:
            if self._stopped.is_set():
                # A global startup failure cancelled the remaining trials. Never
                # publish an aggregate for a task with an interrupted trial set.
                state.unmeasured = {'stage': 'trial scheduling', 'detail': 'evaluation stopped'}
                return
            with self.borrow(worker.options.trials - trial) as width:
                if width == 1:
                    if worker.run_one_trial(plan, inputs, journal, state, trial) == 'break':
                        return
                elif self.run_wave(worker, plan, inputs, journal, state, trial, width):
                    return
                trial += width

    def run_wave(self, worker, plan, inputs, journal, state, first, width):
        # All sandbox lifetimes end before slots are returned. Only the
        # coordinator writes journals or classifies results, in trial order.
        stopped = False
        pending = []
        try:
            with ExitStack() as stack, ThreadPoolExecutor(
                    max_workers=width, thread_name_prefix='hg-trial') as pool:
                for trial in range(first, first + width):
                    held = stack.enter_context(worker.trial_progress(plan))
                    future = pool.submit(copy_context().run, worker.execute_actor,
                                         plan, inputs, journal, trial, held)
                    pending.append((trial, held, future))
                for trial, held, future in pending:
                    result = future.result()
                    if stopped:
                        # A prior trial failed after this one was dispatched.
                        # Count real spend, but never rescue the invalid task.
                        state.usage_records.append(worker.usage(result, inputs))
                        held.failed('Discarded after an earlier trial stopped this task')
                        self.discarded()
                    else:
                        action = worker.consume(plan, inputs, journal, state, trial, held, result)
                        stopped = action == 'break'
        except BaseException as error:
            # The pool has joined. A raised actor or a failed submission must
            # not erase completed siblings or overwrite the first stop reason.
            try:
                for trial, _, future in pending:
                    if trial < len(state.usage_records):
                        continue
                    failure = future.exception()
                    if failure is None:
                        result = future.result()
                    else:
                        result = getattr(failure, 'trial_evidence_result', None) or {}
                    state.usage_records.append(worker.usage(result, inputs))
                reason = state.unmeasured or {'stage': 'trial execution', 'detail': type(error).__name__}
                worker.write_task_progress(plan, journal, [], reason, diagnostic=state.diagnostic,
                                           usage_records=state.usage_records)
            except Exception as write_error:
                error.add_note(f'Interrupted trial receipt failed: {type(write_error).__name__}')
            raise
        return stopped
