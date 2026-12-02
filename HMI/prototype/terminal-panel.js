/* The human line terminal is activated by the service launch URL in this browser tab. */
window.TerminalPanel = (() => {
  "use strict";
  const storageKey = "harnessgrad.human-terminal.launch";
  let key = "";
  try { key = sessionStorage.getItem(storageKey) || ""; } catch {}
  function remember(value) {
    key = value;
    try {
      if (value) sessionStorage.setItem(storageKey, value);
      else sessionStorage.removeItem(storageKey);
    } catch {}
  }
  const url = new URL(location.href), fragment = new URLSearchParams(url.hash.slice(1));
  if (fragment.has("terminal")) {
    const value = fragment.get("terminal");
    if (/^[\w-]{43}$/.test(value)) remember(value);
    fragment.delete("terminal");
    url.hash = fragment.toString();
    history.replaceState(history.state, "", url.href);
  }

  function node(tag, cls, text) {
    const element = document.createElement(tag);
    element.className = cls;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function control(label, action) {
    const item = node("button", "ht-button", label);
    item.type = "button";
    item.addEventListener("click", action);
    return item;
  }

  function mount({panel, getSessionId, ensureSession, insertText}) {
    let session = null, token = null, shell = null, offset = 0, epoch = 0, pendingInput = null;
    let visible = false, checking = false, busy = false, polling = null, disposed = false;
    const container = node("section", "ht-panel");
    const head = node("div", "ht-head"), state = node("span", "ht-state", "未连接");
    head.append(node("h2", "ht-title", "本机终端"), state);
    const note = node("p", "ht-help", "Bash 行模式 · 使用本机账户权限，当前进程与目录随会话保留。");
    const notice = node("div", "ht-notice"); notice.setAttribute("role", "status");
    const unlock = node("form", "ht-unlock"), secret = node("input", "ht-secret");
    secret.type = "password"; secret.autocomplete = "off"; secret.placeholder = "启动地址中 #terminal= 后的密钥";
    secret.setAttribute("aria-label", "启动密钥");
    const enable = node("button", "ht-button", "连接终端"); unlock.append(secret, enable);
    const actions = node("div", "ht-actions");
    const start = control("启动 Bash", () => perform("open"));
    const stop = control("中断", () => perform("interrupt"));
    const end = control("结束终端", () => perform("exit"));
    const cite = control("引用输出到对话", () => {
      const range = getSelection();
      const chosen = range?.anchorNode && output.contains(range.anchorNode) && output.contains(range.focusNode) ? range.toString() : "";
      const excerpt = (chosen || output.textContent).slice(-3000).trim();
      if (excerpt) insertText?.("终端输出\n\n" + excerpt);
    });
    actions.append(start, stop, end, cite);
    const output = node("pre", "ht-output");
    output.tabIndex = 0; output.setAttribute("aria-label", "终端输出");
    const form = node("form", "ht-form"), input = node("input", "ht-input");
    input.type = "text"; input.autocomplete = "off"; input.spellcheck = false;
    input.placeholder = "输入一行命令，按 Enter 执行"; input.setAttribute("aria-label", "终端命令或输入");
    const send = node("button", "ht-send", "执行"); form.append(input, send);
    container.append(head, note, notice, unlock, actions, output, form);
    panel.replaceChildren(container);

    function update() {
      unlock.hidden = !visible || !canUseHTTP() || !!key || checking || !!token || notice.dataset.disabled === "true";
      start.hidden = !token || !!shell?.running;
      const active = !!shell?.running;
      stop.hidden = end.hidden = !active; form.hidden = !active;
      start.disabled = stop.disabled = end.disabled = send.disabled = busy;
      cite.hidden = !insertText || !output.textContent;
      state.textContent = active ? "运行中" : shell ? "已退出" : token ? "已连接" : "未连接";
    }
    function canUseHTTP() { return ["http:", "https:"].includes(location.protocol); }

    async function call(method, body, auth, signal) {
      const response = await fetch("/api/terminal/" + method, {method:"POST", cache:"no-store", signal,
        headers:{"Content-Type":"application/json", "X-Harness-Terminal":auth}, body:JSON.stringify(body)});
      const result = await response.json();
      if (!response.ok) {
        const error = new Error(result.error || "终端操作失败");
        error.status = response.status; throw error;
      }
      return result;
    }

    function show(text) { notice.textContent = text; notice.hidden = !text; }
    function append(text, truncated) {
      const wasAtEnd = output.scrollHeight - output.clientHeight - output.scrollTop < 65;
      if (truncated) show("终端仅保留最新输出，较早的内容已截断。");
      const cleaned = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
        .replace(/\r\n/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
      output.textContent = ((truncated ? "…较早的输出已截断…\n" : output.textContent) + cleaned).slice(-65536);
      if (wasAtEnd) output.scrollTop = output.scrollHeight;
    }

    function stopRead() { polling?.abort(); polling = null; }
    async function readLoop(mark) {
      if (!visible || !shell || polling) return;
      const controller = new AbortController(); polling = controller;
      const id = shell.id;
      try {
        while (visible && mark === epoch && shell?.id === id) {
          const result = await call("read", {session,id,offset}, token, controller.signal);
          if (mark !== epoch || controller.signal.aborted) return;
          append(result.text, result.truncated); offset = result.offset;
          shell = {id:result.id,running:result.running};
          update();
          if (!result.running) break;
        }
      } catch (error) {
        if (!controller.signal.aborted && mark === epoch) show(error.message);
      } finally {
        if (polling === controller) polling = null;
      }
    }

    async function refresh() {
      if (!visible || disposed) return;
      const next = getSessionId?.() ?? null;
      if (checking && next === session) return;
      if (token && next && session === next) { readLoop(epoch); return; }
      const mark = ++epoch; stopRead(); checking = true; busy = false;
      session = next; token = null; shell = null; offset = 0; output.textContent = "";
      delete notice.dataset.disabled;
      try {
        if (!canUseHTTP()) throw new Error("请启动本机服务后打开终端。");
        const runtime = await fetch("/api/runtime", {cache:"no-store"}).then(r => r.json());
        if (mark !== epoch) return;
        if (!runtime.terminal) {
          notice.dataset.disabled = "true";
          throw new Error("服务未开启人用终端。启动时可加 --terminal。");
        }
        if (!key) { show("打开服务启动时显示的完整地址，或输入本次启动密钥。"); return; }
        const target = next || await ensureSession?.();
        if (mark !== epoch) return;
        if (!target) throw new Error("先在左侧新建或打开一个工作会话。");
        const result = await call("connect", {session:target}, key);
        if (mark !== epoch) return;
        session = target; token = result.token; shell = result.shell;
        show(shell ? "" : "点击「启动 Bash」打开当前会话的终端。");
        if (shell) readLoop(mark);
      } catch (error) {
        if (mark === epoch) {
          if (error.status === 403) remember("");
          show(error.message);
        }
      } finally {
        if (mark === epoch) { checking = false; update(); }
      }
    }
    async function perform(method, text) {
      if (!token || busy || !visible) return;
      const mark = epoch, previous = shell?.id;
      busy = true; update();
      try {
        const body = {session};
        if (method !== "open") body.id = previous;
        if (method === "input") {
          if (pendingInput?.id !== previous || pendingInput?.text !== text) {
            pendingInput = {id:previous, text, request_id:crypto.randomUUID()};
          }
          Object.assign(body, pendingInput);
        }
        const result = await call(method, body, token);
        if (mark !== epoch) return;
        if (result.id !== previous) { stopRead(); output.textContent = ""; offset = 0; }
        shell = result; show("");
        if (method === "input") { input.value = ""; pendingInput = null; }
        update();
        if (result.running) { input.focus(); readLoop(mark); }
      } catch (error) { if (mark === epoch) show(error.message); }
      finally { if (mark === epoch) { busy = false; update(); } }
    }
    unlock.onsubmit = event => {
      event.preventDefault();
      const value = secret.value.trim();
      if (!/^[\w-]{43}$/.test(value)) { show("启动密钥格式无效。"); return; }
      remember(value); secret.value = ""; refresh();
    };
    form.onsubmit = event => { event.preventDefault(); perform("input", input.value); };
    input.onkeydown = event => {
      if (event.ctrlKey && event.key.toLowerCase() === "c" && input.selectionStart === input.selectionEnd) {
        event.preventDefault(); perform("interrupt");
      }
    };
    function hide() { visible = false; epoch++; checking = false; busy = false; stopRead(); }
    update();
    return {open(){visible=true; refresh();}, refresh, hide, dispose(){ hide(); disposed=true; }};
  }
  return {mount};
})();
