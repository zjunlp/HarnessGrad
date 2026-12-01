/* 启动：只做配置，不做对话。
 *
 * 这个页面替代原来"聊天 + 跑实验弹窗"的混合界面：跑实验本来就是一组参数 + 一条服务端
 * 生成的命令 + 一次预检，把它塞进对话框里，读者会以为对话内容会影响这次运行 —— 不会。
 */
(() => {
  "use strict";
  const t = (key) => window.HGI18n.t(key);
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let FORM = null, seq = 0, previewTimer;
  let installationPreview = {};
  const card = { dataset: "", harness: "", task_backend: "mock", task_model: "", task_base_url: "", task_api_key: "",
                 harness_mode: "", harness_version: "", installation_sha256: "",
                 method: "none", improver: "", improver_model: "",
                 rounds: 3, jobs: 1, trials: 1, sampling: "all", candidate_sha256: "", candidate_filesystem_sha256: "", custom_method_sha256: "" };

  function field(label, control, hint) {
    return `<label class="field"><span class="field__label">${esc(label)}</span>${control}` +
      (hint ? `<span class="field__hint">${esc(hint)}</span>` : "") + "</label>";
  }
  const select = (id, rows, value) => `<select class="select" id="${id}">` +
    rows.map((r) => `<option value="${esc(r.value)}"${r.value === value ? " selected" : ""}>${esc(r.label)}</option>`).join("") + "</select>";

  async function load() {
    FORM = await (await fetch("/api/launch/form")).json();
    const d = FORM.defaults || {};
    card.dataset = card.dataset || d.dataset || (FORM.datasets[0] || {}).name || "";
    const requestedCandidate = new URLSearchParams(location.search).get("candidate");
    if (requestedCandidate && (FORM.candidates || []).some((c) => c.name === requestedCandidate)) {
      card.harness = `candidate:${requestedCandidate}`;
    }
    card.harness = card.harness || d.harness || (FORM.harnesses[0] || "");
    card.task_backend = d.task_backend || card.task_backend;
    card.task_model = card.task_model || d.task_model || "";
    card.task_base_url = card.task_base_url || d.task_base_url || "";
    card.improver = card.improver || d.improver || ((FORM.improvers || [])[0] || {}).name || "";
    const methodRows = window.HGLaunchMethods.rows(FORM.methods || [], t("ls.47"));
    card.method = window.HGLaunchMethods.selected(methodRows, card.method, d.method);
    if (d.rounds) card.rounds = d.rounds;
    if (card.method === "none") card.rounds = 0;
    $("preset-hint").textContent = t("ls.78").replace("{d}", FORM.datasets.length).replace("{h}", FORM.harnesses.length).replace("{m}", Math.max(0, methodRows.length - 1));
    const authored = FORM.datasets.filter((x) => x.name.startsWith("authored_"));
    $("fields").innerHTML = [
      field(t("ls.46"), select("f-dataset",
        [...authored.map((x) => ({ value: x.name, label: `${x.name}${t("ls.80")}` })),
         ...FORM.datasets.filter((x) => !x.name.startsWith("authored_"))
           .map((x) => ({ value: x.name, label: x.kind === 'fixture' ? `${x.name} (test fixture)` : x.name }))], card.dataset)),
      field("task-harness", select("f-harness", [...FORM.harnesses.map((h) => ({ value: h, label: h })),
        ...(FORM.candidates || []).map((c) => ({ value: `candidate:${c.name}`, label: `${c.name} (candidate)` }))], card.harness)),
      `<div id="launch-install-mode" hidden>${field(t("ls.installMode"), select("f-harness-mode", [], ""))}</div>`,
      `<div id="launch-install-version" hidden>${field(t("ls.installVersion"), select("f-harness-version", [], ""))}</div>`,
      field("task backend", select("f-task-backend", [{ value: "mock", label: "mock" }, { value: "openai", label: "openai" }], card.task_backend)),
      field("task-model", `<input class="input" id="f-task-model" list="task-models" value="${esc(card.task_model)}"><datalist id="task-models">${(FORM.task_models || []).map((m) => `<option value="${esc(m)}"></option>`).join("")}</datalist>`),
      field("task base URL", `<input class="input" id="f-task-base-url" value="${esc(card.task_base_url)}" placeholder="${esc(d.task_base_url_reenter ? t("ls.urlReenter") : d.task_base_url_redacted ? t("ls.urlHidden") : "https://…/v1")}">`),
      field("task API key", `<input class="input" id="f-task-api-key" type="password" autocomplete="new-password" value="${esc(card.task_api_key)}" placeholder="${d.task_api_key_set ? t("ls.55") : "API key"}">`),
      field(t("ls.79"), select("f-method", methodRows, card.method), t("ls.48")),
      field("meta-harness", select("f-improver", [], "")),
      field("meta-model", `<input class="input" id="f-improver-model" list="meta-models" value="${esc(card.improver_model)}"><datalist id="meta-models">${(FORM.meta_models || []).map((m) => `<option value="${esc(m)}"></option>`).join("")}</datalist>`),
      field(t("ls.52"), `<input class="input" id="f-rounds" type="number" min="0" max="20" value="${esc(card.rounds)}">`, t("ls.54")),
      field(t("ls.53"), `<input class="input" id="f-jobs" type="number" min="1" max="64" value="${esc(card.jobs)}">`),
      field("trials", `<input class="input" id="f-trials" type="number" min="1" max="3" value="${esc(card.trials)}">`),
    ].join("");
    const bind = (id, key, cast, event = "change") => {
      const el = $(id); if (!el) return;
      el[`on${event}`] = () => {
        card[key] = cast ? cast(el.value) : el.value;
        if (event === "input") schedulePreview(); else preview();
      };
    };
    const syncEditor = () => {
      const single = card.rounds === 0 || card.method === "none";
      const selfContained = card.method.startsWith("custom:") ||
        (FORM.methods || []).some(row => row.name === card.method && row.self_contained);
      const choices = (FORM.improvers || []).filter(row => row.kind === "cli");
      const allowNone = single || selfContained;
      const control = $("f-improver");
      control.replaceChildren();
      if (allowNone) control.add(new Option("none", "none"));
      choices.forEach(row => control.add(new Option(row.label || row.name, row.name)));
      if (!choices.some(row => row.name === card.improver) && !(selfContained && card.improver === "none")) {
        card.improver = d.improver || choices[0]?.name || "";
      }
      control.value = single ? "none" : card.improver;
      control.disabled = single;
      const model = $("f-improver-model");
      model.disabled = single || card.improver === "none";
      model.placeholder = model.disabled ? "" : (choices.find(row => row.name === card.improver)?.model || "");
    };
    syncEditor();
    const syncInstallation = () => {
      const details = (FORM.installations || {})[card.harness];
      const modes = Object.keys(details?.modes || {});
      $("launch-install-mode").hidden = modes.length < 2;
      $("launch-install-version").hidden = !details;
      if (!details) return;
      if (!modes.includes(card.harness_mode)) card.harness_mode = details.default_mode;
      const mode = $("f-harness-mode");
      mode.replaceChildren(...modes.map(name => new Option(
        details.modes[name].length ? name : `${name} — ${t("ls.installMissing")}`, name)));
      mode.value = card.harness_mode;
      const version = $("f-harness-version");
      version.replaceChildren(new Option(t("ls.installAutomatic"), ""),
        ...details.modes[card.harness_mode].map(row => new Option(
          row.verified ? row.version : `${row.version} — ${t("ls.installUnverified")}`, row.version)));
      version.value = card.harness_version;
    };
    syncInstallation();
    bind("f-dataset", "dataset");
    $("f-harness").onchange = (event) => {
      card.harness = event.target.value;
      card.harness_mode = card.harness_version = "";
      installationPreview = {};
      syncInstallation();
      preview();
    };
    $("f-harness-mode").onchange = (event) => {
      card.harness_mode = event.target.value;
      card.harness_version = "";
      installationPreview = {};
      syncInstallation();
      preview();
    };
    $("f-harness-version").onchange = (event) => {
      card.harness_version = event.target.value;
      installationPreview = {};
      preview();
    };
    $("f-task-backend").onchange = (event) => {
      card.task_backend = event.target.value;
      installationPreview = {};
      if (card.task_backend === "mock") card.task_model = "mock";
      else if (card.task_model === "mock") card.task_model = "";
      $("f-task-model").value = card.task_model;
      preview();
    };
    bind("f-task-model", "task_model", null, "input"); bind("f-task-base-url", "task_base_url", null, "input");
    bind("f-task-api-key", "task_api_key", null, "input");
    $("f-method").onchange = (event) => {
      card.method = event.target.value;
      if (card.method === "none") {
        card.rounds = 0;
        $("f-rounds").value = "0";
      } else if (card.rounds === 0) {
        card.rounds = Number(d.rounds) || 3;
        $("f-rounds").value = String(card.rounds);
      }
      syncEditor();
      preview();
    };
    $("f-rounds").oninput = event => { card.rounds = Number(event.target.value); syncEditor(); schedulePreview(); };
    $("f-improver").onchange = event => {
      card.improver = event.target.value;
      card.improver_model = "";
      $("f-improver-model").value = "";
      syncEditor();
      preview();
    };
    bind("f-improver-model", "improver_model", null, "input");
    bind("f-jobs", "jobs", Number, "input");
    bind("f-trials", "trials", Number, "input");
    preview();
  }

  function schedulePreview() {
    clearTimeout(previewTimer);
    seq++;
    $("go").disabled = true;
    previewTimer = setTimeout(preview, 250);
  }

  async function preview() {
    clearTimeout(previewTimer);
    const mine = ++seq;
    $("go").disabled = true;
    const bad = [[t("ls.52"), card.rounds, 0, 20], [t("ls.53"), card.jobs, 1, 64], ["trials", card.trials, 1, 3]]
      .find(([, v, lo, hi]) => !Number.isInteger(v) || v < lo || v > hi);
    if (bad) {
      $("scope").textContent = "";
      $("cmd").textContent = t("ls.56");
      state("bad", `${bad[0]} ${t("ls.81")} ${bad[2]}..${bad[3]}`); $("go").disabled = true; return;
    }
    const selection = installationPreview;
    if (selection.pending) await selection.pending.catch(() => {});
    if (mine !== seq) return;
    const previewBody = { dataset: card.dataset, harness: card.harness,
      harness_mode: card.harness_mode, harness_version: card.harness_version,
      installation_sha256: selection.sha256 || "",
      task_backend: card.task_backend, task_model: card.task_model, task_base_url: card.task_base_url,
      rounds: card.rounds, jobs: card.jobs, trials: card.trials,
      improver: card.improver, improver_model: card.improver_model,
      task_key_present: Boolean(card.task_api_key),
      method: card.method, sampling: card.sampling };
    const request = fetch('/api/launch/preview', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(previewBody) }).then(r => r.json());
    if ((FORM.installations || {})[card.harness] && !selection.sha256) selection.pending = request;
    try {
      const d = await request;
      if (selection.pending === request || mine === seq) selection.sha256 = d.installation?.sha256;
      if (mine !== seq) return;
      const scope = d.scope || {};
      const zh = window.HGI18n.language === "zh";
      const unknown = zh ? "未确定" : "not determined";
      const solver = scope.solver || {}, editor = scope.editor || {};
      const wire = { chat: "Chat Completions", responses: "Responses" }[solver.wire];
      const installation = d.installation;
      const labels = zh ? ["任务范围", "任务数", "预算", "Solver（执行任务）", "Editor（改进）", "环境与 judge"]
        : ["Task scope", "Task count", "Budget", "Solver (task execution)", "Editor (improvement)", "Environment and judge"];
      const meaning = zh ? "round 0 测量所选任务集；rounds=0 表示无改进轮，不表示只测一题。"
        : "Round 0 measures the selected task set; rounds=0 means no improvement rounds, not one task.";
      $("scope").textContent = [
        `${labels[0]}: ${scope.dataset || unknown} / ${scope.side || unknown} / ${scope.split || unknown} / ${scope.sampling || unknown}`,
        `${labels[1]}: ${unknown}. ${meaning}`,
        `${labels[2]}: rounds=${scope.rounds ?? unknown}, trials/task=${scope.trials_per_task ?? unknown}, jobs=${scope.jobs ?? unknown}`,
        `${labels[3]}: ${solver.backend || unknown} / ${solver.model || unknown}${wire ? ` / ${wire}` : ""}`,
        ...(installation ? [`${t("ls.installVersion")}: ${card.harness} ${installation.version} / ${installation.mode}` +
          (installation.verified ? "" : ` — ${t("ls.installUnverified")}`)] : []),
        `${labels[4]}: ${editor.method || unknown} / ${editor.improver || unknown} / ${editor.model || unknown}` +
          (editor.active === false ? (zh ? "；本次无需模型编辑" : "; no model editing") : "") +
          (editor.kind === "cli" ? (zh ? "；provider 由 CLI 配置" : "; provider configured by CLI") : ""),
        `${labels[5]}: ${unknown} — ${zh ? "由数据集和运行配置决定；可能产生独立模型调用。" : "resolved from dataset and runtime configuration; may use separate model calls."}`,
      ].join("\n");
      $("cmd").textContent = (d.argv || []).map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a)).join(" ") || t("ls.57");
      const ok = Boolean(d.preflight && d.preflight.ok);
      card.installation_sha256 = ok ? (installation?.sha256 || "") : "";
      card.candidate_sha256 = ""; card.candidate_filesystem_sha256 = "";
      card.custom_method_sha256 = ok && card.method.startsWith("custom:") ? (d.custom_method_sha256 || "") : "";
      if (ok && card.harness.startsWith("candidate:")) {
        const at = (flag) => { const i = (d.argv || []).indexOf(flag); return i < 0 ? "" : d.argv[i + 1]; };
        card.candidate_sha256 = at("--expected-harness-sha256");
        card.candidate_filesystem_sha256 = at("--expected-harness-filesystem-sha256");
      }
      state(ok ? "ok" : "bad", ok ? t("ls.58")
        : `${t("ls.83")}${(d.preflight || {}).detail || (d.preflight || {}).error || t("ls.59")}`);
      $("go").disabled = !ok || (card.harness.startsWith("candidate:") && (!card.candidate_sha256 || !card.candidate_filesystem_sha256)) ||
        (card.method.startsWith("custom:") && card.rounds > 0 && !card.custom_method_sha256);
    } catch (error) {
      if (mine !== seq) return;
      state("bad", `${t("ls.82")}${error.message}`); $("go").disabled = true;
    } finally {
      if (selection.pending === request) delete selection.pending;
    }
  }

  function state(tone, text) {
    const el = $("state");
    el.dataset.tone = tone === "ok" ? "ok" : tone === "bad" ? "bad" : "wait";
    el.textContent = text;
  }

  function launchFailure(out, message) {
    out.className = "wlog";
    out.textContent = message;
  }

  function launchSuccess(out, data) {
    const runId = String(data.run_id || "");
    const argv = Array.isArray(data.argv) ? data.argv.map(String).join(" ") : "";
    const runHref = `/index.html#/runs/${encodeURIComponent(runId)}`;
    out.className = "card";
    out.innerHTML = `<div class="card__body hg-stack">
      <div><strong>${esc(t("ls.130"))}</strong><div class="field__hint">${esc(t("ls.131"))}</div></div>
      <dl class="kv"><dt>${esc(t("ls.132"))}</dt><dd class="hg-mono">${esc(runId || "—")}</dd></dl>
      <div class="hg-row" style="flex-wrap:wrap">
        <a class="btn btn--primary" id="open-launched-run" href="${esc(runHref)}">${esc(t("ls.133"))}</a>
        <button class="btn" type="button" id="show-launched-log">${esc(t("ls.134"))}</button>
      </div>
      <pre class="wlog" id="launched-log" hidden></pre>
      ${argv ? `<details><summary>${esc(t("ls.135"))}</summary><pre class="wcmd hg-mono">${esc(argv)}</pre></details>` : ""}
    </div>`;
    const button = out.querySelector("#show-launched-log");
    const log = out.querySelector("#launched-log");
    if (!runId) {
      button.disabled = true;
      return;
    }
    button.addEventListener("click", async () => {
      log.hidden = false;
      log.textContent = t("ls.136");
      button.disabled = true;
      try {
        const response = await fetch(`/api/runs/${encodeURIComponent(runId)}/launch-log`);
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.detail || payload.error || response.status);
        log.textContent = t("ls.137") + (payload.truncated ? "…\n" : "") + (payload.text || t("ls.138"));
      } catch (error) {
        log.textContent = `${t("ls.85")}${error.message}`;
      } finally {
        button.disabled = false;
      }
    });
  }

  async function go() {
    $("go").disabled = true;
    const out = $("result"); out.hidden = false; launchFailure(out, t("ls.60"));
    try {
      const response = await fetch("/api/runs", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(card) });
      const d = await response.json();
      if (response.ok) launchSuccess(out, d);
      else launchFailure(out, `${t("ls.84")}${d.detail || d.error || response.status}`);
      if (d.error === "installation-unavailable") installationPreview = {};
      if (!response.ok) state("bad", t("ls.61"));
    } catch (error) {
      launchFailure(out, `${t("ls.85")}${error.message}`);
    } finally {
      preview();
    }
  }

  function bind() {
    $("cmd").textContent = t("ls.7"); $("state").textContent = t("ls.8");
    $("go").addEventListener("click", go);
    $("load-method-template").addEventListener("click", async () => {
      const status = $("method-create-status");
      try {
        const response = await fetch('/api/custom-methods/template');
        const data = await response.json();
        if (!response.ok || data.error) throw new Error(data.error || response.status);
        $("custom-method-source").value = data.source;
        status.textContent = "模板已载入 / Template loaded";
      } catch (e) { status.textContent = e.message; }
    });
    $("create-method").addEventListener("click", async () => {
      const status = $("method-create-status");
      try {
        const response = await fetch('/api/custom-methods', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({name: $("custom-method-name").value.trim(), source: $("custom-method-source").value}) });
        const data = await response.json();
        if (!response.ok) throw new Error(data.detail || data.error || response.status);
        const value = `custom:${data.name}`;
        $("f-method").add(new Option(`${data.name} (custom)`, value));
        $("f-method").value = value;
        $("f-method").dispatchEvent(new Event("change"));
        status.textContent = "已保存并选中；请检查预览 / Saved and selected; review the preview.";
      } catch (e) { status.textContent = e.message; }
    });
    load().catch((error) => { $("fields").innerHTML = `<div class="empty">${t("ls.86")}${esc(error.message)}</div>`; });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bind);
  else bind();
})();
