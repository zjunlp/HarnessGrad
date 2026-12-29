import { interpretationLines } from './interpretation-display.ts'
import { comparisonVersion } from './baseline.ts'
import { recommendationAuthor } from './review-policy.ts'
import { omissionSummary } from './artifact-omissions.ts'
import { componentLicense } from './cli-license.ts'
import { randomUUID } from 'node:crypto'
import { access, lstat, readFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { text } from 'node:stream/consumers'
import { isDeepStrictEqual, parseArgs, stripVTControlCharacters } from 'node:util'
import { ACTOR_WIRES, HARNESSES, isHarness, supportsActorWire } from './harness.ts'
import type { Run, RunSummary, StartRequest, Status } from '../contract.ts'
import type { ObservationCounts } from './decision-contract.ts'
import type { ScoringPlan } from './evaluation/types.ts'
import { mandatoryDevelopment, type OutboundPolicy } from './material-groups.ts'
import {
  CliError,
  descriptor,
  download,
  events,
  home,
  privateDirectory,
  query,
  runPath,
} from './cli-client.ts'

const help = `用法  node customization/src/cli.ts 命令 [选项]
  doctor                       检查本机配置或正在运行的服务
  status                       查看可用的答题底座、版本与当前外发策略
  list [--project 项目编号]    列出版本，* 表示当前选用版本
  start --input 文件           从请求 JSON 新建项目，用 - 读取标准输入
  start --goal 需求            可用 --trial、--daily-request、--expected、--exact、--reference、--scoring 文件、--file-task 文件、--environment 名称、--delivery-review、--goal-allow-outbound-search on|off
  message 编号 消息 [--operation-id UUID] [--allow-outbound-search] [--background]  向当前版本提问或补充要求，不解除等待。答复使用 continue 编号 --answer 文字
  withdraw-message 编号 消息编号  撤回来信并停止后续使用
  continue 编号 [--answer 答复 [--allow-package-lookup 问题编号]] [--baseline 版本编号|bare]  根据已有版本创建新版本，可使用 start 参数。省略对照由服务按本次操作确定，bare 仅指定无组件底座作为对照
  continue 编号 --baseline 同一编号 --goal "沿用本版获准组件，补齐入口样例并重新交付"  重新验装并保留原报告
  continue 编号 --reuse-draft    从交付失败的组件草稿继续修改，对照版本另选
    --confirm-criteria          已核对待澄清版本的输入与判据，沿用未修改的项并开始
  show 编号                    查看运行详情（含材料用途回执与外发策略）
  component-license 编号 --catalog-id 标识 | --name 名称   查看运行导入或已选组件的原始条款与当前用途
  component-license [--project 项目编号] [--key 库内键]   列出库内版本或查看指定版本的许可
    --input 已核对的许可记录.json [--basis 外部条款依据] --uses trial,self,project,public [--adaptation-uses self,project,public] [--conditions 附带条件]  登记完整允许范围，禁止试用时传 none
  events 编号                  持续跟踪进度，Ctrl+C 仅退出跟踪
  pause | resume | stop 编号   暂停、恢复或停止这次运行
  select 编号 [--bare] [--expected-selection 编号|none] [--expected-sha256 摘要] [--expected-review 选用摘要]  选用已完成版本，选用裸底座候选时须传 --bare
  download 编号 目标文件 [--format lightweight|environment|standalone|report]  核验摘要后下载交付物或报告，不覆盖已有文件
  download 编号 目标文件 --execution 执行编号 --artifact artifacts/相对路径  取回该公开执行已收取的原件
  restrict-outbound [编号] [--research on|off] [--remote-model on|off] [--tool-network on|off] [--hosted-search on|off] [--allow-widen]
                               收紧（或经确认调整）服务级或单次运行的外发许可，不依赖整组设置锁
  revoke-material 编号 --group 分组 [--reason 原因]   撤回指定材料分组的读取、使用与外发许可
  block-publish 编号 [--reason 原因]                  立即阻止该版本交付包的导出与对外发布（不影响隔离试用、只读报告与项目选用）
  add-opinion 编号 --basis 原话 [--operation-id UUID] [--audience private|shared] [--supersedes 编号] [--rebuts 编号] [--target candidate|baseline|comparison|run] [--candidate 版本号] [--condition 条件] [--evidence-refs JSON数组] [--original-refs JSON数组]
  留言默认仅本人可见，本人下载的报告包含私人意见。加 --audience shared 可分享给研发与交付方。
  --supersedes 更正本人原话。--rebuts 明确提出反驳。署名意见不改写判分、授权或项目选用。

start 和 continue 可用 --trial-only（仅限内部试验，交付包不可下载或分享）、
--harness ${HARNESSES.join('|')}、--version 版本、
--actor-wire-api ${ACTOR_WIRES.join('|')}、--policy 策略、--recommendation-request none|optional|required、
--repair-target-case-id 案例编号、--trial-mode observe|grade、--trial-side selected|candidate|original|both、
--trial-repeats 额外复答次数、--delivery-review、--installation-trials 装后实测清单.json、
--goal-allow-outbound-search on|off、--operation-id UUID。
普通研发由主 Agent 答复选版建议。固定整包复测要求建议时须加 --delivery-review，由复核 Agent 答复。组件对照不提供建议。
--research off|selected|all 分别关闭研究、只选线索、一次授权列明的全部研发内容（包括附件、预期答案和判据）。
--clue 可重复，支持 goal、dailyRequest、reference、trial、expected、scoring、service、input:文件名、output:文件名。
--no-network 禁止全部外部调用。关闭检索仍可调用获准的远程模型和依赖源。查询可能含原文，不能上传整个文件。
start、continue 和 resume 支持 --follow。
kind=json 判项的 expected 请填写 JSON 原文字符串，例如 "expected":"[9007199254740993]"。控制样例的 expected 仍为判项结果映射。
用 --input 的 materialGroups 追加材料。指定原组 id 并提交 cases 替换该组，[] 清空，省略 cases 明确沿用。
加入 --json 输出 JSON，跟踪时每行一份完整快照。详见 docs/customization/cli.md。`

function argumentsOf(args: string[]) {
  const string = { type: 'string' } as const
  const boolean = { type: 'boolean' } as const
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { ...boolean, short: 'h' },
        json: boolean,
        follow: boolean,
        project: string,
        key: string,
        name: string,
        'catalog-id': string,
        uses: string,
        input: string,
        goal: string,
        answer: string,
        'confirm-criteria': boolean,
        'reuse-draft': boolean,
        baseline: string,
        bare: boolean,
        trial: string,
        'daily-request': string,
        expected: string,
        scoring: string,
        'file-task': string,
        environment: string,
        exact: boolean,
        reference: string,
        harness: string,
        'actor-wire-api': string,
        version: string,
        policy: string,
        'recommendation-request': string,
        'repair-target-case-id': string,
        'trial-mode': string,
        'trial-side': string,
        'trial-repeats': string,
        'delivery-review': boolean,
        'installation-trials': string,
        'trial-only': boolean,
        research: string,
        clue: { ...string, multiple: true },
        'no-network': boolean,
        'goal-allow-outbound-search': string,
        'operation-id': string,
        'allow-outbound-search': boolean,
        'allow-package-lookup': string,
        background: boolean,
        format: string,
        execution: string,
        artifact: string,
        'expected-selection': string,
        'expected-sha256': string,
        'expected-review': string,
        group: string,
        reason: string,
        basis: string,
        conditions: string,
        'adaptation-uses': string,
        audience: string,
        author: string,
        supersedes: string,
        rebuts: string,
        target: string,
        condition: string,
        'evidence-refs': string,
        'original-refs': string,
        candidate: string,
        'allow-widen': boolean,
        'remote-model': string,
        'tool-network': string,
        'hosted-search': string,
      },
    })
  } catch {
    throw new CliError('参数有误，请用 --help 查看命令和选项。')
  }
}

