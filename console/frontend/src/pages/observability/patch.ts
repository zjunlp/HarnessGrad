export interface PatchRow {
  kind: 'hunk' | 'meta' | 'note' | 'add' | 'del' | 'ctx';
  text: string;
  old: number | '';
  new: number | '';
}

export interface PatchFile {
  path: string;
  oldPath: string;
  newPath: string;
  rows: PatchRow[];
  added: number;
  removed: number;
  binary: boolean;
  isNew: boolean;
  isDeleted: boolean;
  renameFrom: string | null;
  renameTo: string | null;
  inHunks: boolean;
}

function patchPath(raw: string, prefix: string) {
  let s = String(raw).replace(/\t.*$/, "").trim();
  if (s === "/dev/null") return "/dev/null";
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  if (s.startsWith(`${prefix}/`)) s = s.slice(2);
  else if (s.startsWith("a/") || s.startsWith("b/")) s = s.slice(2);
  return s;
}

function newPatchFile(path = ""): PatchFile {
  return {
    path, oldPath: "", newPath: "", rows: [], added: 0, removed: 0,
    binary: false, isNew: false, isDeleted: false, renameFrom: null, renameTo: null,
    inHunks: false,
  };
}

/* 把 unified diff 拆成"每个文件一份"。行号在每个文件的每个 hunk 重置；
   文件头（diff --git / --- / +++ / index）不参与编号；`\ No newline` 不递增。 */
export function parsePatch(text: string) {
  const files: PatchFile[] = [];
  if (!text) return files;
  const lines = String(text).split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  let cur: PatchFile | null = null;
  let oldNo = 0, newNo = 0;

  for (const raw of lines) {
    if (raw.startsWith("diff ")) {
      cur = newPatchFile();
      files.push(cur);
      const m = raw.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (m) cur.path = m[2];
      oldNo = newNo = 0;
      continue;
    }
    if (!cur) {
      cur = newPatchFile();
      files.push(cur);
    }
    if (!cur.inHunks && raw.startsWith("--- ")) {
      cur.oldPath = patchPath(raw.slice(4), "a");
      if (cur.oldPath === "/dev/null") cur.isNew = true;
      continue;
    }
    if (!cur.inHunks && raw.startsWith("+++ ")) {
      cur.newPath = patchPath(raw.slice(4), "b");
      if (cur.newPath === "/dev/null") cur.isDeleted = true;
      continue;
    }
    if (raw.startsWith("new file mode ")) { cur.isNew = true; continue; }
    if (raw.startsWith("deleted file mode ")) { cur.isDeleted = true; continue; }
    if (raw.startsWith("rename from ")) { cur.renameFrom = raw.slice(12); continue; }
    if (raw.startsWith("rename to ")) { cur.renameTo = raw.slice(10); continue; }
    if (raw.startsWith("Binary files ")) { cur.binary = true; continue; }
    if (raw.startsWith("GIT binary patch")) { cur.binary = true; continue; }
    if (raw.startsWith("index ") || raw.startsWith("old mode ") || raw.startsWith("new mode ")
        || raw.startsWith("similarity index ") || raw.startsWith("dissimilarity index ")) continue;

    if (raw.startsWith("@@")) {
      cur.inHunks = true;
      const m = raw.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
      if (m) {
        oldNo = Number(m[1]);
        newNo = Number(m[3]);
        cur.rows.push({ kind: "hunk", text: raw, old: "", new: "" });
      } else {
        cur.rows.push({ kind: "meta", text: raw, old: "", new: "" });
      }
      continue;
    }
    if (raw.startsWith("\\")) {
      cur.rows.push({ kind: "note", text: raw, old: "", new: "" });
      continue;
    }
    if (!cur.inHunks) {
      // 文件头里剩下的东西（例如 diff --cc、mode 等）不编号。
      if (raw !== "") cur.rows.push({ kind: "meta", text: raw, old: "", new: "" });
      continue;
    }
    if (raw.startsWith("+")) {
      cur.rows.push({ kind: "add", text: raw.slice(1), old: "", new: newNo++ });
      cur.added++;
    } else if (raw.startsWith("-")) {
      cur.rows.push({ kind: "del", text: raw.slice(1), old: oldNo++, new: "" });
      cur.removed++;
    } else if (raw.startsWith(" ")) {
      cur.rows.push({ kind: "ctx", text: raw.slice(1), old: oldNo++, new: newNo++ });
    } else if (raw === "") {
      cur.rows.push({ kind: "meta", text: "", old: "", new: "" });
    } else {
      cur.rows.push({ kind: "meta", text: raw, old: "", new: "" });
    }
  }

  for (const f of files) {
    if (f.isDeleted) f.path = f.oldPath || f.path;
    else if (f.newPath && f.newPath !== "/dev/null") f.path = f.newPath;
    else if (!f.path) f.path = f.oldPath || f.renameTo || "(unknown)";
    if (!f.path) f.path = "(unknown)";
  }
  return files;
}
