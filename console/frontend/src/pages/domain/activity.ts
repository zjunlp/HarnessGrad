import type { DomainLanguage } from './copy';

type Label = readonly [en: string, zh: string];

export type ActivityEvent = {
  id: number;
  event: string;
  status: string;
  at: number;
  job?: string;
  fields: {
    role?: string;
    action?: string;
    model?: string;
    tool?: string;
    artifact_id?: string;
    call?: number;
    task_id?: string;
    scenario_id?: string;
    scenario_ids?: string[];
    source_id?: string;
    plugin_ref?: string;
    purpose?: string;
    linked_job?: string;
    retry_of?: string;
    operation?: string;
    phase?: string;
    code?: string;
    error_type?: string;
    elapsed_s?: number;
    count?: number;
    score?: number;
    failed?: number;
    result_count?: number;
    total?: number;
    completed?: number;
    attempt?: number;
    trial?: number;
    turn?: number;
    control?: number;
    bytes_received?: number;
    bytes_total?: number;
    host?: string;
    url?: string;
    filename?: string;
    route?: string;
    status_code?: number;
    exit_code?: number;
    wait_s?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
    verdict?: string;
  };
};

export type RunActivity = { latest: ActivityEvent | null; available: boolean; incomplete?: boolean };
export type ActivityPage = { events: ActivityEvent[]; before: number | null; available: boolean; incomplete?: boolean };

const roles: Record<string, Label> = {
  main: ['Main Agent', '主 Agent'],
  build: ['Question-writing Agent', '构题 Agent'],
  verify: ['Question-review Agent', '验题 Agent'],
  solve: ['Independent trial', '独立试答'],
  improve: ['Improvement Agent', '改进 Agent'],
  judge: ['Scoring Agent', '评分 Agent'],
  judge_review: ['Scoring-review Agent', '复核 Agent'],
  finish: ['Review Agent', '结束审查 Agent'],
  search: ['Background search', '后台搜索'],
  fetch: ['Background download', '后台下载'],
  reference: ['Reference loading', '参考资料加载'],
  review: ['Scoring checks', '评分检查'],
  train: ['Training trial', '训练试跑'],
  validate: ['Validation', '验证评测'],
  compare: ['Candidate comparison', '候选对比'],
  assemble: ['Candidate assembly', '候选准备'],
};

const actions: Record<string, Label> = {
  initialization: ['Initialize run', '初始化运行'],
  preflight: ['Check run configuration', '预检运行配置'],
  control: ['Run control', '运行操作'],
  workflow: ['Customize Harness', '定制 Harness'],
  job: ['Run job', '执行作业'],
  model_request: ['Model request', '模型请求'],
  pi_activity: ['Agent activity', 'Agent 活动'],
  transport_attempt: ['Request model service', '请求模型服务'],
  web_fetch: ['Fetch webpage', '抓取网页'],
  web_dns: ['Resolve website address', '解析域名'],
  web_connect: ['Connect to website', '连接网站'],
  web_proxy: ['Connect through proxy', '连接网页代理'],
  web_tls: ['Establish secure connection', '建立 HTTPS 连接'],
  web_response: ['Read response headers', '读取网页响应头'],
  web_download: ['Download content', '下载正文'],
  web_archive: ['Archive or read source', '保存或整理资料'],
  decision_recorded: ['Main Agent recorded a decision', '主 Agent 记录了决策'],
  case_plan_recorded: ['Updated question plan', '更新构题计划'],
  case_draft_submitted: ['Question draft submitted', '已提交题稿'],
  case_review_recorded: ['Question review recorded', '已记录验题结论'],
  measurement: ['Evaluate Harness', '评测 Harness'],
  measurement_setup: ['Prepare evaluation', '准备评测环境'],
  trial: ['Evaluate one task', '评测单道题'],
  trial_turn: ['Run answer turn', '运行答题轮次'],
  submission: ['Check submitted answer', '检查答题交付'],
  actor: ['Run answer model', '运行答题模型'],
  actor_phase: ['Run answer Harness', '运行答题 Harness'],
  scoring: ['Score answer', '评分'],
  scorer_process: ['Run scoring script', '运行评分脚本'],
  scorer_calibration: ['Calibrate scorer', '校准评分器'],
  scorer_control: ['Check scorer on control sample', '用校准样本测试评分器'],
  rubric_assessment: ['Assess rubric', '按量表评分'],
  plugin_catalog_snapshot: ['Load plugin catalog', '读取插件目录'],
  plugin_package_resolve: ['Find plugin package', '查找插件包'],
  plugin_pin: ['Save fixed plugin version', '保存固定插件版本'],
  plugin_candidate_install: ['Install candidate plugins', '安装候选插件'],
  plugin_authoring: ['Build plugin package', '创建插件包'],
  plugin_bundle_publish: ['Prepare plugin delivery', '准备插件交付包'],
  plugin_bundle_archive: ['Archive plugin bundle', '归档插件包'],
  plugin_library_publish: ['Add plugin to library', '插件入库'],
  plugin_bundle_repair: ['Repair plugin bundle', '修复插件交付包'],
  plugin_bundle_download: ['Download plugin bundle', '下载插件交付包'],
};

