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
    call?: number;
    call_index?: number;
    call_count?: number;
    task_id?: string;
    scenario_id?: string;
    scenario_ids?: string[];
    source_id?: string;
    source_ids?: string[];
    search_ids?: string[];
    tool_call_ids?: string[];
    plugin_ref?: string;
    linked_job?: string;
    operation?: string;
    phase?: string;
    code?: string;
    elapsed_s?: number;
    count?: number;
    failed?: number;
    result_count?: number;
    query_count?: number;
    train?: number;
    validation?: number;
    batch_count?: number;
    batch?: number;
    total?: number;
    completed?: number;
    attempt?: number;
    trial?: number;
    turn?: number;
    control?: number;
    bytes_received?: number;
    bytes_total?: number;
    host?: string;
    route?: string;
    status_code?: number;
    exit_code?: number;
    wait_s?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    verdict?: string;
  };
};

export type RunActivity = { latest: ActivityEvent | null; available: boolean; incomplete?: boolean };
export type ActivityPage = { events: ActivityEvent[]; before: number | null; available: boolean; incomplete?: boolean };

const roles: Record<string, Label> = {
  main: ['Main Agent', '主 Agent'],
  plan_data: ['Planning Agent', '规划 Agent'],
  build: ['Question-writing Agent', '构题 Agent'],
  verify: ['Question-review Agent', '验题 Agent'],
  analyze: ['Analysis Agent', '分析 Agent'],
  improve: ['Improvement Agent', '改进 Agent'],
  judge: ['Scoring Agent', '评分 Agent'],
  judge_review: ['Scoring-review Agent', '复核 Agent'],
  review_finish: ['Review Agent', '结束审查 Agent'],
  map_import: ['Import-mapping Agent', '导入映射 Agent'],
  review_mapping: ['Import-review Agent', '导入校验 Agent'],
};

const actions: Record<string, Label> = {
  initialization: ['Initialize run', '初始化运行'],
  initialization_step: ['Initialize run', '初始化运行'],
  preflight: ['Check run configuration', '预检运行配置'],
  control: ['Run control', '运行操作'],
  workflow: ['Customize Harness', '定制 Harness'],
  job: ['Run job', '执行作业'],
  job_result: ['Process job result', '处理作业结果'],
  worker: ['Run job', '执行作业'],
  journal: ['Save detailed activity log', '保存详细作业日志'],
  agent: ['Run Agent', '执行 Agent'],
  model_request: ['Model request', '模型请求'],
  transport_attempt: ['Request model service', '请求模型服务'],
  tool: ['Run tool', '调用工具'],
  reply_validation: ['Check reply', '检查模型回复'],
  native_search: ['Web search', '联网搜索'],
  web_fetch: ['Fetch webpage', '抓取网页'],
  web_dns: ['Resolve website address', '解析域名'],
  web_connect: ['Connect to website', '连接网站'],
  web_proxy: ['Connect through proxy', '连接网页代理'],
  web_tls: ['Establish secure connection', '建立 HTTPS 连接'],
  web_response: ['Read response headers', '读取网页响应头'],
  web_download: ['Download content', '下载正文'],
  web_archive: ['Archive or read source', '保存或整理资料'],
  reference: ['Load reference', '加载参考资料'],
  references: ['Load references', '加载参考资料'],
  reference_retry: ['Reload reference', '重试参考资料'],
  shell: ['Run command', '运行命令'],
  tool_setup: ['Prepare tools', '准备工具环境'],
  package_install: ['Install dependency', '安装依赖'],
  plan: ['Plan questions', '规划题目'],
  build_batch: ['Write question batch', '分批构题'],
  scenario: ['Prepare question', '准备题目'],
  data_publication: ['Publish evaluation questions', '发布评测题目'],
  main_decision: ['Main Agent decision', '主 Agent 决策'],
  retry: ['Retry job', '重试作业'],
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
  acceptance: ['Decide whether to adopt candidate', '决定是否采纳候选'],
  candidate: ['Prepare candidate', '准备候选'],
  plugin_catalog_snapshot: ['Load plugin catalog', '读取插件目录'],
  plugin_package_resolve: ['Find plugin package', '查找插件包'],
  plugin_pin: ['Save fixed plugin version', '保存固定插件版本'],
  plugin_proposal: ['Prepare plugin changes', '准备插件改动'],
  plugin_candidate_install: ['Install candidate plugins', '安装候选插件'],
  plugin_authoring: ['Build plugin package', '创建插件包'],
  plugin_bundle_publish: ['Prepare plugin delivery', '准备插件交付包'],
  plugin_bundle_archive: ['Archive plugin bundle', '归档插件包'],
  plugin_library_publish: ['Add plugin to library', '插件入库'],
  plugin_bundle_repair: ['Repair plugin bundle', '修复插件交付包'],
  plugin_bundle_download: ['Download plugin bundle', '下载插件交付包'],
};

