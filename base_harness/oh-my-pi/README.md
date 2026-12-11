# Oh My Pi Harness

Install the pinned Linux executable and prepare a copy of the adapter with Bubblewrap.

```sh
HARNESS_DIR=$(harnessgrad harness install oh-my-pi)
harnessgrad run --harness-path "$HARNESS_DIR" ...
```

The installer defaults to `19.4.11`. It downloads the glibc Linux x86-64 executable from the
[v19.4.11 release](https://github.com/can1357/oh-my-pi/releases/tag/v19.4.11),
verifies its pinned SHA-256, and checks the version inside a network-isolated
sandbox. Ubuntu x86-64 is the tested target. The executable bundles Bun.
The command prints the prepared adapter path. Set `--install-root` to use
a different store from `${XDG_DATA_HOME:-$HOME/.local/share}/harnessgrad/base-harnesses`.
Omitting `--version` selects the latest verified release. An exact unverified
version prints a warning to stderr and attempts installation when GitHub provides
the Linux x86-64 executable and its SHA-256 digest. A successful version check
still leaves the installation marked unverified.

The adapter runs one headless JSON session per native `files` task. It sends
Chat Completions through `HG_AGENT_BASE_URL` with `HG_AGENT_MODEL` and
`HG_AGENT_API_KEY`, makes a private configuration for the task, and enables
the native read, bash, edit, and write tools. The trace contains assistant
turns, completed tools, reported token usage, and text or file submissions.

`HG_AGENT_BACKEND=mock` runs the actual CLI against HarnessGrad's local
Chat Completions fixture for text and file submissions. The prepared manifest
selects the fixture for platform runs and smoke checks.
`HG_AGENT_OMP_TIMEOUT_S` caps the CLI's wall time within the platform deadline.
