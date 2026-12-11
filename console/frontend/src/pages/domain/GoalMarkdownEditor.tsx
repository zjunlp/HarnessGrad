import { useLayoutEffect, useRef } from 'react';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { Compartment, EditorState, Transaction } from '@codemirror/state';
import type { Range } from '@codemirror/state';
import { Decoration, EditorView, keymap, placeholder, ViewPlugin } from '@codemirror/view';
import type { DecorationSet, ViewUpdate } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import type { GoalEditorProps } from './GoalField';

const highlights = HighlightStyle.define([
  { tag: tags.heading1, class: 'markdown-heading markdown-heading-primary' },
  { tag: tags.heading2, class: 'markdown-heading markdown-heading-secondary' },
  { tag: tags.heading, class: 'markdown-heading' },
  { tag: tags.strong, class: 'markdown-strong' },
  { tag: tags.emphasis, class: 'markdown-emphasis' },
  { tag: tags.strikethrough, class: 'markdown-strike' },
  { tag: tags.quote, class: 'markdown-quote' },
  { tag: [tags.link, tags.url], class: 'markdown-link' },
  { tag: tags.monospace, class: 'markdown-code' },
  { tag: [tags.processingInstruction, tags.meta], class: 'markdown-mark' },
]);

const theme = EditorView.theme({
  '&.cm-focused': { outline: 'none' },
  '.cm-content:focus-visible': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', maxHeight: '50vh' },
  '.cm-content': { minHeight: '6.5rem', padding: '0.375rem 0', lineHeight: '1.5' },
  '.cm-line': { padding: '0 0.625rem' },
  '.cm-placeholder': { color: 'var(--n-600)' },
  '.markdown-heading, .markdown-strong': { fontWeight: '650' },
  '.markdown-heading-primary': { fontSize: '1.35em' },
  '.markdown-heading-secondary': { fontSize: '1.16em' },
  '.markdown-emphasis, .markdown-quote': { fontStyle: 'italic' },
  '.markdown-strike': { textDecoration: 'line-through' },
  '.markdown-link': { color: 'var(--accent-ink)', textDecoration: 'underline' },
  '.markdown-quote, .markdown-mark': { color: 'var(--n-600)' },
  '.markdown-code, .markdown-code-block': {
    fontFamily: 'ui-monospace, monospace', backgroundColor: 'var(--n-50)',
  },
  '.markdown-list-mark': { color: 'var(--accent-ink)', fontWeight: '650' },
});

const codeLine = Decoration.line({ class: 'markdown-code-block' });
const listMarker = Decoration.mark({ class: 'markdown-list-mark' });

function decorate(view: EditorView) {
  const ranges: Range<Decoration>[] = [];
  const codeLines = new Set<number>();
  const { state } = view;
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({ from, to, enter(node) {
      if (node.name === 'ListMark') ranges.push(listMarker.range(node.from, node.to));
      if (node.name !== 'FencedCode' && node.name !== 'CodeBlock') return;
      const end = Math.min(to, node.to);
      let line = state.doc.lineAt(Math.max(from, node.from));
      while (line.from < end) {
        codeLines.add(line.from);
        if (line.to >= end) break;
        line = state.doc.line(line.number + 1);
      }
      return false;
    } });
  }
  for (const position of codeLines) ranges.push(codeLine.range(position));
  return Decoration.set(ranges, true);
}

const blockStyles = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) {
    this.decorations = decorate(view);
  }
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.decorations = decorate(update.view);
    }
  }
}, { decorations: plugin => plugin.decorations });

function fieldAttributes({ label, invalid, describedBy, placeholder: hint }: GoalEditorProps) {
  return [
    placeholder(hint),
    EditorView.contentAttributes.of({
      id: 'domain-goal',
      'aria-label': label,
      'aria-required': 'true',
      ...(invalid ? { 'aria-invalid': 'true', 'aria-describedby': 'domain-goal-error' }
        : describedBy ? { 'aria-describedby': describedBy } : {}),
    }),
  ];
}

export default function GoalMarkdownEditor(props: GoalEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const attributes = useRef(new Compartment());
  const latest = useRef(props);
  latest.current = props;

  useLayoutEffect(() => {
    if (!host.current) return;
    const { handoff, value, inputRef } = latest.current;
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        selection: { anchor: Math.min(handoff.anchor, value.length), head: Math.min(handoff.head, value.length) },
        extensions: [
          markdown({ base: markdownLanguage, completeHTMLTags: false, pasteURLAsLink: false }),
          syntaxHighlighting(highlights), theme, blockStyles, EditorView.lineWrapping,
          history(), keymap.of([...defaultKeymap, ...historyKeymap]),
          attributes.current.of(fieldAttributes(latest.current)),
          EditorView.updateListener.of(update => {
            if (update.docChanged) latest.current.onChange(update.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = editor;
    inputRef.current = editor.contentDOM;
    if (handoff.focused) editor.focus();
    return () => {
      inputRef.current = null;
      view.current = null;
      editor.destroy();
    };
  }, []);

  useLayoutEffect(() => {
    view.current?.dispatch({ effects: attributes.current.reconfigure(fieldAttributes(latest.current)) });
  }, [props.label, props.invalid, props.describedBy, props.placeholder]);

  useLayoutEffect(() => {
    const editor = view.current;
    if (!editor || editor.state.doc.toString() === props.value) return;
    editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: props.value },
      annotations: Transaction.addToHistory.of(false),
    });
  }, [props.value]);

  return <div ref={host} />;
}
