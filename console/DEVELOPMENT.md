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
| [`domain/`](domain/) | Domain run creation, detached controls and aggregate status. The canonical workflow owns initialization, execution, scoring and acceptance. |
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

## State and process ownership

`ListCache` alone owns cached rows, timestamp and lock. Root/live changes become
visible at the existing force/TTL refresh boundary. `ExplainCache` alone owns its
memory, recency order, lock and optional disk cache. Each server module creates
one instance of each; separately spec-loaded apps have independent caches.

`SettingsStore` keeps the existing merge precedence, legacy aliases, JSON format
and direct write followed by chmod. It is not an atomic-write protocol. UI
serialization uses its redacted projection. Endpoint probing is explicit and is
not part of launch preview or validation.

Launch preflight checks shared capacity without reserving a run namespace or
creating a lease. For external harnesses, the launcher reads the installation
store used by `harnessgrad harness install`. Set
`HG_CONSOLE_HARNESS_INSTALL_ROOT` on the Console server if installations use a
custom `--install-root`. The version selector defaults to the highest usable
verified installation in the selected mode. Unverified versions require an
explicit selection. A successful preview pins the installed source and runtime
for the launch request.

For OpenCode v2 fixed mode, Console prefers the registered install, then the
architecture-specific release directory. It can also use an older npm
installation with its original receipt and package lock.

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