type Options = ReturnType<typeof argumentsOf>['values']
type Draft = Partial<StartRequest>

function clean(value: string) {
  return stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}

function print(data: unknown, message: string, json = false) {
  console.log(json ? JSON.stringify(data) : clean(message))
}

function summary(row: RunSummary) {
  return [row.active ? '*' : '', row.id, row.stage, row.versionKind ?? '未锁定版本', row.harness, row.harnessVersion, row.actorWireApi, row.title]
    .filter(Boolean)
    .join('  ')
}

function describeOpinion(op: NonNullable<Run['opinions']>[number]) {
  const meta = [
    op.id,
    op.author,
    op.at && new Date(op.at).toISOString(),
    op.audience === 'private' ? '仅本人' : op.audience === 'shared' ? '可共享' : '',
    op.purpose,
    op.target?.kind,
    op.target && 'candidate' in op.target && op.target.candidate ? '#' + op.target.candidate : '',
    op.action || op.decision,
    op.assessment,
    op.condition && '条件 ' + op.condition,
    op.supersedes && '更正 ' + op.supersedes,
    op.supersededBy && '已由原作者更正 ' + op.supersededBy,
    op.rebuts && '反驳 ' + op.rebuts,
    op.rebuttedBy && '相关反驳 ' + op.rebuttedBy.join('、'),
  ]
    .filter(Boolean)
    .join(' | ')
  const refs = (items?: (NonNullable<typeof op.evidenceRefs>[number] & {
    at?: number; sameCase?: true; postHoc?: true; installation?: { attempt: number; sample: number }; disputed?: true; changed?: string[]
  })[]) => items?.map(ref => [
    ref.installation && '重装 ' + ref.installation.attempt + ' 样例 ' + ref.installation.sample,
    ref.at && new Date(ref.at).toISOString(), ref.sameCase && '同题', ref.postHoc && '事后补判', ref.disputed && '有异议',
    ref.changed && '条件不同 ' + ref.changed.join('、'), ref.candidate && '候选版 ' + ref.candidate,
    ref.sourceRunId, ref.caseId, ref.comparison && '#' + ref.comparison,
    ref.side, ref.repeat ? '复答' + ref.repeat : undefined,
    ref.criterion && '判项=' + ref.criterion, ref.executionId, ref.criteriaVersion, ref.evaluationVersion,
  ].filter(Boolean).join('/')).join('、')
  const basis = refs(op.links ?? op.evidenceRefs)
  const cited = op.measurements?.map(item =>
    ({ pass: '通过', fail: '未通过', uncertain: '未核实' })[item.status] + ' ' + refs([item])).join('、')
  const examples = refs(op.counterexamples?.filter(item => item.status === 'fail'))
  const unresolved = refs(op.counterexamples?.filter(item => item.status === 'uncertain'))
  return [`意见  [${meta}]  ${op.text || op.withheld || ''}`, basis && '依据  ' + basis,
    ...(op.originalRefs ?? []).map(item => '原件  ' + [item.sourceRunId, item.kind, item.id, item.label].filter(Boolean).join('/')),
    op.authorNote, cited && '引用的实测  ' + cited,
    examples && '反例  ' + examples, unresolved && '未定项  ' + unresolved, ...(op.limitations ?? []), ...(op.notices ?? [])].filter(Boolean).join('\n')
}

function selectionDetails(review?: Run['selectionReview'], describedRunId?: string) {
  if (!review) return ''
  return [
    '选用目标 ' + review.targetId + (review.bare ? '（裸底座）' : '') + '  原选用 ' + (review.previous ?? '无'),
    '受测底座 ' + review.harness + ' ' + review.harnessVersion + '  候选编号 ' + review.candidate,
    review.archiveSha256 && '交付包 ' + review.archiveSha256,
    review.technical && '验装环境  ' + Object.entries(review.technical.target).map(([k, v]) => k + '=' + v).join(' '),
    review.technical && '验装检查  ' + Object.entries(review.technical.checks).map(([k, v]) => k + '=' + v).join(' '),
    ...(review.technical?.entries ?? []).map(item => (item.required ? '必需入口  ' : '其他入口  ') +
      item.component + '/' + item.entry + ' 权限=' + item.permissions +
      ' 调用=' + (item.invocation ?? '未测') + ' 输出=' + item.tool +
      (item.replay?.failed ? ' 业务复测调用失败=' + item.replay.failed : '')),
    ...(review.technical?.usageUnknown ?? []).map(name => '随包脚本用途未说明  ' + name),
    ...review.advice.filter(item => item.runId !== describedRunId).flatMap(item => item.opinions.map(op => item.runId + '  ' + describeOpinion(op))),
    ...review.limitations.map(note => '选用限制  ' + note),
    '选用摘要  --expected-review ' + review.fingerprint,
    '选用将改变后续适用委托的默认对照版本，不会安装文件或改变验证结果。',
  ].filter(Boolean).join('\n')
}

function describeOutbound(policy: OutboundPolicy) {
  const enabled = (value: boolean) => value ? '允许' : '禁止'
  const research = policy.toolNetwork && policy.research !== false
  return `远端模型=${enabled(policy.remoteModel)} 工具联网=${enabled(policy.toolNetwork)} ` +
    `联网检索=${enabled(research)} 托管搜索=${enabled(research && policy.hostedSearch)}`
}

function commissionDetails(run: Run) {
  const progress = run.commissionProgress
  if (!progress) return []
  const describe = (r: typeof progress.requirements[number]) => [
    '委托要求', r.quote || r.caseId || r.requirementId, r.side, r.candidate && '候选版 #' + r.candidate,
    r.fresh && '仅新测',
    ...(r.pendingSelection ? ['尚未定版'] : r.byCandidate ? ['按候选版分别统计'] : [
      (r.unit === 'files' ? '文件=' : '输入=') + r.inputs + '/' + r.count, '约定复答=' + r.repeats,
      '答卷=' + r.answered + '/' + r.required, '通过=' + r.passed, '未通过=' + r.failed, '观察=' + r.observed,
      '复用=' + r.reused, '未核实=' + r.unverified, '缺测=' + r.missing, '待确认=' + r.unresolved, '不可比=' + r.incomparable,
    ]),
  ].filter(Boolean).join('  ')
  return [
    ...progress.requirements.map(describe),
    ...(progress.candidates ?? []).flatMap(c => c.requirements.filter(r => r.candidate).map(describe)),
    ...progress.gaps.map(gap => '委托缺口  ' + gap),
  ]
}

