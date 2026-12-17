# Console ownership and boundaries

`server.py` selects configured paths, binds public compatibility delegates to
explicit service capabilities, and owns the loopback listener and app lifetime.
Package/module startup, direct-file CLI and arbitrary-name spec loading are
supported. No service imports the server to recover configuration or state.

| Directory | Responsibility |
| --- | --- |
| [`web/`](web/) | HTTP transport, origin and framing guards, routing, submission wire handling and static files. Routes receive service capabilities from `server.py`. |
| [`runs/`](runs/) | Record and snapshot loading, run and round history, traces, comparisons, health, evidence export and explanations. |
| [`experiments/`](experiments/) | Launch options, method and baseline catalogues, custom methods, preflight, detached launch and logs. |
| [`harness/`](harness/) | Candidate storage, round recovery, trial runs, workbench edits and assistant protocols. |
| [`customization/`](customization/) | Proxies `/api/customization/` to the [customization service](../customization/) over a private Unix socket. The service owns execution, scoring and acceptance. |
| [`submission/`](submission/) | Submission service lifecycle and environment, durable admission, queue, quotas, retention and driver handoff. |
| [`common/`](common/) | Endpoint settings, resolved path containment and serialization. |
| [`frontend/`](frontend/) | React and TypeScript Console. Pages own their UI, and the shared shell owns navigation and preferences. Tailwind CSS v4 provides utilities and shared styles. |
| [`static/`](static/) | Vite output in `dist/` and the standalone Personal desktop assets. Python serves these files directly. |
| [`tests/`](tests/) and [`uat/`](uat/) | Personal JavaScript unit tests and Console acceptance checks. Run the Node suite with `node --test console/tests/*.test.js` from the repository root. |

## Frontend development

From the checkout root, use Node.js 22.12 or newer to rebuild the assets.

```bash
npm --prefix console/frontend ci --ignore-scripts
npm --prefix console/frontend run build
python3 console/server.py --port 4460
```

`npm --prefix console/frontend run dev` watches frontend sources and writes the
same static output. Refresh the browser after a rebuild. Both workflows keep
requests on the Python Console's origin. TypeScript checking runs with the
production build and can also run on its own with `npm --prefix console/frontend
run typecheck`.

Commit changes to generated `console/static/dist/` together with frontend changes
so a checkout or wheel can start without Node or an npm install. The build
includes the bundled dependencies' license notices. Wheel resources are declared
in [`pyproject.toml`](../pyproject.toml). The HTTP transport serves the single app
at the existing page paths, including `/domain.html`, `/trace.html` and
`/harness.html`. Legacy editor URLs with `mode=build` open the same editor.
The browser keeps hash routes such as `/#/runs` and
`/#/version`. Personal's standalone entry retains its separate assets and service.

Use the shared `Tooltip` for short contextual hints, `Popover` for
interactive floating panels, and `SplitPane` for resizable workspaces.
`useResource` and `usePollingResource` provide shared read, retry and
cancellation behavior. Keep mutations and their acknowledgement handling in
the feature that owns them. Shell chrome, settings and command dialog styles
each have their own stylesheet.

### Desktop visual regression

The browser tests use fixture responses and the built Console bundle. With
pytest, Playwright and its Chromium installed, run the desktop checks from the
checkout root.

```bash
python -m pytest tests/quality/test_console_ux_browser.py
```

The page matrix checks light, dark and ink themes in compact and spacious
density at 1152×900 and 1800×900. It checks horizontal overflow on Runs, Edit
Harness, Plugins, a customization run and Launch, and viewport bounds for the
plugin drawer, Launch select popup, Settings and command palette.

For pixel comparisons, capture reference PNGs for the selected theme, density
and width combinations from the design you want to preserve. Run both commands
with the same Playwright/Chromium version and system fonts. The comparison
allows one level of variation per color channel for Chromium compositing.
Save the reference directory outside the checkout so the PNGs stay local.

```bash
export HG_CONSOLE_VISUAL_BASELINE_DIR="$(mktemp -d)"
HG_CONSOLE_VISUAL_UPDATE=1 python -m pytest tests/quality/test_console_ux_browser.py -k desktop_page_visual_matrix
python -m pytest tests/quality/test_console_ux_browser.py -k desktop_page_visual_matrix
```

