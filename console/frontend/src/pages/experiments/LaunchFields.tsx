import LaunchVersionPicker, { type LaunchVersion } from "./LaunchVersionPicker";
import { useState, type ReactNode } from "react";
import { FieldError, FieldLabel } from "../../components/primitives/Feedback";
import { ModelSuggestions } from "../../components/primitives/ModelSuggestions";
import { DiscoveryStatus, LocalModel, useModelDiscovery } from "./SolverServices";
import Select from "../../components/primitives/Select";
import type { useI18n } from "../../core/preferences";
import { useResource } from "../../core/resources";
import { apiSolver, cliConnection, counts, editorConnection, editorOptions, invalidCounts, labelMethod, listedMethods, mockSolver } from "./launch";
import type { Catalogue, LaunchConfig } from "./launch";

type Translator = ReturnType<typeof useI18n>["t"];
export type LaunchFieldIssue = { fieldId: string; message: string };

function Field({ label, note, children, required = false, issue, id }: {
  label: string; note?: string; children: ReactNode; required?: boolean; issue?: LaunchFieldIssue; id?: string;
}) {
  return <label className="grid min-w-0 content-start gap-1.5 text-sm">
    <FieldLabel required={required}>{label}</FieldLabel>{children}
    {id && issue?.fieldId === id ? <FieldError id={id + "-error"}>{issue.message}</FieldError>
      : note && <small className="field__hint">{note}</small>}
  </label>;
}

export type HarnessSource = "builtin" | "import" | "library";

export function HarnessFields({ catalogue, config, source, disabled, selectSource, selectHarness, changes, fieldIssue, children, t }: {
  catalogue: Catalogue; config: LaunchConfig; source: HarnessSource; disabled: boolean; t: Translator;
  selectSource: (source: HarnessSource) => void; selectHarness: (ref: string, version?: LaunchVersion) => void;
  changes: (patch: Partial<LaunchConfig>) => void; fieldIssue?: LaunchFieldIssue; children: ReactNode;
}) {
  const versions = catalogue.installations?.[config.harness];
  const modes = Object.keys(versions?.modes ?? {});
  const mode = config.harness_mode || versions?.default_mode || "";
  const installed = versions?.modes[mode] ?? [];
  const sources = [
    { value: "builtin", label: t("Built-in", "内置 Harness") },
    { value: "import", label: t("Import your own", "自己导入") },
    { value: "library", label: t("From library", "从版本库选择") },
  ] as const;
  const placeholder = { value: "", label: t("Choose a Harness", "请选择 Harness") };
  const options = catalogue.harnesses.map(name => ({ value: name, label: name }));
  const missing = config.harness && !options.some(o => o.value === config.harness);
  return <section className="card grid gap-4 p-5" aria-labelledby="launch-harness">
    <h2 id="launch-harness" className="font-semibold">{t("Choose a Harness", "选择 Harness")}</h2>
    <fieldset disabled={disabled} className="grid min-w-0 gap-4">
      <legend className="sr-only">{t("Harness source", "Harness 来源")}</legend>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {sources.map(item => <label key={item.value} className="flex cursor-pointer items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm has-checked:border-accent has-checked:bg-accent-soft">
          <input type="radio" name="harness-source" value={item.value} className="accent-accent"
            checked={source === item.value} onChange={() => selectSource(item.value)} />{item.label}
        </label>)}
      </div>
      {source === "import" && children}
      {source === "builtin" && <Field label={t("Built-in Harness", "内置 Harness")} required id="f-harness" issue={fieldIssue}>
        <Select className="input" id="f-harness" aria-label={t("Built-in Harness", "内置 Harness")} value={config.harness}
          aria-invalid={fieldIssue?.fieldId === "f-harness" || undefined}
          aria-describedby={fieldIssue?.fieldId === "f-harness" ? "f-harness-error" : undefined}
          onValueChange={selectHarness} options={[
            ...(!config.harness ? [placeholder] : []), ...options,
            ...(missing ? [{ value: config.harness, label: t("Unavailable Harness", "此 Harness 暂不可用"), disabled: true }] : []),
          ]} />
      </Field>}
      {source === "library" && <div className="grid min-w-0 gap-2">
        <LaunchVersionPicker catalogue={catalogue} value={config.harness} disabled={disabled} select={selectHarness} />
        <a className="justify-self-start text-sm underline" href="/#/version">{t("Manage libraries", "管理版本库")}</a>
      </div>}
      {source !== "builtin" && fieldIssue?.fieldId === "f-harness" &&
        <FieldError id="f-harness-error">{fieldIssue.message}</FieldError>}
      {modes.length > 1 && <Field label={t("Installation mode", "安装模式")}>
        <Select className="input" id="f-harness-mode" aria-label={t("Installation mode", "安装模式")} value={mode}
          onValueChange={(harness_mode) => changes({harness_mode, harness_version: ""})}
          options={modes.map((value) => ({ value, label: value +
            (value === versions?.default_mode ? t(" (default)", "（默认）") : "") +
            (versions?.modes[value]?.length ? "" : t(" (no experiment adapter)", "（缺少实验适配器）")) }))} />
      </Field>}
      {versions && <Field label={t("Installation version", "安装版本")}>
        <Select className="input" id="f-harness-version" aria-label={t("Installation version", "安装版本")} value={config.harness_version}
          disabled={!installed.length} onValueChange={(harness_version) => changes({harness_version})} options={[
            { value: "", label: installed.length ? t("Automatic, highest verified version", "自动选择最高已验证版本")
              : t("No experiment adapter found for this mode", "当前模式下未找到实验适配器") },
            ...installed.map(({ version, verified }) =>
              ({ value: version, label: version + (verified ? "" : t(" (unverified)", "（未验证）")) })),
          ]} />
      </Field>}
    </fieldset>
  </section>;
}

