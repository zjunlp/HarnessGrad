import { Info, Package, X } from "lucide-react";
import { useRef } from "react";
import { projectLabel as label, projectRoot, type Delivery } from "../delivery";

type Evaluation = NonNullable<Delivery["evaluation"]>;

const reuse = {
  trial: label("Limited trial", "有限试用"),
  use: label("Use under stated conditions", "按条件使用"),
  avoid: label("Do not use for now", "暂不使用"),
  multiple: label("Multiple conditional recommendations", "按不同条件有多条使用意见"),
  undecided: label("Further use undecided", "后续使用未定"),
};
const replacement = {
  replace: label("Switch to the candidate", "建议换用候选版"),
  retain: label("Keep the original", "建议保留起始版"),
  split: label("Use each version under its stated conditions", "按条件分用两版"),
  multiple: label("Multiple conditional recommendations", "按不同条件有多条换版意见"),
  undecided: label("No decision yet", "换版未定"),
};

function isActiveChoice(item: { validity?: string }) {
  return !item.validity || item.validity === "valid";
}

function candidate({ version }: Evaluation) {
  return label(`Candidate version ${version}`, `候选第 ${version} 版`);
}

// A counterexample may concern a different use. Surface it alongside the
// recommendation without changing the decision or inferring a new grade.
function recommendationNotes(e: Evaluation) {
  const notes: string[] = [];
  let anyFailed = false;
  let anyMissing = false;
  function add(subject: string, failed = 0, unverified = 0, missing = 0) {
    if (!failed && !unverified && !missing) return;
    anyFailed ||= failed > 0;
    anyMissing ||= missing > 0;
    notes.push(
      [
        subject,
        failed && label(`${failed} failed`, `未通过 ${failed}`),
        unverified && label(`${unverified} unverified`, `未核实 ${unverified}`),
        missing && label(`${missing} untested`, `缺测 ${missing}`),
      ]
        .filter(Boolean)
        .join(" · "),
    );
  }
  const recommended = (use?: Evaluation["reuse"]) => use === "trial" || use === "use";
  const candidateProposed =
    recommended(e.reuse) ||
    (e.reuse === "multiple" &&
      (!e.reuseChoices ||
        e.reuseChoices.some(
          (item) => item.side === "candidate" && isActiveChoice(item) && recommended(item.action),
        ))) ||
    e.replacement === "replace" ||
    e.replacement === "split" ||
    (e.replacement === "multiple" &&
      (!e.replacementChoices ||
        e.replacementChoices.some(
          (item) => isActiveChoice(item) && (item.action === "replace" || item.action === "split"),
        )));
  if (candidateProposed) {
    add(label("Candidate first answers", "候选版首答"), e.failed, e.unverified, e.missing);
    add(
      label("Candidate retests", "候选版复测"),
      e.repeatFailed,
      e.repeatUnverified,
      e.repeatMissing,
    );
  }
  const subject = notes.length ? "" : label("Original version · ", "起始版");
  const originalProposed =
    recommended(e.originalReuse) ||
    (e.originalReuse === "multiple" &&
      (!e.reuseChoices ||
        e.reuseChoices.some(
          (item) => item.side === "original" && isActiveChoice(item) && recommended(item.action),
        ))) ||
    e.replacement === "retain" ||
    e.replacement === "split" ||
    (e.replacement === "multiple" &&
      (!e.replacementChoices ||
        e.replacementChoices.some(
          (item) => isActiveChoice(item) && (item.action === "retain" || item.action === "split"),
        )));
  if (originalProposed) {
    add(
      label("Original version", "起始版"),
      e.originalFailed,
      e.originalUnverified,
      e.originalMissing,
    );
  }
  const warning = anyFailed
    ? label("Failures recorded. Check conditions", "有未通过项，请核对条件")
    : anyMissing
      ? label("Missing results. Check conditions", "有缺测项，请核对条件")
      : label("Unverified results. Check conditions", "有未核实项，请核对条件");
  return { notes, warning: notes.length ? subject + warning : undefined };
}