function measurementDetails(run: Run) {
  const assessment = run.assessment
  if (!assessment || run.stoppedWithoutTarget) return []
  const status = { met: '满足', unmet: '未满足', unverified: '未核实', notAssessed: '未评估' }
  const counts = (v: ObservationCounts) =>
    `通过=${v.passed} 未通过=${v.failed} 未核实=${v.unverified} 未测=${v.unmeasured} 不适用=${v.notApplicable}`
  const measured = (label: string, data?: { first: ObservationCounts; repeats: ObservationCounts }) =>
    data ? [label + '首答按现行判据计分  ' + counts(data.first), label + '复答  ' + counts(data.repeats)] : []
  return [
    '指定与登记检查  受测版=' + status[assessment.fulfillment] +
      (assessment.baseline ? '  起始版=' + status[assessment.baseline] : ''),
    ...(run.evidenceReport?.gaps?.selected ?? assessment.gapDetails?.selected ?? []).map(gap => '受测版缺项  ' + gap),
    ...(assessment.gapDetails?.baseline ?? []).map(gap => '起始版缺项  ' + gap),
    ...(assessment.gapDetails?.comparison ?? []).map(gap => '比较缺项  ' + gap),
    ...(assessment.efficiency ?? []).map(item => [
      '效率', item.metric, item.scope, item.statistic, item.status, item.side,
      item.selected !== undefined && '受测=' + item.selected,
      item.before !== undefined && '起始=' + item.before, item.after !== undefined && '候选=' + item.after,
      '样本=' + (item.samples ?? item.pairs), '缺测=' + item.missing,
    ].filter(Boolean).join('  ')),
    assessment.reportedFailure && ['原故障', assessment.reportedFailure.caseId,
      '起始=' + assessment.reportedFailure.original, '候选=' + assessment.reportedFailure.candidate,
      assessment.reportedFailure.comparable ? '可比' : '不可比',
      '其他两版均通过的不同输入=' + assessment.reportedFailure.otherInputsBothPassed].join('  '),
    ...measured('受测版', assessment.observations?.selected),
    ...measured('起始版', assessment.observations?.baseline),
    assessment.observations && '实测统计可包含探索题。同题可能先有不计分的尝试。',
  ]
}

function deliveryDetails(run: Run) {
  const report = run.delivery?.report
  if (!report) return []
  return [
    '安装=' + report.install.status + '  终端=' + report.terminal.status +
      '  权限=' + report.permissions.status + '  卸载=' + report.remove.status,
    ...(report.usageUnknown ?? []).map(name => '随包脚本用途未说明  ' + name),
    ...report.entries.map(entry => [
      '入口  ' + entry.component + '/' + entry.entry, entry.required && '必查',
      (entry.kind === 'mcp' ? '权限=' : '终端隔离=') + entry.permissions.status,
      '装后调用=' + (entry.invocation?.status ?? '未核实'),
      entry.registered && '已登记样例', '独立输出检查=' + entry.tool.status,
      entry.replay && `业务复测时调用成功=${entry.replay.succeeded} 失败=${entry.replay.failed} 未知=${entry.replay.unknown}`,
      !!entry.replay?.unrecovered && '调用失败且未见后续成功的答卷=' + entry.replay.unrecovered,
    ].filter(Boolean).join('  ')),
    '装后业务  ' + (report.task.status === 'not-applicable' ? '未测' : report.task.status) + '  ' + report.task.detail,
  ]
}

