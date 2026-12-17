# DGM on EngDesign-Open and Frontier-Eng

DGM edits the solver harness on EngDesign-Open. A frozen checkpoint then
solves new tasks on Frontier-Eng v1. Model weights stay fixed. All 61
EngDesign tasks participate in evolution. There is no EngDesign holdout.

## Archived result

GPT-6.2 Sol (`gpt-6.2-sol`) ran both the solver and editor using Codex CLI
0.177.3. The table reports a single seed (42) and paired coverage. Select
checkpoints on the evolution set before evaluating transfer.

| Frozen harness | EngDesign pass rate (58 tasks × 4 trials) | Change vs H0 (pp) | Frontier-Eng mean medal score (44 tasks × 1 trial) | Change vs H0 |
| --- | ---: | ---: | ---: | ---: |
| H0, initial | 54.31% | — | 0.2500 | — |
| H1, primary | 56.47% | +2.16 | 0.3489 | +0.0989 |
| H8, secondary | 56.47% | +2.16 | 0.2502 | +0.0002 |

**Coverage.** The archive records all ten child rounds and incomplete task
coverage. Training uses the intersection across H0–H10. Three tasks lacked
a verifier result in at least one round, leaving 232 binary judgments per
checkpoint. H0 passed 126, H1 and H8 each passed 131. Both tied for the
best training score. H1 was the primary comparison before transfer.

Frontier-Eng has 47 non-overlapping tasks. The [selection](../tools/studies/engdesign.py)
excludes PyMOTOSIMPCompliance (missing published medal thresholds) and
predict_modality (official inputs unavailable). All three checkpoints
attempted the same 45 tasks. A missing H0 verifier result on
snar_multiobjective leaves 44 paired tasks. Seven interrupted attempts
across six tasks retain their recorded zeros. Unmeasured tasks receive
no imputed score. Gold, silver, bronze and no medal contribute 1, 0.67,
0.33 and 0. The last column is an absolute difference in medal score.
These are paired subset estimates with incomplete coverage, unsuitable
for a full-suite leaderboard claim.

## Prepare a checkout

Use the [Linux source installation](getting-started.md) with Python 3.12,
uv, Git and working Bubblewrap user namespaces. Run commands from the
repository root in the activated environment. Keep datasets, credentials
and native runtimes outside the checkout and outside temporary directories.
Use a fresh data root for the build steps. For prepared data, export the
same paths and skip installation.

### Build the evolution set

Install Icarus Verilog (including vvp), FFmpeg, Octave and its control
package on the verifier host. On Debian the packages are `iverilog`,
`ffmpeg`, `octave` and `octave-control`. Use an isolated Python environment
for the upstream grading dependencies.

```bash
export HG_DATA_ROOT="$HOME/hg-data"
export HG_DATA_ENGDESIGN_RUNTIME="$HOME/hg-runtimes/engdesign"
mkdir -p "$HG_DATA_ROOT" "$HOME/hg-runtimes"
python tools/datasets.py --fetch --dataset engdesign
python -m tools.studies.prepare_engdesign engdesign
uv venv --python 3.12 "$HG_DATA_ENGDESIGN_RUNTIME"
uv pip install --python "$HG_DATA_ENGDESIGN_RUNTIME/bin/python" \
  -r "$HG_DATA_ROOT/engdesign_bench/_src/engdesign-requirements.txt" linear-tree==0.3.5 ujson==6.1.0
```

The [builder](../tools/studies/prepare_engdesign.py) verifies archive checksums
from [the adapters](../DOWNLOADS.md), invokes the pinned RRSI builder and
checks the [study manifest](../experiments/splits/engdesign/study.json).
It refuses to overwrite a built benchmark. Ensure Octave can load control
and that the task binaries work inside the grader sandbox.

### Configure the solver and editor

Provide a dedicated [native Codex installation](../base_harness/codex/README.md)
at version 0.177.3. The following example uses the Linux x86-64 package.
Keep the companion binaries in the same directory. Pin the editor to the
same installation in an external registry so a newer CLI on PATH cannot
change the experiment.

```bash
export TOOLS="$HOME/hg-runtimes"
mkdir -p "$TOOLS/codex-native" "$TOOLS/editor-home"
npm pack @openai/codex@0.177.3-linux-x64 --pack-destination "$TOOLS" --ignore-scripts
tar -xzf "$TOOLS/openai-codex-0.177.3-linux-x64.tgz" -C "$TOOLS/codex-native"
export CODEX_BIN="$TOOLS/codex-native/package/vendor/x86_64-unknown-linux-musl/bin/codex"
"$CODEX_BIN" --version
export HG_STUDY_HARNESS="$TOOLS/engdesign-codex"
cp -a base_harness/codex "$HG_STUDY_HARNESS"
python tools/configure_codex_harness.py "$HG_STUDY_HARNESS" --codex "$CODEX_BIN"
export HG_IMPROVER_CONFIG="$TOOLS/engdesign-editors.json"
export CODEX_HOME="$TOOLS/editor-home"
export HG_CODEX_HOME_SOURCE="$CODEX_HOME"
python - <<'PY'
import json, os
from pathlib import Path
cfg = json.loads(Path("harnessgrad/improvers/improvers.json").read_text())
cfg["improvers"]["codex"].update(path=os.environ["CODEX_BIN"], version="0.177.3")
Path(os.environ["HG_IMPROVER_CONFIG"]).write_text(json.dumps(cfg))
PY
export HG_AGENT_MODEL=gpt-6.2-sol
export HG_IMPROVER_MODEL=gpt-6.2-sol
```

