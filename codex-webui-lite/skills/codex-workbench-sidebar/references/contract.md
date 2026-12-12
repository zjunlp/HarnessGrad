# WebUI integration contract

## Generate and install

Run these commands from the matching `codex-webui-lite` checkout with dependencies installed. Provide a manifest JSON file and a directory of authored browser source with `domain.mjs` at its root.

```bash
node --import tsx skills/codex-workbench-sidebar/scripts/sidebar.ts generate \
  /path/to/interface.json /path/to/domain-source workbenches/my-domain
node --import tsx skills/codex-workbench-sidebar/scripts/sidebar.ts build workbenches/my-domain
node --import tsx skills/codex-workbench-sidebar/scripts/sidebar.ts verify workbenches/my-domain
node --import tsx skills/codex-workbench-sidebar/scripts/sidebar.ts qa workbenches/my-domain --out /tmp/my-domain-qa
npm run workbench:install -- workbenches/my-domain
```

`generate` expects a new output directory. It preserves authored source under `src/domain/` and inserts the bridge under `src/`. It uses Vite with relative asset URLs. `build` recompiles and checks an edited package. `verify` uses the actual installer and a temporary registry. `qa` serves the package through the real sandboxed CSP iframe and `MessageChannel` bridge in headless Chromium, validates handshake/tools/runtime errors/overflow/SVG labels/exploratory user clicks, and saves Retina PNG screenshots (`01-narrow-light.png` through `05-after-clicks.png`) plus `qa-report.json` so the author can visually inspect and iterate until production-grade. To test a separate WebUI instance, use a dedicated `CODEX_WEB_WORKBENCH_DIR` for install and launch, a separate Codex profile and free loopback port. Use the same package ID and version in the browser URL. Use the repo's install command against the target registry for delivery.

The manifest is the host's existing `domain-workbench.v1` interface. Supply `id`, `version`, `title`, and applicable `permissions`, `tools`, `results`, `artifacts`, `reads`, and `toolInstructions`. The generator supplies the format, entry and bridge version. It adds permissions for declared tool capabilities, result subscriptions and registered data reads. It opts generated mutating tools into session approval handling. The host parser in `server/workbench/manifest.ts` is authoritative. Keep each result within the host payload bounds by using pagination or summaries for large objects.

## Author the domain module

Export `async function createWorkbench(root, bridge)`. Mount the domain UI and initialize its actual engine or data store before returning. Return the editor interface below. Choose any browser framework that builds in the package and keep assets available under the installer. The starter supplies the mount point and transport.

```js
return {
  tools: {
    my_domain_inspect: async (args, { signal }) => readActualSelection(args, signal),
    my_domain_edit: {
      async prepare(args, { signal }) {
        const proposal = await prepareActualEdit(args, signal);
        return {
          preview: proposal,
          async apply({ signal }) {
            return commitActualEdit(proposal, signal);
          },
        };
      },
    },
  },
  async confirm(preview, { signal }) {
    return showDomainConfirmation(preview, signal);
  },
  onContext(context) {
    updateFromContext(context);
  },
  onConnection(connected) {
    updateToolStatus(connected);
  },
};
```

The tool names must match the manifest exactly. `read` tools are functions. For a `confirm` tool, `prepare` computes a preview and target without mutations, and `apply` verifies the target revision at commit and performs the write. Return the real engine result. `confirm` shows the relevant domain preview, resolves to a boolean and dismisses its UI when the call signal is aborted. The generated bridge checks cancellation and expiry before applying, and calls `confirm` when the host requires it. Full Access goes through the same revision-checked `apply`. Read back the object after an interrupted commit before proposing a retry. The host enforces Plan mode. For a result-driven workbench, return the context and connection callbacks the UI uses.

Use these bridge methods in the domain module.

- `insertDraft(text)` fills the host composer and resolves to whether insertion was accepted. Enable it when `context.draftAvailable` is true and declare `draft:insert`.
- `read(name, query)` calls an existing named host data reader declared in the manifest. Look at `server/index.ts` before choosing a reader name. For a new backend, implement and verify a scoped adapter rather than assuming a plugin can call an arbitrary local service.
- Built-in host map & satellite proxies (strictly allowlisted, cached, CSP-safe under `img-src 'self'` without relaxing iframe sandboxing):
  - Declare `"map.tiles"` in `plugin.json` `reads` (with `"data:read"` permission) to load real Web Mercator map tiles inside `leaflet` via relative URLs `./tiles/{style}/{z}/{x}/{y}.png`, where `style` is one of `ocean` (Esri World Ocean Base), `ocean-ref` (Esri World Ocean Reference labels), `light` (CARTO Voyager), `dark` (CARTO Dark Matter), or `satellite` (Esri World Imagery). Always bundle a lightweight real Natural Earth GeoJSON/vector fallback layer underneath for offline/sandbox resilience (`errorTileUrl` set to a 1×1 transparent GIF).
  - Declare `"satellite.goes"` in `plugin.json` `reads` to load live NOAA/NESDIS GOES-19/18 satellite imagery via `./satellite/goes/{sector}/{band}.jpg` (`sector`: `taw | ga | eus | tpw`; `band`: `GEOCOLOR | 13 | 08 | 02`), with a clean offline status fallback when `onerror` fires.
- `setToolAvailability(boolean)` publishes readiness changes when an attached editor comes online or disconnects. Initial tool registration waits for `createWorkbench` to complete.
- `close()` collapses the workbench through the host. Editor state remains available while collapsed.

The host context carries theme, draft availability, the permitted thread ID, subscribed tool results and named JSON artifacts. The generated bridge sets `document.documentElement.dataset.theme`. For a service-produced result, render the real result shapes from `onContext` and include object IDs in follow-up drafts.

## Runtime boundaries and verification

- `domain-workbench.v1` is the WebUI package. HarnessGrad's `harnessgrad.plugin.v1` can package tooling and a static workbench separately. The Codex App Server profile supplies the agent, MCP tools and skills. Point that profile at the relevant candidate configuration or connect the real runtime through an existing supported adapter.
- Serve the plugin through WebUI's sandboxed iframe. The host handshake and MessagePort are implemented in `src/workbench/WorkbenchFrame.tsx`. The binding and approval policy live in `server/workbench/tools.ts`. Native runtimes use scoped host endpoints, as in Blender, and the live command registry supplies the domain behaviors.
- Test both directions with the actual model request carrying the dynamic tool schemas. You can reuse HarnessGrad's `tools/diagnostics/personal_codex_fixture.py` for a local scripted Responses endpoint. Record the model-visible tool call, actual tool receipt, domain state before and after, and what the user sees. Test using disposable inputs. Use browser automation to confirm selection, approval, cancellation and hidden-panel behavior where applicable.
