import { Info, Package, X } from "lucide-react";
import { useRef } from "react";
import { projectLabel as label, projectRoot, type Delivery } from "../delivery";

type Evaluation = NonNullable<Delivery["evaluation"]>;

function candidate({ version }: Evaluation) {
  return label(`Candidate version ${version}`, `候选第 ${version} 版`);
}

function measurementGaps(e: Evaluation) {
  const failed = e.failed + (e.repeatFailed ?? 0) + (e.originalFailed ?? 0);
  const missing = e.missing + (e.repeatMissing ?? 0) + (e.originalMissing ?? 0);
  const unknown = e.unverified + (e.repeatUnverified ?? 0) + (e.originalUnverified ?? 0);
  return failed
    ? label("Failures recorded", "有未通过项")
    : missing
      ? label("Missing results", "有缺测项")
      : unknown
        ? label("Unverified results", "有未核实项")
        : undefined;
}

function EvaluationDetails({ evaluation: e }: { evaluation: Evaluation }) {
  const counts = (total: number, failed = 0, unverified = 0, missing = 0) =>
    total
      ? label(
          `${total - failed - unverified - missing} passed · ${failed} failed · ${unverified} unverified · ${missing} untested`,
          `通过 ${total - failed - unverified - missing} · 未通过 ${failed} · 未核实 ${unverified} · 缺测 ${missing}`,
        )
      : label("Not tested", "未测");
  return (
    <section className="delivery-evaluation">
      <h3>{candidate(e)}</h3>
      <dl>
        <dt>{label("Candidate first answers", "候选版首答")}</dt>
        <dd>
          {counts(
            e.passed + e.failed + e.unverified + e.missing,
            e.failed,
            e.unverified,
            e.missing,
          )}
        </dd>
        <dt>{label("Candidate retests", "候选版复测")}</dt>
        <dd>{counts(e.repeats, e.repeatFailed, e.repeatUnverified, e.repeatMissing)}</dd>
        <dt>{label("Original version, all attempts", "起始版合计")}</dt>
        <dd>{counts(e.original, e.originalFailed, e.originalUnverified, e.originalMissing)}</dd>
      </dl>
      {!!e.excluded && (
        <p>
          {label(
            `${e.excluded} invalid or inapplicable results excluded.`,
            `另有 ${e.excluded} 项判据无效或不适用，未计入以上统计。`,
          )}
        </p>
      )}
      <p>
        {label(
          "These results cover only the tested inputs. See Console for the authors’ opinions and current limitations.",
          "结果仅对应受测输入。请在 Console 查看各方意见和当前限制。",
        )}
      </p>
    </section>
  );
}

export function DeliveryDetails({
  delivery,
  workspace,
}: {
  delivery: Delivery;
  workspace: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { components, harnessVersion, model, sha256, runRef, evaluation } = delivery;
  const historical =
    evaluation?.historical === "changed"
      ? label("Historical results · answer settings changed", "历史结果 · 答题配置已变化")
      : evaluation?.historical === "unknown"
        ? label("Historical results · settings unverified", "历史结果 · 答题配置一致性未核实")
        : undefined;
  const summary =
    evaluation &&
    [historical, candidate(evaluation), measurementGaps(evaluation)].filter(Boolean).join(" · ");
  const title = label("View delivery details", "查看交付详情");
  const packageInfo = (
    <>
      <Package aria-hidden="true" />
      {runRef && <span>#{runRef}</span>}
      <b>{components[0] || label("Custom Codex", "定制 Codex")}</b>
      {components.length > 1 && <span>+{components.length - 1}</span>}
      <span>Codex {harnessVersion}</span>
      <code>SHA-256 {sha256.slice(0, 10)}…</code>
      <Info aria-hidden="true" />
    </>
  );
  return (
    <>
      <button
        type="button"
        className={summary ? "delivery-summary evaluated" : "delivery-summary"}
        aria-haspopup="dialog"
        aria-label={summary ? `${title} · ${summary}` : title}
        title={title}
        onClick={() => dialog.current?.showModal()}
      >
        {summary ? (
          <>
            <strong>{summary}</strong>
            <span className="delivery-package">{packageInfo}</span>
          </>
        ) : (
          packageInfo
        )}
      </button>
      <dialog className="delivery-dialog" ref={dialog} aria-labelledby="delivery-title">
        <header>
          <h2 id="delivery-title">{label("Delivery details", "交付详情")}</h2>
          <button
            type="button"
            className="icon-button"
            aria-label={label("Close delivery details", "关闭交付详情")}
            onClick={() => dialog.current?.close()}
          >
            <X />
          </button>
        </header>
        {delivery.sidebar && (
          <p>
            {label("Domain sidebar", "领域侧栏")} · {delivery.sidebar}
          </p>
        )}
        {historical && (
          <p>
            <strong>{historical}</strong>
          </p>
        )}
        {evaluation && <EvaluationDetails evaluation={evaluation} />}
        <p>
          {label(
            "Codex mounts the installed components read-only and verifies them before each request. Refresh the delivery page in Console to check the installation on disk. Task environments, credentials and external services from customization are excluded.",
            delivery.sidebar
              ? "工作台加载已核验的交付组件和所选侧栏，不继承定制时的任务环境和凭据。使用侧栏会将工具返回的数据发送给当前答题模型。"
              : "工作台只加载交付包中的组件，未接入定制时的任务环境、凭据或外部服务。Codex 以只读方式挂载已安装的组件，发送每次请求前会再次核对。在 Console 交付页点「刷新状态」可核对磁盘上的安装。",
          )}
        </p>
        <p>
          {label(
            "All conversations in this project share Project files. Codex reads and writes there. Download results from Files. Stopping a task keeps changes already made.",
            "所有会话共用项目文件。Codex 在这里读写，点击「文件」即可下载结果。中断任务会保留已写入的改动。",
          )}
        </p>
        <p>
          {label(
            "Sending an attachment saves it in Session files and puts an editable copy in Project files. Identical files are reused. Rename files with conflicting contents.",
            "发送的附件会保存在会话文件中，并在项目文件中建立可编辑副本。同名同内容的文件会复用，内容不同时请先更名。",
          )}
        </p>
        <dl>
          {runRef && (
            <>
              <dt>{label("Run in Console history", "Console 项目历史中的运行编号")}</dt>
              <dd>#{runRef}</dd>
            </>
          )}
          <dt>{label("Installed components", "已安装组件")}</dt>
          <dd>
            {components.length ? (
              <ul>
                {components.map((name) => (
                  <li key={name}>{name}</li>
                ))}
              </ul>
            ) : (
              label("None", "无")
            )}
          </dd>
          <dt>{label("Harness version", "底座版本")}</dt>
          <dd>Codex {harnessVersion}</dd>
          <dt>{label("Model", "模型")}</dt>
          <dd>{model}</dd>
          <dt>{label("Codex working directory", "Codex 工作目录")}</dt>
          <dd>
            <code>{projectRoot}</code>
          </dd>
          <dt>{label("Local project directory", "本机项目目录")}</dt>
          <dd>
            <code>{workspace}</code>
          </dd>
          <dt>{label("Package SHA-256", "交付包 SHA-256")}</dt>
          <dd>
            <code>{sha256}</code>
          </dd>
        </dl>
      </dialog>
    </>
  );
}
