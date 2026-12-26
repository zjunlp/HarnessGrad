import type { Activity, Run, Work } from '../../../../../customization/contract';
import type { ProcessItem } from './processView';
import { publicObservations } from './caseLinks.ts';

type Translate = (en: string, zh: string) => string;
export function activityLabels(t: Translate, run: Run) {
  const labels: Record<string, string> = {
    list_candidates: t('Compare saved revisions', '核对候选版本'),
    record_experiment: t('Record an experiment finding', '记录实验结论'),
    list_plugins: t('List plugin releases', '查看插件版本'),
    search_plugins: t('Search public plugins', '搜索公开插件'),
    inspect_plugin: t('Inspect a public plugin', '检查公开插件'),
    import_plugin: t('Import plugin components', '导入插件组件'),
    compare_variant: t('Compare component sets', '比较组件组合'),
    request_review: t('Request peer review', '请验收 Agent 核查'),
    prepare_trial: t('Prepare a trial', '准备试用'),
    propose_candidate: t('Propose a revision', '提出改动'),
    inspect_skill: t('Inspect a component', '查看组件'),
    search_skills: t('Search components', '查找组件'),
    recall_project: t('Review project history', '查阅项目经验'),
    search_knowledge: t('Find methods and experience', '检索方法与经验'),
    read_knowledge: t('Read an entry', '查看知识条目'),
    apply_method: t('Use a method', '引用方法'),
    save_knowledge: t('Save an entry', '保存知识条目'),
    revise_knowledge: t('Revise an entry', '修订知识条目'),
    delete_knowledge: t('Delete an entry', '删除知识条目'),
    add_probe: t('Add a public case', '补充公开试用'),
    analyze_python: t('Analyze data', '分析数据'),
    search_web: t('Search literature', '检索文献'),
    search_public_web: t('Search the web', '搜索公开网页'),
    download_source: t('Download source', '下载资料'),
    list_evidence: t('Review evidence', '查看资料与计算依据'),
    list_research_jobs: t('List background tasks', '查看后台任务'),
    wait_research_job: t('Wait for results', '等待后台任务'),
    cancel_research_job: t('Cancel a task', '取消后台任务'),
    list_sources: t('List sources', '查看资料清单'),
    read_source: t('Read source', '阅读资料'),
    run_public_research: t('Research public sources', '独立检索公开资料'),
    check_evidence: t('Check evidence', '核对研究依据'),
    record_finding: t('Record a finding', '记录研究判断'),
    review_findings: t('Check conflicting findings', '核对矛盾与更正'),
    fetch_source: t('Read an abstract', '查阅摘要'),
    compare_without: t('Test without a component', '移除组件做对照'),
    finish: t('Select a version', '确定版本'),
    ask_user: t('Ask for clarification', '请求补充'),
    check_candidate: t('Retest a candidate', '复测已有版本'),
    model: t('Model request', '请求模型'),
    plan_cases: t('Plan independent cases', '规划独立验收用例'),
    run_probe: t('Run a review case', '执行复核用例'),
    compare_probe: t('Compare versions', '补测对照版本'),
    repeat_probe: t('Repeat a case', '同题复答'),
    attach_criterion: t('Assess an earlier observation', '为观察补充判据'),
    run_review_trial: t('Run a peer trial', '执行协作试验'),
    read_shared_material: t('Read shared material', '查阅共享原件'),
    read_development_dialogue: t('Read discussion', '查阅研发讨论'),
    reply_to_user: t('Reply to the user', '回复用户'),
    request_revision: t('Revise requirements', '修订委托'),
    add_conditions: t('Define checks', '确定验收条件'),
    recompute_records: t('Verify with Python', '用 Python 复核'),
    read_calculation: t('Read calculation', '查阅核算结果'),
    probe_locked_script: t('Test a script', '测试脚本'),
    inspect_component: t('Inspect a component', '核查组件文件'),
    inspect_research: t('Check source access', '核对查阅记录'),
    inspect_citation: t('Verify a citation', '核查引用'),
    inspect_records: t('Inspect an answer', '核查答卷及执行过程'),
    inspect_trial_execution: t('Inspect a public execution', '查看公开试用执行记录'),
    inspect_trial_job: t('Check trial progress', '查看试用进度'),
    wait_trial_job: t('Wait for a trial', '等待试用结果'),
    cancel_trial_job: t('Cancel a trial', '终止单次试用'),
    diagnose_trial: t('Diagnose submitted trial files', '隔离诊断试用产物'),
    acceptance_state: t('Check progress', '查看验收进度'),
    save_note: t('Save a note', '保存验收笔记'),
    record_assessment: t('Record findings', '保存验收意见'),
    submit_assessment: t('Submit review', '提交验收意见'),
    save_evaluation_file: t('Save a file', '保存验收文件'),
    read_skill_file: t('Read a file', '读取插件文件'),
    read_candidate: t('Read a revision', '查阅候选版本'),
    test_method: t('Test a method', '测试定制方法'),
  };
  const roles = {
    service: t('System', '系统'), planner: t('Customization agent', '定制 Agent'), reviewer: t('Review', '核对'),
    original: run.omitSkill || run.variant ? t('Full set', '完整组合') : run.baselineId ? t('Baseline', '对照版') : t('Original', '原版'),
    candidate: run.variant ? t('Modified set', '调整后') : run.omitSkill ? t('Reduced set', '移除组件后') : t('Customized', '定制版'),
  };
  const works: Record<Work, string> = {
    planner: roles.planner, authoring: t('Case design', '构题'), review: t('Case review', '验题'),
    acceptance: t('Acceptance agent', '验收 Agent'), answer: t('Answering', '答题'),
    grading: t('Grading', '评分'), delivery: t('Delivery', '交付检查'), recovery: t('Recovery', '恢复运行'),
  };
  const states = {
    done: t('Done', '完成'), live: t('In progress', '进行中'), error: t('Failed', '失败'),
    rejected: t('Needs attention', '需处理'), interrupted: t('Interrupted', '已中断'),
    waiting: t('Waiting', '等待补充'), recorded: t('Recorded', '已记录'),
  };
  function activityText({ model, text }: Activity) {
    if (!model) return text;
    if (model.phase === 'started') return t('Requested a model response', '已请求模型回复');
    const seconds = Number((model.durationMs / 1000).toFixed(1));
    return model.phase === 'completed'
      ? t(`Model replied after ${seconds}s`, `已收到模型回复，耗时 ${seconds} 秒`)
      : t(`Model request failed after ${seconds}s`, `模型请求失败，耗时 ${seconds} 秒`);
  }
  function owner(item: ProcessItem) {
    if (item.job && !item.step) return t('Background', '后台任务');
    return item.work && item.work !== 'answer' ? works[item.work] : roles[item.role];
  }
  const observed = new Set(publicObservations(run).map(({ entry }) => entry?.id));
  function title(item: ProcessItem) {
    if (item.tool === 'add_probe' && item.step?.trialExecution && observed.has(item.step.trialExecution))
      return t('Public observation · Ungraded', '公开观察 · 未评分');
    if (item.tool) return Object.hasOwn(labels, item.tool) ? labels[item.tool] : item.tool;
    const first = item.events[0];
    if (!first) return owner(item);
    if (first.trace?.request) return t('Model request ', '答题模型请求 ') + first.trace.request;
    if (item.state === 'recorded' && item.events.length > 1)
      return activityText(first) + t(' and ' + (item.events.length - 1) + ' more', ' 等 ' + item.events.length + ' 条记录');
    return activityText(first);
  }
  function duration(ms: number) {
    const sec = Math.max(0, ms) / 1000;
    if (sec < 1) return Math.round(sec * 1000) + t(' ms', ' 毫秒');
    if (sec < 60) return Number(sec.toFixed(1)) + t('s', ' 秒');
    return Math.floor(sec / 60) + t('m ', ' 分 ') + Math.floor(sec % 60) + t('s', ' 秒');
  }
  const trials = {
    running: t('Running', '执行中'), completed: t('Completed', '已完成'), failed: t('Failed', '失败'),
    cancelled: t('Cancelled', '已取消'), interrupted: t('Interrupted', '已中断'),
  };
  return { roles, works, states, owner, title, duration, activityText, trials };
}
export type ProcessLabels = ReturnType<typeof activityLabels>;
