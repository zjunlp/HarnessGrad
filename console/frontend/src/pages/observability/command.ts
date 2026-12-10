// Read shell words for display only. Never invoke a shell or evaluate substitutions.
// Operators/expansions and unterminated quotes are deliberately unsupported: in
// those cases the unmodified original is the only trustworthy representation.
function shellWords(input: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let mode: "plain" | "single" | "double" = "plain";
  let active = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (mode === "single") {
      if (ch === "'") mode = "plain"; else word += ch;
    } else if (mode === "double") {
      if (ch === '"') mode = "plain";
      else if (ch === "\\") {
        const next = input[++i];
        if (next == null) return null;
        word += '$`"\\\n'.includes(next) ? (next === "\n" ? "" : next) : "\\" + next;
      } else if (ch === "$" || ch === "`") return null;
      else word += ch;
    } else if (ch === "\n" || ch === "\r" || (ch === "#" && !active)) {
      return null;
    } else if (/\s/.test(ch)) {
      if (active) { words.push(word); word = ""; active = false; }
    } else if (ch === "'" || ch === '"') {
      mode = ch === "'" ? "single" : "double"; active = true;
    } else if (ch === "\\") {
      const next = input[++i];
      if (next == null) return null;
      if (next !== "\n") { word += next; active = true; }
    } else if ("|;&<>()$`".includes(ch)) return null;
    else { word += ch; active = true; }
  }
  if (mode !== "plain") return null;
  if (active) words.push(word);
  return words;
}
type CommandView = { raw: string; parsed: false } | {
  raw: string;
  parsed: true;
  prefix: string[];
  code: string;
  suffix: string[];
};

export function commandView(command: unknown): CommandView {
  const raw = String(command ?? "");
  const args = shellWords(raw);
  if (!args) return { raw, parsed: false };
  const codeAt = args.findIndex((arg) => arg === "--code");
  if (codeAt >= 0 && codeAt + 1 < args.length) {
    return { raw, parsed: true, prefix: args.slice(0, codeAt + 1),
             code: args[codeAt + 1], suffix: args.slice(codeAt + 2) };
  }
  return { raw, parsed: false };
}