After making changes, rebuild the Console bundle and rerun the second test
command using the same baseline directory. A mismatch gives the old and current
file paths. Review the images before refreshing the references.

## State and process ownership

`ListCache` alone owns cached rows, timestamp and lock. Root/live changes become
visible at the existing force/TTL refresh boundary. `ExplainCache` alone owns its
memory, recency order, lock and optional disk cache. Each server module creates
one instance of each; separately spec-loaded apps have independent caches.

`SettingsStore` merges role-specific settings under a lock and replaces the
private JSON file atomically. Its redacted projection serves the UI. The
[customization launcher](../docs/customization/README.md#run-locally) starts
both the Node.js service and Console. Open `/domain.html` to customize a harness
and `/plugins.html` to browse its components. A standalone Python Console
returns HTTP 503 for customization requests and can still serve the independent
package browser at `/plugins.html?library=standalone`. The Node.js service
manages model and network overrides in `HG_CUSTOMIZATION_DIR/settings.json`.
Model tests require an explicit request.

Launch preflight checks shared capacity without reserving a run namespace or
creating a lease. For external harnesses, the launcher reads the installation
store used by `harnessgrad harness install`. Set `HG_HARNESS_INSTALL_ROOT` on the
Console server to match a custom `--install-root`. The legacy variable
`HG_CONSOLE_HARNESS_INSTALL_ROOT` still works when the new setting is empty.
Use the same persistent `HG_HARNESS_BINDINGS_ROOT` as the installer for local
experiment adapters. A fresh runtime-only install needs a normal install to
prepare its first adapter. After moving a schema 2 installation with a sealed
template, [rebuild the adapter offline](../docs/getting-started.md#rebuild-an-experiment-adapter-offline)
under the server account before launching an experiment.

The version selector defaults to the highest usable
verified installation in the selected mode. Unverified versions require an
explicit selection. A successful preview pins the installed source and runtime
for the launch request.

For legacy OpenCode fixed installations, Console also supports the original
architecture-specific release directory and npm installations with their
original receipt and package lock.

Both OpenCode installation modes require the live solver backend. Console
resolves `HG_AGENT_OPENCODE_WIRE` using the driver's configuration precedence
and uses that value for the installation fingerprint and the child driver.
Preview again if the protocol changes before launch.

Detached launch invokes its supplied spawn port once
with the owned log handle and `start_new_session=True`. An HTTP response failure
does not retry the launch or kill the detached child. Trials instead reserve both
namespaces in an administrator-provided existing root; failed handoff or timeout
retains those identities. Driver namespace authority remains with the driver.

Candidate operations retain nofollow/descriptor-relative checks and their
trusted-root/cooperative-writer assumptions. Save publishes the complete manifest
last. Round recovery publishes a new candidate and never replaces an existing
edit. Source fingerprints establish content equality, not source authenticity.
The archive traversal deliberately keeps its fd stack and resource accounting
together.

`WorkbenchRequest.new_thread` is request-local. `ThreadStore` alone handles the
thread file and its versioned driver/binding session scopes, using file locking
and atomic replacement. The workbench owns its edit copy/helper invocation;
Codex and DSH have distinct admitted argv/response protocols. DSH has private
request-only home/pin state and no cross-request session. Unavailable drivers
are refused before copying. This does not add an assistant sandbox. See
[editor configuration and session migration](WORKBENCH.md).

Each submission backend belongs to one listener. Initialization and close are
serialized, creation after close is refused, and listener cleanup covers startup
and serving exceptions as well as interruption. Queue/retention/execution policy
stays in the canonical backend; HTTP adapters release acquired upload tokens in
`finally`.

## Compatibility and remaining responsibilities

Public server functions remain narrow, request-time bindings. Internal controls
should patch the canonical implementation owner; composition controls can patch
the public lookup, settings, chat or process capability they exercise. Prompt
text, route/header/body schemas, scorer evidence and unknown-cost semantics are
not documentation-edit surfaces.

The root still intentionally contains path selection, installed-distribution
state policy, run lookup authorization, endpoint binding and actual service
startup/shutdown. Removing those delegates would change the compatibility seam,
not complete another business extraction.

The substantial remaining owners are durable submission execution/recovery and
candidate fd publication/archive traversal. Their resource and failure protocols
matter more than splitting them to reach a line target. Workbench host isolation
and new editor-protocol implementations remain separate concerns.