const tools: Record<string, Label> = {
  record_plan: ['Record the question plan', '记录出题计划'],
  record_decision: ['Record a decision', '记录决策'],
  status: ['Check run status', '查看运行状态'],
  read: ['Read a file', '读取文件'],
  write: ['Write a file', '写入文件'],
  edit: ['Edit a file', '修改文件'],
  search_web: ['Search the web', '联网搜索'],
  fetch_source: ['Request a source', '请求获取资料'],
  read_source: ['Read archived source', '读取已保存的资料'],
  bash: ['Run command', '运行命令'],
  search_plugins: ['Search plugins', '查询插件'],
  submit_case: ['Submit question', '提交题稿'],
  submit_review: ['Submit question review', '提交验题结果'],
  submit_solution: ['Submit independent answer', '提交独立试答'],
  submit_finish_review: ['Submit final review', '提交收尾复核'],
  run_build: ['Assign question writing', '派发构题任务'],
  run_verify: ['Assign question review', '派发验题任务'],
  run_training: ['Request training trial', '请求训练试跑'],
  run_validation: ['Request validation', '请求验证评测'],
  run_independent_trial: ['Request independent trial', '请求独立试答'],
  run_improve: ['Assign plugin improvement', '派发插件改进任务'],
  compare_candidate: ['Request candidate comparison', '请求候选对比'],
  withdraw_candidate: ['Withdraw candidate', '撤回候选'],
  publish_cases: ['Publish questions', '发布题目'],
  request_finish: ['Request delivery', '申请交付'],
  record_blocker: ['Report a blocker', '报告阻碍'],
  register_evidence: ['Register source evidence', '登记资料证据'],
  register_scorer: ['Register scorer', '登记评分器'],
  save_plugin: ['Save plugin version', '保存插件版本'],
  submit_candidate: ['Submit candidate changes', '提交候选改动'],
  report_no_change: ['Report why no changes are proposed', '说明未提议改动的理由'],
  get_jobs: ['Read job results', '读取作业结果'],
  wait_jobs: ['Wait for jobs', '等待作业结果'],
};

const jobActions: Record<string, Label> = {
  build: ['Write questions', '构建题目'],
  verify: ['Review questions', '审核题目'],
  solve: ['Try the question independently', '独立试答题目'],
  review: ['Check the question scorer', '检查题目评分器'],
  improve: ['Improve plugins', '改进插件'],
  finish: ['Review delivery', '复核交付'],
  train: ['Run training trial', '执行训练试跑'],
  validate: ['Evaluate adopted version', '评测采用版本'],
  compare: ['Compare candidate version', '对比候选版本'],
  assemble: ['Assemble candidate', '组装候选版本'],
  search: ['Search for sources', '检索资料'],
  fetch: ['Retrieve source', '获取资料'],
  reference: ['Load reference', '加载参考资料'],
};

