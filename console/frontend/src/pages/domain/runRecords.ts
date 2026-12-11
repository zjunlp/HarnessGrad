import { activityRole, activityStatus } from "./activity";
import type { DomainLanguage } from "./copy";
import { apiRunPath } from "./model";

export const sections = ["activity", "sources", "tasks", "evaluation", "plugins", "delivery"] as const;
export type Section = typeof sections[number];
export const sectionLabels = {
  activity: ["Run process", "运行过程"], sources: ["Sources", "资料库"], tasks: ["Questions", "评测题库"],
  evaluation: ["Evaluations", "评测结果"], plugins: ["Plugin changes", "插件改进"], delivery: ["Deliverables", "交付产物"],
  event: ["Activity details", "活动详情"], overview: ["Overview", "运行概览"],
} as const;
export type OpenRecord = (section: string, id: string) => void;
export type Target = { view: string; item: string };
export type Label = string | number | boolean | { zh: string; en: string } | null;
export type RecordLink = { section: string; id: string; label: Label };
export type RecordBlock = { label: Label; group?: "question" | "review" | "scores" | "revisions" } &
  ({ text: Label; code?: boolean } | { headers: Label[]; rows: (Label | RecordLink)[][] });
export type RunRecord = {
  id: string; title: Label; subtitle?: Label; status?: string; at?: number; role?: string; tag?: Label;
  kind?: string; category?: string; purpose?: string; version?: number | string;
  blocks?: RecordBlock[]; links?: RecordLink[];
};
export type RunInsights = {
  elapsed_s?: number | null; running_since?: number | null; blocker?: boolean;
  drafts: Record<string, number>;
  plan_revision?: number | null;
  active_jobs: {
    id: string; kind: string; status?: string; started_at?: number; parent?: string;
    action?: string; tool?: string; at?: number; artifact_id?: string; job_ids?: string[];
    case_ids?: string[];
    network?: { event: string; status: string; at: number; host?: string; route?: string;
      bytes_received?: number; bytes_total?: number };
  }[];
};

export function recordsUrl(runId: string, section: string, params: Record<string, string>) {
  return apiRunPath(runId) + "/records?" + new URLSearchParams({ section, ...params });
}

export function display(value: Label | undefined, language: DomainLanguage): string {
  if (value == null) return "";
  if (typeof value === "object") return value[language] ?? JSON.stringify(value);
  if (typeof value === "boolean") return language === "zh" ? (value ? "是" : "否") : (value ? "Yes" : "No");
  return String(value);
}

const labels: Record<string, [string, string]> = {
  reference: ["User reference", "用户资料"], fetch: ["Fetch", "抓取"], search: ["Search", "搜索"],
  derived: ["Analysis", "分析产物"], analysis: ["Analysis", "分析产物"], web: ["Web", "网页"],
  cited: ["Cited", "已引用"], acquired: ["Acquired", "已取得"], loaded: ["Loaded", "已读取"],
  train: ["Training", "训练"], validation: ["Validation", "验证"], running: ["In progress", "进行中"],
  reviewing: ["In review", "审核中"], draft: ["Draft", "草稿"], published: ["Published", "已发布"],
  paused: ["Paused", "已暂停"], adopted: ["Adopted", "已采纳"], comparing: ["Comparing", "比较中"],
  superseded: ["Superseded", "已替换"], delivered: ["Delivered", "已交付"], assembled: ["Assembled", "已装入候选"],
  withdrawn: ["Withdrawn", "已撤回"], returned: ["Returned", "已退回"], pending: ["Pending", "待处理"],
  succeeded: ["Completed", "已完成"], ready: ["Ready", "就绪"], cancelled: ["Cancelled", "已取消"],
};
export function recordLabel(key: string | undefined, language: DomainLanguage) {
  if (!key) return "";
  if (Object.hasOwn(labels, key)) return labels[key][language === "en" ? 0 : 1];
  const fallback = activityStatus(key, language);
  return activityRole(key, language) ?? (fallback === activityStatus("", language) ? key : fallback);
}

export function rowMeta(row: RunRecord, language: DomainLanguage, section: string) {
  const parts = [display(row.tag, language), activityRole(row.role, language), recordLabel(row.purpose, language)];
  if (section === "sources") parts.push(recordLabel(row.kind, language));
  if (typeof row.version === "number") parts.push((language === "zh" ? "版本 " : "Version ") + row.version);
  else if (row.version) parts.push(row.version.slice(0, 12));
  return [...new Set(parts.filter(Boolean))];
}