Set `HG_AGENT_BASE_URL` and `HG_AGENT_API_KEY` for the solver, plus
`HG_METHOD_BASE_URL` and `HG_METHOD_API_KEY` for the editor. Use a private
shell or secret manager. Each Codex role needs an OpenAI-compatible
Responses endpoint with streaming and tools. Include the API prefix
(typically `/v1`). Keep credentials out of experiment files and shell
history. The launcher selects URL mode for the editor.

### Prepare transfer evaluation

This stage needs a reserved NVIDIA GPU, working CUDA drivers, a compiler
and the [Frontier verifier prerequisites](../data/datasets/frontier_eng/README.md).
The archived measurement used an A800. The upstream setup downloads large
assets and creates its own per-family environments. Review its host setup
and install required system packages before running it.

```bash
python tools/datasets.py --fetch --dataset frontier_eng
python -m tools.studies.prepare_engdesign frontier_eng
export FRONTIER="$HG_DATA_ROOT/Frontier-Engineering"
export HG_DATA_FRONTIER_OCTAVE=/usr
export HG_DATA_FRONTIER_WASM="$HOME/hg-runtimes/malloc-wasm"
export HG_VERIFIER_NVIDIA_DEVICE=0  # replace with the allocated physical index
(
  cd "$FRONTIER" || exit 1
  AUTO_INSTALL_HOST_DEPS=0 AUTO_INSTALL_OPENFF_DEV=0 RUN_VALIDATION=0 bash scripts/env/setup_v1_task_envs.sh
)
python "$FRONTIER/benchmarks/_shared/malloc_wasm/setup.py" \
  --install --root "$HG_DATA_FRONTIER_WASM"
```

Check the upstream `run.md` and the task-specific assets, including
PhySense, the aerodynamics checkpoint and reference data. Verify GPU
availability with the kernel environment. Before committing model budget,
validate public control submissions in the isolated verifier. Require
a finite objective and native validity for positive controls. A valid
submission can still earn zero medals.

## Run the study

**Without `--execute` the launcher only checks readiness.** Checks do not
prove API access, task execution or grader correctness. Commands with
`--execute` incur model charges. Use a fresh run ID per solver and seed.
Start each study from its own H0. The [recipe](../experiments/rsi-engdesign.json)
allows 10 child evaluations after H0. The launcher sets
`HG_DGM_CHILDREN=3` (batches of 3, 3, 3 and 1 when all edits are usable),
`keep_all` and trace-based target selection. The maximum for a fresh run
is 11 × 61 × 4 = 2,684 solver trials plus editor work. Each trial can make
multiple API calls.

```bash
export RUN=engdesign-codex-seed42
python -m tools.studies.engdesign train "$RUN"
python -m tools.studies.engdesign train "$RUN" --execute
python -m tools.studies.engdesign report "$RUN"
```

Default training concurrency is 32. Pass the same `--jobs N` to both
training commands to lower the cap. Inspect `runs/$RUN/run_meta.json`,
`curve.jsonl` and the training report before freezing the checkpoint list.
The report requires H0 through H10. Checkpoint numbers identify states
within one run. The example below uses the archived indices. For a new
run, freeze the comparison using training results only. Include H0 first.

```bash
python -m tools.studies.engdesign eval "$RUN" --checkpoints 0 1 8
python -m tools.studies.engdesign eval "$RUN" --checkpoints 0 1 8 --execute
python -m tools.studies.engdesign report "$RUN" --checkpoints 0 1 8
```

The launcher checks every selected checkpoint before measuring any of
them, then evaluates them serially with one worker, one trial per task
and zero edits. The driver may display the full 47-task pool during checks.
The launcher passes 45 explicit task IDs. A three-checkpoint run requests
135 trials. Look under `runs/<run-id>-frontier45-h<index>/` for each curve,
run metadata and traces. Keep those directories private.

A strict coverage failure returns a nonzero status. Check for missing
verifier results and solver interruptions before reporting. A recorded
incomplete exam can still be followed by the remaining frozen checkpoints.
The launcher never overwrites an existing run or retries a paid trial.
Request only unstarted checkpoints to continue. The report checks the
donor, checkpoint hash, model and task roster, then recomputes each
intersection. Report the new denominators even if they differ from the
archived table. Multiply training fractions by 100 to display percentages.

## Other solver harnesses

Use the same study commands with a fresh ID for each solver. Keep the
editor and its model fixed when isolating solver differences. The two
examples use the same operator-supplied DeepSeek model ID and leave the
Codex editor configured above. For a separate DSH editor experiment,
prepare the [DSH editor](rsi-experiments.md), set its model and endpoint,
and pass `--editor dsh` to both training commands.

DSH and MiniSWE use the native offline HTTP route. Point
`HG_AGENT_BASE_URL` at a trusted, local OpenAI-compatible HTTP gateway
serving Chat Completions. Terminate remote TLS at the gateway and keep
upstream credentials there. Set `HG_AGENT_API_KEY` to the gateway credential.
Use the exact model ID exposed by that service.

```bash
export HG_AGENT_MODEL="${DEEPSEEK_MODEL_ID:?Set the served model ID}"
export HG_STUDY_HARNESS="$(harnessgrad harness install deepseek-harness)"
python -m tools.studies.engdesign train engdesign-dsh-seed42

python tools/configure_harness.py --harness base_harness/miniswe --fetch
export HG_STUDY_HARNESS="$PWD/base_harness/miniswe"
python -m tools.studies.engdesign train engdesign-miniswe-seed42
```

These commands check configuration. Complete one study before switching
solver variables. See the [DeepSeek Harness](../base_harness/deepseek-harness/README.md)
and [MiniSWE](../base_harness/miniswe/README.md) installation guides for
runtime details.
