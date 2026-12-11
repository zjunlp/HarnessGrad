# Hermes Agent

Install on Linux x86-64 with Git and uv on `PATH`.

The default mode is `editable`. Select `--mode fixed` to improve the adapter
against a fixed Hermes runtime.
Omitting `--version` selects the latest verified release, currently `1.0.2`.
An exact unverified version prints a warning to stderr and attempts to use that
release's Git tag and `uv.lock`. The installer records the resolved commit and selects exact
public registry pins for the Linux x86-64 Python environment. A successful
version check still leaves the installation marked unverified.

```sh
hermes_harness="$(harnessgrad harness install hermes-agent)"
harnessgrad run --dataset demo --tasks t01 --harness-path "$hermes_harness" \
  --rounds 0 --improver none
```

The installer verifies tag `v1.0.2` against commit
`750c82d8c6ea29fe0d431cd71d4baef86692eb64` in a bare Git cache and exports
the headless source into the base candidate's `hermes/` directory. The source
includes the upstream license, Python packages, and runtime resources. The
export excludes upstream CI, tests, evaluations, the website, contributor
assets, and the desktop and mobile apps.

The editable seed records its exported files in `checkpoint_files`. HarnessGrad
uses the list to retain source and the release stamp in Git even when upstream
ignore rules match them. Historical candidates can be reconstructed from their
Git checkpoints.

HarnessGrad copies the base candidate into the run's round 0 workspace. The
improver can edit `hermes/` along with the adapter. HarnessGrad checkpoints
each candidate and runs its source read-only during evaluation. The install
command prints the base candidate path on stdout for `--harness-path`.
For improvement rounds, pass your experiment method to `--method-entrypoint`
and select a configured `--improver`.

To prepare the fixed mode, run
`harnessgrad harness install hermes-agent --mode fixed`.
Pass the printed path to `--harness-path` in the same way. The candidate
contains the adapter. The installer exports the same release from the bare
Git cache into a separate read-only runtime and binds it in the launch
manifest. Sandbox execution keeps that source outside the improver's
writable workspace, and the platform rejects changes to the runtime binding.
For a custom fixed installation, choose an `--install-root` outside `/tmp`.
The sandbox uses a private `/tmp` during the version check and task execution.

The installer provisions CPython 3.14.10 and prepares the base dependencies
through HarnessGrad's managed Python runtime. The candidate's
`requirements.lock` pins the Linux x86-64 base dependencies selected from the
upstream release's `hermes/uv.lock`, including the `cryptography` and `pillow`
overrides for `1.0.0`, `1.0.1`, and `1.0.2`. These releases use the same lockfile.
A source-only edit reuses the dependency environment in either mode.
To change Python dependencies for an editable candidate, update
its `requirements.lock`. Any new wheels must be available in the operator's
offline cache before evaluation. Use the same managed runtime store during
fixed installation and runs if you configure `HG_HARNESS_RUNTIME_ROOT`.

Each task uses a private Hermes home and the model route configured in
HarnessGrad. The adapter uses headless stream JSON, Chat Completions, and
the terminal and file toolsets for the `files` environment. It supports
text and file submissions and the platform's offline model mock.
The task trace preserves streamed assistant text before tool calls and records
the final reply from the terminal result.