const reviewOutcomes: Record<string, Label> = {
  approved: ['Question approved', '题目通过验题'],
  needs_revision: ['Question returned for revision', '题目退回修改'],
  repair_pending: ['Question returned for revision', '题目退回修改'],
  rejected: ['Question rejected', '题目未通过验题'],
  uncertain: ['Review inconclusive', '验题未得出结论'],
  published: ['Question already published', '题目已发布'],
  superseded: ['Question version superseded', '题目版本已更新'],
};

const operations: Record<string, Label> = {
  agent_start: ['Run Agent', '执行 Agent'],
  agent_settled: ['Run Agent', '执行 Agent'],
  message_start: ['Agent response', 'Agent 回复'],
  message_end: ['Agent response', 'Agent 回复'],
  model_interrupted: ['Model request ended before a reply', '模型请求在回复前中断'],
  wait_jobs: ['Wait for jobs', '等待作业结果'],
  tool_execution_start: ['Run tool', '调用工具'],
  tool_execution_end: ['Run tool', '调用工具'],
  native_search: ['Model web search', '模型联网搜索'],
  auto_retry_start: ['Retry model request', '重试模型请求'],
  auto_retry_end: ['Retry model request', '重试模型请求'],
  answer_model: ['Check answer model in Codex', '用 Codex 检查答题模型'],
  stage_candidate: ['Stage candidate Harness', '准备候选 Harness'],
  compile_cases: ['Prepare tasks for evaluation', '准备评测题目'],
  prepare_runtime: ['Prepare evaluation runtime', '准备评测运行环境'],
  setup: ['Prepare answer environment', '准备答题环境'],
  create: ['Create answer workspace', '创建答题工作目录'],
  prepare: ['Prepare answer inputs', '准备答题输入'],
  agent: ['Run answer model', '运行答题模型'],
  snapshot: ['Save answer artifacts', '保存答题产物'],
  verify: ['Verify answer', '检验答案'],
  collect: ['Collect answer', '收集答案'],
  teardown: ['Clean up answer workspace', '清理答题工作目录'],
  review: ['Review score', '复核评分'],
  adjudication: ['Resolve scoring disagreement', '仲裁评分争议'],
  policy: ['Check source access', '检查来源访问权限'],
  archive_lock: ['Wait for source archive', '等待资料存档'],
  cache: ['Reuse archived source', '复用已存资料'],
  save: ['Archive source', '存档资料'],
  outline: ['Read source outline', '读取资料目录'],
};

const decisionActions: Record<string, Label> = {
  run: ['Start run', '开始运行'],
  init: ['Initialize run', '初始化运行'],
  pause: ['Pause run', '暂停运行'],
  resume: ['Resume run', '继续运行'],
  'add-reference': ['Add reference', '补充参考资料'],
  'retry-reference': ['Reload reference', '重试参考资料'],
};

const statuses: Record<string, Label> = {
  submitted: ['Queued', '已排队'],
  queued: ['Queued', '已排队'],
  launched: ['Launched', '已启动'],
  launching: ['Launching', '正在启动'],
  scheduled: ['Scheduled', '待执行'],
  started: ['Started', '开始'],
  progress: ['In progress', '执行中'],
  completed: ['Completed', '完成'],
  succeeded: ['Completed', '完成'],
  approved: ['Approved', '验题通过'],
  drafted: ['Drafted', '已构题'],
  repair_pending: ['Needs revision', '待返修'],
  needs_revision: ['Needs revision', '待返修'],
  uncertain: ['Inconclusive', '未得出结论'],
  revised: ['Revised', '已修订'],
  failed: ['Failed', '失败'],
  rejected: ['Rejected', '未通过'],
  interrupted: ['Interrupted', '已中断'],
  timeout: ['Timed out', '超时'],
  skipped: ['Skipped', '已跳过'],
  reused: ['Reused', '已复用'],
  incomplete: ['Incomplete', '未完成'],
  paused: ['Paused', '已暂停'],
  pausing: ['Pausing', '正在暂停'],
  resumed: ['Resumed', '已继续'],
  retrying: ['Retrying', '正在重试'],
  cancelled: ['Cancelled', '已取消'],
  partial: ['Partially completed', '部分完成'],
  ready: ['Ready', '已就绪'],
};