function details(run: Run) {
  const comparison = comparisonVersion(run)
  const author = recommendationAuthor(run)
  const grading = run.usageByWork?.grading
  const evidence = run.evidenceReport?.items ?? []
  const cases = (ids: number[]) => ids.map(id => '#' + id).join('、') || '无'
  return [
    summary(run),
    run.conclusion,
    run.nextAction && ['后续行动', run.nextAction.action, run.nextAction.owner, run.nextAction.reason].join('  '),
    ...(run.opinions ?? []).map(describeOpinion),
    selectionDetails(run.selectionReview, run.id),
    ...(run.executionHistory ?? []).flatMap(entry => {
      const evidence = entry.trialEvidence
      if (!evidence || entry.scope !== 'development' || entry.trialSubmission !== 'verified') return []
      const files = evidence.manifest.filter(f => f.source === 'artifact' && f.kind === 'file')
      return [
        ...files.map(f => '执行 ' + entry.id + '  已收取 ' + f.path + '（' + f.bytes + ' 字节）'),
        evidence.collectionUnavailable && '执行 ' + entry.id + '  缺少可核对的文件收取记录',
        evidence.extraArtifactCount && '执行 ' + entry.id + '  另有未收取项 ' + evidence.extraArtifactCount +
          '  ' + omissionSummary(evidence.artifactOmissions),
        evidence.missing.length && '执行 ' + entry.id + (evidence.open ? '  未同名的参考路径 ' : '  缺少指定文件 ') +
          evidence.missing.join('、'),
      ]
    }),
    ...(run.selectionReceipts ?? []).map(r => '选用记录 ' + r.at + '  ' + (r.previous ?? '无') + ' → ' +
      r.selected + (r.bare ? '（裸底座）' : '') + '  通过运行 ' + r.requested + (r.archiveSha256 ? '  ' + r.archiveSha256 : '')),
    '项目 ' + (run.projectId ?? run.id),
    run.parentId && '上个版本 ' + run.parentId,
    (run.stoppedWithoutTarget ? '起始版 ' : '受测起始版 ') + (comparison.id ?? '无组件底座'),
    ...(run.baselineLimitations ?? []).map(note => '起始版交付限制  ' + note),
    comparison.differs && '项目当前选用 ' + run.projectSelection!.id + '，换版建议仅针对受测起始版。',
    run.stoppedWithoutTarget && '未锁定目标，保留已有结果，未触发补测或选用。',
    run.recommendationRequest && '选版建议委托  ' + ({
      none: '不需要', optional: '按需提供', required: '明确要求',
    })[run.recommendationRequest] + (run.recommendationRequest === 'none' ? ''
      : author === 'planner' ? '，由主 Agent 答复'
      : author === 'reviewer' ? '，由复核 Agent 答复' : '，本次无受托答复人'),
    ...[run.interpretation, ...[...(run.interpretationHistory ?? [])].reverse()].flatMap(item => item
      ? ['主 Agent 对要求的理解 v' + item.version + '  生效时间 ' + new Date(item.at).toISOString() + '  ' + (item.reason ?? ''),
        ...interpretationLines(item).map(rule =>
          '  ' + (rule.id ? rule.id + '  ' : '') + (rule.messageId ?? rule.source) + '  ' + rule.quote + '  ' + rule.comparison +
          (rule.authorityQuote ? '  用户授权原文 ' + rule.authorityQuote : ''))]
      : []),
    run.repairTargetCaseId && '原故障案例  ' + run.repairTargetCaseId,
    run.trialOnly && '仅限内部试验，交付包不可下载或分享。',
    ...(run.discoveries ?? []).map(item => '导入组件许可  ' + (item.name ?? item.candidate.name) +
      '  component-license ' + run.id + ' --catalog-id ' + item.catalogId),
    ...(run.skills ?? (run.skill ? [run.skill] : [])).filter(item => item.origin || item.derivedFrom || item.reuse?.length)
      .map(item => '已选组件许可  component-license ' + run.id + ' --name ' + item.name),
    run.deliveryReview && '独立意见委托  已明确要求交付版独立意见',
    run.delivery?.status && '技术安装检查  ' + run.delivery.status,
    ...deliveryDetails(run),
    ...(run.delivery?.business?.cases ?? run.installationTrials ?? []).map(item =>
      '装后范围  ' + item.caseId + ' × ' + (item.samples ?? 1) + (('gap' in item && item.gap) ? '  ' + item.gap : '')),
    ...(run.delivery?.trialLinks ?? []).map(link =>
      '装后实测  ' + link.caseId + ' #' + link.repetition + '  ' + (link.status ?? '待执行') + '  ' +
      (link.origin ?? '') + '  ' + (link.reinstallExecutionId ?? '')),
    run.priorDeliveryReview &&
      `交付版独立意见提示  新版本尚未委托独立意见（此前已审旧版：${run.priorDeliveryReview.runId}，${run.priorDeliveryReview.note}）`,
    run.materialReceipt &&
      '材料用途回执  ' +
      run.materialReceipt.groups
        .map((g) => {
          const policy = run.materialGroups?.find((m) => m.id === g.groupId)
          const flags = [
            policy?.mandatory ? '组内默认必检' : '组内默认可选',
            policy?.caseCount !== undefined ? `${policy.caseCount}条` : '',
            policy?.sourceRunId ? `来源=${policy.sourceRunId}` : '',
            policy?.revokedAt !== undefined ? '已撤权' : '',
            g.recipients.externalServices.length ? `可能外发至${g.recipients.externalServices.join('、')}` : '',
          ].filter(Boolean)
          return `${g.groupId}(${flags.join(',')})`
        })
        .join('；'),
    run.trialId && ['主试用', run.trialId, mandatoryDevelopment(run) ? '必检' : '可选',
      run.trialMode, run.trialSide, run.trialRepeats !== undefined && '约定复答=' + run.trialRepeats].filter(Boolean).join('  '),
    ...(run.evidenceReport?.commissioned ?? []).map(item =>
      [item.mandatory ? '必检' : '可选', item.groupId + '/' + (item.caseId ?? '主试用'), item.mode, item.side, item.candidate && '候选版 #' + item.candidate,
        '约定复答=' + item.repeats, ...item.versions.map(v =>
          v.side + ' 首答=' + v.first + ' 复答=' + v.repeats + ' 缺测复答=' + v.missingRepeats),
        item.incomparable && '两版不可比'].filter(Boolean).join('  ')),
    ...(!run.evidenceReport?.commissioned ? run.developmentCases ?? [] : []).map(entry =>
      ['研发材料', entry.groupId + '/' + entry.id, mandatoryDevelopment(run, entry) ? '必检' : '可选',
        entry.case.mode, entry.case.side, entry.case.repeats !== undefined && '约定复答=' + entry.case.repeats]
        .filter(Boolean).join('  ')),
    ...commissionDetails(run),
    ...measurementDetails(run),
    ...(run.evidenceReport?.publicAttempts ?? []).map(a => [
      '公开试用 #' + a.example, a.caseId, a.candidate ? '候选版 #' + a.candidate : '起始版',
      a.repeat && '复答 #' + a.repeat, a.retryOf && '重试自 ' + a.retryOf,
      a.status === 'failed' ? '执行失败' : a.status === 'interrupted' ? '执行中断' : a.status, a.grade,
      a.sourceRunId + '/' + a.executionId,
    ].filter(Boolean).join('  ')),
    ...(run.diagnosticObservations ?? []).map(d => [
      '诊断观察（不计入正式成绩）', d.candidate ? '候选版 #' + d.candidate : '起始版', d.executionId, d.status,
      d.repeatOf && '复试 #' + d.repeatOf.ordinal + ' 原执行=' + d.repeatOf.execution,
      d.firstAttempt && '首次尝试=' + d.firstAttempt, '首次按事前判据计分=' + (d.firstScored ?? '未见记录'),
      ...(d.postHoc ?? []).filter(p => !run.postHocAssessments?.some(a => a.request === p.request))
        .map(p => '事后补判=' + p.status + ' 请求=' + p.request),
    ].filter(Boolean).join('  ')),
    ...(run.postHocAssessments ?? []).map(a => [
      '事后补判（不计入正式成绩）', a.author === 'reviewer' ? '验收' : '研发',
      a.candidate ? '候选版 #' + a.candidate : '起始版', a.repeat && '复答 #' + a.repeat,
      '来源=' + a.sourceRunId, a.execution, a.priorVersion && '原判版本=' + a.priorVersion,
      a.caseId, '判据=' + a.criteriaVersion, a.evaluationVersion && '评价=' + a.evaluationVersion,
      '事后补判=' + a.status, '请求=' + a.request,
    ].filter(Boolean).join('  ')),
    run.evidenceReport && '当前可比案例  ' + cases(run.evidenceReport.pairedCases),
    ...evidence.flatMap(item => {
      const scope = item.scope && ({ specified: '用户指定必检', registered: '已登记检查', exploration: '探索试验' })[item.scope]
      const label = ['案例 #' + item.comparison, item.caseId, scope, item.historyOf && '关联原题=' + item.historyOf].filter(Boolean).join('  ')
      if (!item.readings.length) return [label + '  未测']
      return item.readings.map(r => [
        label, r.side, r.repeat ? '复答 #' + r.repeat : '首答',
        r.recorded && '原判=' + r.recorded, '当前=' + r.status, r.disputed && '有异议', r.reused && '沿用答卷',
        r.postHoc && '事后判据', r.executionId && r.sourceRunId + '/' + r.executionId,
        r.criteriaVersion && '判据=' + r.criteriaVersion, r.evaluationVersion && '评价=' + r.evaluationVersion,
      ].filter(Boolean).join('  '))
    }),
    run.grader && '独立评分模型配置  ' + clean(run.grader) + '  思考强度=' + (run.graderThinkingLevel ?? '未记录'),
    grading && [
      '定制侧判分',
      '请求=' + (grading.requests ?? '未知'), '重试=' + (grading.retries ?? '未知'),
      '已上报用量=' + grading.calls, '缺测=' + (grading.missingUsage ?? '未知'),
      '已报输入 Token=' + (grading.input ?? '未知'), '已报输出 Token=' + (grading.output ?? '未知'),
    ].join('  '),
    run.researchScope && [
      '联网研究  ' + ({ off: '已关闭', direct: '直接研究', isolated: '隔离研究', unavailable: '当前不可用' })[run.researchScope.mode],
      run.researchScope.clues.length && '获准线索  ' + run.researchScope.clues.join('、'),
      run.researchScope.channels.length && '可请求通道  ' + run.researchScope.channels.join('、'),
      run.researchScope.reason,
    ].filter(Boolean).join('\n'),
    run.goalAllowOutboundSearch !== undefined &&
      `目标联网研究  ${run.goalAllowOutboundSearch ? '允许' : '禁止'}`,
    run.outboundPolicy &&
      `外发策略  ${describeOutbound(run.outboundPolicy)}`,
    run.restoreContinuity &&
      `快照恢复状态  ${run.restoreContinuity.mode === 'snapshot' || run.restoreContinuity.archived ? '归档只读（snapshot）' : '连续迁移（continuous）'}${run.restoreContinuity.reason ? '  ' + run.restoreContinuity.reason : ''}`,
    run.publicationBlocked && '发布控制  已阻止：' + run.publicationBlocked.reason,
    run.delivery?.distributionRestricted && '分发限制  ' + run.delivery.distributionRestricted.reason,
    run.conversation && '需求版本 ' + run.conversation.revision,
    run.conversation?.closingCutoffSequence !== undefined &&
      '结案消息截止序号 ' + run.conversation.closingCutoffSequence,
    run.conversation?.nextRunId && '后续版本 ' + run.conversation.nextRunId,
    ...(run.conversation?.messages ?? []).map((m) =>
      [
        (m.originRunId ?? m.runId) && '来源运行 ' + (m.originRunId ?? m.runId),
        m.id && '消息编号 ' + m.id,
        m.inReplyTo && '所答问题 ' + m.inReplyTo,
        m.withdrawnAt !== undefined && '已撤回，后续不再使用',
        m.pendingReason,
        m.influencedDecision && '影响 ' + m.influencedDecision,
        '消息 ' +
          (m.sequence ? '#' + m.sequence + ' ' : '') +
          m.text +
          (m.allowOutboundSearch ? '（可联网线索）' : '') +
          (m.packageLookup && m.withdrawnAt === undefined ? m.packageLookup.allowed ? '（已允许该次查包）' : '（未允许查包）' : '') +
          (m.resolvesClarification === false ? '（仅背景补充）' : '') +
          (m.afterClosingCutoff ? '（结案截止后）' : ''),
        ...(m.previousReplies ?? []).map(entry => '早前回复 ' + entry.reply),
        m.reply || (!m.withdrawnAt && !m.pendingReason && (m.afterClosingCutoff ? '仅作后续请求，未计入本版' :
          m.state === 'received' || (m.state === 'read' && !m.delivery) ? '已收到' :
          m.state === 'read' ? '已交给主 Agent' : '已说明如何处理')),
      ].filter(Boolean).join('\n'),
    ),
    run.question,
    run.packageLookup && run.questionId &&
      '如同意本次查包，请用 continue ' + run.id + ' --answer 答复 --allow-package-lookup ' + run.questionId + '。省略查包选项表示拒绝。',
    run.stage === 'waiting' && run.replyMode === 'revision' &&
      (run.reuseSkill
        ? '请用 continue ' + run.id + ' 补充对应案例的输入、期望答案或评分方案，沿用本版插件复测。'
        : '请用 show ' + run.id + ' --json 核对输入和判据。用 continue ' + run.id + ' 传入修订或加 --confirm-criteria 确认沿用。'),
    run.deliveryReview && !run.acceptance?.field?.report && !run.stoppedWithoutTarget &&
      (run.stage === 'ready' || run.stage === 'unchanged') && '交付版独立复核  已委托，暂无可用意见',
    run.error,
    run.unavailableFiles?.length && '以下原件缺失或损坏，依赖这些文件的操作暂不可用：' + run.unavailableFiles.join('、'),
    run.operationPermissions &&
      '操作许可  ' +
      [
        `隔离试用/工作台=${run.operationPermissions.isolatedUse.allowed ? '允许' : '受限'}`,
        `自用下载=${run.operationPermissions.selfDownload.allowed ? '允许' : '受限'}`,
        `只读报告=${run.operationPermissions.reportDownload.allowed ? '允许' : '受限'}`,
        `项目选用=${run.operationPermissions.selectForProject.allowed ? '允许' : '受限'}`,
        `项目分享=${run.operationPermissions.shareProject.allowed ? '允许' : '受限'}`,
        `公开发布=${run.operationPermissions.releasePublic.allowed ? '允许' : '受限'}`,
      ].join(' | '),
    ...Object.entries({
      自用下载: run.operationPermissions?.selfDownload, 项目选用: run.operationPermissions?.selectForProject,
      项目分享: run.operationPermissions?.shareProject, 公开发布: run.operationPermissions?.releasePublic,
    }).flatMap(([name, check]) => check && !check.allowed && check.reason ? [name + '受限  ' + check.reason] : []),
    ...(run.acceptance && 'field' in run.acceptance && run.acceptance.field?.report?.disputes?.length
      ? run.acceptance.field.report.disputes.map((d) =>
          [
            d.ungraded ? '未判定补充' : d.state === 'historical' ? '原判分歧' : d.state === 'pending_review' ? '分歧待核' : '判分分歧',
            d.cite ?? `#${d.link.comparison}`,
            d.criterion ? `判项 ${d.criterion}` : d.scope === 'answer' ? '整份答卷' : '判项未显示',
            d.reason ?? '',
          ]
            .filter(Boolean)
            .join('  '),
        )
      : []),
    ...(run.limitations ?? []),
    run.operationPermissions?.isolatedUse.allowed && !run.downloadUrl &&
      '隔离试用  该版本允许隔离试用与工作台（不受导出/发布限制）',
    run.downloadUrl && '下载命令  download ' + run.id + ' 目标文件.zip',
    (run.operationPermissions?.reportDownload.allowed || run.stage === 'ready' || run.stage === 'unchanged') &&
      '只读报告  download ' + run.id + ' 报告.json --format report',
  ]
    .filter(Boolean)
    .join('\n')
}

