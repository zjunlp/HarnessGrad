import { lazy, Suspense, useEffect, useState, type CSSProperties, type FormEvent } from "react";
import { Copyable, Tooltip } from "../../components/primitives/Feedback";
import PageHeader from "../../components/primitives/PageHeader";
import SegmentedControl from "../../components/primitives/SegmentedControl";
import { SplitPaneHandle, usePaneSize, usePaneWorkspace } from "../../components/primitives/SplitPane";
import { useI18n } from "../../core/preferences";
import "../../components/scroll-edges.css";
import { closeOnBackdrop, useDialog } from "../../shell/useDialog";
import { candidateNamePattern, sourceName, sourceRound, suggestedName, type Document, type Patch, type Source } from "./model";
import { SourcePicker } from "./SourcePicker";
import { AssistantPanel, HistoryPanel } from "./WorkbenchPanels";
import { isEditable, useHarnessWorkspace } from "./useHarnessWorkspace";
import "./harness.css";

const DocumentEditor = lazy(() => import("./CodeEditor"));
const workspaceToggle = "btn btn--sm aria-pressed:border-[var(--accent-line)] aria-pressed:bg-accent-soft aria-pressed:text-accent-ink";

function EditorPlaceholder({ label }: { label?: string }) {
  return <div className="harness-editor grid place-items-center rounded-lg border border-line bg-panel">
    {label && <p role="status" className="text-sm text-muted">{label}</p>}
  </div>;
}

type SaveProps = {
  document: Document;
  candidates: Source[];
  onDismiss: () => void;
  onSave: (name: string) => void;
};

function SaveCandidateDialog({ document, candidates, onDismiss, onSave }: SaveProps) {
  const { t } = useI18n();
  const dialog = useDialog(true);
  const [rawName, setName] = useState(() => suggestedName(document.source, candidates));
  const name = rawName.trim();
  const valid = candidateNamePattern.test(name) && name !== "." && name !== "..";
  const taken = candidates.some((candidate) => candidate.name === name);
  const error = !valid
    ? t("Use 1–48 letters, digits, dots, underscores, or hyphens.", "名称用 1–48 个字母、数字、点、下划线或连字符。")
    : taken ? t("This candidate name is already in use.", "已有同名候选。") : "";

  function submit(event: FormEvent) {
    event.preventDefault();
    if (error) return;
    dialog.current?.close();
    onSave(name);
  }

  return (
    <dialog ref={dialog} className="harness-save-dialog card" aria-labelledby="candidate-dialog-title"
      onClose={onDismiss} onClick={closeOnBackdrop}>
      <form className="grid gap-4" onSubmit={submit}>
        <h2 id="candidate-dialog-title">{t("Save as candidate", "另存为候选")}</h2>
        <dl className="grid gap-1 rounded-lg border border-line bg-inset px-3 py-2 text-sm">
          <div className="flex flex-wrap gap-x-2">
            <dt className="text-muted">{t("Source", "来源")}</dt>
            <dd className="break-all font-mono">{sourceName(document.source, t)}</dd>
          </div>
          <div className="flex flex-wrap gap-x-2">
            <dt className="text-muted">{t("File", "文件")}</dt>
            <dd className="break-all font-mono">{document.path}</dd>
          </div>
        </dl>
        <label className="grid gap-1.5 text-sm font-medium">
          {t("Candidate name", "候选名称")}
          <input className="input font-mono" id="name" autoFocus value={rawName} spellCheck={false}
            onChange={(event) => setName(event.target.value)} aria-invalid={Boolean(error)}
            aria-describedby={error ? "candidate-name-error" : undefined} />
          <span id="candidate-name-error" aria-live="polite" className="min-h-4 text-xs font-normal text-bad">{error}</span>
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn" onClick={() => dialog.current?.close()}>{t("Cancel", "取消")}</button>
          <button type="submit" className="btn btn--primary" disabled={Boolean(error)}>{t("Save candidate", "保存候选")}</button>
        </div>
      </form>
    </dialog>
  );
}

