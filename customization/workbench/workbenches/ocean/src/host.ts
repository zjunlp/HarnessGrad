import { useSyncExternalStore } from "react";

export type AgentResult = { id: string; server: string; tool: string; data: unknown };
type HostContext = { draftAvailable: boolean; results: AgentResult[] };

const listeners = new Set<() => void>();
const nonce = location.hash.slice(1);
const embedded = window.parent !== window;
let context: HostContext = { draftAvailable: false, results: [] };
type Inspect = (tool: string, args: {query?: string; stationId?: string; hours?: number}) => unknown;
let inspect: Inspect | undefined;
export function bindOcean(handler: Inspect) {
  inspect = handler;
  port?.postMessage({ kind: "tools-ready" });
  return () => { if (inspect === handler) inspect = undefined; };
}
let sequence = 0;
let port: MessagePort | undefined;
const pending = new Map<number, (ok: boolean, value?: unknown) => void>();

if (embedded) {
  const connect = (event: MessageEvent) => {
    if (
      event.source !== window.parent ||
      event.data?.kind !== "workbench:connect" ||
      event.data?.version !== 1 ||
      event.data?.nonce !== nonce ||
      event.ports.length !== 1
    )
      return;
    window.removeEventListener("message", connect);
    port = event.ports[0];
    port.onmessage = ({ data }) => {
      if (data?.kind === "tool-call") {
        try {
          if (!inspect || data.expiresAt <= Date.now()) throw new Error("观测界面未就绪或请求已过期");
          const value = inspect(data.tool, data.args);
          port?.postMessage({ kind: "tool-result", id: data.id, reply: {ok:true, value} });
        } catch (error) {
          port?.postMessage({ kind: "tool-result", id: data.id, reply: {ok:false, value:String(error)} });
        }
      }
      if (data?.kind === "reply") pending.get(data.id)?.(data.ok === true, data.value);
      if (data?.kind === "context") {
        document.documentElement.dataset.theme = data.theme === "dark" ? "dark" : "light";
        context = {
          draftAvailable: data.draftAvailable === true,
          results: Array.isArray(data.results) ? data.results : [],
        };
        for (const listener of listeners) listener();
      }
    };
  };
  window.addEventListener("message", connect);
  window.parent.postMessage({ kind: "workbench:ready", version: 1, nonce }, "*");
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.defaultPrevented) port?.postMessage({ kind: "close" });
  });
}

export function useHostContext() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => context,
  );
}

function request<T>(payload: { kind: string } & Record<string, string>, signal?: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const activePort = port;
    if (!activePort || signal?.aborted) return reject(new Error("Workbench bridge unavailable"));
    const id = ++sequence;
    const complete = (ok: boolean, value?: unknown) => {
      pending.delete(id);
      window.clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
      if (ok) resolve(value as T);
      else reject(new Error("Workbench request failed"));
    };
    const cancel = () => {
      activePort.postMessage({ kind: "cancel", id });
      complete(false);
    };
    const timeout = window.setTimeout(cancel, 15_000);
    pending.set(id, complete);
    signal?.addEventListener("abort", cancel, { once: true });
    activePort.postMessage({ ...payload, id });
  });
}

export function insertDraft(text: string): Promise<boolean> {
  return request({ kind: "draft", text }).then(
    () => true,
    () => false,
  );
}

export async function getObservations<T>(url: string, signal: AbortSignal) {
  if (embedded) {
    const [resource, query = ""] = url.split("?");
    return request<T>({ kind: "read", name: `coastal.${resource}`, query }, signal);
  }
  const response = await fetch(`/api/workbench/coastal/${url}`, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("NOAA data unavailable");
  return response.json() as Promise<T>;
}

export function isConnected() {
  return !embedded || Boolean(port);
}