async function follow(id: string, json?: boolean) {
  let last: Run | undefined
  let lastSeq = -1
  for await (const run of events(id)) {
    if (json) console.log(JSON.stringify(run))
    else {
      if (run.stage !== last?.stage) console.log(clean(summary(run)))
      for (const [idx, item] of run.activities.entries()) {
        const seq = typeof item.seq === 'number' ? item.seq : idx
        if (seq <= lastSeq) continue
        console.log(clean(item.role + '  ' + item.text))
        lastSeq = seq
      }
    }
    last = run
  }
  if (!last) throw new CliError('未收到运行快照，请用 events 重新连接。')
  if (!json) console.log(clean(details(last)))
  if (last.stage === 'failed' || last.stage === 'cancelled') process.exitCode = 1
}

async function readInput<T extends object = Draft>(path: string, array = false): Promise<T> {
  try {
    const value = JSON.parse(path === '-' ? await text(process.stdin) : await readFile(path, 'utf8'))
    if (value && typeof value === 'object' && Array.isArray(value) === array) return value
  } catch {
    /* Never print a malformed input or parser context. */
  }
  throw new CliError(array ? '请提供可读取的 UTF-8 JSON 数组。' : '请提供可读取的 UTF-8 JSON 请求对象。')
}

// Preserve the JSON source string all the way to the service. Control sample
// outcomes and Python parameters use their own schemas and are left alone.
function checkPlan(plan?: ScoringPlan) {
  if (Array.isArray(plan?.criteria) && plan.criteria.some(item => item?.kind === 'json' && typeof item.expected !== 'string'))
    throw new CliError('kind=json 的 expected 必须是 JSON 原文字符串，例如 "expected":"[9007199254740993]"，不能传对象或数组。')
}

function describeMessage(run: Run, search: boolean) {
  console.error('主 Agent 与验收 Agent 可见，使用模型 ' + clean(run.planner ?? '未标明') + '。' +
    (search ? '仅授权本条来信作联网线索，检索词可能包含原文。' : '') +
    (run.conversation?.closingCutoffSequence !== undefined ? '本版已锁定，仅记录后续请求。' : ''))
}