const tools: Record<string, Label> = {
  open_url: ['Open webpage', '打开网页'],
  download_file: ['Download file', '下载文件'],
  read_source: ['Read archived source', '读取已保存的资料'],
  read_search_results: ['Read search results', '读取搜索结果'],
  run_shell: ['Run command', '运行命令'],
  install_packages: ['Install dependency', '安装依赖'],
  search_plugins: ['Search plugins', '查询插件'],
  read_plugin: ['Read plugin', '读取插件'],
  read_candidate_file: ['Read candidate files', '读取候选 Harness 文件'],
};

const operations: Record<string, Label> = {
  answer_model: ['Check answer model in Codex', '用 Codex 检查答题模型'],
  check_base_harness: ['Check base Harness', '检查基础 Harness'],
  snapshot_inputs: ['Save input snapshots', '保存输入快照'],
  prepare_plugins: ['Prepare plugins', '准备插件'],
  assemble_baseline: ['Prepare baseline Harness', '准备基线 Harness'],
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
  draft: ['Write question draft', '构题'],
  approve: ['Approve question', '确认题目通过'],
  check_scorers: ['Check question scorer', '检查题目评分器'],
  difficulty_calibration: ['Test question difficulty on the baseline', '用底座试跑题目难度'],
  sources: ['Load reference material', '加载参考资料'],
  retry_reference: ['Retry reference load', '重试参考资料'],
  read_input: ['Read job inputs', '读取作业输入'],
  verify_implementation: ['Check workflow version', '检查流程版本'],
  persist_result: ['Save job result', '保存作业结果'],
  policy: ['Check source access', '检查来源访问权限'],
  archive_lock: ['Wait for source archive', '等待资料存档'],
  cache: ['Reuse archived source', '复用已存资料'],
  save: ['Archive source', '存档资料'],
  outline: ['Read source outline', '读取资料目录'],
  plan_data: ['Plan questions', '规划题目'],
  revise_plan: ['Revise question plan', '修订构题计划'],
  change_workflow_model: ['Change workflow model', '切换流程模型'],
};

