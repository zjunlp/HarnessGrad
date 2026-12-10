import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import "./code-editor-theme.css";

const highlights = HighlightStyle.define([
  { tag: [tags.keyword, tags.bool, tags.null, tags.atom], color: "var(--accent-ink)" },
  { tag: [tags.string, tags.regexp], color: "var(--warn)" },
  { tag: [tags.number, tags.escape, tags.special(tags.string)], color: "var(--code-number)" },
  { tag: [tags.function(tags.variableName), tags.definition(tags.variableName), tags.standard(tags.variableName),
    tags.propertyName, tags.typeName, tags.className], color: "var(--code-name)" },
  { tag: tags.comment, color: "var(--n-600)", fontStyle: "italic" },
  { tag: tags.invalid, color: "var(--bad)" },
]);

export const consoleCodeTheme = [
  syntaxHighlighting(highlights),
  EditorView.theme({
    "&": { color: "var(--n-900)" },
    ".cm-gutters": {
      color: "var(--n-600)",
      backgroundColor: "var(--n-25)",
      borderRight: "1px solid var(--n-200)",
    },
    ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--n-50)" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--n-900)" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "var(--accent-soft)",
    },
  }),
];

export const consoleMergeTheme = EditorView.theme({
  "&.cm-merge-a .cm-changedLine": { backgroundColor: "var(--bad-soft)" },
  "&.cm-merge-b .cm-changedLine": { backgroundColor: "var(--ok-soft)" },
  "&.cm-merge-a .cm-changedText": {
    background: "linear-gradient(var(--bad), var(--bad)) bottom / 100% 2px no-repeat",
  },
  "&.cm-merge-b .cm-changedText": {
    background: "linear-gradient(var(--ok), var(--ok)) bottom / 100% 2px no-repeat",
  },
  "&.cm-merge-a .cm-changedLineGutter": { background: "var(--bad)" },
  "&.cm-merge-b .cm-changedLineGutter": { background: "var(--ok)" },
});
