import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { deliveryFileName } from "./filesystem.js";
import { openDeliveryFile } from "./delivery.js";

// The attachment store owns a separate original for the user and history.
// Only plain copies with the names the delivered script expects enter /work.
export async function stageProjectInputs(
  project: string,
  attachments: { name: string; bytes: Buffer }[],
) {
  if ((await fs.realpath(project)) !== project) throw new Error("Project path changed");
  const names = new Set<string>();
  const copies: { file: string; bytes: Buffer }[] = [];
  for (const { name, bytes } of attachments) {
    const key = name.normalize().toLowerCase();
    if (!deliveryFileName(name) || names.has(key))
      throw new Error("附件名无效或重复，请更名后重试。");
    names.add(key);
    const file = path.join(project, name);
    let handle;
    try {
      handle = await openDeliveryFile(file);
    } catch (reason) {
      if ((reason as NodeJS.ErrnoException).code !== "ENOENT")
        throw new Error("项目内已有不可用的同名条目，请更名后重试。");
      copies.push({ file, bytes });
      continue;
    }
    try {
      const conflict = "项目内已有不同内容的同名文件，请更名后重试。";
      if ((await handle.stat()).size !== bytes.length) throw new Error(conflict);
      // Another conversation may be writing a growing output. Compare
      // incrementally instead of buffering a file of unbounded size.
      let offset = 0;
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        if (!chunk.equals(bytes.subarray(offset, offset + chunk.length))) throw new Error(conflict);
        offset += chunk.length;
      }
      if (offset !== bytes.length) throw new Error(conflict);
    } finally {
      await handle.close();
    }
  }

  // Publish complete files without replacing a concurrent upload or output.
  // The project may already be in use by another turn. Never erase a file
  // which has become visible to a user, including on cancellation.
  for (const { file, bytes } of copies) {
    const temporary = path.join(project, ".codex-web-upload-" + crypto.randomUUID() + ".tmp");
    const handle = await fs.open(temporary, "wx", 0o600);
    try {
      const original = await handle.stat();
      const owned = async () => {
        const current = await fs.lstat(temporary).catch(() => null);
        return current?.dev === original.dev && current.ino === original.ino;
      };
      try {
        await handle.writeFile(bytes);
        if (!(await owned())) throw new Error("Project upload changed");
        await fs.link(temporary, file);
      } finally {
        if (await owned()) await fs.unlink(temporary);
      }
    } finally {
      await handle.close();
    }
  }
  return attachments.map((attachment) => attachment.name);
}
