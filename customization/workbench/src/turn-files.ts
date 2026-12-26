const unavailableReasons = [
  "storage",
  "concurrent",
  "failed",
  "unreadable",
  "corrupt",
  "removed",
] as const;

type Snapshot =
  | { status: "saved"; sha256: string; size?: number }
  | { status: "unavailable"; reason?: (typeof unavailableReasons)[number] }
  | { status: "pending"; paused?: boolean }
  | { status: "unchanged" | "removed" | "removing" | "error" };

export const verifying = (state: Snapshot) => state.status === "pending" && !state.paused;
export const canRecheck = (state: Snapshot) =>
  state.status === "error" || (state.status === "pending" && state.paused === true);

function metadata(value: unknown): Snapshot {
  if (value && typeof value === "object" && "status" in value) {
    const { status } = value;
    if (status === "unavailable") {
      const reason = "reason" in value && unavailableReasons.find((item) => item === value.reason);
      return reason ? { status, reason } : { status };
    }
    if (status === "pending" || status === "unchanged" || status === "removed") return { status };
    if (
      status === "saved" &&
      "sha256" in value &&
      typeof value.sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(value.sha256)
    ) {
      const size = "size" in value ? value.size : undefined;
      if (
        size === undefined ||
        (typeof size === "number" && Number.isSafeInteger(size) && size >= 0)
      )
        return { status, sha256: value.sha256, size };
    }
  }
  return { status: "error" };
}

function turnFile(base: string, query: string) {
  let state: Snapshot = query ? { status: "pending" } : { status: "unavailable" };
  const listeners = new Set<() => void>();
  const publish = (next: Snapshot) => {
    state = next;
    listeners.forEach((notify) => notify());
  };
  const url = (action: "download" | "raw" | "remove", sha256: string) =>
    `${base}/${action}?${query}&sha256=${sha256}`;
  async function check(signal?: AbortSignal): Promise<Snapshot> {
    const response = await fetch(`${base}?${query}`, {
      cache: "no-store",
      mode: "same-origin",
      redirect: "error",
      signal,
    });
    return response.ok ? metadata(await response.json()) : { status: "error" };
  }

  // A turn can finish just before its files are sealed. Retry briefly across
  // all visible copies of this link, then leave an explicit refresh action.
  let busy = false;
  let attempts = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  async function refresh(recheck?: string) {
    if (busy) return;
    const saved = state.status === "saved" && state.sha256 === recheck;
    if (!saved && state.status !== "pending" && state.status !== "error") return;
    clearTimeout(retry);
    busy = true;
    if (!verifying(state)) publish({ status: "pending" });
    attempts++;
    try {
      const next = await check();
      publish(next.status === "pending" && attempts >= 3 ? { ...next, paused: true } : next);
    } catch {
      publish({ status: "error" });
    } finally {
      busy = false;
    }
    if (state.status === "pending" && attempts < 3 && listeners.size)
      retry = setTimeout(refresh, attempts * 600);
  }

  return {
    snapshot: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify);
      if (state.status === "pending" && attempts < 3 && !retry) void refresh();
      return () => {
        listeners.delete(notify);
        if (!listeners.size) {
          clearTimeout(retry);
          retry = undefined;
        }
      };
    },
    url,
    refresh,
    async downloadOne(expected: Snapshot, signal: AbortSignal) {
      if (state !== expected || expected.status !== "saved") return 409;
      const next = await check(signal);
      if (signal.aborted) return 0;
      if (state !== expected) return 409;
      if (next.status === "saved" && next.sha256 === expected.sha256)
        return url("download", expected.sha256);
      publish(next.status === "pending" ? { ...next, paused: true } : next);
      return 409;
    },
    async remove(sha256: string) {
      if (state.status !== "saved" || state.sha256 !== sha256 || busy) return;
      publish({ status: "removing" });
      try {
        const response = await fetch(url("remove", sha256), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        const removed = response.ok && metadata(await response.json()).status === "removed";
        publish({ status: removed ? "removed" : "error" });
      } catch {
        publish({ status: "error" });
      }
    },
  };
}

