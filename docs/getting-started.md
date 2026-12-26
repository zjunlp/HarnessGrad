# First use on Linux

This guide takes a source checkout through installation, component preparation,
an installation control and result inspection. The control uses embedded synthetic
tasks and no model endpoint. A research run needs its own dataset and model setup.

## Install the platform

Use Linux, CPython 3.12, Git, uv and working Bubblewrap user namespaces. The platform
supports Python 3.12 or newer; the default Loop currently declares a CPython 3.12
runtime, so using 3.12 for the platform also supplies its base interpreter.

```bash
git clone https://github.com/zjunlp/HarnessGrad.git
cd HarnessGrad
uv venv --seed --python 3.12 ~/.venvs/harnessgrad
source ~/.venvs/harnessgrad/bin/activate
uv pip install -e .
./install.sh --check
```

For a non-editable installation, use `python -m pip install .` in place of `uv pip install -e .`.

Keep the venv and its base Python outside the checkout, run/work directories and
`/tmp`. The sandbox must be able to mount their runtime without exposing private
platform or task files. `--check` changes no system packages; if a prerequisite
is missing, follow its diagnostic before proceeding. Do not bypass a failed
sandbox check to obtain a successful run.

For a Bubblewrap binary outside the system search path, export
`HG_BWRAP=/absolute/path/to/bwrap` before installation, runtime preparation and
service launch. Managed Python preparation and bound Python services honor the
same explicit override; an invalid override fails instead of selecting a different binary.

Creating Python/venvs or installing the project can download Python, pip or build
tools. Offline installation requires these prerequisites to be available already.
The platform uses only the standard library at runtime. Harnesses, datasets,
services and scorers can have separate dependencies.

## Install and check base harnesses

