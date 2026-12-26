import assert from "node:assert/strict";
import test from "node:test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultUploadLimits } from "../server/upload-limits";
import { Composer } from "../src/components/Composer";
import { DeliveryDetails } from "../src/components/DeliveryDetails";
import { FileDrawer } from "../src/components/FileDrawer";
import { SettingsDrawer } from "../src/components/SettingsDrawer";
import { conversationFile } from "../src/workspace-links";

const delivery = {
  runRef: "abc0123",
  components: ["invoice-reader", "<ledger-check>"],
  sha256: "ab123456".repeat(8),
  model: "fixture-model",
  harnessVersion: "0.165.0",
};
const workspace = "/projects/one";
const noop = () => {};
const composerProps: ComponentProps<typeof Composer> = {
  running: false,
  submissionReceipts: new Map(),
  uploadLimit: defaultUploadLimits.attachments,
  draftKey: "draft",
  disabled: false,
  send: async () => true,
  stop: noop,
  models: [
    {
      id: "other-model",
      model: "other-model",
      displayName: "other-model",
      isDefault: true,
      description: "Example",
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Example" }],
    },
  ],
  model: "other-model",
  effort: "",
  permission: "ask",
  workspace,
  threadUsage: null,
  compaction: null,
  onModel: noop,
  onEffort: noop,
  onChooseWorkspace: noop,
  onPermission: noop,
  mode: "default",
  onMode: noop,
  onAnswerQuestion: noop,
  onReviewApproval: noop,
};

