import { ApiError, getJson } from "../../core/http";

export type Translate = (english: string, chinese: string) => string;

export interface Scenario {
  name: string;
  dataset: string;
  side: string;
  pool?: string;
  tasks?: number | null;
  expected_minutes?: number | null;
  available: boolean;
  reason?: string;
  note?: string;
}

export interface SubmissionProblem {
  code?: string;
  detail?: string;
  field?: string;
  existing_submission_id?: string;
}

export interface ScorePool {
  n?: number | null;
  measured?: number | null;
  invalid?: number | null;
  harness_failed?: number | null;
  score?: number | null;
}

interface TaskScore {
  task_id?: string;
  id?: string;
  pool?: string;
  score?: number | null;
  status?: string;
  invalid?: boolean;
  evidence?: string;
}

interface SubmissionCost {
  harness_tokens?: number | null;
  method_tokens?: number | null;
  harness_model_calls?: number | null;
  wall_clock_s?: number | null;
}

export interface SubmissionResult {
  pools?: Record<string, ScorePool>;
  warnings?: string[];
  identity?: { agent_model?: string; agent_backend?: string; harness_sha?: string; platform_content_sha?: string };
  cost?: SubmissionCost;
  per_task?: TaskScore[];
  tasks?: TaskScore[];
}

export interface Submission {
  submission_id?: string;
  run_id?: string;
  status: string;
  scenario?: string | { name: string };
  queue_position?: number | null;
  result?: SubmissionResult | null;
  error?: SubmissionProblem | null;
  evidence?: Partial<Record<"run_dir" | "curve" | "per_task" | "log" | "receipt", string>>;
}

type Bilingual = readonly [english: string, chinese: string];

export const statuses: Record<string, readonly [title: Bilingual, detail: Bilingual]> = {
  received: [["Received", "已收到"], ["The archive is ready for validation.", "归档等待验证。"]],
  validating: [["Validating", "校验中"], ["Checking archive, manifest and smoke test.", "正在检查归档、manifest 和 smoke。"]],
  queued: [["Queued", "已排队"], ["Submission saved and awaiting execution.", "提交已持久化，等待执行。"]],
  running: [["Running", "运行中"], ["Harness is running in the scenario.", "Harness 正在场景中执行。"]],
  scored: [["Scored", "已出分"], ["Scoring is complete.", "评分已完成。"]],
  rejected: [["Rejected", "已拒绝"], ["Submission did not enter the scoring queue.", "提交没有进入评分队列。"]],
  failed: [["Failed", "运行失败"], ["Scoring did not finish. Inspect the error and logs.", "评分没有完成，请查看错误和日志。"]],
  cancelled: [["Cancelled", "已取消"], ["The submission has been cancelled.", "提交已取消。"]],
};

export const terminalSubmissionStates = new Set(["scored", "rejected", "failed", "cancelled"]);
export const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;

export function archiveIssue(file: File): "format" | "size" | null {
  if (!/\.(tar\.gz|tgz|tar|zip)$/i.test(file.name)) return "format";
  return file.size > MAX_ARCHIVE_BYTES ? "size" : null;
}

export function problemFrom(error: unknown): SubmissionProblem {
  if (error instanceof ApiError && error.payload && typeof error.payload === "object" && "error" in error.payload) {
    const problem = error.payload.error;
    if (problem && typeof problem === "object") return problem as SubmissionProblem;
    if (typeof problem === "string") return { detail: problem };
  }
  return { detail: error instanceof Error ? error.message : String(error) };
}