const decisionActions: Record<string, Label> = {
  retry: ['Retry failed work', '重试失败的作业'],
  incomplete: ['End run as incomplete', '将运行标记为未完成'],
  finish: ['Propose finishing the workflow', '提议结束定制'],
  revise_plan: ['Revise the question plan', '修订构题计划'],
  rebuild_data: ['Rebuild the question draft', '重新构建题稿'],
  abandon_candidate: ['Drop the current candidate', '放弃当前候选'],
  analyze: ['Analyze results', '分析评测结果'],
  reanalyze: ['Analyze results again', '重新分析评测结果'],
  diagnostic: ['Run a diagnostic', '安排诊断评测'],
  calibrate_difficulty: ['Run a baseline trial', '安排底座试跑'],
  continue_construction: ['Continue preparing questions', '继续构题'],
  improve: ['Improve candidate', '改进候选'],
  extend_validation: ['Expand validation questions', '补充验证题'],
  build_train: ['Write more training questions', '补充训练题'],
  calibrate: ['Calibrate the scorer', '校准评分器'],
  adjust_execution: ['Adjust execution settings', '调整运行设置'],
  isolate: ['Handle question separately', '单独处理这道题'],
  repair: ['Revise question', '安排题目返修'],
  stall: ['Ask Main Agent to decide next step', '等主 Agent 决定下一步'],
  run: ['Start run', '开始运行'],
  init: ['Initialize run', '初始化运行'],
  pause: ['Pause run', '暂停运行'],
  resume: ['Resume run', '继续运行'],
  step: ['Run next step', '运行下一步'],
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
  build_timeout: ['The construction batch reached its deadline', '本批构题已到时限'],
  role_deadline: ['The job ran out of time', '本次作业已到时限'],
  unsupported_tool: ['The requested tool is unavailable', '所请求的工具不可用'],
  unregistered_tool: ['The requested tool is unavailable', '所请求的工具不可用'],
  invalid_arguments: ['The tool arguments are invalid', '工具参数无效'],
  tool_timeout: ['The tool ran out of time', '工具已到时限'],
  dns_error: ['Could not resolve the website address', '无法解析网站域名'],
  connection_error: ['Could not connect to the website', '无法连接网站'],
  tls_error: ['Could not establish a secure connection', '无法建立 HTTPS 连接'],
  fetch_error: ['Could not finish fetching the source', '无法完成资料抓取'],
  format_repair: ['Repairing reply formatting', '正在修复回复格式'],
  format_repaired: ['Reply formatting repaired', '已修复回复格式'],
  markdown_unwrapped: ['Read JSON inside the Markdown code fence', '已读取 Markdown 代码块里的 JSON'],
  contract_rejected: ['The reply did not match this step’s requirements', '回复不符合本步骤的要求'],
  citation_source_mismatch: ['The citation does not match a listed source', '引用编号与来源清单不符'],
  citation_unknown_source: ['The cited source is unknown', '引用了未登记的来源'],
  citation_unavailable: ['Could not read the cited source', '无法读取引用的资料'],
  draft_rejected: ['The draft did not pass its checks', '草稿未通过校验'],
  missing_sources: ['More supporting evidence is needed', '缺少支撑题目的资料'],
  draft_deferred: ['Drafting deferred', '这道题稍后构建'],
  scorer_rejected: ['The question scorer failed calibration', '这道题的评分器未通过校准'],
  candidate_unchanged: ['The proposal made no plugin changes', '提案没有改动插件'],
  candidate_abandoned: ['Main Agent dropped this candidate', '主 Agent 已放弃该候选'],
  worker_lost: ['The job process stopped before reporting a result', '作业进程未报告结果就退出了'],
  worker_start_failed: ['The job’s background process could not start', '作业的后台进程未能启动'],
  worker_relaunch: ['Relaunching the job process', '重新启动作业进程'],
  spawn_failed: ['The process could not be started', '进程未能启动'],
  private_log_write_failed: ['Some detailed job records could not be saved', '部分详细作业记录没有保存成功'],
  missing_submission: ['No answer was submitted', '未提交答案'],
  unmeasured: ['No valid score recorded', '未取得有效成绩'],
  archive_failed: ['Search results could not be saved', '搜索结果保存失败'],
  provider_search_failed: ['The model service reported a failed search', '模型服务报告搜索失败'],
  receipt_unavailable: ['Saved record unavailable', '保存的记录不可用'],
  receipt_mismatch: ['Saved record identifier does not match', '保存的记录编号不一致'],
};

const pick = (label: Label, language: DomainLanguage) => label[language === 'zh' ? 1 : 0];
const ownLabel = (labels: Record<string, Label>, key: string | undefined) =>
  key && Object.hasOwn(labels, key) ? labels[key] : undefined;

export const activityInProgress = (status: string) => status === 'started' || status === 'progress';

const failedStatuses = new Set(['failed', 'timeout', 'rejected', 'interrupted']);
const warningStatuses = new Set(['retrying', 'incomplete', 'partial']);
const completedStatuses = new Set(['completed', 'succeeded', 'approved', 'ready']);
const detailEvents = new Set(['worker', 'job_result', 'journal', 'model_request', 'transport_attempt', 'reply_validation',
  'tool', 'tool_setup', 'shell', 'web_dns', 'web_connect', 'web_proxy', 'web_tls', 'web_response', 'web_download', 'web_archive',
  'actor_phase', 'trial_turn', 'submission', 'scorer_process', 'scorer_control']);

