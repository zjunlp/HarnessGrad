import PageHeader from "../../components/primitives/PageHeader";
import { useConsoleLocation } from "../../core/navigation";
import { useI18n } from "../../core/preferences";
import LaunchPage from "./LaunchPage";
import SubmitPage from "./SubmitPage";

export default function LaunchWorkspace() {
  const url = useConsoleLocation();
  const { t } = useI18n();
  const archive = url.pathname === "/submit.html" || url.searchParams.get("view") === "archive";
  return <article className="page page--centered">
    <PageHeader title={archive ? t("Evaluation submissions", "评测提交") : t("Launch an experiment", "启动实验")} />
    {archive ? <SubmitPage /> : <LaunchPage />}
  </article>;
}