async function submit(options: Options, parentId?: string) {
  if ([options.input, options.scoring, options['file-task'], options['installation-trials']].filter((path) => path === '-').length > 1)
    throw new CliError('请求、文件任务、评分方案和装后实测清单只能有一个从标准输入读取。')
  const draft = options.input === undefined ? {} : await readInput(options.input)
  if (draft.answer !== undefined && options.answer !== undefined && draft.answer !== options.answer)
    throw new CliError('答复不一致，请仅指定一次 answer。')
  const { answer = options.answer, ...body }: StartRequest = draft
  const lookupId = options['allow-package-lookup']
  if (lookupId !== undefined && (!parentId || !answer || !lookupId))
    throw new CliError('--allow-package-lookup 只能用于答复当前查包问题。')
  if (options.scoring !== undefined) body.scoring = await readInput<ScoringPlan>(options.scoring)
  if (options['file-task'] !== undefined)
    body.fileTask = await readInput<NonNullable<StartRequest['fileTask']>>(options['file-task'])
  for (const key of ['goal', 'trial', 'expected', 'reference', 'exact', 'harness', 'policy'] as const) {
    if (options[key] !== undefined) Object.assign(body, { [key]: options[key] })
  }
  for (const [option, key] of [['recommendation-request', 'recommendationRequest'],
    ['repair-target-case-id', 'repairTargetCaseId'], ['trial-mode', 'trialMode'], ['trial-side', 'trialSide']] as const) {
    if (options[option] !== undefined) Object.assign(body, { [key]: options[option] })
  }
  if (options['trial-repeats'] !== undefined) {
    const value = options['trial-repeats']
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new CliError('--trial-repeats 需要非负整数。')
    body.trialRepeats = Number(value)
  }
  checkPlan(body.scoring)
  if (Array.isArray(body.materialGroups)) for (const group of body.materialGroups)
    if (Array.isArray(group?.cases)) for (const item of group.cases) checkPlan(item?.scoring)
  if (options['daily-request'] !== undefined) body.dailyRequest = options['daily-request']
  if (options['delivery-review']) body.deliveryReview = true
  if (options['installation-trials'] !== undefined)
    body.installationTrials = await readInput<NonNullable<StartRequest['installationTrials']>>(options['installation-trials'], true)
  if (options['trial-only']) body.trialOnly = true
  if (options['reuse-draft']) {
    if (!parentId) throw new CliError('请用 continue 指定交付失败的原委托。')
    body.reuseDraft = true
  }
  const goalOutbound = parseToggle(options['goal-allow-outbound-search'], 'goal-allow-outbound-search')
  if (goalOutbound !== undefined) body.goalAllowOutboundSearch = goalOutbound
  const selection = options.research ?? body.research ?? (options.clue && 'selected')
  if (selection !== undefined) {
    if (selection !== 'off' && selection !== 'selected' && selection !== 'all')
      throw new CliError('--research 仅支持 off、selected 或 all。')
    body.research = selection
  }
  if (selection === 'all' && body.goalAllowOutboundSearch === false) throw new CliError('目标授权选项冲突。')
  if (options.clue) {
    if (selection !== 'selected') throw new CliError('--clue 仅用于 --research selected。')
    for (const clue of options.clue) {
      if (clue === 'goal') {
        if (body.goalAllowOutboundSearch === false) throw new CliError('目标授权选项冲突。')
        body.goalAllowOutboundSearch = true
        continue
      }
      const groups = (body.materialGroups ??= [])
      let root = groups.find(g => g.id === 'development-inputs')
      if (!root) groups.push(root = { id: 'development-inputs', purpose: 'development' })
      const inputs = (root.searchInputs ??= [])
      if (clue === 'dailyRequest' || clue === 'reference' || clue === 'trial' || clue === 'expected' ||
          clue === 'scoring' || clue === 'service') inputs.push({ field: clue })
      else if (/^(input|output):.+/u.test(clue))
        inputs.push({ field: clue.startsWith('input:') ? 'input' : 'output', file: clue.slice(clue.indexOf(':') + 1) })
      else throw new CliError('请用 --help 核对 --clue 的字段或附件名。')
    }
  }
  if (options['no-network']) body.outboundPolicy = { remoteModel: false, toolNetwork: false, hostedSearch: false }
  if (options.environment !== undefined)
    body.fileTask = { inputs: {}, outputs: {}, ...body.fileTask, environment: options.environment }
  if (options.version !== undefined) body.harnessVersion = options.version
  const protocol = options['actor-wire-api'] ?? body.actorWireApi
  if (protocol !== undefined) {
    const wire = ACTOR_WIRES.find(value => value === protocol)
    if (!wire || (isHarness(body.harness) && !supportsActorWire(body.harness, wire)))
      throw new CliError('请选择答题底座支持的请求协议。')
    body.actorWireApi = wire
  }
  if (
    answer !== undefined &&
    (!parentId || typeof answer !== 'string' || !answer.trim())
  )
    throw new CliError('答复仅适用于 continue，请提供非空内容。')
  if (
    body.operationId !== undefined &&
    options['operation-id'] !== undefined &&
    body.operationId !== options['operation-id']
  )
    throw new CliError('操作编号不一致。')
  body.operationId ??= options['operation-id'] ?? randomUUID()
  if (
    typeof body.operationId !== 'string' ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(body.operationId)
  )
    throw new CliError('operationId 需要标准 UUID。')
  const confirmed = options['confirm-criteria']
  if (confirmed && !parentId) throw new CliError('仅可对待澄清的版本确认判据。')
  if (options.baseline !== undefined && (!parentId || !options.baseline.trim() ||
      body.baselineId !== undefined || body.omitSkill || body.variant))
    throw new CliError('仅可在普通续作时指定一次 --baseline 版本编号或 bare。')
  if (parentId) {
    if (body.parentId !== undefined && body.parentId !== parentId) throw new CliError('上个版本编号不一致。')
    const previous = await query<Run>(runPath(parentId))
    if (previous.id !== parentId) throw new CliError('未找到指定版本。')
    if (confirmed && previous.stage !== 'waiting') throw new CliError('仅可对待澄清的版本确认判据。')
    const prior = answer !== undefined && previous.conversation?.messages.find(m =>
      m.id === body.operationId?.toLowerCase() && m.runId === parentId && m.resolvesClarification)
    if (answer !== undefined && !prior && (previous.stage !== 'waiting' || !previous.question))
      throw new CliError('该版本没有待答复的问题。')
    const reviewing = previous.stage === 'waiting' && previous.replyMode === 'revision'
    const editing = options.baseline !== undefined || Object.keys(body).some(key => key !== 'operationId' && key !== 'parentId')
    if (lookupId && (editing || confirmed || !(prior ? prior.packageLookup : previous.packageLookup) ||
      lookupId !== (prior ? prior.questionId : previous.questionId)))
      throw new CliError('查包授权须单独答复，且须核对当前问题编号。')
    if (reviewing && !prior && !confirmed && !editing)
      throw new CliError('请传入修订，或用 --confirm-criteria 确认沿用当前输入和判据。')
    if (answer !== undefined) describeMessage(previous, false)
    if (answer !== undefined && !confirmed && !editing) {
      // A plain answer resumes this question. Submitting edits is itself
      // confirmation of the new commission, just as in the editor.
      const operationId = body.operationId
      console.error('operationId=' + clean(operationId))
      const replied = await query<Run>(runPath(parentId) + '/messages', {
        operationId, text: answer, resolvesClarification: true, questionId: prior ? prior.questionId : previous.questionId,
        ...(lookupId && { allowPackageLookup: true }),
      })
      return replied.conversation?.nextRunId ? query<Run>(runPath(replied.conversation.nextRunId)) : replied
    }
    body.parentId = parentId
    if (options.baseline !== undefined) body.baselineId = options.baseline === 'bare' ? null : options.baseline
  }
  if ((!body.parentId || body.goal !== undefined) && (typeof body.goal !== 'string' || !body.goal.trim()))
    throw new CliError('请用 --goal 或 --input 提供需求。')
  // Make a lost POST response recoverable even if stdout never receives a run.
  console.error('operationId=' + body.operationId)
  return query<Run>('/runs', answer === undefined ? body : { ...body, answer })
}

function searchState(search: NonNullable<Status['search']>) {
  if (search.tested === 'passed') return '测试通过'
  if (search.tested === 'failed') return '测试失败'
  if (search.state === 'unverified') return '待验证'
  return search.reason ?? (search.state === 'ready' ? '已配置' : '未启用')
}

function statusText(status: Status) {
  const search = status.search
  return [
    status.available ? '环境就绪' : (status.problem ?? '服务未就绪'),
    ...(search ? ['联网搜索  ' + search.label + '  ' + searchState(search)] : []),
    ...(status.researchProviders ? ['插件发现  ' + (status.researchProviders.join('、') || '未启用')] : []),
    ...(status.dependencyHosts ? ['依赖源  ' + (status.dependencyHosts.join('、') || '仅本机')] : []),
    ...(status.browser ? ['浏览器任务  ' + (status.browser.available ? '已找到 Chromium' : (status.browser.reason ?? '不可用'))] : []),
    ...(status.environments ?? []).map(env => '任务环境  ' + env.id + '  ' + env.title),
    ...status.harnesses.map(({ id, versions, wireApis }) =>
      [id, versions.join(', '), wireApis?.join(' / ')].filter(Boolean).join('  ')),
  ].join('\n')
}

