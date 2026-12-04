import { useEffect } from "react";
import PageHeader from "../../components/PageHeader";
import { useConsoleLocation } from "../../core/navigation";
import { useI18n } from "../../core/preferences";

const QUICK_START = "local-quickstart";
const COMMANDS = [
  "harnessgrad personal demo --state-root /path/to/state --project /path/to/project",
  "harnessgrad personal serve --state-root /path/to/state",
].join("\n");

export default function EvolvePage() {
  const { t } = useI18n();
  const { hash } = useConsoleLocation();
  const title = t("Personal workspace", "个人工作台");

  useEffect(() => {
    document.title = `HarnessGrad · ${title}`;
  }, [title]);

  useEffect(() => {
    if (hash !== `#${QUICK_START}`) return;
    const frame = window.requestAnimationFrame(() => document.getElementById(QUICK_START)?.scrollIntoView());
    return () => window.cancelAnimationFrame(frame);
  }, [hash]);

  return (
    <div className="page personal-guide [&>section]:max-w-5xl">
      <PageHeader title={title} titleId="personal-title" />
      <section className="card grid items-center gap-6 p-6 md:grid-cols-2" aria-labelledby="personal-title">
        <div className="grid justify-items-start gap-3">
          <p className="text-lg font-medium">
            {t("Turn session feedback into a change you can review.", "把会话反馈变成可审阅的改动。")}
          </p>
          <p className="text-[var(--n-600)]">
            {t("The personal workspace runs as a separate service on your computer.", "个人工作台在你的电脑上作为独立服务运行。")}
          </p>
          <ol className="list-decimal space-y-1 ps-5 text-[var(--n-600)] marker:font-semibold marker:text-[var(--accent-ink)]">
            <li>{t("Review session evidence", "查看会话证据")}</li>
            <li>{t("Prepare a scoped proposal", "生成限定作用域的提案")}</li>
            <li>{t("Inspect the change", "审阅改动")}</li>
          </ol>
          <a className="btn btn--primary" href={`#${QUICK_START}`}>{t("Local quick start", "本机快速入门")}</a>
        </div>
        <a
          className="block max-w-[540px] overflow-hidden rounded-xl border border-[var(--n-200)]"
          href="https://github.com/zjunlp/HarnessGrad#evolve-personal-harness"
        >
          <img className="block h-auto w-full" src="/personal/xiaolv-preview.png" width={540} height={350} alt="" />
          <span className="block bg-[var(--accent-soft)] px-4 py-2 font-medium">
            {t("See the Xiao Lü example", "查看小绿示例")}
          </span>
        </a>
      </section>
      <section
        className="card grid scroll-mt-3 gap-3 p-6"
        id={QUICK_START}
        aria-labelledby="start-title"
      >
        <h2 id="start-title" className="text-lg font-semibold">{t("Start the workspace", "启动工作台")}</h2>
        <p className="text-[var(--n-600)]">
          {t("Choose an existing project and a separate local state directory.", "选择一个已有项目，以及独立的本机状态目录。")}
        </p>
        <pre className="overflow-auto rounded-lg border border-[var(--n-200)] bg-[var(--n-50)] p-3 text-sm">
          <code>{COMMANDS}</code>
        </pre>
        <p className="text-[var(--n-600)]">
          {t(
            "Open the loopback URL printed in the terminal and select its connection file. The synthetic example makes no model calls.",
            "打开终端输出的本机地址，并选择对应连接文件。合成示例不调用模型。",
          )}
        </p>
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <a href="https://github.com/zjunlp/HarnessGrad/blob/main/docs/personal-evolution.md">
            {t("Personal evolution guide", "个人进化指南")}
          </a>
          <a href="https://github.com/zjunlp/HarnessGrad/blob/main/desktop/personal/README.md">
            {t("Desktop setup guide", "桌面端安装指南")}
          </a>
        </div>
      </section>
    </div>
  );
}
