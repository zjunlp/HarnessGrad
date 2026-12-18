# A synthetic RoboCasa episode

To let the answering harness control a simulator during customization, use a [simulation component](SIMULATION-COMPONENT.md). This page covers the standalone experiment API.

`runSimulation` in [simulation.ts](../../customization/src/environments/simulation.ts) provides an offline check of the task environment interface. It opens one RoboCasa kitchen with an experiment-supplied seed and step limit. The demo uses zero actions. It exercises the Gym bridge, the policy boundary and the evidence journal. It supplies no evidence of a trained controller’s performance, an official benchmark score or behavior on a real robot.

## Local setup

Use the existing [RoboCasa preparation instructions](../../data/datasets/robocasa365/README.md#local-setup) for an isolated Python 3.11 virtual environment and the prepared simulator. This adapter expects a local OSMesa library at `native/libOSMesa.so.8` under the data directory. Select a trusted Bubblewrap launcher with `HG_BWRAP_BIN` if needed. The worker receives read-only mounts for the interpreter, dependencies, simulator sources, assets and renderer. Cache and scratch data stay in its temporary filesystem. The worker has no external network access.

From a temporary directory outside the checkout, set `repo` to the checkout path and substitute the local paths below. Without both environment variables the native test is skipped. The sampling test and an offline pairing test with a synthetic worker still run.

```bash
HG_DATA_ROBOCASA365=/absolute/path/to/datasets/robocasa365 \
HG_ROBOCASA_PYTHON=/absolute/path/to/venv/bin/python \
node --test "$repo/customization/test/simulation.test.ts"
```

The native test requests one camera and five state vectors, a custom seed of 120122 and two steps of `NavigateKitchen`. It sets a four-minute timeout for initialization and the rollout. The registry horizon of 450 steps is recorded separately. The preparation receipt and critical source checks use the existing simulator bundle validator. They do not rehash every extracted texture or mesh.

## Interpreting evidence

The trusted host adapter calls a policy with a copy of the observation. A policy returns one to 32 actions, bounded by the remaining steps. Keep untrusted controllers outside the host process. The worker validates actions with the independent simulator interface. It stops on Gym termination or the declared step limit and closes the simulator before sealing the result.

The journal stores the seed, prepared bundle identity, renderer and interpreter digests, policy version, camera selection, initial instruction, a digest of initial simulator physics, state vectors, executed action batches, frame digests and first successful step. Frames are available to the policy during execution. Raw images are absent from the journal.

For a [paired suite](ENVIRONMENTS.md#comparing-multiple-scenarios), `policyVersion` belongs to the execution identity. It remains in the sealed reset event and changing it under the same operation ID raises a request conflict. Different policies can share the same initial conditions. The suite compares the task, seed, limit, cameras and runtime plus the observed reset before the first action, including physics, instruction, state and frame digests. A different reset excludes the pair even when the seed matches. The physics digest covers simulator time, positions and velocities. It cannot establish equality of hidden random state or all visual assets. Supply additional checks if those affect the comparison.

Older simulation requests included the policy in the initial digest. Use `readEvidence` or `recoverEnvironment` for their existing records. New requests use the separate execution identity and require fresh operation and attempt IDs.

The simulator checks the native success condition every step. The observer retains only the first successful step and samples state and images at reset and batch boundaries. `assessSimulation(evidence, 'firstSuccess')` checks the declared window. Missing or inconsistent records return an uncertain assessment. `assessSimulation(evidence, 'stable')` remains uncertain even after a recorded success. Stability needs a different observation protocol. Changing the policy requires a new attempt and operation ID. Reading the same sealed operation again retrieves its evidence without replaying any action.
