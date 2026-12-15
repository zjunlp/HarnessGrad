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

For a Codex project with local MCP services, check that the selected Bubblewrap supports `--disable-userns`. The isolated service needs a system Python installation under `/usr/lib` and `libseccomp.so.2`. The UTC example requires Python 3.10 or newer. The exported configuration resolves `bwrap` on the recipient's PATH. Follow the [delivery checks](DELIVERY.md) on the destination machine as well.

| Check | How to interpret and resolve it |
| --- | --- |
| `host`, `dependencies` | Check the OS and Node version. Resolve service runtime dependencies and compare their package versions with the checkout. If Node cannot load TypeScript or `node:sqlite`, select the supported Node version before retrying. |
| `planner` | Set `HG_CUSTOMIZATION_PI_BIN` to the absolute npm installation path ending in `node_modules/.bin/pi`. The check resolves symlinks and verifies the executable, package identity, version 1.10.0 and readable SDK entry. It does not import the SDK. |
| `console` | For a web deployment, set `HG_CUSTOMIZATION_PYTHON` to a usable interpreter or put `python3` on the service's PATH. The check looks for the executable and reads file metadata for the Python and built frontend entry points. Check the Python environment separately if Console imports fail. |
| `storage`, `sqlite` | Use a private `HG_CUSTOMIZATION_DIR` owned by the service account with mode 0700. If it does not exist, the nearest existing parent must be writable. An existing `customization.sqlite` must be an owner-only regular file without additional hard links. The check only inspects metadata and access permissions there. It opens a separate temporary database, checks that a second connection sees committed changes under WAL and removes the temporary directory. If the two filesystems differ, set `TMPDIR` to a separate writable directory on the state filesystem outside `HG_CUSTOMIZATION_DIR`. No existing database, WAL or service descriptor is opened. |
| `utilities`, `sandbox` | The check verifies the Linux paths used by the answering harness and runs a synthetic CSV and JSON example through the service's Python analysis tool. This exercises the actual Bubblewrap namespace setup, libseccomp bootstrap and temporary filesystem. Check `HG_BWRAP_BIN`, user namespace permissions, system Python, libseccomp and analysis resource settings. Use an approved host that supports the isolation policy. |
| `codex`, `pi`, `harness` | At least one answering harness must pass its native isolated version probe. Set `HG_CONSOLE_HARNESS_INSTALL_ROOT` to a directory containing installation receipts, or `HG_CODEX_BIN` to a native Linux Codex executable with its vendor tree intact. A Pi-only host also needs an explicit absolute `HG_BWRAP_BIN` for Python analysis. The planner npm package does not register an answering harness. |
| `analysis` | Set `HG_CUSTOMIZATION_ANALYSIS_PYTHON` or `HG_CUSTOMIZATION_ANALYSIS_PACKAGES` only for a separate [analysis environment](RESEARCH.md). The check repeats the isolated standard library example with that configuration and verifies the optional mount. It does not import third-party packages or test their individual dependencies. |
| `limits`, `models` | Check the configured run deadline and upload and download capacities. The checker applies saved customization settings to the launch environment. Missing model configuration produces a warning. Set up both models in [Console](README.md#configure-models-and-network) or supply `MODEL`, `BASE_URL` and `API_KEY` for both the `HG_CUSTOMIZATION_` and `HG_CUSTOMIZATION_ACTOR_` prefixes before a live run. |

The deployment target is a private Linux user process. The checker does not provision a container or register a Podman execution backend. Keep the service and files accessible only to trusted operators. Use the [launcher](README.md#run-locally) to start the service separately.

## Startup and shutdown

The launcher publishes `service.json` and dispatches [pending work](QUEUE.md) after its private socket is listening. Web mode also requires confirmation from the Console child that it bound the requested loopback port. A port conflict, Python failure or a readiness pipe closed without confirmation leaves unclaimed tickets queued. Check the port and `HG_CUSTOMIZATION_PYTHON` before restarting. If the child hangs before confirming readiness, stop the launcher with SIGTERM and inspect the Python environment. A successful restart can initiate model calls.

Use a Python executable directly, or have a wrapper use `exec` and preserve file descriptor 3 for the readiness signal. The Linux Console child checks its parent and requests a termination signal if the launcher dies. Standalone Console and `--headless` do not use this handshake.

Send SIGTERM to the launcher for an orderly shutdown. The launcher pauses work and closes local API connections, including unfinished uploads, once the pause is saved. The Console child gets the local HTTP server’s keep-alive interval to exit after SIGTERM. After an interrupted submission, [look up the original request ID](RECOVERY.md) before retrying.

## Integrate or test

A local tool can import `checkDeployment` from `src/deployment-check.ts` and call `await checkDeployment({ headless: true })`. The native availability checks run subprocesses synchronously. Run this outside latency-sensitive request handlers.

From a temporary directory outside the checkout, run `node --test "$repo/customization/test/deployment-check.test.ts"` with `repo` pointing to the absolute checkout path. The native test uses `HG_CODEX_BIN`, or both `HG_BWRAP_BIN` and `HG_CONSOLE_HARNESS_INSTALL_ROOT`. Without either setup, only the native case is skipped.
