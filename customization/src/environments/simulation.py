"""Trusted, single-episode RoboCasa worker. Only stdout carries protocol records."""
from contextlib import redirect_stdout
from hashlib import sha256
import json
from pathlib import Path
import sys

sys.path.insert(0, "/bridge")
from bundle import identify
from protocol import ACTION_SIZES, CAMERAS, GROUPS, REVISION
from simulator import Episode, open_env


def receive():
    return json.loads(sys.stdin.readline())


def emit(**fields):
    print(json.dumps(fields, allow_nan=False, separators=(",", ":")), file=sys.__stdout__, flush=True)


def run():
    request = receive()
    task, seed, limit, cameras = (request[k] for k in ("task", "seed", "limit", "cameras"))
    horizon = next((group[task] for group in GROUPS.values() if task in group), None)
    if not horizon or not 0 < limit <= horizon or not set(cameras).issubset(CAMERAS):
        raise ValueError("unsupported scene request")
    prepared = Path("/prepared")
    bundle = identify(prepared)
    # The synthetic seed and step limit come from the experiment. The
    # registry horizon is still checked by the upstream Gym bridge.
    env, initial = open_env(dict(task=task, seed=seed, horizon=horizon), prepared, "/libOSMesa.so.8")
    try:
        episode = Episode(env, initial, limit)
        physics = env.unwrapped.env.sim.get_state().flatten().tobytes()
        emit(observation=episode.observe(cameras), firstSuccessStep=None,
             reset=dict(actionSizes=ACTION_SIZES, bundle=bundle, revision=REVISION, horizon=horizon,
                        physics=sha256(physics).hexdigest()))
        while not episode.ended:
            line = sys.stdin.readline()
            if not line:  # The actor submitted before the step limit.
                break
            actions = json.loads(line)
            result = episode.handle("step_many", dict(actions=actions, cameras=cameras))
            if "error" in result:
                raise ValueError("invalid action batch")
            emit(observation=result, firstSuccessStep=episode.first_success_step)
    finally:
        env.close()


if __name__ == "__main__":
    # Some dependencies print setup notices. Never mix these into the wire.
    with redirect_stdout(sys.stderr):
        run()