const detailsByCode: Record<string, Label> = {
  invalid_json: ['The response contains invalid JSON', '回复的 JSON 格式有误'],
  expected_value: ['The reply has an invalid value or format', '回复的值或格式无效'],
  expected_property: ['The reply contains an invalid JSON key', '回复包含无效的 JSON 键'],
  expected_colon: ['The reply is missing a colon', '回复缺少冒号'],
  expected_comma: ['The reply is missing a comma or closing bracket', '回复缺少逗号或结束括号'],
  unterminated_string: ['The reply contains an unfinished string', '回复中的字符串没有闭合'],
  extra_data: ['The reply contains text after the JSON object', 'JSON 对象后还有额外内容'],
  incomplete_response: ['The provider reported an incomplete response', '模型服务报告回复不完整'],
  invalid_model_configuration: ['Model configuration is invalid', '模型配置无效'],
  request_deadline: ['Model request reached its deadline', '模型请求已到时限'],
  response_headers: ['Response headers received', '已收到响应头'],
  invalid_response: ['Model service returned an invalid response', '模型服务返回了无效响应'],
  tool_timeout: ['The tool ran out of time', '工具已到时限'],
  dns_error: ['Could not resolve the website address', '无法解析网站域名'],
  connection_error: ['Could not connect to the website', '无法连接网站'],
  tls_error: ['Could not establish a secure connection', '无法建立 HTTPS 连接'],
  fetch_error: ['Could not finish fetching the source', '无法完成资料抓取'],
  spawn_failed: ['The process could not be started', '进程未能启动'],
  private_log_write_failed: ['Some detailed job records could not be saved', '部分详细作业记录没有保存成功'],
  missing_submission: ['No answer was submitted', '未提交答案'],
  unmeasured: ['No valid score recorded', '未取得有效成绩'],
  receipt_unavailable: ['Saved record unavailable', '保存的记录不可用'],
  receipt_mismatch: ['Saved record identifier does not match', '保存的记录编号不一致'],
};

const pick = (label: Label, language: DomainLanguage) => label[language === 'zh' ? 1 : 0];
const ownLabel = (labels: Record<string, Label>, key: string | undefined) =>
  key && Object.hasOwn(labels, key) ? labels[key] : undefined;

export const activityInProgress = (status: string) => status === 'started' || status === 'progress';

const failedStatuses = new Set(['failed', 'timeout', 'rejected', 'interrupted']);
const warningStatuses = new Set(['retrying', 'incomplete', 'partial', 'repair_pending', 'needs_revision', 'uncertain']);
const completedStatuses = new Set(['completed', 'succeeded', 'approved', 'ready']);
const detailEvents = new Set(['model_request', 'transport_attempt', 'pi_activity',
  'web_dns', 'web_connect', 'web_proxy', 'web_tls', 'web_response', 'web_download', 'web_archive',
  'actor_phase', 'trial_turn', 'submission', 'scorer_process', 'scorer_control']);

const keyPiTools = new Set(['run_build', 'run_verify', 'run_training', 'run_validation', 'run_improve',
  'compare_candidate', 'withdraw_candidate', 'publish_cases', 'request_finish', 'record_blocker',
  'submit_review', 'submit_finish_review', 'save_plugin', 'submit_candidate', 'report_no_change']);

const taskEvents = new Set(['case_draft_submitted', 'case_review_recorded']);
const decisionEvents = new Set(['decision_recorded', 'case_plan_recorded']);

