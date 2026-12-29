# Check a Linux deployment offline

Run the check as the account that will launch the service, with the same runtime paths and resource settings. The command uses the current shell's environment. It can run before the first start and while a service is running.

```sh
node customization/src/deployment-check.ts
node customization/src/deployment-check.ts --headless --json
```

Use `--headless` when you plan to start the service without Console. Use `--json` for a single JSON object with `ok` and `checks`. Each check has an `id`, a `status`, a `message` and an optional `fix`. Exit code 0 means all required local probes passed. Warnings and skipped optional checks can still be present. Exit code 1 indicates a failed check. Exit code 2 indicates a command or diagnostic error.

The check does not start Console, connect to a service, make a network or model request, install packages or change host configuration. Model credentials are unnecessary. The report indicates whether required model fields are populated and omits values, host paths and raw subprocess errors. A successful result leaves provider access, authentication and task quality unverified.

## Configure the host

Use Linux with Node.js 26 or newer, Bubblewrap, unprivileged user namespaces, system Python 3 and `libseccomp.so.2`. Install the versions in [package.json](../../customization/package.json) using the [local setup instructions](README.md#run-locally). Use trusted, operator-managed executable and package paths.

If the host's `/tmp` is read-only, set `TMPDIR` to a writable absolute directory for both the service and this check. Use a short path so the local Unix socket names fit. The isolated task's own `/tmp` stays separate from the host directory.

The Python analysis check needs Bubblewrap with `--disable-userns` and `--size`, even when the answering CLI can already report a version. On a host without Codex, inspect the configured or system launcher with

```sh
"${HG_BWRAP_BIN:-/usr/bin/bwrap}" --help | grep -E -- '--disable-userns|--size'
```

If either option is missing, set `HG_BWRAP_BIN` to the absolute path of a compatible launcher and rerun the deployment check. A Codex installation also supplies a launcher under `codex-resources/bwrap`.

To offer [composable task environments](environments.md), supply an operator-owned registry in `HG_CUSTOMIZATION_ENVIRONMENTS`. Only register test accounts and systems authorized for repeated submissions. For [browser tasks](browser.md), install Playwright Core and its matching Chromium shell separately. Set `HG_CUSTOMIZATION_PLAYWRIGHT` and `PLAYWRIGHT_BROWSERS_PATH` in the service environment. Use `node customization/src/cli.ts doctor` to check discovery and the [offline tests](browser.md#运行离线测试) to verify that Chromium can actually launch with its sandbox enabled.

Local MCP services on Codex, Pi, OpenCode and DeepSeek Harness require Bubblewrap with `--disable-userns`, system Python 3 at `/bin/python3`, its standard library under `/usr/lib` and `libseccomp.so.2`. The [UTC example](catalog.md#try-the-examples) requires Python 3.10 or newer. Each service runs in a separate sandbox with its own component mounted read-only. It receives tool arguments over stdio and has no access to the model bridge, task files or other components.

The deployment check does not start MCP servers. During a trial each selected service must expose at least one tool through the answering CLI. If discovery fails, check the launcher, the Python entry point and the replies to `initialize` and `tools/list`. The exported configuration resolves `bwrap` on the recipient's `PATH`. Repeat the [installation and permission checks](delivery.md#安装本地-mcp-服务) on the destination machine.

| Check | How to interpret and resolve it |
| --- | --- |
| `host`, `dependencies` | Check the OS and Node version. Resolve service runtime dependencies and compare their package versions with the checkout. If Node cannot load TypeScript or `node:sqlite`, select the supported Node version before retrying. |
| `planner` | Set `HG_CUSTOMIZATION_PI_BIN` to the absolute npm installation path ending in `node_modules/.bin/pi`. The check resolves symlinks and verifies the executable, package identity, version 1.12.0 and readable SDK entry. It does not import the SDK. |
| `console` | For a web deployment, set `HG_CUSTOMIZATION_PYTHON` to a usable interpreter or put `python3` on the service's PATH. The check looks for the executable and reads file metadata for the Python and built frontend entry points. Check the Python environment separately if Console imports fail. |
| `storage`, `sqlite` | The service account must own its data directory (0700). Set `HG_CUSTOMIZATION_DIR` only to override the default path (`~/.local/share/harnessgrad/customization-v2`). If it does not exist, the nearest existing parent must be writable. An existing `customization.sqlite` must be an owner-only regular file without additional hard links. The check only inspects metadata and access permissions there. It opens a separate temporary database, checks that a second connection sees committed changes under WAL and removes the temporary directory. If the two filesystems differ, set `TMPDIR` to a separate writable directory on the state filesystem outside `HG_CUSTOMIZATION_DIR`. The probe does not open existing databases, WAL files or the service descriptor. A passing probe cannot confirm the [database formats](recovery.md#database-formats). |
| `utilities`, `sandbox` | The check verifies the Linux paths used by the answering harness and runs a synthetic CSV and JSON example through the service's Python analysis tool. This exercises the actual Bubblewrap namespace setup, libseccomp bootstrap and temporary filesystem. Check `HG_BWRAP_BIN`, user namespace permissions, system Python, libseccomp and analysis resource settings. Use an approved host that supports the isolation policy. |
| `codex`, `pi`, `opencode`, `deepseek-harness`, `harness` | At least one answering harness must pass its native isolated version probe. Check the shared store with `harnessgrad harness list` and `harnessgrad harness doctor`. [Install a verified fixed answering runtime](README.md#run-locally) if needed. For a custom store, set `HG_HARNESS_INSTALL_ROOT` to its root. Alternatively, point `HG_CODEX_BIN` to a native Linux Codex executable with its vendor tree intact. |
| `analysis` | Set `HG_CUSTOMIZATION_ANALYSIS_PYTHON` or `HG_CUSTOMIZATION_ANALYSIS_PACKAGES` only for a separate [analysis environment](research.md). The check repeats the isolated standard library example with that configuration and verifies the optional mount. It does not import third-party packages or test their individual dependencies. |
| `limits`, `models` | Check the configured run deadline and upload and download capacities. The checker applies saved customization settings to the launch environment. Missing customization or answer model configuration produces a warning. With both present, the checker validates thinking levels and any separate grading configuration offline. Each run also checks that its selected harness supports the answer setting. Set up models in [Console](README.md#configure-models-and-network) or supply `MODEL`, `BASE_URL` and `API_KEY` for `HG_CUSTOMIZATION_`, `HG_CUSTOMIZATION_ACTOR_` and, if using a separate grader, `HG_CUSTOMIZATION_GRADER_`. Live settings tests (`POST /api/customization/settings/test`) also honor active service outbound policies (`remoteModel`, `toolNetwork`, `research`, `hostedSearch`). |

If a version appears in `harnessgrad harness list` but is missing from the service, check the account, installation root and mode. For example, run `harnessgrad harness info opencode --mode fixed` and `harnessgrad harness doctor opencode` as the service account. OpenCode requires a native v2 release on Linux x86-64. [DeepSeek Harness](deepseek-harness.md) needs a verified Linux x86-64 package (0.3.0-rc.3, 0.3.0-rc.4 or 0.3.0-rc.5) and its matching Node runtime. Pi, OpenCode and DeepSeek Harness require a working Bubblewrap launcher. If you set `HG_BWRAP_BIN`, verify that the absolute path is executable. A successful version probe leaves trial execution, tool use and file delivery untested.

After a move, check any absolute paths in `HG_CODEX_BIN` and `HG_BWRAP_BIN`. The service can use a compatible schema 2 native runtime directly. If only the Console experiment launcher is missing that version, check its separate [local adapter](../getting-started.md#rebuild-an-experiment-adapter-offline).

The deployment target is a private Linux user process. The checker does not provision a container or register a Podman execution backend. Keep the service and files accessible only to trusted operators. Use the [launcher](README.md#run-locally) to start the service separately.

## Startup and shutdown

The launcher publishes `service.json` and dispatches [pending work](queue.md) after its private socket is listening (runs restored from a point-in-time `snapshot` [backup](backup.md) remain permanently read-only archives and never auto-dispatch). Web mode also requires confirmation from the Console child that it bound the requested loopback port. A port conflict, Python failure or a readiness pipe closed without confirmation leaves unclaimed tickets queued. Check the port and `HG_CUSTOMIZATION_PYTHON` before restarting. If the child hangs before confirming readiness, stop the launcher with SIGTERM and inspect the Python environment. A successful restart can initiate model calls.

Use a Python executable directly, or have a wrapper use `exec` and preserve file descriptor 3 for the readiness signal. The Linux Console child checks its parent and requests a termination signal if the launcher dies. Standalone Console and `--headless` do not use this handshake.

Send SIGTERM to the launcher for an orderly shutdown. The launcher pauses work and closes local API connections, including unfinished uploads, once the pause is saved. The Console child gets the local HTTP server’s keep-alive interval to exit after SIGTERM. After an interrupted submission, [look up the original request ID](recovery.md) before retrying.

## Integrate or test

A local tool can import `checkDeployment` from `src/deployment-check.ts` and call `await checkDeployment({ headless: true })`. The native availability checks run subprocesses synchronously. Run this outside latency-sensitive request handlers.

From a temporary directory outside the checkout, run `node --test "$repo/customization/test/deployment-check.test.ts"` with `repo` pointing to the absolute checkout path. The native test uses `HG_CODEX_BIN`, or both `HG_BWRAP_BIN` and `HG_HARNESS_INSTALL_ROOT`. Without either setup, only the native case is skipped.
