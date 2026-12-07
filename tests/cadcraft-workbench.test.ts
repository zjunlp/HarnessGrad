import assert from "node:assert/strict";
import test from "node:test";
import { applyPlan, parsePlan, toCommand } from "../workbenches/cadcraft/src/model.mjs";
import { resolveCommand, searchCommands } from "../workbenches/cadcraft/src/commands.mjs";
import { latestArtifacts } from "../src/workbench/result.js";
import type { UiItem } from "../src/types.js";

const context = {
  index: 0,
  title: "Drawing1",
  path: null,
  revision: 2,
  space: "Model",
  layer: "0",
};
const request = "draft-id";
const raw = {
  request,
  summary: "Draw test shape",
  operations: [
    {
      kind: "rectangle",
      points: [
        [0, 0],
        [10, 20],
      ],
    },
    { kind: "circle", center: [5, 5], radius: 3 },
  ],
};

test("registered CAD commands support new native edits without a per-command adapter", () => {
  const catalog = [
    { id: "properties", label: "Properties", enabled: true, params: "{handle}" },
    { id: "properties.set", label: "Set Properties", enabled: true, params: "{handle,radius}" },
    {
      id: "rotate",
      label: "Rotate",
      enabled: true,
      params: "{handles,base,angle}",
      aliases: ["ro"],
    },
    { id: "open", label: "Open", enabled: true, params: "{path}", menu: ["File"] },
    { id: "lisp", label: "Lisp", enabled: true, params: "{source}", aliases: ["eval"] },
  ];
  assert.equal(searchCommands(catalog, { query: "properties", limit: 1 }).nextOffset, 1);
  assert.equal(searchCommands(catalog, { access: "confirm" }).count, 2);
  assert.equal(resolveCommand(catalog, "RO", "confirm").id, "rotate");
  assert.throws(() => resolveCommand(catalog, "rotate", "read"), /修改审批/);
  assert.throws(() => resolveCommand(catalog, "open", "confirm"), /界面/);
  assert.throws(() => resolveCommand(catalog, "eval", "confirm"), /界面/);
});

test("CAD plans are scoped to the draft request and contain only validated geometry", () => {
  assert.deepEqual(toCommand(parsePlan(raw, request).operations[0]), [
    "rectang",
    { p1: [0, 0], p2: [10, 20] },
  ]);
  assert.throws(() => parsePlan(raw, "elsewhere"), /当前请求/);
  assert.throws(
    () => parsePlan({ ...raw, operations: [{ kind: "open", path: "/arbitrary" }] }, request),
    /不支持/,
  );
  assert.throws(
    () =>
      parsePlan(
        {
          ...raw,
          operations: [
            {
              kind: "line",
              points: [
                [0, 0],
                [1e30, 3],
              ],
            },
          ],
        },
        request,
      ),
    /无效/,
  );
});

test("a CAD approval checks the drawing revision and rolls back a partial undo group", async () => {
  const plan = parsePlan(raw, request);
  const calls: [string, unknown][] = [];
  const editor = {
    async execute(command: string, args: unknown) {
      calls.push([command, args]);
      if (command === "getvar") return { value: 1 };
      if (command === "circle") throw new Error("rejected");
    },
  };
  await assert.rejects(
    applyPlan(editor, plan, context, async () => ({ ...context, revision: 3 })),
    /图纸/,
  );
  assert.equal(calls.length, 0);
  await assert.rejects(
    applyPlan(editor, plan, context, async () => context),
    /rejected/,
  );
  assert.deepEqual(
    calls.map(([command]) => command),
    ["getvar", "undo", "rectang", "circle", "undo", "undo"],
  );
  assert.deepEqual(calls.at(-1), ["undo", { count: 1 }]);
});

test("sandboxed workbenches receive only named JSON artifacts from completed answers", () => {
  const answer = (
    id: string,
    text: string,
    phase: "final_answer" | "commentary" = "final_answer",
    streaming = false,
  ): UiItem => ({
    id,
    type: "assistant_message",
    text,
    streaming,
    phase,
  });
  const data = `\`\`\`cadcraft-plan\n${JSON.stringify(raw)}\n\`\`\``;
  const items: UiItem[] = [
    { id: "user", type: "user_message", text: data },
    answer("final", data + "\n\n```other\n{}\n```"),
    answer("draft", data, "commentary"),
    answer("streaming", data, "final_answer", true),
  ];
  assert.deepEqual(latestArtifacts(items, ["cadcraft-plan"]), [
    { id: "final:cadcraft-plan", format: "cadcraft-plan", data: raw },
  ]);
  assert.deepEqual(
    latestArtifacts(
      [...items, { id: "next", type: "user_message", text: data }],
      ["cadcraft-plan"],
    ),
    [],
  );
  assert.deepEqual(latestArtifacts(items, ["another"]), []);
});