const toolName = (row: ActivityEvent) => row.fields.tool?.replace(/^mcp__harnessgrad__/, '');

function isPiOutcome(row: ActivityEvent) {
  return row.event === 'pi_activity' && row.fields.operation === 'tool_execution_end'
    && keyPiTools.has(toolName(row) ?? '');
}

export function activityEffectiveStatus(row: ActivityEvent) {
  const { verdict } = row.fields;
  return row.event === 'case_review_recorded' && row.status === 'completed'
    && verdict && ownLabel(statuses, verdict) ? verdict : row.status;
}

export function activityTone(status: string, live = false) {
  if (failedStatuses.has(status)) return 'bad';
  if (warningStatuses.has(status)) return 'warn';
  if (completedStatuses.has(status)) return 'ok';
  return live ? 'live' : 'muted';
}

export function activityIsAnomaly(row: ActivityEvent) {
  const status = activityEffectiveStatus(row);
  return failedStatuses.has(status) || warningStatuses.has(status);
}

export function activityIsKey(row: ActivityEvent) {
  return activityIsAnomaly(row) || isPiOutcome(row) || !detailEvents.has(row.event);
}

export function activityRole(role: string | undefined, language: DomainLanguage) {
  const recognized = ownLabel(roles, role);
  return recognized ? pick(recognized, language) : undefined;
}

export function activityGroups(rows: ActivityEvent[]) {
  const groups = new Map<string, { job?: string; entries: ActivityEvent[] }>();
  for (const row of rows) {
    const job = row.job ?? row.fields.linked_job;
    // A submitted question or dispatch remains visible after another tool call.
    const milestone = isPiOutcome(row) || taskEvents.has(row.event) || decisionEvents.has(row.event);
    const key = job && !milestone ? `job:${job}` : `event:${row.id}`;
    const group = groups.get(key);
    if (group) group.entries.push(row);
    else groups.set(key, { job, entries: [row] });
  }
  return Array.from(groups, ([key, { job, entries }]) => {
    const anchor = entries.find(row => row.event === 'job') ?? entries.find(activityIsKey) ?? entries[0];
    return { key, job, anchor, entries, role: anchor.fields.role ?? entries.find(row => row.fields.role)?.fields.role };
  });
}

export function activityTarget(row: ActivityEvent) {
  if (row.fields.artifact_id) {
    if (row.event === 'pi_activity' || decisionEvents.has(row.event)) return { section: 'event', id: row.fields.artifact_id };
    if (taskEvents.has(row.event)) return { section: 'tasks', id: row.fields.artifact_id };
  }
  if (row.job) return { section: 'activity', id: row.job };
}

export function activityTasks(row: ActivityEvent) {
  const task = row.fields.task_id ?? row.fields.scenario_id;
  return task ? [task] : row.fields.scenario_ids ?? [];
}

export function activityStatus(status: string, language: DomainLanguage) {
  return pick(ownLabel(statuses, status) ?? ['Recorded', '已记录'], language);
}

export function toolLabel(name: string, language: DomainLanguage) {
  const tool = name.replace(/^mcp__harnessgrad__/, '');
  return pick(ownLabel(tools, tool) ?? [tool, tool], language);
}