async function doctor(json?: boolean) {
  if (process.platform !== 'linux' || Number(process.versions.node.split('.')[0]) < 26)
    throw new CliError('需要 Linux 和 Node.js 26 或更新版本。')
  const exists = (path: string) =>
    lstat(path).catch((error) => {
      if (error.code === 'ENOENT') return undefined
      throw new CliError('请检查 HG_CUSTOMIZATION_DIR 及其访问权限。')
    })
  const running = !!(await exists(descriptor))
  let status: Status
  if (running) status = await query<Status>('/status')
  else {
    if (await exists(home)) {
      await privateDirectory(home)
      await access(home, constants.R_OK | constants.W_OK | constants.X_OK)
    }
    try {
      // The service already probes native versions in a networkless sandbox.
      // Keep the credential-bearing Runtime out of the command's output.
      const { configuration } = await import('./config.ts')
      const { Settings } = await import('./settings.ts')
      const { publicTaskBrowserStatus } = await import('./environments/task-browser.ts')
      const { taskEnvironments } = await import('./environments/catalog.ts')
      status = { environments: taskEnvironments(), ...configuration(new Settings(home).current).status, browser: publicTaskBrowserStatus() }
    } catch {
      throw new CliError('本机预检失败，请检查依赖、技能目录和服务环境配置。')
    }
  }
  const { available, harnesses, problem } = status
  print(
    { running, available, harnesses, problem, environments: status.environments, search: status.search, browser: status.browser, node: process.versions.node },
    (running ? '已连接本地服务' : '服务未启动，使用当前进程环境预检') + '\n' + statusText(status),
    json,
  )
  if (!available) process.exitCode = 1
}

async function select(id: string, values: Options) {
  const expected = values['expected-selection']
  const current = await query<Run>(runPath(id))
  const review = current.selectionReview
  if (review && values['expected-review'] && review.fingerprint !== values['expected-review'])
    throw new CliError('选用核对内容已变化，请确认最新记录。\n' + selectionDetails(review))
  if (review && !values['expected-review'] &&
      (!review.fingerprint || review.limitations.length || review.advice.some(a => a.opinions.length) ||
        review.technical?.usageUnknown?.length || review.technical?.entries.some(item =>
          item.invocation !== 'pass' || item.tool === 'fail' || item.replay?.failed) ||
        (expected === undefined && review.previous && review.previous !== review.targetId)))
    throw new CliError(selectionDetails(review) + '\n请核对上述内容后使用 --expected-review 确认选用。')
  const expectedSelection = expected === undefined ? current.projectSelection?.id ?? null : expected === 'none' ? null : expected
  const expectedArchiveSha256 = values['expected-sha256'] ?? review?.archiveSha256 ?? current.delivery?.archiveSha256
  try {
    return await query<Run>(runPath(id) + '/activate', {
      bare: values.bare || undefined, expectedSelection, expectedArchiveSha256,
      expectedReview: values['expected-review'] ?? review?.fingerprint,
    })
  } catch (error) {
    if (!(error instanceof CliError) || !error.selectionReview) throw error
    // Permissions can change during confirmation. Never print the old opinions or limitations.
    const latest = error.selectionReview
    const changes = review && [
      expectedSelection !== latest.previous && '当前选用',
      (review.targetId !== latest.targetId || review.bare !== latest.bare) && '选用目标',
      (review.harness !== latest.harness || review.harnessVersion !== latest.harnessVersion) && '受测底座',
      review.candidate !== latest.candidate && '候选编号',
      expectedArchiveSha256 !== latest.archiveSha256 && '交付包',
      !isDeepStrictEqual(review.technical, latest.technical) && '验装条件',
      !isDeepStrictEqual(review.advice, latest.advice) && '署名意见',
      !isDeepStrictEqual(review.limitations, latest.limitations) && '选用限制',
    ].filter(Boolean).join('、')
    throw new CliError([error.message, changes && '变化项  ' + changes, selectionDetails(latest),
      '本次未选用，请核对最新内容后再确认。'].filter(Boolean).join('\n'))
  }
}

const controls = { pause: 'pause', resume: 'resume', stop: 'cancel' } as const

function parseToggle(value: string | undefined, name: string): boolean | undefined {
  if (value === undefined) return undefined
  if (value === 'on' || value === 'true') return true
  if (value === 'off' || value === 'false') return false
  throw new CliError(`选项 --${name} 仅支持 on 或 off。`)
}

