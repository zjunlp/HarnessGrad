export function connectHost({ onContext, onToolCall, onToolCancel, onToolConnection }) {
  const nonce = location.hash.slice(1);
  const pending = new Map();
  let port;
  let sequence = 0;
  let toolsReady = false;
  if (window.parent !== window && nonce) {
    const connect = (event) => {
      const { data } = event;
      if (
        event.source !== window.parent ||
        data?.kind !== "workbench:connect" ||
        data.version !== 1 ||
        data.nonce !== nonce ||
        event.ports.length !== 1
      )
        return;
      window.removeEventListener("message", connect);
      port = event.ports[0];
      port.onmessage = ({ data }) => {
        if (data?.kind === "context") onContext(data);
        if (data?.kind === "reply") pending.get(data.id)?.(data.ok === true);
        if (data?.kind === "tool-connection") onToolConnection(data.connected === true);
        if (data?.kind === "tool-call") onToolCall(data);
        if (data?.kind === "tool-cancel") onToolCancel(data.id);
      };
      if (toolsReady) port.postMessage({ kind: "tools-ready" });
    };
    window.addEventListener("message", connect);
    window.parent.postMessage({ kind: "workbench:ready", version: 1, nonce }, "*");
  }
  return {
    ready() {
      toolsReady = true;
      port?.postMessage({ kind: "tools-ready" });
    },
    toolResult(id, ok, value) {
      port?.postMessage({ kind: "tool-result", id, reply: { ok, value } });
    },
    insertDraft(text) {
      if (!port) return Promise.resolve(false);
      return new Promise((resolve) => {
        const id = ++sequence;
        const settle = (ok) => {
          pending.delete(id);
          clearTimeout(timeout);
          resolve(ok);
        };
        const timeout = setTimeout(() => settle(false), 5000);
        pending.set(id, settle);
        port.postMessage({ kind: "draft", id, text });
      });
    },
    close() {
      port?.postMessage({ kind: "close" });
    },
  };
}