export function activityLabel(row: ActivityEvent, language: DomainLanguage, live = false) {
  const { event, fields } = row;
  const role = ownLabel(roles, fields.role);
  if ((event === 'model_request' || event === 'transport_attempt') && live) {
    return language === 'zh' ? `等待${role?.[1] ?? '模型'}回复` : `Waiting for ${role?.[0] ?? 'the model'}`;
  }
  if (event === 'web_response' && live) return pick(['Waiting for website response', '等待网站响应'], language);
  if (event === 'case_review_recorded') {
    const verdict = ownLabel(reviewOutcomes, fields.verdict);
    if (verdict) return pick(verdict, language);
  }
  if (event === 'job') {
    const label = ownLabel(jobActions, fields.operation);
    if (label) return pick(label, language);
  }
  if (event === 'job' && role) return pick(role, language);
  if (event === 'pi_activity') {
    const tool = toolName(row);
    if (tool) return toolLabel(tool, language);
    return pick(ownLabel(operations, fields.operation) ?? actions.pi_activity, language);
  }
  const operation = event === 'control' ? ownLabel(decisionActions, fields.action)
    : ['measurement_setup', 'actor_phase', 'rubric_assessment', 'web_fetch', 'web_archive'].includes(event)
      ? ownLabel(operations, fields.phase) ?? ownLabel(operations, fields.operation) : undefined;
  return pick(operation ?? ownLabel(actions, event) ?? ['Workflow activity', '流程活动'], language);
}

export function activityContext(row: ActivityEvent, language: DomainLanguage, detailed: boolean) {
  const fields = row.fields;
  const parts = [];
  if (detailed && fields.model) parts.push(fields.model);
  if (detailed && fields.url) parts.push(fields.url);
  else if (fields.host) parts.push(fields.host);
  if (fields.filename) parts.push(fields.filename);
  if (fields.plugin_ref) parts.push(fields.plugin_ref);
  if (fields.source_id && (detailed || !fields.host)) parts.push(fields.source_id);
  const task = fields.task_id ?? fields.scenario_id;
  if (task) parts.push(pick([`Task ${task}`, `题目 ${task}`], language));
  if (fields.scenario_ids?.length) {
    parts.push(detailed ? fields.scenario_ids.join(language === 'zh' ? '、' : ', ')
      : pick([`${fields.scenario_ids.length} questions`, `${fields.scenario_ids.length} 道题`], language));
  }
  if (fields.trial) parts.push(pick([`Trial ${fields.trial}`, `第 ${fields.trial} 次试跑`], language));
  if (fields.turn) parts.push(pick([`Turn ${fields.turn}`, `第 ${fields.turn} 轮`], language));
  if (detailed && fields.control) parts.push(pick([`Control ${fields.control}`, `第 ${fields.control} 个校准样本`], language));
  if (detailed && fields.linked_job) parts.push(pick([`Related job ${fields.linked_job.slice(0, 8)}`,
    `相关作业 ${fields.linked_job.slice(0, 8)}`], language));
  return parts;
}