Loop is built in. Skip to [component preparation](#prepare-the-components-you-will-use)
if you only need Loop. For a native CLI such as Pi, check the available releases
and install the version you want. The first installation can download dependencies.

```bash
harnessgrad harness list --available     # supported versions and modes
harnessgrad harness list                 # local installations
HARNESS_DIR=$(harnessgrad harness install pi --version 1.12.0)
harnessgrad harness info pi
harnessgrad harness doctor pi
```

`info pi` shows the locally installed Pi versions and paths. `doctor pi` checks
the recorded installation for changes. Run `harnessgrad harness doctor` to check
all local installations. For scripts, `list`, `info` and `doctor` accept `--json`.
Use `--version` or `--mode` with `info` and `doctor` to narrow the results.
If `list` shows `runtime only` under `ADAPTER`, this account has no local
experiment adapter for that installation. The runtime can still pass `doctor`.

The CLI, Console and customization service share an installation directory.
The CLI's `--install-root` takes precedence for that command. Otherwise the
first nonempty setting wins, in this order.

1. `HG_HARNESS_INSTALL_ROOT`
2. `HG_CONSOLE_HARNESS_INSTALL_ROOT` (legacy)
3. `${XDG_DATA_HOME:-$HOME/.local/share}/harnessgrad/base-harnesses` (unchanged default)

For new verified fixed releases, the installer writes experiment adapters with
local paths under `HG_HARNESS_BINDINGS_ROOT`. This persistent, machine-local
directory defaults to `${XDG_DATA_HOME:-$HOME/.local/share}/harnessgrad/harness-bindings`.
Use separate absolute paths outside the checkout and temporary storage.
Export the same settings when installing and launching Console. Point the
customization service at the installation directory to use the runtimes directly.

- **Experiment.** `harnessgrad harness install NAME` prints the prepared harness
  directory on stdout. Pass it to `harnessgrad run --harness-path "$HARNESS_DIR"`.
  Omitting `--version` selects the latest verified release for the chosen mode.
  The default for external harnesses is `--mode fixed`. A normal install of a
  verified fixed release saves a copy of the current adapter template alongside
  the runtime and prepares a local adapter. Experiments can edit the candidate's
  adapter while the runtime stays outside the candidate.
- **Edit upstream source.** For [Pi](../base_harness/pi/README.md),
  [OpenCode](../base_harness/opencode/README.md) and
  [Hermes Agent](../base_harness/hermes-agent/README.md), add `--mode editable`
  explicitly, including in scripts that previously relied on this default.
  For example, use `harnessgrad harness install pi --mode editable`.
- **Runtime only.** `harnessgrad harness install NAME --runtime-only` prints the
  runtime directory. This option requires a fixed external runtime and excludes
  Loop and `--mode editable`. A fresh runtime-only install creates neither a
  saved template nor a local adapter. [Customization](customization/README.md#run-locally)
  discovers fixed Codex, Pi and OpenCode runtimes with or without an experiment adapter.

### Rebuild an experiment adapter offline

New verified fixed installations of `codex`, `claude-code`, `deepseek-harness`,
`openclaw`, `pi`, `oh-my-pi`, `opencode` and `hermes-agent` use a schema 2
runtime receipt. To move one to a different path or a compatible host with the
same OS and CPU architecture, keep the original installation until you have
checked the copy.

1. If you previously used only `--runtime-only`, run a normal install on the
   source host, such as `harnessgrad harness install pi --version 1.12.0`.
   This reuses the verified runtime without downloading it again and saves the
   current adapter template for offline use. Skip this step to keep an already
   saved template.
2. Copy the installation directory with its receipts, templates and toolchains.
   Preserve relative paths, file modes and symbolic links. Leave local bindings
   and Python virtual environments on the source host. Hermes Agent requires
   matching managed Python dependencies on the destination. If missing, a normal
   `harnessgrad harness install hermes-agent --version VERSION --runtime-only`
   prepares them from the installed lock file before the offline rebuild.
3. Run the following as the destination Console user, substituting the new
   installation directory. Use the same environment when launching Console.

```bash
export HG_HARNESS_INSTALL_ROOT=/srv/harnessgrad/base-harnesses
export HG_HARNESS_BINDINGS_ROOT="$HOME/.local/share/harnessgrad/harness-bindings"
HARNESS_DIR=$(harnessgrad harness install pi --version 1.12.0 --offline)
harnessgrad harness info pi --version 1.12.0 --mode fixed
harnessgrad harness doctor pi --version 1.12.0 --mode fixed
```

An offline rebuild requires an exact version and uses the sealed template from
that installation. It writes only local bindings and fails if required files
are missing or damaged, without downloading replacements. A normal install uses
the current repository's template. Check that `info` shows an adapter version
and a path under the local bindings directory. Pass `"$HARNESS_DIR"` to
`--harness-path` or select the version in Console.

With `--offline --runtime-only`, the installer checks the exact installed
runtime and returns its directory. This requires no adapter template and skips
the adapter rebuild.

Schema 1 installations remain readable in their original location. For a move,
install the verified fixed release in a separate, empty installation directory
to create a schema 2 copy. Editable and unverified installations keep their
existing storage format and do not support offline relocation. Rebuilding an
adapter leaves historical records intact. Runs with recorded scores may still
require the original paths and identities to resume.

## Prepare the components you will use

The bundled Loop is 0.3.0. Use `harnessgrad harness list --available` for all
bundled versions, including the study source. For a historical 0.2.0 source, use
`harnessgrad harness install loop --version 0.2.0`, then pass the printed absolute
directory through `--harness-path`. See [Loop version selection](../base_harness/loop/README.md#select-a-source-version).
The installer exports source; dependency preparation follows the selected version.

Prepare the default Loop's locked dependencies outside the platform venv:

```bash
python tools/configure_harness.py --harness base_harness/loop --fetch
python tools/configure_harness.py --harness base_harness/loop --list --json
```

`--fetch` explicitly permits wheel downloads. Omit it for preparation from cached
wheels. The interpreter must already exist; `--python /absolute/path/to/python`
selects one explicitly. Installation inherits configured HTTP(S)/ALL proxy settings
only when downloads are allowed; actor execution does not inherit those settings.
Use `--runtime-root` or `HG_HARNESS_RUNTIME_ROOT` to select another external store.
For a fresh run with the bundled Loop, `--check-only` prints the preparation
command when the native runtime has not been prepared. This is a warning because
the run can also build the runtime from cached wheels. If a published runtime
fails validation, the check exits with its specific error.

ALFWorld, BIRD Mini-Dev, ChessBench puzzles, Jericho and ScienceWorld use public
native scoring with locally prepared execution dependencies. They do not require
the original scorer-machine archive. See [public native scoring](public-native-scoring.md)
for the five recipes and preparation commands.

Data download and dependency preparation are separate operations. For a research
recipe using GSM8K, set an external data root and prepare its loading environment:

```bash
export HG_DATA_ROOT="$HOME/.local/share/harnessgrad/datasets"
python tools/datasets.py --fetch --dataset gsm8k
python tools/prepare_dataset.py --dataset gsm8k
python tools/prepare_dataset.py --dataset gsm8k --check
python tools/datasets.py --check --dataset gsm8k
```

The embedded installation control below does not require this download.
`prepare_dataset.py` is an explicit dependency installation step; `--check` installs
and downloads nothing. GSM8K, TriviaQA, HotpotQA and ChessBench puzzles use this
provider preparation flow. CostBench and LiveCodeBench have execution runtime
profiles; AppWorld uses a separate runtime for [explicit data preparation](../data/datasets/appworld/PREPARATION.md).
Other adapters follow their own preparation recipes in [DOWNLOADS](../DOWNLOADS.md)
and the [dependency support matrix](../DATASETS.md#dependency-boundaries-and-validation-scope).
Declaration in the catalog does not establish local readiness.

Dataset dependency builders receive only installation-related environment settings,
including explicitly configured proxy, package index and TLS settings during
preparation. Use variables such as `UV_DEFAULT_INDEX` and `UV_NATIVE_TLS` when
required by your deployment; implicit uv/pip user configuration is not read. Probe
and admission processes receive neither these network settings nor model credentials.
Exact version pins and installed-file inventories identify the prepared artifact;
they do not by themselves authenticate every upstream source archive.

Loop and MiniSWE declare managed `files` and `exec` routes. Container routes need their local task images and
image-specific preparation. See the selected Harness's README before using an
`exec` dataset. No model quality or benchmark result follows from preparation.

## Run the README experiment

The [GSM8K recipe](../experiments/gsm8k-dgm-study.json) uses the two agent roles from the published ALFWorld DGM study on five GSM8K training questions for one improvement round. The task agent runs the bundled Loop study source (Git tree `7a40f6ddd0cef5c7210c1be3dc6529cc19c03775`). Serve Qwen3.5-9B through an OpenAI-compatible endpoint under the model ID `qwen3.5-9b-local`. Install the study source’s Python client into the active Python environment and prepare the GSM8K data and provider as described above.

```bash
uv pip install -r tools/assets/loop-study-0.2.0/requirements.txt
```

For the editor, build DeepSeek Harness at revision `c291e7961a515f6d7af9304e7fd1d257929aef26` outside the HarnessGrad checkout. Use Node and pnpm as specified by that revision, then run `pnpm install` and `pnpm run build` there. Prepare a dedicated DSH home with the headless profile and the official DeepSeek provider enabled. Its model ID for DeepSeek-V4.1-Flash is `deepseek-flash`, which the preset explicitly selects. [DeepSeek Harness at the study revision](https://github.com/deepseek-ai/deepseek-harness/tree/c291e7961a515f6d7af9304e7fd1d257929aef26)

Use the shipped improver registry and leave the custom `HG_IMPROVER` command unset. Set the following connection details in your environment or local HarnessGrad `.env`. The published Loop configuration used 32 steps, 2,048 maximum output tokens and a 60,000-character context budget, the defaults of the pinned study source.

```dotenv
HG_AGENT_BASE_URL=http://127.0.0.1:8002/v1
HG_AGENT_API_KEY=YOUR_QWEN_ENDPOINT_KEY
HG_DSH_ROOT=/absolute/path/to/built/deepseek-harness
HG_IMPROVER_DSH_HOME=/absolute/path/to/prepared/dsh-home
DEEPSEEK_API_KEY=YOUR_DEEPSEEK_API_KEY
```

To inspect the local setup, run `harnessgrad run --preset gsm8k-dgm-study --check-only`. To launch the experiment, run `harnessgrad run --preset gsm8k-dgm-study`. The run records task and improver identities in `curve.jsonl` and writes a summary under `runs/gsm8k-dgm-study/`.

## Verify the installation without model calls

After preparing Loop, run the embedded control from the checkout:

```bash
HG_INSTALL_RUN="install-$(python -c 'import uuid; print(uuid.uuid4().hex[:12])')"
HG_AGENT_BACKEND=mock harnessgrad run --config experiments/quickstart.json \
  --improver none --run-id "$HG_INSTALL_RUN" --fail-on-incomplete
python tools/analysis/run_summary.py "runs/$HG_INSTALL_RUN"
```

This exercises task execution, a scripted reference method, scoring and record
creation. Its scores describe the fixture, not a model or published benchmark.
The summary should report a completed experiment or an explicit valid method stop,
with no missing task measurements. A failed setup or measurement is an error to
resolve, not a zero to replace with a plausible number.

The default result directory is `runs/<run-id>` in the checkout. Workspaces live
under `../harnessgrad_work/<run-id>`, outside the platform. Use `--runs-root` and
`--work-root` for explicit locations, and reuse those locations when inspecting or
resuming that experiment.

For a repeatable installation check after Loop preparation, run:

```bash
python tools/diagnostics/check_first_use.py --output-root "$HOME/.local/share/harnessgrad/install-checks"
```

This creates a fresh control directory, verifies duplicate-ID protection and
prepared-run consumption, then starts its own temporary loopback Console to
check result inspection and evidence export. It does not install dependencies,
download data or contact models. Logs and `report.json` remain under the printed
control directory; a failed check exits nonzero. Use `--runtime-root` when your
prepared Loop store is in a custom location. When a systemd user session is
available, the checker retains its connection settings for the host launcher so
mock runs can use the configured resource limits. Harness processes do not
inherit the session settings.

## Configure a research run

| Role | Configuration | Purpose |
| --- | --- | --- |
| Solver | `HG_AGENT_BACKEND`, `HG_AGENT_BASE_URL`, `HG_AGENT_MODEL`, `HG_AGENT_API_KEY` | Performs tasks with the candidate Harness |
| Meta-Harness | `--improver dsh` (default) or `--improver codex`, with the selected CLI's provider configuration | Edits candidate workspaces and answers structured method requests, including critic verdicts and design decisions |
| Environment model | `HG_ENV_BASE_URL`, `HG_ENV_MODEL`, `HG_ENV_API_KEY` when required | Drives a declared simulated environment or user |
| Judge | `HG_JUDGE_BASE_URL`, `HG_JUDGE_MODEL`, `HG_JUDGE_API_KEY` or dataset-specific settings when required | Scores tasks that use a model-based judge |

Configure only roles required by the selected recipe. Setting the solver to
`mock` does not make an arbitrary improvement method free: its editor is a
separate role. The embedded control uses a scripted method and `--improver none`.
CLI improvers may use their own provider configuration; a Console assistant is
also separate from the solver and editor used by an experiment.

Use the [README Quick start](../README.md#quick-start) or a documented
[research recipe](rsi-experiments.md), with your own endpoints and credentials.
Preflight with `--check-only`; add `--check-net` to probe the required endpoints.
Endpoint checks do not generate responses and do not prove a complete task will
execute. The subsequent run can incur solver, editor, environment and judge costs.
Review its selected tasks, trials and round budget before starting.

## Preserve runs when repeating or resuming work

Use a new run ID for a new experiment. Existing result and work namespaces are
not scratch space and cannot be silently reused. This also protects partial runs.
An explicit `--resume` continues compatible recorded work; mismatched identity,
seed, split or runtime is a refusal, not permission to start clean.

Current measurements also bind the selected verification inputs and source bytes
in a private, versioned `verification_context`. Older records remain readable and
exportable, but an absent context cannot prove that cached results or a resumed
measurement use the same inputs. Restore the candidate into a new run and remeasure
its baseline when that evidence is missing; do not manufacture a context for an
old result. Neither the raw commitments nor their task mapping enter method inputs
or public evidence exports.

The current measurement protocol also binds input restoration: private files
replace destination inodes, and symbolic destination paths are refused. Contexts
recorded before this change remain readable but differ from current measurements.
Restore the candidate into a new run and remeasure its baseline before reuse or
comparison under the current protocol.
The actual sandbox setting and native sandbox plan also participate in the private
context, so changing isolation policy requires fresh measurements.

`--prepare-only` reserves a new ID and records its effective configuration without
executing a round. A later invocation with matching configuration and roots can
consume that intact reservation once. Legacy, changed, partial or already consumed
preparations require a new ID. The reservation binds configuration, not dataset or
verifier contents: it contains no measurement or verification context. The consuming
run captures the currently selected inputs before execution. `--check-only` does not
reserve a namespace or establish an execution context. Neither operation makes an old
measurement with missing context reusable.

## Inspect and export the results

Point the Console at the same result root used by the command above:

```bash
HG_CONSOLE_RUNS="$PWD/runs" python console/server.py --port 4460
```

Open `http://127.0.0.1:4460/`. If the port is occupied, choose a different port;
do not stop an unrelated service. Observation requires neither a model nor a
launch budget. An empty list should first be checked against `HG_CONSOLE_RUNS`.

Use Runs, Version and Trace to inspect stored results. Evidence export downloads
filtered records from this configured root, including failed/unmeasured attempts;
it does not run experiments. The author supplies concerns, selection rules and
declared budgets. See [evidence export](evidence-export.md) for scope and privacy.

Launching from the Console or evaluating an edited candidate requires additional
deployment settings documented in [Console setup](../console/README.md).
Zero improvement rounds does not mean one task: a candidate trial can cover the
entire selected task pool. Inspect the task range and budgets before confirming.

## Common first-use failures

| Symptom | Next action |
| --- | --- |
| Python or Bubblewrap prerequisite fails | Fix the reported installation/user-namespace requirement; retain sandbox checks |
| Managed Harness runtime is missing | Run the selected Harness's preparation command; use `--fetch` only to permit downloads |
| Dataset root or loading environment is absent | Set `HG_DATA_ROOT`, fetch the selected data and prepare its declared profile |
| Editor configuration is missing | Configure the method/editor role; a solver endpoint does not supply it automatically |
| A run ID already exists | Choose a new ID, or explicitly resume compatible recorded work |
| Console shows no experiments | Point `HG_CONSOLE_RUNS` at the actual result root |
| Preflight passed but execution failed | Inspect the recorded stage and diagnostic; preflight is not an execution result |

Keep original failed attempts for diagnosis. This guide covers Linux source
installation; other distribution and platform routes need their own validation.