function EvaluationDetails({ evaluation, notes }: { evaluation: Evaluation; notes: string[] }) {
  const {
    passed,
    failed,
    unverified,
    reviewed,
    missing,
    repeats,
    original,
    reviewedPairs,
    ready,
    hold,
    open,
  } = evaluation;
  const usable = BigInt(ready) + BigInt(reviewed);
  const activeCandidateReuse = (evaluation.reuseChoices ?? []).filter(
    (item) => item.side === "candidate" && isActiveChoice(item),
  );
  const activeOriginalReuse = (evaluation.reuseChoices ?? []).filter(
    (item) => item.side === "original" && isActiveChoice(item),
  );
  const activeReplacement = (evaluation.replacementChoices ?? []).filter(isActiveChoice);
  const showCandidateList =
    activeCandidateReuse.length > 1 || activeCandidateReuse.some((item) => Boolean(item.condition));
  const showOriginalList =
    activeOriginalReuse.length > 1 || activeOriginalReuse.some((item) => Boolean(item.condition));
  const showReplacementList =
    activeReplacement.length > 1 || activeReplacement.some((item) => Boolean(item.condition));
  return (
    <section className="delivery-evaluation">
      <h3>{candidate(evaluation)}</h3>
      <dl>
        <dt>
          {evaluation.originalReuse
            ? label("Candidate use", "候选版使用意见")
            : label("Recommended use", "使用意见")}
        </dt>
        <dd>
          {reuse[evaluation.reuse]}
          {showCandidateList && (
            <ul>
              {activeCandidateReuse.map((item, idx) => (
                <li key={item.findingId ?? `c-${idx}`}>
                  {item.condition ? `${item.condition}：${reuse[item.action]}` : reuse[item.action]}
                </li>
              ))}
            </ul>
          )}
        </dd>
        {evaluation.originalReuse && (
          <>
            <dt>{label("Original version use", "起始版使用意见")}</dt>
            <dd>
              {reuse[evaluation.originalReuse]}
              {showOriginalList && (
                <ul>
                  {activeOriginalReuse.map((item, idx) => (
                    <li key={item.findingId ?? `o-${idx}`}>
                      {item.condition ? `${item.condition}：${reuse[item.action]}` : reuse[item.action]}
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </>
        )}
        <dt>{label("Replacement recommendation", "换版意见")}</dt>
        <dd>
          {replacement[evaluation.replacement]}
          {showReplacementList && (
            <ul>
              {activeReplacement.map((item, idx) => (
                <li key={item.findingId ?? `r-${idx}`}>
                  {item.condition
                    ? `${item.condition}：${replacement[item.action]}`
                    : replacement[item.action]}
                </li>
              ))}
            </ul>
          )}
          {reviewedPairs !== undefined && (
            <p>
              {label(
                `This recommendation draws on ${reviewedPairs} same-task comparison${reviewedPairs === 1 ? "" : "s"} that required additional review. The automatic results exclude this review.`,
                `换版建议中有 ${reviewedPairs} 组同题对照经验收者补核，不计入系统自动判定。`,
              )}
            </p>
          )}
        </dd>
        {notes.length > 0 && (
          <>
            <dt>{label("Check conditions before use", "使用前核对适用条件")}</dt>
            <dd>
              {notes.map((note) => (
                <div key={note}>{note}</div>
              ))}
            </dd>
          </>
        )}
        <dt>{label("First answers in this batch", "本批首答的使用建议")}</dt>
        <dd>
          {label(
            `${usable} usable · ${hold} on hold · ${open} unconfirmed`,
            `可用 ${usable} · 暂缓 ${hold} · 未确认 ${open}`,
          )}
        </dd>
        <dt>{label("System results for the candidate’s first answers", "候选版首答的系统判定")}</dt>
        <dd>
          {label(
            `${passed} passed · ${failed} failed · ${unverified} unverified · ${missing} untested`,
            `系统通过 ${passed} · 未通过 ${failed} · 未核实 ${unverified} · 缺测 ${missing}`,
          )}
          {unverified > 0 && (
            <p>
              {label(
                `The reviewer recommended ${reviewed} of the unverified answers for use. This does not change the system pass count.`,
                `未核实的首答中有 ${reviewed} 份经验收者复核后建议可用，不计入系统通过。`,
              )}
            </p>
          )}
        </dd>
        <dt>{label("Counted separately", "另计记录")}</dt>
        <dd>
          {label(
            `${repeats} candidate retest${repeats === 1 ? "" : "s"}`,
            `候选版复测 ${repeats} 条`,
          )}
          {" · "}
          {original
            ? label(
                `${original} original version record${original === 1 ? "" : "s"}`,
                `起始版记录 ${original} 条`,
              )
            : label("Original version untested", "起始版未测")}
        </dd>
      </dl>
      <p>
        {label(
          "These results cover the tested inputs only. See the acceptance report in Console for conditions and scope.",
          "结果仅适用于受测输入。使用条件和适用范围请查看 Console 中的验收报告。",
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
  const guidance = evaluation && recommendationNotes(evaluation);
  const historical =
    evaluation?.historical === "changed"
      ? label("Historical results · answer settings changed", "历史结果 · 答题配置已变化")
      : evaluation?.historical === "unknown"
        ? label("Historical results · settings unverified", "历史结果 · 答题配置一致性未核实")
        : undefined;
  const summary =
    evaluation &&
    [historical, candidate(evaluation), reuse[evaluation.reuse], guidance?.warning]
      .filter(Boolean)
      .join(" · ");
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
        {evaluation && guidance && (
          <EvaluationDetails evaluation={evaluation} notes={guidance.notes} />
        )}
        <p>
          {label(
            "Codex uses the verified component copies from workbench startup. Refresh the delivery page in Console to check the installation on disk. Task environments, credentials and external services from customization are excluded.",
            delivery.sidebar
              ? "工作台加载已核验的交付组件和所选侧栏，不继承定制时的任务环境和凭据。使用侧栏会将工具返回的数据发送给当前答题模型。"
              : "工作台只加载交付包中的组件，未接入定制时的任务环境、凭据或外部服务。Codex 使用启动时已核验的只读副本。在 Console 交付页点「刷新状态」可核对磁盘上的安装。",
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
