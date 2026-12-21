---
name: codex-workbench-sidebar
description: Generate or upgrade the right-hand Workbench plugin for codex-webui-lite from a HarnessGrad candidate, MCP service, or native editor. Use when the user wants a domain sidebar whose objects can be inspected or edited by the Codex agent in the same session.
---

# Codex Workbench Sidebar

Deliver a working `domain-workbench.v1` package and proof that the chat and sidebar operate on the same domain object. Use the host's composer, session binding and permission policy. The domain workflow determines the interface and interactions.

## Deliver to the HarnessGrad Console

In this repository the host is `customization/workbench`. Run commands there. Use the public delivery report, approved component contracts and a disposable project. Never ingest hidden test cases, credentials or private evidence. Use the verified lightweight ZIP digest from `archiveSha256`. The TypeScript customization service launches a separate Codex app-server for each project.

For a new UI run `npm run sidebar:deliver -- SPEC SOURCE_DIR NEW_PACKAGE_DIR ARCHIVE_SHA256`. For an existing built package run `npm run sidebar:publish -- PACKAGE_DIR ARCHIVE_SHA256`. Omitting the digest in the latter command only adds the UI to the delivery selector. Use the operator's HG_SIDEBAR_DIR when configured. Record the returned key, UI digest and delivery digest. In Console, open the delivery in a new chat and run the checks below. Direct sidebar edits are a separate launch option. Never elevate the terminal to enable them. A standalone personal installation cannot bind a Console project.

## Discover the workflow

- Locate the intended HarnessGrad candidate, installed MCP service, or editor. For a standalone candidate read its `harness.json`, selected skills, tool manifest and representative validation tasks. Use actual registered tool names and probe representative calls against a disposable object. Confirm the wire shape, IDs and revision or other concurrency marker.
- Determine who owns the work object. For an editor in the iframe, expose live state as Codex dynamic tools. For a service the agent already calls through MCP, subscribe to the structured result and ground follow-ups in its IDs. If the service also supports edits, make the UI and agent use the same service instance and verify a write and readback. A standalone HarnessGrad runner needs a real runtime adapter before it can serve the WebUI conversation.
- Choose the primary user task and its surface. A scene may need a viewport and object tree, a workbook a selectable grid and formula diff, a document a reader with exact anchors. Add interactions that help that task, including file import, direct manipulation or plots where relevant. A selection action can prefill the host composer with the object ID and context. Use real inputs or show an actionable empty state.

## Generate the package

1. Locate the WebUI host and take the last confirmed tool schemas and permissions from that host. Read [the bridge and generation contract](references/contract.md). Existing `workbenches/cadcraft`, `workbenches/blender` and `workbenches/ocean` show browser state, native runtime and MCP results respectively.
2. Author the domain view and data adapter. Keep the editable object and its revision shared by user interactions and tool handlers. For browser-owned editors, derive the tool set from the supported commands. A discover-and-execute pair can expose a large native command registry from the first turn. Use the allowed command schemas and real execution receipts.
3. For a new plugin, write the native manifest fields and the domain module, then run `sidebar.ts generate` from the WebUI root. It generates the shared bridge, builds `dist/` and verifies the package with the host installer. For an existing plugin, keep its implementation and use the verified host protocol. Bump its version when built content changes. Declare compatible replacements only when the registered tools and permissions stay compatible.

## Verify the closed loop

- Install the generated package into an isolated registry and open the real WebUI with `?workbench=ID@VERSION`. Use a fresh Codex thread for a new tool schema. Verify that the domain editor is ready, the tools are registered, and a user selection enters the actual composer. A deterministic model endpoint can request the tools through the real App Server.
- Verify a normal chat turn reads the currently selected object. For edit-capable domains, verify one edit reaches the **same object**, updates the visible state and returns the actual result to Codex. Exercise rejection, a stale target, and Full Access direct execution as applicable. Collapse and reopen the sidebar during a read or confirmation. Check the primary workflow at desktop and narrow sidebar widths.
- Report the package path, verified capabilities and any missing runtime connection. An install receipt or a rendered screenshot alone establishes only packaging or rendering. Install into the user's live WebUI when that is part of the request.