test("project composer uses the installed delivery and keeps chat and attachments available", () => {
  const project = renderToStaticMarkup(createElement(Composer, { ...composerProps, delivery }));
  assert.match(project, /invoice-reader/);
  assert.match(project, /delivery-summary[^]*?#abc0123/);
  assert.match(project, /Console 项目历史中的运行编号[^]*?#abc0123/);
  assert.match(project, /&lt;ledger-check&gt;/);
  assert.match(project, /Codex 0\.165\.0/);
  assert.match(project, /只加载交付包中的组件，未接入定制时的任务环境、凭据或外部服务/);
  assert.ok(project.includes(delivery.sha256));
  assert.ok(project.includes(workspace));
  assert.ok(project.includes(delivery.model));
  assert.match(project, /共用项目文件[^]*?中断任务会保留已写入/);
  assert.match(project, /会话文件[^]*?可编辑副本[^]*?内容不同时请先更名/);
  assert.match(project, /Codex 工作目录[^]*?\/work/);
  assert.match(project, /模型入口可能转发数据[^]*?敏感信息/);
  assert.doesNotMatch(project, /other-model|workspace-trigger|composer-picker/);
  assert.match(project, /attachment-input/);
  assert.match(project, /textarea/);
  assert.match(project, /aria-label="发送"/);
  assert.doesNotMatch(project, /delivery-evaluation|候选第|起始版未测/);
  const standalone = renderToStaticMarkup(createElement(Composer, composerProps));
  assert.match(standalone, /Change working folder/);
  assert.match(standalone, /Permission for all sessions/);
  assert.match(standalone, /Reasoning effort/);
  assert.match(standalone, /other-model/);
  assert.doesNotMatch(standalone, /delivery-summary/);
});

test("candidate use remains visible independently of replacement and automatic first-answer counts", () => {
  const counts = {
    version: 3,
    passed: 2,
    failed: 1,
    unverified: 4,
    missing: 5,
    ready: 1,
    reviewed: 3,
    hold: 2,
    open: 6,
    repeats: 6,
    original: 0,
  };
  for (const [reuse, useLabel, replacement, decision] of [
    ["trial", "有限试用", "retain", "建议保留起始版"],
    ["use", "按条件使用", "split", "按条件分用两版"],
    ["avoid", "暂不使用", "undecided", "换版未定"],
    ["undecided", "后续使用未定", "replace", "建议换用候选版"],
  ] as const) {
    const evaluation = {
      ...counts,
      reuse,
      replacement,
      ...(replacement === "split" && { reviewedPairs: 2, original: 7 }),
    };
    const html = renderToStaticMarkup(
      createElement(Composer, { ...composerProps, delivery: { ...delivery, evaluation } }),
    );
    const [summary, dialog] = html.split('<dialog class="delivery-dialog"');
    const caution = reuse === "avoid" ? "" : " · 有未通过项，请核对条件";
    assert.ok(summary.includes(`<strong>候选第 3 版 · ${useLabel}${caution}</strong>`));
    assert.ok(summary.includes("#abc0123"));
    assert.ok(dialog.includes(`<dt>使用意见</dt><dd>${useLabel}</dd>`));
    assert.ok(dialog.includes(`<dt>换版意见</dt><dd>${decision}`));
    assert.match(dialog, /本批首答的使用建议[^]*可用 4 · 暂缓 2 · 未确认 6/);
    assert.match(dialog, /候选版首答的系统判定[^]*系统通过 2 · 未通过 1 · 未核实 4 · 缺测 5/);
    assert.match(dialog, /未核实的首答中有 3 份经验收者复核后建议可用，不计入系统通过/);
    assert.match(dialog, /候选版复测 6 条/);
    assert.match(dialog, /使用条件和适用范围请查看 Console 中的验收报告/);
    if (replacement === "split") {
      assert.match(dialog, /换版建议中有 2 组同题对照经验收者补核，不计入系统自动判定。/);
      assert.match(dialog, /起始版记录 7 条/);
    } else {
      assert.doesNotMatch(dialog, /同题对照/);
      assert.match(dialog, /起始版未测/);
    }
  }
});

test("delivery cautions separate first answers, retests and the recommended original", () => {
  type Evaluation = NonNullable<ComponentProps<typeof DeliveryDetails>["delivery"]["evaluation"]>;
  const render = (changes: Partial<Evaluation>) => {
    const evaluation: Evaluation = {
      version: 1,
      reuse: "use",
      replacement: "undecided",
      passed: 1,
      failed: 0,
      unverified: 0,
      missing: 0,
      ready: 1,
      reviewed: 0,
      hold: 0,
      open: 0,
      repeats: 6,
      original: 3,
      ...changes,
    };
    return renderToStaticMarkup(
      createElement(DeliveryDetails, {
        delivery: { ...delivery, evaluation },
        workspace,
      }),
    ).split('<dialog class="delivery-dialog"');
  };
  const [changed, changedDetails] = render({ historical: "changed" });
  assert.match(changed, /历史结果 · 答题配置已变化/);
  assert.match(changedDetails, /历史结果 · 答题配置已变化/);
  assert.match(render({ historical: "unknown" })[0], /历史结果 · 答题配置一致性未核实/);
  const [old, oldDetails] = render({});
  assert.match(old, /<strong>候选第 1 版 · 按条件使用<\/strong>/);
  assert.doesNotMatch(oldDetails, /使用前核对适用条件|起始版使用意见/);
  // A passing first answer still needs a caution if a retest failed.
  const [summary, details] = render({
    repeatFailed: 1,
    repeatUnverified: 2,
    repeatMissing: 3,
    originalFailed: 2,
  });
  assert.match(summary, /有未通过项，请核对条件/);
  assert.match(details, /候选版复测 · 未通过 1 · 未核实 2 · 缺测 3/);
  assert.match(details, /系统通过 1 · 未通过 0/);
  assert.doesNotMatch(details, /起始版 · 未通过|候选版首答 ·/);
  // An original-only recommendation must not inherit candidate failures.
  const [baseline, baselineDetails] = render({
    originalReuse: "trial",
    reuse: "avoid",
    repeatFailed: 2,
    originalMissing: 1,
  });
  assert.match(baseline, /起始版有缺测项，请核对条件/);
  assert.match(baselineDetails, /起始版使用意见<\/dt><dd>有限试用/);
  assert.match(baselineDetails, /起始版 · 缺测 1/);
  assert.doesNotMatch(baselineDetails, /候选版复测 ·|起始版 · 未通过/);
  assert.match(render({ repeatUnverified: 1 })[0], /有未核实项，请核对条件/);
  for (const replacement of ["retain", "replace", "split", "undecided"] as const) {
    const [button, dialog] = render({
      reuse: "undecided",
      replacement,
      repeatFailed: 1,
      originalFailed: 1,
      originalUnverified: 1,
      originalMissing: 1,
    });
    assert.equal(button.includes("有未通过项"), replacement !== "undecided");
    assert.equal(
      dialog.includes("候选版复测 · 未通过 1"),
      replacement === "replace" || replacement === "split",
    );
    assert.equal(
      dialog.includes("起始版 · 未通过 1 · 未核实 1 · 缺测 1"),
      replacement === "retain" || replacement === "split",
    );
  }
});

test("project file drawer keeps both file scopes without a folder picker", () => {
  const unused = async (): Promise<never> => {
    throw new Error("unexpected file request");
  };
  const props: ComponentProps<typeof FileDrawer> = {
    workspace,
    scope: "workspace",
    projectOnly: true,
    chooseWorkspace: noop,
    onScopeChange: noop,
    sessionRoot: "/sessions/thread",
    threadId: "thread",
    close: noop,
    load: unused,
    read: unused,
    write: unused,
    upload: unused,
    uploadLimit: defaultUploadLimits.files,
    create: unused,
    remove: unused,
    search: unused,
  };
  const project = renderToStaticMarkup(createElement(FileDrawer, props));
  assert.match(project, /project-files-tab/);
  assert.match(project, /session-files-tab/);
  assert.match(project, /upload-button/);
  assert.match(project, /\/work[^]*?共用这些文件/);
  const session = renderToStaticMarkup(createElement(FileDrawer, { ...props, scope: "thread" }));
  assert.match(
    session,
    /只存放在本会话[^]*?编辑附件副本[^]*?原件从对应消息下载[^]*?上传到项目文件/,
  );
  for (const scope of ["thread", "workspace"] as const) {
    const readOnly = renderToStaticMarkup(
      createElement(FileDrawer, { ...props, scope, readOnly: true }),
    );
    assert.match(readOnly, /下载/);
    assert.equal(readOnly.match(/role="tab"/g)?.length, 2);
    assert.doesNotMatch(readOnly, /upload-button|New file|attachment-input/);
  }
  assert.doesNotMatch(project, /Browse other folders/);
  const standalone = renderToStaticMarkup(
    createElement(FileDrawer, { ...props, projectOnly: false }),
  );
  assert.match(standalone, /Browse other folders/);
});

test("project responses link project and session files without offering local downloads", () => {
  const session = "/sessions/thread";
  const resolve = (href: string) => conversationFile(href, workspace, session, [], true);
  assert.equal(resolve(workspace + "/notes.txt")?.scope, "workspace");
  assert.equal(resolve(session + "/notes.txt")?.scope, "thread");
  for (const href of ["/projects/two/file", "../two/file", "file:///outside/file"]) {
    assert.equal(resolve(href)?.unavailable, true);
    assert.equal(conversationFile(href, workspace, session)?.scope, "local");
  }
});

test("delivery settings leave runtime control to Console and guide disconnected users back", () => {
  const settings: ComponentProps<typeof SettingsDrawer> = {
    close: noop,
    meta: { delivery, workspace, codexStatus: "ready", basePath: "/private-token" },
    connected: true,
    resources: null,
    account: null,
    threadUsage: null,
    active: false,
    notifications: {
      status: "default",
      requesting: false,
      error: "",
      requestPermission: async () => {},
      sendTest: noop,
      clearError: noop,
    },
    theme: "system",
    changeTheme: noop,
    runtimeAction: noop,
  };
  const online = renderToStaticMarkup(createElement(SettingsDrawer, settings));
  assert.doesNotMatch(online, /runtime-actions|Account usage|private-token|重新打开工作台/);
  const offline = renderToStaticMarkup(
    createElement(SettingsDrawer, { ...settings, connected: false }),
  );
  assert.match(offline, /返回 Console，重新打开工作台/);
  assert.doesNotMatch(offline, /runtime-actions|>Live<|>ready</);
  const standalone = renderToStaticMarkup(
    createElement(SettingsDrawer, { ...settings, meta: { codexStatus: "stopped" } }),
  );
  assert.match(standalone, /runtime-actions/);
  assert.match(standalone, /Restart/);
});

test("offline project drafts stay selectable and inactive tasks cannot be interrupted", () => {
  const html = renderToStaticMarkup(
    createElement(Composer, {
      ...composerProps,
      delivery,
      offline: true,
      disabled: true,
      running: true,
    }),
  );
  assert.match(html, /<textarea[^>]*readOnly/i);
  assert.match(html, /<button class="send stop"[^>]*disabled/);
});

test("delivery links accept /work and original project paths without changing standalone links", () => {
  const resolve = (href: string) => conversationFile(href, workspace, "/sessions/thread", [], true);
  for (const href of [
    "/work/docs/file%20name.txt",
    "file:///work/docs/file%20name.txt",
    "/work/docs/file%20name.txt:3:7",
    workspace + "/docs/file%20name.txt",
    "docs/file%20name.txt",
  ]) {
    const file = resolve(href);
    assert.equal(file?.scope, "workspace");
    assert.equal(file?.path, "docs/file name.txt");
  }
  for (const href of ["/work/../other", "/work/%2e%2e/other", "/work-old/file", "/work/"])
    assert.equal(resolve(href)?.unavailable, true);
  assert.equal(conversationFile("/work/notes.txt", workspace, "")?.scope, "local");
  assert.equal(
    conversationFile("/work/chat/a", workspace, "/work/chat", [], true)?.scope,
    "thread",
  );
});

test("a read-only conversation keeps a download notice and cannot send a new turn", () => {
  const html = renderToStaticMarkup(
    createElement(Composer, { ...composerProps, delivery, readOnly: true }),
  );
  assert.match(html, /role="status"[^>]*>[^<]*下载/);
  assert.doesNotMatch(html, /textarea|attachment-input|aria-label="发送"/);
});
