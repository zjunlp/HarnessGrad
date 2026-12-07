import { useState, type ReactNode } from "react";
import { FieldError, FieldLabel } from "../../components/primitives/Feedback";
import { ModelSuggestions } from "../../components/primitives/ModelSuggestions";
import Select from "../../components/primitives/Select";
import type { useI18n } from "../../core/preferences";
import { counts, editorOptions, invalidCounts, labelMethod, listedMethods } from "./launch";
import type { Catalogue, LaunchConfig } from "./launch";

type Translator = ReturnType<typeof useI18n>["t"];
export type LaunchFieldIssue = { fieldId: string; message: string };

export function Field({ label, note, children, required = false, issue, id }: {
  label: string; note?: string; children: ReactNode; required?: boolean; issue?: LaunchFieldIssue; id?: string;
}) {
  return <label className="grid min-w-0 gap-1.5 text-sm">
    <FieldLabel required={required}>{label}</FieldLabel>{children}
    {id && issue?.fieldId === id ? <FieldError id={id + "-error"}>{issue.message}</FieldError>
      : note && <small className="field__hint">{note}</small>}
  </label>;
}

export default function LaunchFields({ catalogue, config, disabled, changes, selectMethod, fieldIssue, t }: {
  catalogue: Catalogue; config: LaunchConfig; disabled: boolean;
  changes: (patch: Partial<LaunchConfig>) => void; selectMethod: (method: string) => void;
  fieldIssue?: LaunchFieldIssue; t: Translator;
}) {
  const base = catalogue.defaults ?? {};
  const versions = catalogue.installations?.[config.harness];
  const modes = Object.keys(versions?.modes ?? {});
  const editor = editorOptions(catalogue, config);
  const [touched, setTouched] = useState<Partial<Record<typeof counts[number]["key"], boolean>>>({});
  const invalid = invalidCounts(config);
  const serverField = (id: string) => ({ id, issue: fieldIssue });
  function fieldAttributes(id: string) {
    return fieldIssue?.fieldId === id ? { "aria-invalid": true as const, "aria-describedby": id + "-error" } : {};
  }
  return <>
    <section className="card grid gap-4 p-5" aria-labelledby="launch-target">
      <h2 id="launch-target" className="font-semibold">{t("Evaluation target", "评测目标")}</h2>
      <fieldset id="fields" disabled={disabled} className="grid min-w-0 gap-4 sm:grid-cols-2">
        <Field label={t("Dataset", "数据集")} required {...serverField("f-dataset")}>
          <Select className="input" id="f-dataset" aria-label={t("Dataset", "数据集")}
            {...fieldAttributes("f-dataset")}
            value={config.dataset} onValueChange={(dataset) => changes({dataset})}
            options={[...catalogue.datasets].sort((a, b) => Number(b.name.startsWith("authored_")) - Number(a.name.startsWith("authored_")))
              .map(({ name, kind }) => ({ value: name, label: name + (kind === "fixture" ? t(" (test fixture)", "（测试夹具）") : "") }))} />
        </Field>
        <Field label="Harness" required {...serverField("f-harness")}>
          <Select className="input" id="f-harness" aria-label="Harness" value={config.harness} onValueChange={(harness) => {
            changes({harness, harness_mode: catalogue.installations?.[harness]?.default_mode || "", harness_version: ""});
          }} {...fieldAttributes("f-harness")} options={[
            ...catalogue.harnesses.map((name) => ({ value: name, label: name })),
            ...(catalogue.candidates ?? []).map(({ name }) => ({ value: `candidate:${name}`, label: name + t(" (candidate)", "（候选）") })),
          ]} />
        </Field>
        {modes.length > 1 && <Field label={t("Installation mode", "安装模式")}>
          <Select className="input" id="f-harness-mode" aria-label={t("Installation mode", "安装模式")} value={config.harness_mode}
            onValueChange={(harness_mode) => changes({harness_mode, harness_version: ""})}
            options={modes.map((mode) => ({ value: mode, label: mode + (versions?.modes[mode]?.length ? "" : t(" (not installed)", "（未安装）")) }))} />
        </Field>}
        {versions && <Field label={t("Installation version", "安装版本")}>
          <Select className="input" id="f-harness-version" aria-label={t("Installation version", "安装版本")} value={config.harness_version}
            onValueChange={(harness_version) => changes({harness_version})} options={[
              { value: "", label: t("Automatic, highest verified version", "自动选择最高已验证版本") },
              ...(versions.modes[config.harness_mode] ?? []).map(({ version, verified }) =>
                ({ value: version, label: version + (verified ? "" : t(" (unverified)", "（未验证）")) })),
            ]} />
        </Field>}
      </fieldset>
    </section>

    <section className="card grid gap-4 p-5" aria-labelledby="launch-strategy">
      <h2 id="launch-strategy" className="font-semibold">{t("Solver and improvement strategy", "求解与改进策略")}</h2>
      <fieldset disabled={disabled} className="grid min-w-0 gap-4 sm:grid-cols-2">
        <Field label={t("Solver backend", "求解后端")} {...serverField("f-task-backend")}>
          <Select className="input" id="f-task-backend" aria-label={t("Solver backend", "求解后端")} value={config.task_backend} onValueChange={(value) => {
            const task_backend = value === "openai" ? "openai" : "mock";
            changes({ task_backend, task_model: config.task_model === "mock" ? "" : config.task_model });
          }} {...fieldAttributes("f-task-backend")} options={[{ value: "mock", label: "mock" }, { value: "openai", label: "openai" }]} />
        </Field>
        <Field label={t("Solver model", "求解模型")} required={config.task_backend === "openai"} {...serverField("f-task-model")}>
          <ModelSuggestions id="f-task-model" label={t("Solver model", "求解模型")} options={catalogue.task_models}
            value={config.task_backend === "mock" ? "mock" : config.task_model}
            disabled={config.task_backend === "mock"} {...fieldAttributes("f-task-model")}
            onValueChange={(task_model) => changes({task_model})} />
        </Field>
        {config.task_backend === "openai" && <>
          <Field label={t("Solver base URL", "求解端点 URL")} {...serverField("f-task-base-url")} note={base.task_base_url_reenter ?
            t("Reenter the endpoint and API key.", "请重新填写端点和密钥。") : base.task_base_url_redacted ?
            t("Configured URL is hidden.", "已隐藏配置的端点。") : undefined}>
            <input className="input" id="f-task-base-url" value={config.task_base_url} placeholder="https://…/v1"
              {...fieldAttributes("f-task-base-url")}
              onChange={(event) => changes({task_base_url: event.target.value})} />
          </Field>
          <Field label={t("Solver API key", "求解 API 密钥")} {...serverField("f-task-api-key")}>
            <input className="input" id="f-task-api-key" type="password" autoComplete="new-password" value={config.task_api_key}
              placeholder={base.task_api_key_set ? t("Configured; leave blank to keep", "已配置，留空使用已保存的密钥") : undefined}
              {...fieldAttributes("f-task-api-key")}
              onChange={(event) => changes({task_api_key: event.target.value})} />
          </Field>
        </>}
        <Field label={t("Improvement method", "改进方法")}>
          <Select className="input" id="f-method" aria-label={t("Improvement method", "改进方法")} value={config.method} onValueChange={selectMethod}
            options={[
              { value: "none", label: t("No method (baseline only)", "无改进方法（只测量基线）") },
              ...listedMethods(catalogue).map(({ name }) => ({ value: name,
                label: labelMethod(name) + (name.startsWith("custom:") ? t(" (custom)", "（自定义）") : "") })),
            ]} />
        </Field>
        <Field label={t("Editor Harness", "改进器 Harness")} {...serverField("f-improver")}>
          <Select className="input" id="f-improver" aria-label={t("Editor Harness", "改进器 Harness")} value={editor.selected} disabled={editor.single}
            onValueChange={(improver) => changes({improver, improver_model: ""})} {...fieldAttributes("f-improver")} options={[
              ...(editor.allowNone ? [{ value: "none", label: "none" }]
                : editor.choices.length ? [] : [{ value: "", label: t("No CLI configured", "未配置 CLI") }]),
              ...editor.choices.map(({ name, label }) => ({ value: name, label: label || name })),
            ]} />
        </Field>
        <Field label={t("Editor model", "改进模型")} {...serverField("f-improver-model")}>
          <ModelSuggestions id="f-improver-model" label={t("Editor model", "改进模型")} options={catalogue.meta_models}
            disabled={editor.single || editor.selected === "none"}
            value={config.improver_model} placeholder={editor.choices.find(({name}) => name === editor.selected)?.model}
            {...fieldAttributes("f-improver-model")}
            onValueChange={(improver_model) => changes({improver_model})} />
        </Field>
      </fieldset>
    </section>

    <section className="card grid gap-4 p-5" aria-labelledby="launch-budget">
      <h2 id="launch-budget" className="font-semibold">{t("Execution budget", "执行预算")}</h2>
      <fieldset disabled={disabled} className="grid min-w-0 gap-4 sm:grid-cols-3">
        {counts.map(({key, en, zh, min, max}) => {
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