export function HarnessPage() {
  const { t } = useI18n();
  const work = useHarnessWorkspace();
  const { workspace, width } = usePaneWorkspace<HTMLDivElement>();
  // Reserve the center document and the two 1rem separator tracks.
  const paneBudget = Math.max(416, width - 320 - 32);
  const files = usePaneSize("hg.harness.files-width", Math.min(240, Math.round(width * .13)),
    144, Math.min(320, paneBudget - 272));
  const assistant = usePaneSize("hg.harness.assistant-width", Math.min(400, Math.round(width * .25)),
    272, Math.min(520, paneBudget - files.size));
  const editor = work.editor;
  const source = editor?.source ?? null;
  const [tab, setTab] = useState<"files" | "history">("files");
  const [attached, setAttached] = useState(false);
  const [patch, setPatch] = useState<Patch | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const readOnly = work.loading || work.copying || !isEditable(editor);
  const canSave = !readOnly && !work.saving;

  useEffect(() => {
    setTab("files");
    setAttached(false);
    setPatch(null);
  }, [source?.id]);
  useEffect(() => { setShowDiff(false); }, [editor?.id]);

  const canCompare = Boolean(editor?.path && editor.text !== editor.initial);
  const hasHistory = Boolean(source && sourceRound(source));
  const editorStatus = work.error ? t(`Request failed: ${work.error}`, `请求失败：${work.error}`)
    : work.copying ? t("Copying round…", "正在复制轮次…")
    : work.loading ? t("Loading file…", "正在读取文件…")
    : work.saving ? t("Saving candidate…", "正在保存候选…")
    : !work.catalogue ? t("Loading versions…", "正在读取版本…")
    : editor?.truncated ? t("This preview is truncated and read-only.", "此文件预览已截断，仅供查看。") : "";
  const codeFallback = <EditorPlaceholder label={t("Loading editor…", "正在载入编辑器…")} />;
  function openSave() {
    if (canSave) setSaveOpen(true);
  }

  return (
    <section className="page harness-page" aria-labelledby="harness-heading">
      <PageHeader title={t("Edit Harness", "编辑 Harness")} titleId="harness-heading"
        badge={source?.kind === "builtin" && <span className="badge">{t("Read-only", "只读")}</span>}
        subtitle={<div className="flex flex-wrap items-center gap-2">
          <span>{t("Version", "版本")}</span>
          <span id="source-current" className="break-all font-mono">{source ? sourceName(source, t) : "—"}</span>
          {source?.snapshot && <span id="source-hint" className="text-xs">
            {t("Restored from", "来自快照")} <code>{source.snapshot}</code>
          </span>}
        </div>}
        actions={<>
          <span className="badge badge--warn" id="dirty" hidden={!work.dirty}>{t("Unsaved", "未保存")}</span>
          <SourcePicker catalogue={work.catalogue} current={source} copying={work.copying}
            onSource={work.chooseSource} onCopy={work.copyRound} />
          <button id="save" type="button" className="btn btn--primary" disabled={!canSave} onClick={openSave}
            aria-keyshortcuts="Control+S Meta+S" aria-busy={work.saving}>
            {t("Save as candidate", "另存为候选")}
          </button>
        </>} />

      <div ref={workspace} className="harness-workspace"
        style={{ "--harness-files-width": `${files.size}px`, "--harness-assistant-width": `${assistant.size}px` } as CSSProperties}>
        <section id="harness-files" className="card harness-files flex min-w-0 flex-col gap-3" aria-label={t("Files and history", "文件与历史")}>
          <SegmentedControl id="left-tabs" className="shrink-0" label={t("Files and history", "文件与历史")} selection={tab}>
            <button className="btn btn--sm" type="button" data-tab="files" aria-pressed={tab === "files"}
              onClick={() => setTab("files")}>{t("Files", "文件")}</button>
            <button className="btn btn--sm" type="button" id="history-tab" data-tab="history" aria-pressed={tab === "history"}
              disabled={!hasHistory} onClick={() => setTab("history")}>{t("History", "历史")}</button>
          </SegmentedControl>
          <div data-panel="files" hidden={tab !== "files"}>
            <ul id="files" className="grid list-none gap-1">
              {(source?.files ?? []).map((path) => <li key={path}>
                <button className="harness-list-item w-full break-all font-mono" type="button" data-path={path}
                  aria-pressed={editor?.path === path} disabled={work.copying}
                  onClick={() => work.chooseFile(path)}>{path}</button>
              </li>)}
            </ul>
            {source && !source.files.length && <p className="text-sm text-muted">{t("No editable files", "没有可读取的文件")}</p>}
          </div>
          {tab === "history" && source && <HistoryPanel key={source.id} source={source} history={work.history} attached={attached}
            loading={work.historyLoading} loadError={work.historyError} onAttached={setAttached} onPatch={setPatch} />}
        </section>

        <SplitPaneHandle {...files} max={Math.min(files.max, paneBudget - assistant.size)}
          className="harness-files-divider" direction="horizontal"
          label={t("Resize file tree", "调整文件树宽度")} controls="harness-files" />
        <section className="card harness-code min-w-0" aria-label={t("File editor", "文件编辑器")}>
          <div className="mb-2 flex shrink-0 flex-wrap items-center gap-2">
            <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-3">
              <h2 className="harness-editor-tip min-w-0 max-w-1/2 font-mono text-sm">
                {editor?.path ? <Tooltip description={editor.path} side="bottom" whenTruncated anchorSelector="#editing">
                  <span className="min-w-0">
                    <Copyable value={editor.path} label={t("Copy file path", "复制文件路径")}>
                      <span id="editing" className="block truncate">{editor.path}</span>
                    </Copyable>
                  </span>
                </Tooltip> : <span id="editing" className="block truncate">{t("Select a file", "选择文件")}</span>}
              </h2>
              <span className="harness-editor-tip min-w-0" hidden={!editorStatus}>
                <Tooltip description={editorStatus} side="bottom" whenTruncated>
                  <span id="editor-status" role={work.error ? "alert" : "status"}
                    className={`min-w-0 truncate text-xs ${work.error ? "text-bad" : "text-muted"}`}>
                    {editorStatus}
                  </span>
                </Tooltip>
              </span>
            </div>
            <span id="lines" className="text-xs text-muted">{editor?.path && t(
              `${editor.text.split("\n").length} lines`, `${editor.text.split("\n").length} 行`,
            )}</span>
            <button className={workspaceToggle} type="button" aria-pressed={showDiff} disabled={!canCompare}
              onClick={() => setShowDiff(!showDiff)}>{showDiff ? t("Back to editor", "返回编辑") : t("Compare edits", "对比改动")}</button>
          </div>
          <div className="harness-document scroll-edges">
            {editor?.path ? (
              <Suspense fallback={codeFallback}>
                <DocumentEditor documentId={editor.id} path={editor.path} text={editor.text} readOnly={readOnly}
                  label={t(`Edit ${editor.path}`, `编辑 ${editor.path}`)}
                  onChange={(text) => work.changeText(editor.id, text)}
                  onSelection={(range) => work.changeSelection(editor.id, range)} onSave={openSave}
                  comparison={showDiff && canCompare ? {
                    before: editor.initial, after: editor.text, label: t("File changes", "文件改动"),
                    beforeLabel: t("Original", "原文件"), afterLabel: t("Edited", "修改后"),
                  } : null} />
              </Suspense>
            ) : <EditorPlaceholder />}
          </div>
          {patch && <section id="patch-wrap" className="mt-3 grid shrink-0 gap-2">
            <div className="flex items-center gap-2">
              <h3 className="mr-auto break-words text-sm font-medium" id="patch-title">{patch.title}</h3>
              <button className="btn btn--sm" id="patch-close" type="button" onClick={() => setPatch(null)}>{t("Close", "关闭")}</button>
            </div>
            <pre id="history-patch" className="h-32 overflow-auto rounded-lg border border-line bg-inset p-3 text-xs">{patch.text}</pre>
          </section>}
          {work.receipt && <section id="trial-preview" className="mt-3 grid shrink-0 gap-2 rounded-lg border border-line bg-inset p-3">
            <p className="text-sm" role="status">{t("Saved candidate", "已保存候选")} <code>{work.receipt.candidate}</code></p>
            <a id="candidate-launch-link" className="btn btn--sm justify-self-start" href={`/launch.html?candidate=${encodeURIComponent(work.receipt.candidate)}`}>
              {t("Launch with this candidate", "使用此候选启动实验")}
            </a>
            {work.receipt.trial && <details className="text-sm">
              <summary>{t("Manual trial command", "手动试运行命令")}</summary>
              <p className="my-2 text-muted">{t(
                "This command evaluates every training task in the specified dataset and may call models at runtime.",
                "该命令测量指定数据集的全部训练任务，运行时可能调用模型。",
              )}</p>
              <pre className="overflow-auto rounded-lg bg-panel p-2 text-xs">{work.receipt.trial}</pre>
            </details>}
          </section>}
        </section>

        <SplitPaneHandle {...assistant} className="harness-assistant-divider" direction="horizontal"
          label={t("Resize assistant", "调整助手栏宽度")} controls="assistant-panel" reverse />
        <AssistantPanel source={source} selection={work.selection} history={work.history} attached={attached}
          busy={work.loading || work.copying} dirty={work.dirty} revision={work.revision}
          onCandidate={(name, from, revision) => { void work.assistantCandidate(name, from, revision); }} />
      </div>

      {saveOpen && editor && <SaveCandidateDialog document={editor} candidates={work.catalogue?.candidates ?? []}
        onDismiss={() => setSaveOpen(false)} onSave={(name) => { setSaveOpen(false); void work.save(name); }} />}
    </section>
  );
}

export default HarnessPage;