function DefaultEditorStatus({ editor, launchError, retryPreview, t }: {
  editor: string; launchError?: string; retryPreview: () => void; t: Translator;
}) {
  const check = useResource<{ ok: boolean; error?: string }>(`/api/launch/editor-defaults/${editor}`, { timeoutMs: 8000 });
  const checking = check.loading || check.refreshing;
  const name = editor === "dsh" ? "DSH" : "Codex";
  const ok = !check.error && check.data?.ok === true && !launchError;
  const error = check.data?.error;
  const message = checking ? t(`Checking ${name} settings…`, `正在检测 ${name} 默认配置…`)
    : ok ? t(`${name} settings found. Connection not tested.`, `已检测到 ${name} 默认配置，尚未验证连接。`)
    : check.error || !check.data ? t("Could not check local settings. Try again.", "无法检测本地配置，请重试。")
    : error === "editor-cli-unavailable" ? t("Codex CLI was not found on the Console host.", "Console 所在环境未找到 Codex CLI，请先安装。")
    : error === "editor-dsh-unavailable" ? t("DSH is not ready. Check its installation and configuration.", "DSH 未就绪，请检查安装和本地配置。")
    : error === "editor-codex-login" || error === "editor-key-missing"
      ? t(`No ${name} credentials found. Configure credentials or switch sources.`, `未检测到 ${name} 凭据，请配置凭据或切换模型来源。`)
      : launchError || t(`Check the local ${name} settings.`, `请检查 ${name} 的本地配置。`);
  return <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
    <span role="status" id="editor-default-status" className={checking ? "text-muted" : ok ? "text-ok" : "text-bad"}>
      <span aria-hidden="true">{checking ? "" : ok ? "✓ " : "! "}</span>{message}
    </span>
    <button type="button" disabled={checking} className="text-accent hover:underline disabled:opacity-50"
      onClick={() => { check.refresh(); retryPreview(); }}>{t("Check again", "重新检测")}</button>
  </div>;
}