export function activityDetail(row: ActivityEvent, language: DomainLanguage, detailed = false) {
  const { fields } = row;
  const parts = [];
  if (row.event !== 'control' && fields.action) {
    const decision = ownLabel(decisionActions, fields.action);
    if (decision) parts.push(pick(decision, language));
  }
  if (typeof fields.completed === 'number' && typeof fields.total === 'number') {
    parts.push(pick([`${fields.completed} of ${fields.total} completed`, `已完成 ${fields.completed}/${fields.total}`], language));
  }
  if (typeof fields.result_count === 'number') {
    parts.push(pick([`${fields.result_count} results`, `${fields.result_count} 条搜索结果`], language));
  }
  if (row.event === 'job' && (fields.operation === 'train' || fields.operation === 'validate')) {
    if (typeof fields.count === 'number') {
      parts.push(pick([`${fields.count} questions evaluated`, `已评测 ${fields.count} 道题`], language));
    }
    if (typeof fields.score === 'number' && Number.isFinite(fields.score)) {
      const score = new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: 1 }).format(fields.score);
      parts.push(pick([`Score ${score}`, `得分 ${score}`], language));
    }
  }
  if (typeof fields.bytes_received === 'number') {
    const format = new Intl.NumberFormat(language, { style: 'unit', unit: 'byte', unitDisplay: 'short' });
    let size = format.format(fields.bytes_received);
    if (typeof fields.bytes_total === 'number') size += '/' + format.format(fields.bytes_total);
    parts.push(pick([`${size} received`, `已接收 ${size}`], language));
  }
  if (typeof fields.status_code === 'number') parts.push(`HTTP ${fields.status_code}`);
  if (fields.route === 'proxy') parts.push(pick(['Via proxy', '通过代理'], language));
  if (fields.route === 'direct') parts.push(pick(['Direct connection', '直连'], language));
  if (fields.retry_of) parts.push(pick(['Retry of an earlier job', '重试先前的作业'], language));
  if (typeof fields.attempt === 'number') {
    parts.push(pick([`Attempt ${fields.attempt}`, `第 ${fields.attempt} 次尝试`], language));
  }
  if (typeof fields.wait_s === 'number') {
    const duration = activityDuration(fields.wait_s, language);
    parts.push(pick([`Retry after ${duration}`, `${duration} 后重试`], language));
  }
  if (fields.verdict === 'adopted') parts.push(pick(['Candidate adopted', '已采纳候选'], language));
  if (fields.verdict === 'not_adopted' || fields.verdict === 'retained') {
    parts.push(pick(['Kept adopted version', '保留原版本'], language));
  }
  if (row.event === 'job' && fields.operation === 'review' && fields.failed) {
    parts.push(pick([`${fields.failed} scoring ${fields.failed === 1 ? 'check' : 'checks'} failed`,
      `${fields.failed} 项评分检查未通过`], language));
  }
  if (detailed) {
    if (typeof fields.prompt_tokens === 'number') {
      parts.push(pick([`${fields.prompt_tokens} input tokens`, `输入 ${fields.prompt_tokens} token`], language));
    }
    if (typeof fields.completion_tokens === 'number') {
      parts.push(pick([`${fields.completion_tokens} output tokens`, `输出 ${fields.completion_tokens} token`], language));
    }
    if (typeof fields.cache_read_tokens === 'number') {
      parts.push(pick([`${fields.cache_read_tokens} cached tokens read`, `读取缓存 ${fields.cache_read_tokens} token`], language));
    }
    if (typeof fields.cache_write_tokens === 'number') {
      parts.push(pick([`${fields.cache_write_tokens} tokens written to cache`, `写入缓存 ${fields.cache_write_tokens} token`], language));
    }
  }
  if (fields.purpose === 'train') parts.push(pick(['Training question', '训练题'], language));
  if (fields.purpose === 'validation') parts.push(pick(['Validation question', '验证题'], language));
  const explanation = ownLabel(detailsByCode, fields.code);
  if (explanation) parts.push(pick(explanation, language));
  else if (detailed && fields.error_type) parts.push(fields.error_type);
  if (detailed && Number.isInteger(fields.exit_code)) {
    parts.push(pick([`Exit code ${fields.exit_code}`, `退出码 ${fields.exit_code}`], language));
  }
  return parts;
}

export function activityMatches(row: ActivityEvent, query: string, language: DomainLanguage, role?: string, live = false) {
  const { tool, code } = row.fields;
  return [row.event, row.job, row.status, tool, code, role, activityRole(role, language), activityLabel(row, language, live),
    activityStatus(activityEffectiveStatus(row), language), ...activityContext(row, language, true), ...activityDetail(row, language, true)]
    .some(value => value?.toLocaleLowerCase(language).includes(query));
}

export function activityDuration(seconds: number, language: DomainLanguage) {
  if (seconds > 0 && seconds < 1) return pick(['<1s', '不足 1 秒'], language);
  const rounded = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(rounded / 3600);
  if (hours) {
    const minutes = Math.floor(rounded % 3600 / 60);
    return pick([`${hours}h ${minutes}m`, `${hours} 小时 ${minutes} 分`], language);
  }
  const minutes = Math.floor(rounded / 60);
  const remainder = rounded % 60;
  if (language === 'zh') return minutes ? `${minutes} 分 ${remainder} 秒` : `${remainder} 秒`;
  return minutes ? `${minutes}m ${remainder}s` : `${remainder}s`;
}
