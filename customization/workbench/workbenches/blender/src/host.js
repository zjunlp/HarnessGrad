export function connectHost(handlers) {
  let port;
  let next = 0;
  const pending = new Map();
  const nonce = location.hash.slice(1);

  window.addEventListener("message", function connect(event) {
    if (
      event.source !== window.parent ||
      event.data?.kind !== "workbench:connect" ||
      event.data.version !== 1 ||
      event.data.nonce !== nonce ||
      event.ports.length !== 1
    )
      return;
    window.removeEventListener("message", connect);
    port = event.ports[0];
    port.onmessage = ({ data }) => {
      if (data?.kind === "reply") pending.get(data.id)?.(data);
      handlers[data?.kind]?.(data);
    };
    handlers.connected();
  });
  window.parent.postMessage({ kind: "workbench:ready", nonce, version: 1 }, "*");

  return {
    send(message) {
      port?.postMessage(message);
    },
    request(message, timeout = 55_000) {
      if (!port) return Promise.reject(new Error("工作台未连接 WebUI。"));
      return new Promise((resolve, reject) => {
        const id = ++next;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("Blender 请求超时。"));
        }, timeout);
        pending.set(id, ({ ok, value }) => {
          clearTimeout(timer);
          pending.delete(id);
          if (ok) resolve(value);
          else reject(new Error(typeof value === "string" ? value : "操作失败。"));
        });
        port.postMessage({ ...message, id });
      });
    },
  };
}