export type TurnFile = ReturnType<typeof turnFile>;

// Owned by one displayed conversation. Switching sessions drops the store,
// so a late response cannot update another thread's link to the same path.
export function createTurnFiles(prefix: string, threadId: string) {
  const files = new Map<string, TurnFile>();
  function resolve(turnId: string | undefined, path: string) {
    const query =
      threadId.trim() && turnId?.trim() && path
        ? new URLSearchParams({ threadId, turnId, path }).toString()
        : "";
    let file = files.get(query);
    if (!file) {
      file = turnFile(`${prefix}/api/turn-files`, query);
      files.set(query, file);
    }
    return file;
  }
  resolve.archive = (turnId: string, paths: Set<string>) =>
    turnFileArchive(
      prefix,
      threadId,
      turnId,
      Array.from(paths, (path) => ({
        path,
        file: resolve(turnId, path),
      })),
    );
  return resolve;
}

// The archive and individual links share the same verification and deletion
// state, even when a progress message containing a link is collapsed.
function turnFileArchive(
  prefix: string,
  threadId: string,
  turnId: string,
  entries: { path: string; file: TurnFile }[],
) {
  const endpoint = `${prefix}/api/turn-files/archive`;
  const read = () => entries.map(({ file }) => file.snapshot());
  let states = read();
  function snapshot() {
    if (entries.some(({ file }, i) => states[i] !== file.snapshot())) states = read();
    return states;
  }
  function available(expected: Snapshot[]) {
    return expected.flatMap((state, i) =>
      state.status === "saved" ? [{ path: entries[i].path, state, file: entries[i].file }] : [],
    );
  }
  return {
    snapshot,
    available,
    subscribe(notify: () => void) {
      const stops = entries.map(({ file }) => file.subscribe(notify));
      return () => stops.forEach((stop) => stop());
    },
    recheck() {
      for (const { file } of entries) if (canRecheck(file.snapshot())) void file.refresh();
    },
    async download(
      expected: Snapshot[],
      signal: AbortSignal,
      selection?: ReadonlyMap<string, string>,
    ) {
      if (signal.aborted) return 0;
      if (expected.length !== entries.length) return 409;
      const chosen = available(expected).filter(
        ({ path, state }) => !selection || selection.get(path) === state.sha256,
      );
      // A manual selection is pinned to every checked path and digest. Never
      // silently fall back to all files or a smaller set after a deletion.
      const current = () =>
        selection
          ? chosen.length === selection.size &&
            chosen.every(
              ({ path, state, file }) =>
                selection.get(path) === state.sha256 && file.snapshot() === state,
            )
          : expected === snapshot() && !expected.some(verifying);
      if (!current() || !chosen.length) return 409;
      if (chosen.length === 1) {
        if (!selection) return 409;
        const result = await chosen[0].file.downloadOne(chosen[0].state, signal);
        return typeof result === "string" && !current() ? 409 : result;
      }
      const files = chosen.map(({ path, state }) => ({ path, sha256: state.sha256 }));
      const response = await fetch(endpoint, {
        method: "POST",
        cache: "no-store",
        mode: "same-origin",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId, turnId, files }),
        signal,
      });
      if (signal.aborted) return 0;
      if (response.status === 409)
        chosen.forEach(({ state, file }) => void file.refresh(state.sha256));
      if (response.status !== 200) return response.status;
      if (
        response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !==
        "application/json"
      )
        return 0;
      // Only take the opaque ticket from the response. Never follow a supplied URL.
      const ticket: unknown = await response.json().catch(() => null);
      if (
        signal.aborted ||
        !ticket ||
        typeof ticket !== "object" ||
        !("token" in ticket) ||
        typeof ticket.token !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(ticket.token)
      )
        return 0;
      if (!current()) return 409;
      return `${endpoint}/${ticket.token}`;
    },
  };
}