export async function uploadSubmission(body: FormData): Promise<Submission> {
  const response = await fetch("/api/submissions", {
    method: "POST", body, headers: { Accept: "application/json" },
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok || !payload || typeof payload !== "object" || !("submission_id" in payload) ||
      typeof payload.submission_id !== "string" || !payload.submission_id) {
    throw new ApiError(response.status, payload);
  }
  return { status: "queued", ...payload } as Submission;
}

export function evidenceHref(value?: string): string | undefined {
  if (value?.startsWith("/api/")) return value;
  if (value && /^https?:\/\//i.test(value)) return value;
  return undefined;
}

interface RunObservation {
  rounds?: { tokens?: number | null; calls?: number | null; wall_s?: number | null }[];
}

interface TraceObservation {
  tasks?: { task_id?: string; name: string; pool?: string; score?: number | null; solved?: boolean }[];
}

export async function enrichSubmission(data: Submission, signal: AbortSignal): Promise<Submission> {
  const id = data.run_id || data.submission_id;
  const result = data.result;
  if (!result || !id) return data;
  const runPath = `/api/runs/${encodeURIComponent(id)}`;
  const [run, trace] = await Promise.allSettled([
    getJson<RunObservation>(runPath, { signal }),
    result.per_task || result.tasks
      ? Promise.resolve<TraceObservation>({})
      : getJson<TraceObservation>(`${runPath}/rounds/0/traces`, { signal }),
  ]);
  const last = run.status === "fulfilled" ? run.value.rounds?.at(-1) : undefined;
  const cost = { ...result.cost };
  cost.harness_tokens ??= last?.tokens;
  cost.harness_model_calls ??= last?.calls;
  cost.wall_clock_s ??= last?.wall_s;
  const perTask = result.per_task ?? (trace.status === "fulfilled"
    ? trace.value.tasks?.map((task) => ({
      task_id: task.task_id || task.name,
      score: task.score,
      status: task.solved || task.score != null ? "measured" : "invalid",
      pool: task.pool,
      evidence: `${runPath}/rounds/0/trace?name=${encodeURIComponent(task.name)}`,
    }))
    : undefined);
  return { ...data, result: { ...result, cost, per_task: perTask } };
}

const problems: Record<string, readonly [title: Bilingual, guidance: Bilingual]> = {
  "bad-host": [["Invalid request address", "请求地址不合法"], ["Use the address and port where the service listens.", "请使用服务实际监听的地址和端口。"]],
  "origin-forbidden": [["Origin forbidden", "请求来源不允许"], ["Open the page from an allowed 127.0.0.1 address.", "请从服务允许的 127.0.0.1 地址打开页面。"]],
  "submission-not-found": [["Submission not found", "找不到该提交"], ["Check the ID or the retention period.", "检查提交 ID，或确认提交是否已超过保留期。"]],
  "bad-query": [["Invalid query", "查询参数不合法"], ["Remove duplicate, unknown or out-of-range parameters.", "删除重复、未知或超出范围的参数。"]],
  "bad-multipart": [["Incomplete form", "表单没传全"], ["Choose both an archive and an evaluation scenario.", "请选择归档文件和评分场景。"]],
  "bad-archive": [["Unsupported format", "格式不支持"], ["Upload a tar.gz, tar or zip archive.", "请选择 tar.gz、tar 或 zip 归档。"]],
  "payload-too-large": [["Archive too large", "包太大"], ["The compressed archive limit is 20 MiB.", "压缩包不能超过 20 MiB。"]],
  "too-many-entries": [["Too many entries", "文件数超限"], ["An archive may contain at most 2000 entries.", "归档最多包含 2000 个条目。"]],
  "archive-too-large": [["Extracted archive too large", "解包后超限"], ["The extracted size must not exceed 200 MiB.", "解包后总大小不能超过 200 MiB。"]],
  "unsafe-path": [["Unsafe archive path", "包里有越界路径"], ["Remove absolute paths and parent-directory entries.", "移除绝对路径或包含 .. 的条目。"]],
  "unsafe-entry": [["Unsafe archive entry", "包里有不允许的条目类型"], ["Remove links, devices, pipes and setuid entries.", "移除符号链接、硬链接、设备、管道或 setuid 条目。"]],
  "ambiguous-root": [["Ambiguous archive root", "归档根目录不明确"], ["Place harness.json at the archive root or keep only one top-level directory.", "把 harness.json 放在归档根，或只保留一个顶层目录。"]],
  "manifest-missing": [["Missing harness.json", "缺 harness.json"], ["Add harness.json to the archive root or its sole top-level directory.", "在归档根或唯一顶层目录中加入 harness.json。"]],
  "manifest-invalid": [["Invalid harness.json", "harness.json 无效"], ["Check missing fields and field types.", "检查缺失字段及字段类型。"]],
  "entrypoint-missing": [["Entrypoint missing", "入口文件不存在"], ["Point entrypoint to a regular file in the archive.", "让 entrypoint 指向归档内的普通文件。"]],
  "backend-unsupported": [["Only cli is supported", "目前只支持 cli"], ["Set the harness.json backend to cli or omit it.", "将 harness.json 的 backend 设为 cli 或省略。"]],
  "install-missing": [["Install file missing", "依赖文件不存在"], ["Point install in harness.json to a file in the archive.", "让 harness.json 的 install 指向归档内真实存在的文件。"]],
  "env-kind-unsupported": [["Environment capability mismatch", "环境能力不匹配"], ["Provide the required env_kinds or choose a compatible harness.", "补齐场景需要的 env_kinds，或选择支持该环境的 harness。"]],
  "smoke-failed": [["Smoke test failed", "smoke 未通过"], ["Run validate_harness.py --smoke locally and inspect its last 20 lines.", "先在本地运行 validate_harness.py --smoke，并查看最后 20 行。"]],
  "unknown-scenario": [["Unknown scenario", "评分场景不存在"], ["Select a valid name from the server scenario list.", "从服务端场景清单中选择一个有效名称。"]],
  "scenario-not-available": [["Scenario unavailable", "评分场景当前不可用"], ["Check the scenario's availability reason.", "请查看评分场景不可用的原因。"]],
  "duplicate-submission": [["Duplicate submission", "重复提交"], ["The same archive and scenario have already been submitted.", "相同归档和场景已经提交过。"]],
  "queue-full": [["Queue full", "队列已满"], ["Wait for current submissions to finish before retrying.", "等待当前提交完成后重试。"]],
  "running": [["Submission running", "提交正在运行"], ["Wait for the current submission to finish.", "请等待当前提交完成。"]],
  "not-started": [["Submission not started", "提交尚未开始"], ["Read the log after the submission is queued.", "进入 queued 后再读取日志。"]],
  "service-not-ready": [["Service not ready", "服务未就绪"], ["Check bwrap, the budget directory, /proc and service configuration.", "检查 bwrap、预算目录、/proc 和服务配置。"]],
  "sandbox-unavailable": [["Sandbox unavailable", "沙箱当前不可用"], ["Inspect the logs for sandbox setup errors.", "请查看日志中的沙箱错误。"]],
  "internal-error": [["Internal service error", "服务内部错误"], ["Keep the submission ID and logs and contact the maintainer.", "保留提交 ID 和日志，联系维护者。"]],
  "run-refused": [["Scoring refused", "评分被平台拒绝"], ["Follow the driver refusal reason in the details.", "根据 driver 的拒绝原因修正场景或 harness。"]],
};

export function problemText(problem: SubmissionProblem, t: Translate) {
  const code = problem.code?.startsWith("run-refused:") ? "run-refused" : problem.code;
  const [title, guidance] = (code && Object.hasOwn(problems, code) ? problems[code] : undefined) ?? [
    ["Request failed", "请求失败"],
    ["Review the error details and retry.", "请查看错误详情并重试。"],
  ];
  const field = problem.field ? ` (${t("field", "字段")}: ${problem.field})` : "";
  const storage = code === "service-not-ready" && problem.detail === "configure HG_CONSOLE_SUBMISSIONS_ROOT outside the platform"
    ? t(
      " Set HG_CONSOLE_SUBMISSIONS_ROOT to a writable directory outside the platform, then restart the service. For a local demo, use HG_CONSOLE_SUBMISSIONS_ROOT=/tmp/hg-console-submissions. Use a persistent directory for stored submissions.",
      " 请把 HG_CONSOLE_SUBMISSIONS_ROOT 设为平台目录之外的可写目录，再重启服务。本地演示可用 HG_CONSOLE_SUBMISSIONS_ROOT=/tmp/hg-console-submissions。需要保留提交记录时请用持久目录。",
    )
    : "";
  return `${t(...title)}: ${problem.detail || t(...guidance)}${field}${storage}`;
}

export function scenarioReason(reason: string | undefined, t: Translate) {
  switch (reason) {
    case "dataset-not-provisioned": return t("Dataset is not provisioned.", "数据集尚未准备。");
    case "no-model-endpoint": return t("No model endpoint is configured on the server.", "服务端没有配置模型端点。");
    case "sandbox-unavailable": return t("Sandbox is unavailable.", "沙箱当前不可用。");
    case "side-eval-unsupported": return t("Eval-side measurement is unavailable.", "当前服务不支持 eval 侧测量。");
    default: return t("Scenario is unavailable.", "场景暂不可用。");
  }
}

export function demoSubmission(status: string, t: Translate): { data: Submission; log?: string } {
  const submission_id = `demo-${status}`;
  if (status === "scored") return {
    data: { status, submission_id, scenario: "demo-invalid", result: {
      pools: {
        train: { n: 4, measured: 4, invalid: 1, harness_failed: 0, score: 0.5 },
        dev: { n: 3, measured: 2, invalid: 1, harness_failed: 0, score: null },
        exam: { n: null, measured: null, invalid: null, harness_failed: null, score: null },
      },
      warnings: [t("dev: 1 invalid task was excluded from the denominator.", "dev: 1 task invalid，未计入分母。")],
    } },
  };
  if (status === "failed") return {
    data: { status, submission_id, scenario: "demo-failed",
      error: { code: "sandbox-unavailable", detail: t("Mock service demonstration.", "mock 服务演示。") } },
    log: "sandbox unavailable",
  };
  return { data: { status, submission_id, scenario: "demo-valid",
    error: status === "rejected" ? { code: "unsafe-path" } : undefined } };
}