export default function LaunchFields({ catalogue, config, disabled, improving, changes, selectMethod, fieldIssue, retryPreview, t }: {
  catalogue: Catalogue; config: LaunchConfig; disabled: boolean; improving: boolean;
  changes: (patch: Partial<LaunchConfig>) => void; selectMethod: (method: string) => void; retryPreview: () => void;
  fieldIssue?: LaunchFieldIssue; t: Translator;
}) {
  const base = catalogue.defaults ?? {};
  const source = config.task_source ?? config.task_backend;
  const usesSavedEndpoint = config.task_base_url === (base.task_base_url ?? "");
  const editor = editorOptions(catalogue, config);
  const canConnect = editor.selected === "dsh" || editor.selected === "codex";
  const connection = canConnect ? config.meta_source : undefined;
  const defaultIssue = canConnect && !connection && fieldIssue?.fieldId === "f-improver" ? fieldIssue.message : undefined;
  const cliModels = editor.choices.find(choice => choice.name === editor.selected)?.models;
  const solverList = useModelDiscovery(source === "openai" ? "api" : source === "url" ? source : undefined,
    config.task_base_url, config.task_api_key, config.task_model, task_model => changes({task_model}), t);
  const editorList = useModelDiscovery(connection === "vllm" ? undefined : connection,
    config.meta_base_url ?? "", config.meta_api_key ?? "", editor.model,
    improver_model => changes({improver_model}), t);
  const editorInput = {
    id: "f-improver-model", disabled: editor.single || editor.selected === "none", value: editor.model,
    placeholder: connection ? t("Select or enter a model ID", "选择或输入模型 ID") : editor.defaultModel ||
      (editor.selected === "codex" ? t("Use the Codex CLI default", "使用 Codex CLI 默认模型") : undefined),
    ...fieldAttributes("f-improver-model"),
  };
  const [touched, setTouched] = useState<Partial<Record<typeof counts[number]["key"], boolean>>>({});
  const invalid = invalidCounts(config);
  const serverField = (id: string) => ({ id, issue: fieldIssue });
  function fieldAttributes(id: string) {
    if (fieldIssue?.fieldId !== id) return {};
    return { "aria-invalid": true as const, "aria-describedby": defaultIssue ? "editor-default-status" : id + "-error" };
  }
  return <>
    <section className="card grid gap-4 p-5" aria-labelledby="launch-solver">
      <h2 id="launch-solver" className="font-semibold">{t("Solver configuration", "求解配置")}</h2>
      <fieldset id="fields" disabled={disabled} className="grid min-w-0">
        <Field label={t("Dataset", "数据集")} required {...serverField("f-dataset")}>
          <Select className="input" id="f-dataset" aria-label={t("Dataset", "数据集")}
            {...fieldAttributes("f-dataset")}
            value={config.dataset} onValueChange={(dataset) => changes({dataset})}
            options={[...catalogue.datasets].sort((a, b) => Number(b.name.startsWith("authored_")) - Number(a.name.startsWith("authored_")))
              .map(({ name, kind }) => ({ value: name, label: name + (kind === "fixture" ? t(" (test fixture)", "（测试夹具）") : "") }))} />
        </Field>
      </fieldset>
      <fieldset disabled={disabled} className="grid min-w-0 gap-4 sm:grid-cols-2">
        <Field label={t("Model source", "求解模型来源")} {...serverField("f-task-backend")}>
          <Select className="input" id="f-task-backend" aria-label={t("Model source", "求解模型来源")} value={source} onValueChange={value => {
            if (value === source) return;
            if (value === "url" || value === "vllm") {
              changes({ ...mockSolver, task_source: value, task_backend: "openai", task_model: "" });
            } else {
              changes(value === "mock" ? mockSolver : apiSolver(catalogue, config.harness));
            }
          }} {...fieldAttributes("f-task-backend")} options={[
            {value: "mock", label: "mock"}, {value: "openai", label: t("Model API", "模型 API")},
            {value: "url", label: t("Existing service URL", "已有服务 URL")}, {value: "vllm", label: t("Local directory · vLLM", "本地模型目录 · vLLM")},
          ]} />
        </Field>
        {source === "vllm" ? <LocalModel {...{config, changes, disabled, t}} />
          : <Field label={t("Solver model", "求解模型")} required={config.task_backend === "openai"} {...serverField("f-task-model")}>
          <ModelSuggestions id="f-task-model" label={t("Solver model", "求解模型")} options={solverList.models ?? (source === "openai" && usesSavedEndpoint
              ? catalogue.task_models?.filter(name => name !== "mock") : [])}
            value={config.task_backend === "mock" ? "mock" : config.task_model}
            disabled={config.task_backend === "mock"} {...fieldAttributes("f-task-model")}
            onValueChange={(task_model) => changes({task_model})} />
        </Field>}
        {(source === "openai" || source === "url") && <>
          <Field label={source === "url" ? t("Service URL", "服务 URL") : t("Solver base URL", "求解端点 URL")} {...serverField("f-task-base-url")} note={source === "url" || !usesSavedEndpoint ? undefined : base.task_base_url_reenter ?
            t("Reenter the endpoint and API key.", "请重新填写端点和密钥。") : base.task_base_url_redacted ?
            t("Configured URL is hidden.", "已隐藏配置的端点。") : undefined}>
            <input className="input" id="f-task-base-url" value={config.task_base_url} placeholder={source === "url" ? "http://127.0.0.1:8000/v1" : "https://…/v1"}
              {...fieldAttributes("f-task-base-url")}
              onChange={(event) => changes({task_base_url: event.target.value, task_api_key: "", task_model: ""})} />
          </Field>
          <Field label={source === "url" ? t("Service API key (optional)", "服务密钥（可选）") : t("Solver API key", "求解 API 密钥")} {...serverField("f-task-api-key")}>
            <input className="input" id="f-task-api-key" type="password" autoComplete="new-password" value={config.task_api_key}
              placeholder={source === "openai" && base.task_api_key_set && usesSavedEndpoint ? t("Configured; leave blank to keep", "已配置，留空使用已保存的密钥") : undefined}
              {...fieldAttributes("f-task-api-key")}
              onChange={(event) => changes({task_api_key: event.target.value})} />
          </Field>
          <DiscoveryStatus result={solverList} {...{disabled, t}} />
        </>}
      </fieldset>
    </section>

    <section className="card grid gap-4 p-5" aria-labelledby="launch-budget">
      <h2 id="launch-budget" className="font-semibold">{t("Execution budget", "执行预算")}</h2>
      <fieldset disabled={disabled} className="grid min-w-0 gap-4 sm:grid-cols-2">
        {improving && <>
          <div className="sm:col-span-2">
            <Field label={t("Improvement method", "改进方法")}>
              <Select className="input" id="f-method" aria-label={t("Improvement method", "改进方法")} value={config.method} onValueChange={selectMethod}
                options={[
                  { value: "none", label: t("Choose a method", "请选择改进方法") },
                  ...listedMethods(catalogue).map(({ name }) => ({ value: name, label: labelMethod(name, t) })),
                ]} />
            </Field>
          </div>
          <Field label={t("Editor Harness", "改进 Harness")} id="f-improver" issue={defaultIssue ? undefined : fieldIssue}>
            <Select className="input" id="f-improver" aria-label={t("Editor Harness", "改进 Harness")} value={editor.selected} disabled={editor.single}
              onValueChange={(improver) => improver !== editor.selected && changes({improver, ...cliConnection})}
              {...fieldAttributes("f-improver")} options={[
                ...(editor.allowNone ? [{ value: "none", label: "none" }]
                  : editor.choices.length ? [] : [{ value: "", label: t("No CLI configured", "未配置 CLI") }]),
                ...editor.choices.map(({ name, label }) => ({ value: name, label: label || name })),
              ]} />
          </Field>
          {canConnect && <div className="grid min-w-0 content-start gap-1.5">
            <Field label={t("Editor model source", "改进模型来源")} {...serverField("f-meta-source")}
              note={!connection ? t("Use the model service and login credentials of the selected editor Harness.",
                "沿用所选改进 Harness 的模型服务和登录凭据。") : undefined}>
              <Select className="input" id="f-meta-source" aria-label={t("Editor model source", "改进模型来源")}
                aria-describedby={!connection ? "editor-default-status" : undefined}
                value={config.meta_source || "cli"} {...fieldAttributes("f-meta-source")}
                onValueChange={value => {
                  if (value !== (config.meta_source || "cli")) changes(editorConnection(value, editor.selected));
                }} options={[
                  {value: "cli", label: t("Use default settings", "使用默认配置")},
                  {value: "api", label: t("Model API", "模型 API")},
                  {value: "url", label: t("Existing service URL", "已有服务 URL")},
                  {value: "vllm", label: t("Local directory · vLLM", "本地模型目录 · vLLM")},
                ]} />
            </Field>
            {!connection && <DefaultEditorStatus key={editor.selected} editor={editor.selected} launchError={defaultIssue} {...{ retryPreview, t }} />}
          </div>}
          {connection && <p className="text-sm text-muted sm:col-span-2">
            {editor.selected === "codex"
              ? t("Codex requires the Responses API with tool calling.", "Codex 需要支持工具调用的 Responses 接口。")
              : t("DSH requires Chat Completions with tool calling.", "DSH 需要支持工具调用的 Chat Completions 接口。")}
          </p>}
          {connection === "vllm" ? <LocalModel editor {...{config, changes, disabled, t}} /> : <>
            {connection && <>
              <Field label={connection === "api" ? t("Editor base URL", "改进端点 URL") : t("Editor service URL", "改进服务 URL")}
                required {...serverField("f-meta-base-url")}>
                <input className="input" id="f-meta-base-url" value={config.meta_base_url ?? ""}
                  placeholder={connection === "api" ? "https://…/v1" : "http://127.0.0.1:8000/v1"}
                  {...fieldAttributes("f-meta-base-url")}
                  onChange={event => changes({meta_base_url:event.target.value, meta_api_key:"", improver_model:""})} />
              </Field>
              <Field label={connection === "api" ? t("Editor API key", "改进 API 密钥") : t("Editor key (optional)", "改进服务密钥（可选）")}
                required={connection === "api"} {...serverField("f-meta-api-key")}>
                <input className="input" id="f-meta-api-key" type="password" autoComplete="new-password"
                  value={config.meta_api_key ?? ""} {...fieldAttributes("f-meta-api-key")}
                  onChange={event => changes({meta_api_key:event.target.value})} />
              </Field>
            </>}
            <Field label={t("Editor model", "改进模型")} required={!!connection}
              note={canConnect && !connection && !cliModels?.length
                ? t("No local model list. Leave blank for the CLI default.", "未找到本地模型列表，留空使用 CLI 默认模型。") : undefined}
              {...serverField("f-improver-model")}>
              {connection || cliModels?.length ?
                <ModelSuggestions {...editorInput} label={t("Editor model", "改进模型")} options={connection ? editorList.models : cliModels}
                  onValueChange={value => changes({improver_model:value.trimStart()})} /> :
                <input className="input" {...editorInput} aria-label={t("Editor model", "改进模型")}
                  autoComplete="off" autoCapitalize="none" spellCheck={false}
                  onChange={event => changes({ improver_model: event.currentTarget.value.trimStart() })} />}
            </Field>
            {connection && <DiscoveryStatus editor result={editorList} {...{disabled, t}} />}
          </>}
        </>}
        {counts.filter(({ key }) => key === "jobs" || (improving && key === "rounds")).map(({key, en, zh, min, max}) => {
          const id = `f-${key}`;
          const inactive = key === "rounds" && config.method === "none";
          const issue = !inactive && touched[key] && invalid.some(row => row.key === key)
            ? { fieldId: id, message: t(`Enter a whole number from ${min} to ${max}.`, `请输入 ${min} 至 ${max} 之间的整数。`) }
            : undefined;
          return <Field key={key} id={id} label={t(en, zh)} issue={issue}>
            <input className="input" id={id} type="number" value={config[key]} min={min} max={max} step={1}
              disabled={inactive} aria-invalid={Boolean(issue) || undefined} aria-describedby={issue && id + "-error"}
              onBlur={() => setTouched(current => ({ ...current, [key]: true }))}
              onChange={(event) => changes({[key]: event.target.value === "" ? "" : Number(event.target.value)})} />
          </Field>;
        })}
      </fieldset>
    </section>
  </>;
}