export function activityTone(status: string, live = false) {
  if (failedStatuses.has(status)) return 'bad';
  if (warningStatuses.has(status)) return 'warn';
  if (completedStatuses.has(status)) return 'ok';
  return live ? 'live' : 'muted';
}

export function activityIsAnomaly(row: ActivityEvent) {
  return failedStatuses.has(row.status) || warningStatuses.has(row.status);
}

export function activityIsKey(row: ActivityEvent) {
  return activityIsAnomaly(row) || !detailEvents.has(row.event);
}

export function activityRole(role: string | undefined, language: DomainLanguage) {
  const recognized = ownLabel(roles, role);
  return recognized ? pick(recognized, language) : undefined;
}

export function activityGroups(rows: ActivityEvent[]) {
  const groups = new Map<string, { job?: string; entries: ActivityEvent[] }>();
  for (const row of rows) {
    // Keep the same group key when a linked event arrives before its job's own records.
    const job = row.job ?? row.fields.linked_job;
    const key = job ? `job:${job}` : `event:${row.id}`;
    const group = groups.get(key);
    if (group) group.entries.push(row);
    else groups.set(key, { job, entries: [row] });
  }
  return Array.from(groups, ([key, { job, entries }]) => {
    const anchor = entries.find(row => row.event === 'job') ?? entries.find(activityIsKey) ?? entries[0];
    return { key, job, anchor, entries, role: anchor.fields.role ?? entries.find(row => row.fields.role)?.fields.role };
  });
}

export function activityStatus(status: string, language: DomainLanguage) {
  return pick(ownLabel(statuses, status) ?? ['Recorded', '已记录'], language);
}

export function activityLabel(row: ActivityEvent, language: DomainLanguage, live = false) {
  const { event, fields } = row;
  const role = ownLabel(roles, fields.role);
  if ((event === 'model_request' || event === 'transport_attempt') && live) {
    return language === 'zh' ? `等待${role?.[1] ?? '模型'}回复` : `Waiting for ${role?.[0] ?? 'the model'}`;
  }
  if (event === 'web_response' && live) return pick(['Waiting for website response', '等待网站响应'], language);
  if ((event === 'agent' || event === 'job') && role) return pick(role, language);
  if (event === 'native_search' && fields.code === 'not_reported') {
    return pick(['Search activity unreported', '模型服务未报告搜索活动'], language);
  }
  const operation = event === 'control' ? ownLabel(decisionActions, fields.action)
    : event === 'scenario' && fields.operation === 'verify' ? ['Review question', '验题'] as const
    : ['initialization_step', 'measurement_setup', 'actor_phase', 'rubric_assessment', 'scenario',
      'job', 'job_result', 'worker', 'web_fetch', 'web_archive', 'plan', 'workflow'].includes(event)
      ? ownLabel(operations, fields.phase) ?? ownLabel(operations, fields.operation) : undefined;
  const action = operation ?? (event === 'tool' ? ownLabel(tools, fields.tool) : undefined)
    ?? ownLabel(actions, event) ?? ['Workflow activity', '流程活动'];
  if (event === 'tool' && fields.tool === 'open_url') {
    if (fields.call_index && fields.call_count && fields.call_count > 1) {
      const index = fields.call_index;
      return language === 'zh' ? `${live ? '正在' : ''}打开第 ${index} 个网页` : `${live ? 'Opening' : 'Open'} webpage ${index}`;
    }
    if (live) return pick(['Opening webpage', '正在打开网页'], language);
  }
  return pick(action, language);
}

