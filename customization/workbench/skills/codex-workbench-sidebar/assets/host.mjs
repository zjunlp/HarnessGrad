const errorText = (error) => (error instanceof Error ? error.message : String(error));

export function mountWorkbench(root, manifest, createWorkbench) {
  const specifications = new Map((manifest.tools || []).map((tool) => [tool.name, tool]));
  const requests = new Map();
  let port;
  let context;
  let editor;
  let sequence = 0;
  let connection = false;
  let toolsAvailable = true;
  let active;

  const nonce = location.hash.slice(1);
  const embedded = window.parent !== window && Boolean(nonce);
  let attached;
  let attachTimeout;
  const attachment = new Promise((resolve) => {
    attached = resolve;
  });
  if (embedded) attachTimeout = setTimeout(() => attached(false), 12_000);
  const send = (message) => port?.postMessage(message);
  function announceTools() {
    if (editor && specifications.size) send({ kind: "tools-ready", available: toolsAvailable });
  }
  const request = async (message) => {
    if (!port && (!embedded || !(await attachment)))
      throw new Error("The workbench is not connected.");
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        requests.delete(id);
        send({ kind: "cancel", id });
        reject(new Error("The workbench host did not respond."));
      }, 15_000);
      requests.set(id, ({ ok, value }) => {
        clearTimeout(timeout);
        requests.delete(id);
        if (ok) resolve(value);
        else
          reject(new Error(typeof value === "string" ? value : "The host declined the request."));
      });
      send({ ...message, id });
    });
  };
  const bridge = {
    insertDraft: (text) =>
      request({ kind: "draft", text }).then(
        () => true,
        () => false,
      ),
    read: (name, query = {}) =>
      request({ kind: "read", name, query: new URLSearchParams(query).toString() }),
    close: () => send({ kind: "close" }),
    setToolAvailability(available) {
      toolsAvailable = available === true;
      if (!toolsAvailable) active?.controller.abort();
      announceTools();
    },
  };

  const reply = (id, ok, value) => send({ kind: "tool-result", id, reply: { ok, value } });
  async function runTool(job) {
    const spec = specifications.get(job.tool);
    if (!editor || !spec || !toolsAvailable || active) {
      reply(job.id, false, "The editor is busy or the tool is unavailable.");
      return;
    }
    const controller = new AbortController();
    const signal = controller.signal;
    const check = () => {
      signal.throwIfAborted();
      if (Date.now() >= job.expiresAt) throw new Error("The workbench request expired.");
    };
    const call = { id: job.id, signal, expiresAt: job.expiresAt };
    active = { id: job.id, controller };
    const timeout = setTimeout(() => controller.abort(), Math.max(0, job.expiresAt - Date.now()));
    try {
      check();
      const handler = editor.tools[job.tool];
      let result;
      if (spec.access === "read") {
        result = await handler(job.args, call);
      } else {
        const operation = await handler.prepare(job.args, call);
        check();
        if (job.approvalRequired !== false && !(await editor.confirm(operation.preview, call)))
          throw new Error("The user declined the change.");
        check();
        result = await operation.apply(call);
      }
      check();
      reply(job.id, true, result);
    } catch (error) {
      if (!signal.aborted) reply(job.id, false, errorText(error));
    } finally {
      clearTimeout(timeout);
      active = undefined;
    }
  }

  function receive({ data }) {
    switch (data?.kind) {
      case "reply":
        requests.get(data.id)?.(data);
        break;
      case "context":
        context = data;
        document.documentElement.dataset.theme = data.theme === "dark" ? "dark" : "light";
        editor?.onContext?.(data);
        break;
      case "tool-connection":
        connection = data.connected === true;
        if (!connection) active?.controller.abort();
        editor?.onConnection?.(connection);
        break;
      case "tool-call":
        void runTool(data);
        break;
      case "tool-cancel":
        if (active?.id === data.id) active.controller.abort();
        break;
    }
  }

  function connect(event) {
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
    port.onmessage = receive;
    clearTimeout(attachTimeout);
    attached(true);
    announceTools();
  }
  if (embedded) {
    window.addEventListener("message", connect);
    window.parent.postMessage({ kind: "workbench:ready", nonce, version: 1 }, "*");
  }

  async function start() {
    try {
      const implementation = await createWorkbench(root, bridge);
      const tools = new Map(Object.entries(implementation.tools || {}));
      for (const [name, spec] of specifications) {
        const handler = tools.get(name);
        const wired =
          spec.access === "read"
            ? typeof handler === "function"
            : typeof handler?.prepare === "function" &&
              typeof implementation.confirm === "function";
        if (!wired) throw new Error(`Missing handler or approval UI for ${name}.`);
      }
      for (const name of tools.keys())
        if (!specifications.has(name)) throw new Error(`Tool ${name} is missing from plugin.json.`);
      editor = implementation;
      if (context) editor.onContext?.(context);
      editor.onConnection?.(connection);
      announceTools();
    } catch (error) {
      const status = document.createElement("p");
      status.setAttribute("role", "alert");
      status.textContent = errorText(error);
      root.replaceChildren(status);
    }
  }
  void start();
}
