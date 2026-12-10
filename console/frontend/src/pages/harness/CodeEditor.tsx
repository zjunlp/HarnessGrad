import { useLayoutEffect, useRef } from "react";
import { basicSetup } from "codemirror";
import { indentWithTab } from "@codemirror/commands";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { python } from "@codemirror/lang-python";
import { json } from "@codemirror/lang-json";
import { MergeView } from "@codemirror/merge";
import { consoleCodeTheme, consoleMergeTheme } from "../../components/code-editor-theme";
import type { FileSelection } from "./model";

const theme = EditorView.theme({
  "&": { fontSize: "13px" },
  ".cm-scroller": { overflow: "auto", fontFamily: "ui-monospace, monospace" },
  ".cm-content": { lineHeight: "1.6", padding: "12px 0" },
  ".cm-focused": { outline: "none" },
});

function syntax(path: string) {
  if (/\.py$/i.test(path)) return python();
  if (/\.json$/i.test(path)) return json();
  return [];
}

type EditorProps = {
  path: string;
  text: string;
  readOnly: boolean;
  label: string;
  onChange: (text: string) => void;
  onSelection: (selection: FileSelection | null) => void;
  onSave: () => void;
};

function CodeEditor(props: EditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const mode = useRef(new Compartment());
  const attributes = useRef(new Compartment());
  const callbacks = useRef(props);
  callbacks.current = props;

  useLayoutEffect(() => {
    const node = host.current;
    if (!node) return;
    const { text, path, readOnly, label } = callbacks.current;
    const editor = new EditorView({
      parent: node,
      state: EditorState.create({
        doc: text,
        extensions: [
          basicSetup, consoleCodeTheme, theme, syntax(path),
          mode.current.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
          attributes.current.of(EditorView.contentAttributes.of({ id: "editor", spellcheck: "false", "aria-label": label })),
          Prec.highest(keymap.of([
            { key: "Mod-s", run: () => { callbacks.current.onSave(); return true; } },
            indentWithTab,
          ])),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) callbacks.current.onChange(update.state.doc.toString());
            if (!update.selectionSet && !update.docChanged) return;
            const { from, to, empty } = update.state.selection.main;
            const doc = update.state.doc;
            callbacks.current.onSelection(empty ? null : { path, from: doc.lineAt(from).number, to: doc.lineAt(to - 1).number });
          }),
        ],
      }),
    });
    view.current = editor;
    return () => { editor.destroy(); view.current = null; };
  }, []);

  useLayoutEffect(() => {
    view.current?.dispatch({
      effects: [
        mode.current.reconfigure([EditorState.readOnly.of(props.readOnly), EditorView.editable.of(!props.readOnly)]),
        attributes.current.reconfigure(EditorView.contentAttributes.of({ id: "editor", spellcheck: "false", "aria-label": props.label })),
      ],
    });
  }, [props.readOnly, props.label]);

  return <div ref={host} className="harness-editor overflow-hidden rounded-lg border border-line bg-panel" />;
}

type DiffProps = { path: string; before: string; after: string; label: string; beforeLabel: string; afterLabel: string };

function CodeDiff({ path, before, after, label, beforeLabel, afterLabel }: DiffProps) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!host.current) return;
    const extensions = [basicSetup, consoleCodeTheme, consoleMergeTheme, theme, syntax(path),
      EditorState.readOnly.of(true), EditorView.editable.of(false)];
    const diff = new MergeView({
      parent: host.current,
      a: { doc: before, extensions },
      b: { doc: after, extensions },
      highlightChanges: true,
      gutter: true,
    });
    return () => diff.destroy();
  }, [path, before, after]);
  return <div role="region" aria-label={label} className="harness-editor harness-diff overflow-hidden rounded-lg border border-line bg-panel">
    <div className="harness-diff-labels grid grid-cols-2 items-center gap-4 border-b border-line bg-inset px-2 text-sm text-muted">
      <span>{beforeLabel}</span><span>{afterLabel}</span>
    </div>
    <div ref={host} className="harness-diff-body" />
  </div>;
}

type DocumentEditorProps = EditorProps & {
  documentId: number;
  comparison: Omit<DiffProps, "path"> | null;
};

export default function DocumentEditor({ documentId, comparison, ...editor }: DocumentEditorProps) {
  return <>
    <div hidden={Boolean(comparison)} className="harness-editor-host"><CodeEditor key={documentId} {...editor} /></div>
    {comparison && <CodeDiff path={editor.path} {...comparison} />}
  </>;
}