async function main() {
  const { values, positionals } = argumentsOf(process.argv.slice(2))
  const [command, id, file] = positionals
  if (values.help || !command || command === 'help') return console.log(help)
  const creating = command === 'start' || command === 'continue'
  const followable = creating || command === 'resume'
  const allowedByCommand: Record<string, Set<string>> = {
    doctor: new Set(['json']),
    status: new Set(['json']),
    list: new Set(['json', 'project']),
    show: new Set(['json']),
    'component-license': new Set(['json', 'project', 'key', 'name', 'catalog-id', 'target', 'input', 'basis', 'uses', 'adaptation-uses', 'conditions']),
    events: new Set(['json']),
    pause: new Set(['json']),
    resume: new Set(['json', 'follow']),
    stop: new Set(['json']),
    select: new Set(['json', 'bare', 'expected-selection', 'expected-sha256', 'expected-review']),
    download: new Set(['json', 'format', 'execution', 'artifact']),
    message: new Set(['json', 'operation-id', 'allow-outbound-search', 'background']),
    'restrict-outbound': new Set(['json', 'research', 'no-network', 'remote-model', 'tool-network', 'hosted-search', 'allow-widen']),
    'withdraw-message': new Set(['json']),
    'revoke-material': new Set(['json', 'group', 'reason']),
    'block-publish': new Set(['json', 'reason']),
    'add-opinion': new Set(['json', 'operation-id', 'basis', 'audience', 'author', 'supersedes', 'rebuts', 'target', 'candidate', 'condition', 'evidence-refs', 'original-refs']),
  }
  const expectedCount =
    command === 'restrict-outbound' || command === 'component-license'
      ? positionals.length === 1 || positionals.length === 2
      : ['doctor', 'status', 'list', 'start'].includes(command)
        ? positionals.length === 1
        : ['download', 'message', 'withdraw-message'].includes(command)
          ? positionals.length === 3
          : positionals.length === 2
  const allowedFlags = allowedByCommand[command]
  const invalidFlag = creating
    ? ['bare', 'project', 'key', 'name', 'catalog-id', 'uses', 'format', 'expected-selection', 'expected-sha256', 'expected-review', 'group', 'reason', 'basis', 'conditions', 'adaptation-uses', 'audience', 'author', 'supersedes', 'rebuts', 'target', 'candidate', 'condition', 'original-refs', 'evidence-refs', 'allow-widen', 'remote-model', 'tool-network', 'hosted-search', 'allow-outbound-search', 'background'].some(
        (key) => key in values,
      )
    : !allowedFlags || Object.keys(values).some((key) => !allowedFlags.has(key))
  if (!expectedCount || invalidFlag)
    throw new CliError('命令参数不匹配，请用 --help 查看用法。')
  if (command === 'doctor') return doctor(values.json)
  if (command === 'component-license') {
    const { data, message } = await componentLicense(id, values)
    return print(data, message, values.json)
  }
  if (command === 'status') {
    const status = await query<Status & { outboundPolicy?: OutboundPolicy; formatVersion?: number }>('/status')
    const extra = status.outboundPolicy
      ? `\n外发策略  ${describeOutbound(status.outboundPolicy)}`
      : ''
    return print(status, statusText(status) + extra, values.json)
  }
  if (command === 'list') {
    const runs = (await query<RunSummary[]>('/runs')).filter(
      (row) => !values.project || (row.projectId ?? row.id) === values.project,
    )
    return print(runs, runs.map(summary).join('\n') || '没有运行记录。', values.json)
  }
  if (command === 'download') {
    const format = (values.format ?? 'lightweight') as 'lightweight' | 'environment' | 'standalone' | 'report'
    if (!['lightweight', 'environment', 'standalone', 'report'].includes(format))
      throw new CliError('未知下载格式，支持 lightweight、environment、standalone 或 report。')
    const { execution, artifact } = values
    if ((execution !== undefined || artifact !== undefined) &&
        (!execution || !artifact?.startsWith('artifacts/') || values.format !== undefined))
      throw new CliError('取回原件请同时提供 --execution 和 --artifact artifacts/相对路径，并移除 --format。')
    const receipt = await download(id, file, execution && artifact ? { execution, artifact } : format)
    const lines = [
      `已保存 ${file}（格式=${receipt.format}，SHA-256=${receipt.sha256}）`,
      ...(receipt.scope?.verification === 'integrity-only'
        ? ['来源轻量包 SHA-256=' + receipt.scope.lightweightSha256 + '。新增文件只核过完整性，启动器和目标机环境未实测。'] : []),
      ...(receipt.scope?.restricted ? ['注意：该交付包存在生效的发布限制。'] : []),
      ...(receipt.scope?.opinions ?? []).map(item => [item.author, item.purpose, item.target?.kind,
        item.action ?? item.decision ?? item.assessment, item.condition, item.id, item.at && new Date(item.at).toISOString(),
        item.supersededBy && '已由原作者更正 ' + item.supersededBy, item.rebuts && '反驳 ' + item.rebuts,
        item.supersedes && '更正 ' + item.supersedes, ...(item.notices ?? [])].filter(Boolean).join(' · ')),
      ...(receipt.scope?.limitations ?? []).map((item) => '限制  ' + item),
    ]
    return print({ id, file, ...receipt }, lines.join('\n'), values.json)
  }
  if (command === 'events') return follow(id, values.json)
  if (command === 'restrict-outbound') {
    const patch: Partial<OutboundPolicy> = {}
    const research = parseToggle(values.research, 'research')
    if (research !== undefined) patch.research = research
    const rm = parseToggle(values['remote-model'], 'remote-model')
    const tn = parseToggle(values['tool-network'], 'tool-network')
    const hs = parseToggle(values['hosted-search'], 'hosted-search')
    if (rm !== undefined) patch.remoteModel = rm
    if (tn !== undefined) patch.toolNetwork = tn
    if (hs !== undefined) patch.hostedSearch = hs
    if (values['no-network']) Object.assign(patch, { remoteModel: false, toolNetwork: false, hostedSearch: false })
    if (!Object.keys(patch).length)
      throw new CliError('请至少指定一项外发控制（--research、--remote-model、--tool-network、--hosted-search 或 --no-network）。')
    if (id) {
      const updated = await query<Run>(runPath(id) + '/controls', {
        action: 'restrict_outbound',
        outboundPolicy: patch,
        ...(values['allow-widen'] && { allowWiden: true }),
      })
      return print(updated, details(updated), values.json)
    }
    const result = await query<{ outboundPolicy: OutboundPolicy }>('/controls/outbound', {
      ...patch,
      ...(values['allow-widen'] && { allowWiden: true }),
    })
    return print(
      result,
      `已更新服务级外发策略：${describeOutbound(result.outboundPolicy)}`,
      values.json,
    )
  }
  if (command === 'withdraw-message') {
    const updated = await query<Run>(runPath(id) + '/controls', { action: 'withdraw_message', messageId: file })
    return print(updated, details(updated), values.json)
  }
  if (command === 'revoke-material') {
    if (!values.group) throw new CliError('请用 --group 指定要撤权的材料分组编号。')
    const updated = await query<Run>(runPath(id) + '/controls', {
      action: 'revoke_material',
      groupId: values.group,
      ...(values.reason?.trim() && { reason: values.reason.trim() }),
    })
    return print(updated, details(updated), values.json)
  }
  if (command === 'block-publish') {
    const updated = await query<Run>(runPath(id) + '/controls', {
      action: 'block_publication',
      ...(values.reason?.trim() && { reason: values.reason.trim() }),
    })
    return print(updated, details(updated), values.json)
  }
  if (command === 'add-opinion') {
    if (!values.basis?.trim()) throw new CliError('请用 --basis 说明意见依据。')
    if (values.audience !== undefined && !['private', 'shared'].includes(values.audience))
      throw new CliError('选项 --audience 仅支持 private（仅本人）或 shared（可共享）。')
    if (values.author !== undefined && values.author !== 'user')
      throw new CliError('仅可提交用户本人的意见。请用 --rebuts 提出异议。')
    let target: Record<string, unknown> | undefined
    if (values.target !== undefined) {
      if (values.target === 'candidate') target = { kind: 'candidate', side: 'candidate' }
      else if (values.target === 'baseline') target = { kind: 'baseline', side: 'original' }
      else if (values.target === 'comparison') target = { kind: 'comparison', sides: ['candidate', 'original'] }
      else if (values.target === 'run') target = { kind: 'run' }
      else throw new CliError('选项 --target 仅支持 candidate、baseline、comparison 或 run。')
    }
    if (values.candidate !== undefined) {
      const candidate = Number(values.candidate)
      if (!target || (target.kind !== 'candidate' && target.kind !== 'comparison') || !Number.isSafeInteger(candidate) || candidate < 1)
        throw new CliError('请为 --target candidate 或 comparison 提供正整数版本号。')
      target.candidate = candidate
    }
    const payload: Record<string, unknown> = {
      basis: values.basis,
      ...(values.audience && { audience: values.audience }),
      ...(values.supersedes?.trim() && { supersedes: values.supersedes.trim() }),
      ...(values.rebuts?.trim() && { rebuts: values.rebuts.trim() }),
      ...(target && { target }),
      ...(values.condition?.trim() && { condition: values.condition }),
    }
    for (const [option, key] of [['evidence-refs', 'evidenceRefs'], ['original-refs', 'originalRefs']] as const) {
      if (values[option] === undefined) continue
      try {
        const refs = JSON.parse(values[option])
        if (!Array.isArray(refs)) throw new Error()
        payload[key] = refs
      } catch {
        throw new CliError('请用 --' + option + ' 提供引用的 JSON 数组。')
      }
    }
    payload.operationId = values['operation-id'] ?? randomUUID()
    console.error('operationId=' + clean(String(payload.operationId)))
    const result = await query<{ revision: unknown; run: Run }>(runPath(id) + '/opinions', payload)
    return print(result, details(result.run), values.json)
  }
  let run: Run
  if (creating) run = await submit(values, id)
  else if (command === 'message') {
    const operationId = values['operation-id'] ?? randomUUID()
    console.error('operationId=' + clean(operationId))
    const payload: {
      operationId: string
      text: string
      allowOutboundSearch?: boolean
      resolvesClarification?: boolean
    } = { operationId, text: file }
    if (values['allow-outbound-search']) payload.allowOutboundSearch = true
    if (values.background) payload.resolvesClarification = false
    describeMessage(await query<Run>(runPath(id)), !!payload.allowOutboundSearch)
    run = await query<Run>(runPath(id) + '/messages', payload)
  } else if (command === 'show') run = await query<Run>(runPath(id))
  else if (command === 'select') run = await select(id, values)
  else if (Object.hasOwn(controls, command)) {
    run = await query<Run>(runPath(id) + '/' + controls[command as keyof typeof controls], {})
  } else throw new CliError('未知命令，请用 --help 查看用法。')
  if (values.follow) {
    console.error('runId=' + clean(run.id))
    await follow(run.id, values.json)
  } else print(run, details(run), values.json)
}

main().catch((error) => {
  console.error(clean(error instanceof CliError ? error.message : '请求未完成，请检查服务状态和文件权限。'))
  process.exitCode = 1
})
