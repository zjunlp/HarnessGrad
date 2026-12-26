# Interactive simulation tasks

A `simulation` component starts one isolated episode per attempt. Each scene must name its adapter in `config.adapter`. The built-in name `robocasa` selects RoboCasa. Other names select operator-provided Python adapters. The answering harness reads observations and chooses every action through [task tools](../../customization/src/task-client.mjs). The simulator checks its own success condition after each step. A written claim cannot certify completion.

## Register a RoboCasa scene

Prepare [the local simulator](simulation.md#local-setup), including OSMesa. Set `HG_DATA_ROBOCASA365` to the absolute data directory and `HG_ROBOCASA_PYTHON` to the Python executable **inside** the prepared virtual environment. Set `HG_ROBOCASA_BRIDGE` to the absolute directory containing `simulator.py`, `protocol.py`, `bundle.py`, `archives.json` and `tasks.json`. See the [setup example](simulation.md#local-setup). Only the RoboCasa adapter needs these files and applies its camera list and 32-action batch limit. The service also needs Bubblewrap. Set `HG_BWRAP_BIN` to its absolute path if required.

Set `HG_CUSTOMIZATION_ENVIRONMENTS` to the absolute path of a server-side JSON file. This example registers a short, synthetic motion exercise.

```json
{
  "environments": [{
    "id": "kitchen",
    "title": "Kitchen navigation",
    "description": "Read the instruction and control a simulated mobile manipulator.",
    "components": [{
      "id": "robot",
      "type": "simulation",
      "config": {
        "adapter": "robocasa",
        "task": "NavigateKitchen",
        "seed": 120122,
        "limit": 4,
        "cameras": ["video.robot0_agentview_left"]
      }
    }]
  }]
}
```

Select `kitchen` as the task environment. For a longer exercise, choose a step limit within the registered task horizon. Use a nonnegative integer seed. Cameras default to an empty list. RoboCasa supports `video.robot0_agentview_left`, `video.robot0_agentview_right` and `video.robot0_eye_in_hand`.

Inside the answering sandbox, these commands read the initial state and camera, then request one nonzero action.

```bash
/bin/node /run/task-client.mjs env robot observe '{}'
/bin/node /run/task-client.mjs env robot frame '{"camera":"video.robot0_agentview_left"}'
/bin/node /run/task-client.mjs env robot step '{"step":0,"actions":[{"action.end_effector_position":[0.15,0,0],"action.end_effector_rotation":[0,0,0],"action.gripper_close":[0],"action.base_motion":[0.35,0,0,0],"action.control_mode":[1]}]}'
```

- `observe` returns `instruction`, `step`, `horizon`, `ended`, `state`, `cameras` and `actionSizes`. The horizon here is the configured step limit.
- `frame` returns the current `step`, camera name and a base64-encoded PNG in `png`. It is available only when cameras are configured.
- `step` requires the last observed step number and one or more actions within the remaining step budget. The RoboCasa protocol allows at most 32 actions in a single message. Each action contains all the vector fields specified in `actionSizes` with finite elements from −1 to 1. The response is the new observation. An invalid or stale request leaves the scene unchanged. Read the current step before deciding what to do next.

## Use a custom simulator

Install a trusted Python adapter such as `cart.py` in a server-owned directory outside the workspace. Set `HG_CUSTOMIZATION_SIMULATORS` to that directory's absolute path. Use a regular file and a short name containing letters, digits, underscores or hyphens. Set `HG_CUSTOMIZATION_SIMULATION_PYTHON` to an isolated virtual environment's Python executable if the adapter needs packages such as Gymnasium. The default is `/usr/bin/python3`. Keep the runtime and dependencies immutable during an experiment.

Give the profile a suitable title and description and replace the component configuration with this object.

```json
{"adapter":"cart","task":"Drive","seed":21,"limit":4}
```

The worker runs with isolated namespaces, read-only interpreter and script mounts, a temporary filesystem, a cleared environment and no external network access. The actor cannot choose script paths or pass arbitrary Python. Only install reviewed adapters. They are responsible for handling the seed, advancing the physics and computing the hidden success condition.

The protocol uses one UTF-8 JSON value per line in each direction. Flush stdout after each reply. Each reply must fit in 32 MiB and arrive within four minutes. The worker has 15 seconds to exit after submission. The first input is `{"task":"Drive","seed":21,"limit":4,"cameras":[]}`. Subsequent inputs are arrays of actions such as `[{"force":[0.5]}]`. The host checks the requested step before forwarding a batch. This complete example models a unit-mass cart, uses a seeded starting position, and stops on reaching the target.

```python
import hashlib
import json
import random
import sys

scene = json.loads(input())
assert scene["task"] == "Drive" and not scene["cameras"]
limit = scene["limit"]
x = random.Random(scene["seed"]).uniform(-0.1, 0.1)
v = step = 0
success = None

def emit(**extra):
    observation = dict(instruction="Move to x >= 1.25", step=step, horizon=limit,
                       ended=step == limit or success is not None,
                       state={"position": [x], "velocity": [v]}, images={})
    print(json.dumps(dict(observation=observation, firstSuccessStep=success,
                          **extra), allow_nan=False), flush=True)

physics = hashlib.sha256(json.dumps([x, v]).encode()).hexdigest()
emit(reset=dict(physics=physics, horizon=limit, actionSizes={"force": 1}))
for line in sys.stdin:
    for action in json.loads(line):
        v += action["force"][0]
        x += v
        step += 1
        if x >= 1.25:
            success = step
            break
    emit()
    if step == limit or success is not None:
        break
```

For this example a single `step` call with `{"step":0,"actions":[{"force":[0.5]},{"force":[0.5]}]}` crosses the target at step two. A Gym adapter can use the same loop around `reset(seed=...)` and `step(...)`. Convert the normalized arrays to the environment's native action space, check the task's success signal at every step, and break immediately on termination or truncation. Always release resources in a `finally` block, including when stdin closes before the limit.

The initial reply includes a SHA-256 digest of the initial physics, the supported horizon and vector dimensions in `reset`. Each reply contains the current observation and the first successful one-based step, initially `null`. Preserve that step on later replies. Provide a base64 PNG in `images` for every configured camera. Only public task instructions, numeric state vectors, action dimensions and selected frames belong in actor-visible fields.

## Select observations for independent review

A server operator can opt in to retaining scalar measurements that the simulator already returns to the controller. Add `signals` to the component's `config`. Each key must identify one numeric vector in `observation.state`. Choose a public name and unit, and check the simulator's sampling convention before publishing the channel.

```json
{
  "signals": {
    "padForce": { "unit": "N", "sampling": "perStep" },
    "position": { "unit": "m", "sampling": "last" }
  }
}
```

- `perStep` expects one value for each step executed in this batch, in order. A step reply containing `[0, 2, 0]` for steps 1–3 records the middle reading even though the final force is zero. If only two steps executed, the vector must have two values.
- `last` expects a single value for the last executed step of the batch. A final reading of zero leaves earlier steps unknown.
- A missing field or mismatched vector length leaves that batch unmeasured for the channel. Reset and unexecuted steps are outside the measurement window. The simulator's own success condition continues to govern its environment check.

In `inspect_records` and `recompute_records`, the independent reviewer can read `actions.observedEnvironment[i].signals` from verified submissions. Each series has its name, unit, sampling mode, `sampledSteps`, contiguous `segments` with one-based `fromStep` and ordered `values`, and inclusive `missing` intervals. Compare these readings with the user's actual requirements. For instance, a measured force of 2 N can satisfy a 2.5 N limit and violate a separate zero-contact rule. Samples say nothing about events between readings unless the adapter measures those intervals.

No channels are retained by default. Registration is a trust decision. Only select public measurements that an independent reviewer may receive. The profile and unit are bound to the saved execution. The ordinary task summary omits these recordings. Storage and review context grow with the number of selected values.

## Evidence and recovery

The [component](../../customization/src/environments/simulation-component.ts) grades first success during executed actions. It tracks the actual prefix if an episode ends mid-batch. Submitting an answer ends the input stream without adding actions. The worker must shut down successfully before the host can certify the result. A clean attempt with no successful step fails. A first success alone cannot demonstrate stability.

The component report contains counts of executed steps, nonzero steps and batches, the limit, the terminal flag, the first successful step and SHA-256 digests of the reset, executed actions and sampled observations. It omits raw controls, undeclared state, frames, worker output and local paths. Observations are sampled at reset and batch boundaries.

Paired comparisons check the environment ID, profile digest and each component's observed reset digest. If they differ, each side retains its own result and the pair is excluded from gains, regressions and efficiency estimates. Repeated synthetic RoboCasa resets with the same seed produced matching public observations and slightly different MuJoCo positions and velocities in local checks. The digest keeps full precision. Dependency hashes cover the interpreter, worker and selected RoboCasa resources. They do not cover every installed package or extracted asset.

The [workspace journal](environments.md#recovery-and-cleanup) binds tool requests and replies by digest. A lost acknowledgement, invalid simulator response or unsuccessful shutdown prevents certification. Recovery collects a sealed result without starting a new episode or repeating an action. Use a fresh attempt and operation ID to run again.

## Offline checks

From the repository root, run `node --test customization/test/simulation-component.test.ts`. The custom cart test exercises the registered environment, Unix socket, nonzero motion, native success and recovery. With both RoboCasa variables set, an additional synthetic episode verifies that a nonzero batch changes the camera image and state and that an early submission records only the executed steps. The short run measures integration behavior and provides no benchmark score.
