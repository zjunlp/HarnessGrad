import { useEffect, useMemo, useRef, useState } from "react";
import {
  workbenchKey,
  type AppWorkbench,
  type WorkbenchToolSource,
} from "../../server/workbench/manifest";
import type { UiItem } from "../types";
import { latestArtifacts, latestResult, type HostBridge } from "./result";

type FrameState = { url: string; nonce: string };
type WireRequest = {
  kind?: unknown;
  id?: unknown;
  text?: unknown;
  name?: unknown;
  query?: unknown;
  reply?: unknown;
};
export type WorkbenchBinding = { key: string; token: string };

export function WorkbenchFrame({
  plugin,
  basePath,
  scope,
  items,
  bridge,
  disabled,
  open,
  close,
  legacySource,
  bindingRef,
}: {
  plugin: AppWorkbench;
  basePath: string;
  scope: string;
  items: UiItem[];
  bridge: HostBridge;
  disabled: boolean;
  open: boolean;
  close: () => void;
  legacySource?: WorkbenchToolSource;
  bindingRef?: { current: WorkbenchBinding | null };
}) {
  const key = workbenchKey(plugin);
  const api = `${basePath === "/" ? "" : basePath}/api/workbench`;
  const [frame, setFrame] = useState<FrameState>();
  const [ready, setReady] = useState(false);
  const [toolReady, setToolReady] = useState(false);
  const [error, setError] = useState(false);
  const [reload, setReload] = useState(0);
  const iframe = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const toolReply = useRef<(id: string, reply: unknown) => void>(undefined);
  // The frame is stable while collapsed. Requests always see the current host state.
  const live = useRef({ bridge, disabled, open, close });
  live.current = { bridge, disabled, open, close };
  const results = useMemo(() => {
    if (!plugin.permissions.includes("agent-results:subscribe")) return [];
    const sources = legacySource ? [legacySource] : plugin.results || [];
    return sources.flatMap((source) => {
      const item = latestResult(items, source);
      return item ? [{ id: item.id, ...item.workbenchResult }] : [];
    });
  }, [items, legacySource, plugin]);
  const artifacts = useMemo(() => latestArtifacts(items, plugin.artifacts || []), [items, plugin]);

  useEffect(() => {
    const request = new AbortController();
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    let connected = false;
    const reads = new Map<number, AbortController>();
    setReady(false);
    setToolReady(false);
    setError(false);
    setFrame(undefined);

    const connect = (event: MessageEvent) => {
      if (
        connected ||
        event.source !== iframe.current?.contentWindow ||
        event.origin !== "null" ||
        event.data?.kind !== "workbench:ready" ||
        event.data?.version !== 1 ||
        event.data?.nonce !== nonce
      )
        return;
      connected = true;
      const channel = new MessageChannel();
      const local = channel.port1;
      port.current = local;
      local.onmessage = async ({ data }: MessageEvent<WireRequest>) => {
        if (!data || typeof data !== "object") return;
        const { kind, id } = data;
        if (kind === "tools-ready" && plugin.tools) {
          setToolReady(true);
          return;
        }
        if (kind === "tool-result" && typeof id === "string") {
          toolReply.current?.(id, data.reply);
          return;
        }
        if (kind === "close") {
          if (live.current.open) live.current.close();
          return;
        }
        if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return;
        const reply = (ok: boolean, value?: unknown) => {
          if (!request.signal.aborted) local.postMessage({ kind: "reply", id, ok, value });
        };
        if (kind === "cancel") {
          reads.get(id)?.abort();
          return;
        }
        if (!live.current.open) return reply(false);
        if (kind === "draft") {
          if (
            !plugin.permissions.includes("draft:insert") ||
            live.current.disabled ||
            typeof data.text !== "string" ||
            !data.text.trim() ||
            data.text.length > 12_000
          )
            return reply(false);
          return reply(live.current.bridge.insertDraft(data.text));
        }
        if (
          kind !== "read" ||
          typeof data.name !== "string" ||
          !plugin.reads?.includes(data.name) ||
          typeof data.query !== "string" ||
          data.query.length > 1000 ||
          reads.size >= 8 ||
          reads.has(id)
        )
          return reply(false);
        const read = new AbortController();
        reads.set(id, read);
        try {
          const query = new URLSearchParams(data.query);
          const response = await fetch(
            `${api}/package-data/${encodeURIComponent(key)}/${data.name}?${query}`,
            { signal: read.signal, cache: "no-store" },
          );
          if (!response.ok) throw new Error("Read failed");
          const value = await response.json();
          reply(true, value);
        } catch {
          reply(false);
        } finally {
          reads.delete(id);
        }
      };
      iframe.current?.contentWindow?.postMessage(
        { kind: "workbench:connect", nonce, version: 1 },
        "*",
        [channel.port2],
      );
      setReady(true);
    };
    window.addEventListener("message", connect);
    const timeout = window.setTimeout(() => {
      if (!connected) {
        request.abort();
        setError(true);
      }
    }, 15_000);
    void fetch(`${api}/frame?${new URLSearchParams({ key })}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: request.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("Package is unavailable");
        const payload = await response.json();
        if (typeof payload.url !== "string") throw new Error("Missing package URL");
        if (!request.signal.aborted) setFrame({ url: payload.url, nonce });
      })
      .catch(() => {
        if (!request.signal.aborted) setError(true);
      });
    return () => {
      window.clearTimeout(timeout);
      request.abort();
      window.removeEventListener("message", connect);
      port.current?.close();
      port.current = null;
      for (const read of reads.values()) read.abort();
    };
  }, [api, key, plugin, reload]);

  useEffect(() => {
    const channel = port.current;
    if (!bindingRef || !channel || !open || !ready || !toolReady || !plugin.tools) return;
    const controller = new AbortController();
    let token = "";
    let id = "";
    const rpc = async (message: object, closing = false) => {
      const response = await fetch(`${api}/tools`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(message),
        ...(closing ? { keepalive: true } : { signal: controller.signal }),
      });
      if (!response.ok) throw new Error("Workbench connection unavailable");
      return response.json();
    };
    const cancel = () => {
      if (!id) return;
      channel.postMessage({ kind: "tool-cancel", id });
      id = "";
    };
    const disconnect = () => {
      if (bindingRef.current?.token === token) bindingRef.current = null;
      cancel();
      channel.postMessage({ kind: "tool-connection", connected: false });
      if (token) void rpc({ type: "close", token }, true).catch(() => {});
    };
    toolReply.current = (requestId, reply) => {
      if (requestId !== id || !token || controller.signal.aborted) return;
      const message = { type: "reply", token, id: requestId, reply };
      void rpc(message)
        .catch(() => rpc(message))
        .catch(() => {});
    };
    const connect = async () => {
      try {
        token = (await rpc({ type: "bind", key })).token;
        if (controller.signal.aborted) return disconnect();
        bindingRef.current = { key, token };
        channel.postMessage({ kind: "tool-connection", connected: true });
        while (!controller.signal.aborted) {
          const { job, active } = await rpc({ type: "poll", token, after: id });
          if (controller.signal.aborted) return;
          if (id && !active) cancel();
          if (job && job.id !== id) {
            id = job.id;
            channel.postMessage({ kind: "tool-call", ...job });
          }
        }
      } catch {
        disconnect();
      }
    };
    void connect();
    return () => {
      controller.abort();
      toolReply.current = undefined;
      disconnect();
    };
  }, [api, bindingRef, key, open, plugin, ready, toolReady]);

  useEffect(() => {
    if (!ready) return;
    const publish = () =>
      port.current?.postMessage({
        kind: "context",
        theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
        draftAvailable: open && !disabled && plugin.permissions.includes("draft:insert"),
        ...(plugin.permissions.includes("context:read") &&
          scope.startsWith("thread:") && { threadId: scope.slice(7) }),
        results: open ? results : [],
        artifacts: open ? artifacts : [],
      });
    publish();
    const observer = new MutationObserver(publish);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, [ready, disabled, open, plugin.permissions, scope, results, artifacts]);

  return (
    <div className="workbench-frame">
      {frame && !error && (
        <iframe
          ref={iframe}
          src={`${frame.url}#${frame.nonce}`}
          title={plugin.title}
          sandbox="allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox"
          referrerPolicy="no-referrer"
        />
      )}
      {error && (
        <div className="workbench-frame-status" role="status">
          <p>工作台加载失败。</p>
          <button
            type="button"
            className="workbench-action"
            onClick={() => setReload((value) => value + 1)}
          >
            重新加载
          </button>
        </div>
      )}
      {!ready && !error && (
        <p role="status" className="workbench-frame-status">
          正在加载工作台…
        </p>
      )}
    </div>
  );
}
