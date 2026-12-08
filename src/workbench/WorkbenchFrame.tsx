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
  operation?: unknown;
  arguments?: unknown;
  file?: unknown;
  available?: unknown;
};
export type WorkbenchBinding = { frameId: string; token: string };

export function WorkbenchFrame({
  plugin,
  basePath,
  scope,
  items,
  bridge,
  disabled,
  open,
  close,
  reveal,
  frameId,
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
  reveal?: () => void;
  frameId?: string;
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
  const runtimeSession = useRef<{ token: string; storage: string }>(undefined);
  const runtimeStorage = `codex-workbench:${api}:${key}:${scope}`;
  // The frame is stable while collapsed. Requests always see the current host state.
  const live = useRef({ bridge, disabled, open, close, reveal, runtimeStorage, scope });
  live.current = { bridge, disabled, open, close, reveal, runtimeStorage, scope };
  useEffect(() => {
    const session = runtimeSession.current;
    if (!session || session.storage === runtimeStorage) return;
    try {
      sessionStorage.setItem(runtimeStorage, session.token);
      sessionStorage.removeItem(session.storage);
    } catch {
      // Recovery across a browser refresh requires sessionStorage.
    }
    session.storage = runtimeStorage;
  }, [runtimeStorage]);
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
    runtimeSession.current = undefined;
    let starting = false;

    const runtimeRequest = async (data: WireRequest) => {
      const endpoint = `${api}/blender`;
      const operation = data.operation;
      if (typeof operation !== "string") throw new Error("无效的 Blender 请求。");
      const startingRuntime = operation === "start";
      if (startingRuntime && starting) throw new Error("正在启动 Blender。");
      let token = runtimeSession.current?.token;
      if (startingRuntime && !token) {
        try {
          token = sessionStorage.getItem(live.current.runtimeStorage) || undefined;
          for (const version of plugin.replacesVersions || []) {
            if (token) break;
            token =
              sessionStorage.getItem(
                `codex-workbench:${api}:${plugin.id}@${version}:${live.current.scope}`,
              ) || undefined;
          }
        } catch {}
      }
      if (!startingRuntime && !token) throw new Error("请先连接 Blender。");
      const upload = operation === "upload";
      if (upload && (!(data.file instanceof File) || !/\.blend$/i.test(data.file.name)))
        throw new Error("请选择 .blend 文件。");
      const args = data.arguments as { expectedRevision?: unknown } | undefined;
      const query = upload
        ? new URLSearchParams({ token: token!, revision: String(args?.expectedRevision || "") })
        : undefined;
      if (startingRuntime) starting = true;
      try {
        const response = await fetch(upload ? `${endpoint}/upload?${query}` : endpoint, {
          method: "POST",
          headers: { "Content-Type": upload ? "application/octet-stream" : "application/json" },
          body: upload
            ? (data.file as File)
            : JSON.stringify({ key, token, operation, arguments: data.arguments }),
          signal: request.signal,
          cache: "no-store",
        });
        const value = await response.json();
        if (!response.ok || value.error) throw new Error(value.error || "Blender 操作失败。");
        if (!startingRuntime) return value;
        const storage = live.current.runtimeStorage;
        runtimeSession.current = { token: value.token, storage };
        try {
          sessionStorage.setItem(storage, value.token);
        } catch {}
        const view = new URL(value.view, window.location.origin);
        view.protocol = view.protocol === "https:" ? "wss:" : "ws:";
        return { view: view.href };
      } finally {
        if (startingRuntime) starting = false;
      }
    };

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
          setToolReady(data.available !== false);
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
        if (kind === "blender" && plugin.permissions.includes("runtime:blender")) {
          if (!live.current.open && !runtimeSession.current) return reply(false);
          try {
            reply(true, await runtimeRequest(data));
          } catch (error) {
            reply(false, error instanceof Error ? error.message : String(error));
          }
          return;
        }
        if (kind === "draft") {
          if (
            !live.current.open ||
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
    if (!bindingRef || !frameId || !channel || !ready || !toolReady || !plugin.tools) return;
    const tools = plugin.tools;
    const controller = new AbortController();
    let token = "";
    let id = "";
    let retry: number | undefined;
    const rpc = async (message: object, closing = false) => {
      const response = await fetch(`${api}/tools`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(message),
        ...(closing ? { keepalive: true } : { signal: controller.signal }),
      });
      return response;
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
      token = "";
    };
    toolReply.current = (requestId, reply) => {
      if (requestId !== id || !token || controller.signal.aborted) return;
      const message = { type: "reply", token, id: requestId, reply };
      void rpc(message)
        .then((response) => {
          if (!response.ok) throw new Error("Workbench reply failed");
        })
        .catch(() => rpc(message))
        .catch(() => {});
    };
    const connect = async () => {
      try {
        if (!token) {
          const response = await rpc({ type: "bind", key });
          if (!response.ok) throw new Error("Workbench binding failed");
          token = (await response.json()).token;
          if (controller.signal.aborted) return disconnect();
          bindingRef.current = { frameId, token };
          channel.postMessage({ kind: "tool-connection", connected: true });
        }
        while (!controller.signal.aborted) {
          const response = await rpc({ type: "poll", token, after: id });
          if (response.status === 400) disconnect();
          if (!response.ok) throw new Error("Workbench poll failed");
          const { job, active } = await response.json();
          if (controller.signal.aborted) return;
          if (id && !active) cancel();
          if (job && job.id !== id) {
            id = job.id;
            if (
              !live.current.open &&
              job.approvalRequired !== false &&
              tools.some((tool) => tool.name === job.tool && tool.access === "confirm")
            )
              live.current.reveal?.();
            channel.postMessage({ kind: "tool-call", ...job });
          }
        }
      } catch {
        if (!controller.signal.aborted) retry = window.setTimeout(connect, 1_500);
      }
    };
    void connect();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
      toolReply.current = undefined;
      disconnect();
    };
  }, [api, bindingRef, frameId, key, plugin.tools, ready, toolReady]);

  useEffect(() => {
    if (!ready) return;
    const publish = () =>
      port.current?.postMessage({
        kind: "context",
        theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
        draftAvailable: open && !disabled && plugin.permissions.includes("draft:insert"),
        ...(plugin.permissions.includes("context:read") &&
          scope.startsWith("thread:") && { threadId: scope.slice(7) }),
        results,
        artifacts,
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