export function activityContext(row: ActivityEvent, language: DomainLanguage, detailed: boolean) {
  const fields = row.fields;
  const parts = [];
  if (detailed && fields.model) parts.push(fields.model);
  if (fields.host) parts.push(fields.host);
  if (detailed && fields.plugin_ref) parts.push(fields.plugin_ref);
  if (fields.source_id && (detailed || !fields.host)) parts.push(fields.source_id);
  const task = fields.task_id ?? fields.scenario_id;
  if (task) parts.push(pick([`Task ${task}`, `题目 ${task}`], language));
  if (fields.scenario_ids?.length) {
    parts.push(detailed ? fields.scenario_ids.join(', ')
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
  if (typeof fields.train === 'number' && typeof fields.validation === 'number') {
    parts.push(pick([`${fields.train} training and ${fields.validation} validation questions`,
      `${fields.train} 道训练题，${fields.validation} 道验证题`], language));
  }
  if (fields.batch && fields.batch_count) {
    parts.push(pick([`Batch ${fields.batch} of ${fields.batch_count}`, `第 ${fields.batch}/${fields.batch_count} 批`], language));
  } else if (typeof fields.batch_count === 'number') {
    parts.push(pick([`${fields.batch_count} batches`, `共 ${fields.batch_count} 批`], language));
  }
  if (row.event === 'references') {
    parts.push(pick([`${fields.completed ?? 0} loaded, ${fields.failed ?? 0} failed`,
      `已加载 ${fields.completed ?? 0} 份，${fields.failed ?? 0} 份失败`], language));
  }
  if (row.event === 'tool' && row.status === 'scheduled' && fields.call_count) {
    parts.push(pick([`${fields.call_count} tool calls`, `${fields.call_count} 次工具调用`], language));
  }
  if (row.event === 'native_search' && typeof fields.result_count === 'number') {
    parts.push(pick([`${fields.result_count} results`, `${fields.result_count} 条搜索结果`], language));
  }
  if (detailed && fields.source_ids?.length) {
    parts.push(pick([`Sources ${fields.source_ids.join(', ')}`, `资料 ${fields.source_ids.join('、')}`], language));
  }
  if (detailed && fields.search_ids?.length) {
    parts.push(pick([`${fields.search_ids.length} saved searches`, `${fields.search_ids.length} 份搜索记录`], language));
  }
  if (detailed && fields.tool_call_ids?.length) {
    parts.push(pick([`${fields.tool_call_ids.length} tool results in context`,
      `带入 ${fields.tool_call_ids.length} 个工具结果`], language));
  }
  if (typeof fields.bytes_received === 'number') {
    const format = new Intl.NumberFormat(language, { style: 'unit', unit: 'byte', unitDisplay: 'short' });
    let size = format.format(fields.bytes_received);
    if (typeof fields.bytes_total === 'number') size += '/' + format.format(fields.bytes_total);
    parts.push(pick([`${size} received`, `已接收 ${size}`], language));
  }
  if (typeof fields.status_code === 'number') parts.push(`HTTP ${fields.status_code}`);
  if (typeof fields.wait_s === 'number') {
    const duration = activityDuration(fields.wait_s, language);
    parts.push(pick([`Retry after ${duration}`, `${duration} 后重试`], language));
  }
  if (row.event === 'acceptance' && fields.verdict) {
    parts.push(fields.verdict === 'adopted' ? pick(['Candidate adopted', '已采纳候选'], language)
      : pick(['Kept adopted version', '保留原版本'], language));
  }
  if (detailed && typeof fields.prompt_tokens === 'number' && typeof fields.completion_tokens === 'number') {
    parts.push(pick([`${fields.prompt_tokens} input tokens and ${fields.completion_tokens} output tokens`,
      `输入 ${fields.prompt_tokens} token，输出 ${fields.completion_tokens} token`], language));
  }
  const explanation = ownLabel(detailsByCode, fields.code);
  if (explanation) parts.push(pick(explanation, language));
  if (detailed && fields.code === 'worker_start_failed' && Number.isInteger(fields.exit_code)) {
    parts.push(pick([`Exit code ${fields.exit_code}`, `退出码 ${fields.exit_code}`], language));
  }
  return parts;
}

export function activityMatches(row: ActivityEvent, query: string, language: DomainLanguage, role?: string, live = false) {
  const { tool, code } = row.fields;
  return [row.event, row.status, tool, code, activityRole(role, language), activityLabel(row, language, live),
    activityStatus(row.status, language), ...activityContext(row, language, true), ...activityDetail(row, language, true)]
    .some(value => value?.toLocaleLowerCase(language).includes(query));
}

export function activityDuration(seconds: number, language: DomainLanguage) {
  const rounded = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(rounded / 60);
  const remainder = rounded % 60;
  if (language === 'zh') return minutes ? `${minutes} 分 ${remainder} 秒` : `${remainder} 秒`;
  return minutes ? `${minutes}m ${remainder}s` : `${remainder}s`;
}
