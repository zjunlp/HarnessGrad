import { comparisonVersion, resolveDefaultBaseline } from './baseline.ts'
import { randomUUID } from 'node:crypto'
import { access, lstat, readFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { text } from 'node:stream/consumers'
import { parseArgs, stripVTControlCharacters } from 'node:util'
import { ACTOR_WIRES, HARNESSES, isHarness, supportsActorWire } from './harness.ts'
import type { AcceptanceCase, Comparison, Run, RunSummary, StartRequest, Status } from '../contract.ts'
import type { ScoringPlan } from './evaluation/types.ts'
import { isMaterialPurpose, type OutboundPolicy, type UserVerificationReport } from './material-groups.ts'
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
  start --goal 需求            可用 --trial、--daily-request、--expected、--exact、--reference、--scoring 文件、--file-task 文件、--environment 名称、--validation-purpose 用途、--delivery-review、--goal-allow-outbound-search on|off
  message 编号 消息 [--operation-id UUID] [--allow-outbound-search] [--background]  向当前版本提问、补充要求、提供可联网线索或回答待澄清的问题
  continue 编号 [--answer 答复] [--baseline 版本编号|bare]  根据已有版本创建新版本，可使用 start 参数
    --confirm-criteria          已核对待澄清版本的输入与判据，沿用未修改的项并开始
  show 编号                    查看运行详情（含材料用途回执、外发策略与用户核验摘要）
  regrade 编号 --input 文件 [--operation-id UUID]  复评已完成的公开案例，原始记录保持不变
  events 编号                  持续跟踪进度，Ctrl+C 仅退出跟踪
  regrade 编号 --operation-id UUID  只查询这次复评
  pause | resume | stop 编号   暂停、恢复或停止这次运行
  select 编号 [--bare] [--expected-selection 编号|none] [--expected-sha256 摘要]  选用已完成版本，选用裸底座候选时须传 --bare
  download 编号 目标文件 [--format lightweight|environment|standalone|report]  核验摘要后下载交付物或报告，不覆盖已有文件
  restrict-outbound [编号] [--remote-model on|off] [--tool-network on|off] [--hosted-search on|off] [--allow-widen]
                               收紧（或经确认调整）服务级或单次运行的外发许可，不依赖整组设置锁
  revoke-material 编号 --group 分组 [--reason 原因]   撤回指定材料分组的读取、使用与外发许可
  share-verification 编号 --cases 编号1,编号2 [--include-result] [--note 说明]
                               显式分享选定的用户核验案例给研发（未选定案例保持隔离）
  block-publish 编号 [--reason 原因]                  立即阻止该版本交付包的导出与对外发布（不影响隔离试用、只读报告、项目选用与内部重判）
  add-opinion 编号 --basis 依据 [--decision 建议] [--author planner|reviewer|user|service] [--supersedes 编号] [--rebuts 编号] [--area 范围] [--target candidate|baseline|comparison|run] [--action 动作] [--condition 条件]
                                                      提交不改写原成绩的署名意见更正、补充或反驳（建议可选 adopt|keep|alternatives|no_selection|clarify）
  regrade-scoped 编号 --input 文件 [--operation-id UUID]  按范围批量重判指定案例（可仅传 --operation-id 查询回执）
  user-verification 编号 [--run]                      查看或执行该版本的仅供用户核验任务

start 和 continue 可用 --harness ${HARNESSES.join('|')}、--version 版本、
--actor-wire-api ${ACTOR_WIRES.join('|')}、--policy 策略、--delivery-review、
--goal-allow-outbound-search on|off、--validation-purpose development|user_only、--operation-id UUID。
start、continue 和 resume 支持 --follow。
复评 JSON 需填写 comparison（从 1 开始）、reason 和 scoring，使用 - 从标准输入读取。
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
        input: string,
        goal: string,
        answer: string,
        'confirm-criteria': boolean,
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
        'delivery-review': boolean,
        'goal-allow-outbound-search': string,
        'validation-purpose': string,
        'operation-id': string,
        'allow-outbound-search': boolean,
        background: boolean,
        format: string,
        'expected-selection': string,
        'expected-sha256': string,
        group: string,
        cases: string,
        'include-result': boolean,
        reason: string,
        note: string,
        decision: string,
        basis: string,
        author: string,
        supersedes: string,
        rebuts: string,
        area: string,
        target: string,
        action: string,
        condition: string,
        'allow-widen': boolean,
        'remote-model': string,
        'tool-network': string,
        'hosted-search': string,
        run: boolean,
      },
    })
  } catch {
    throw new CliError('参数有误，请用 --help 查看命令和选项。')
  }
}

type Options = ReturnType<typeof argumentsOf>['values']
type Draft = Partial<StartRequest> & { operationId?: string; answer?: string }

function clean(value: string) {
  return stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}

function print(data: unknown, message: string, json = false) {
  console.log(json ? JSON.stringify(data) : clean(message))
}

function summary(row: RunSummary) {
  return [row.active ? '*' : '', row.id, row.stage, row.versionKind, row.harness, row.harnessVersion, row.actorWireApi, row.title]
    .filter(Boolean)
    .join('  ')
}

function formatRegradeSuspension(suspension: NonNullable<Run['regradeSuspension']>) {
  const failedSet = new Set(suspension.failedComparisons.map((f) => f.comparison))
  const pending = [...new Set(suspension.affectedComparisons)]
    .filter((c) => !failedSet.has(c))
    .sort((a, b) => a - b)
  const parts = [
    suspension.failedComparisons.length
      ? `失败案例=${suspension.failedComparisons.map((f) => `#${f.comparison}(${f.reason})`).join('、')}`
      : '',
    pending.length ? `待重判案例=${pending.map((c) => `#${c}`).join('、')}` : '',
  ].filter(Boolean)
  return ['范围重判已挂起推荐', ...parts, `原因：${suspension.reason}`].join('  ')
}

function details(run: Run) {
  const comparison = comparisonVersion(run)
  const purposeLabel = (p: string) =>
    p === 'development' ? '研发共享' : '仅供用户核验'
  return [
    summary(run),
    '项目 ' + (run.projectId ?? run.id),
    run.parentId && '上个版本 ' + run.parentId,
    '受测起始版 ' + (comparison.id ?? '无组件底座'),
    comparison.differs && '项目当前选用 ' + run.projectSelection!.id + '，换版建议仅针对受测起始版。',
    run.deliveryReview && '独立意见委托  已明确要求交付版独立意见',
    run.priorDeliveryReview &&
      `交付版独立意见提示  新版本尚未委托独立意见（此前已审旧版：${run.priorDeliveryReview.runId}，${run.priorDeliveryReview.note}）`,
    run.materialReceipt &&
      '材料用途回执  ' +
      run.materialReceipt.groups
        .map((g) => {
          const policy = run.materialGroups?.find((m) => m.id === g.groupId)
          const flags = [
            policy?.caseCount !== undefined ? `${policy.caseCount}条` : '',
            policy?.sharedCaseIds?.length ? `已显式分享${policy.sharedCaseIds.length}条` : '',
            policy?.revokedAt ? '已撤权' : '',
          ].filter(Boolean)
          return `${g.groupId}(${purposeLabel(g.purpose)}/${g.releaseTiming}${flags.length ? '·' + flags.join(',') : ''})`
        })
        .join('；'),
    run.developmentCases?.length && `研发附加用例  ${run.developmentCases.length} 条`,
    run.sharedUserMaterials?.length &&
      `用户显式分享案例  ${run.sharedUserMaterials.map((s) => `${s.caseId}${s.includeResult ? '(含结果)' : ''}`).join('、')}`,
    run.regradeSuspension && formatRegradeSuspension(run.regradeSuspension),
    run.goalAllowOutboundSearch !== undefined &&
      `目标联网研究  ${run.goalAllowOutboundSearch ? '允许' : '禁止'}`,
    run.outboundPolicy &&
      `外发策略  远端模型=${run.outboundPolicy.remoteModel ? '允许' : '禁止'} 联网检索=${run.outboundPolicy.toolNetwork ? '允许' : '禁止'} 托管搜索=${run.outboundPolicy.hostedSearch ? '允许' : '禁止'}`,
    run.restoreContinuity &&
      `快照恢复状态  ${run.restoreContinuity.mode === 'snapshot' || run.restoreContinuity.archived ? '归档只读（snapshot）' : '连续迁移（continuous）'} 独立性未核实=${run.restoreContinuity.unverifiedIndependence ? '是' : '否'}${run.restoreContinuity.reason ? '  ' + run.restoreContinuity.reason : ''}`,
    run.publicationBlocked && '发布控制  已阻止：' + run.publicationBlocked.reason,
    run.delivery?.distributionRestricted && '分发限制  ' + run.delivery.distributionRestricted.reason,
    run.delivery?.supplementRestriction && '同包补验限制  ' + run.delivery.supplementRestriction.reason,
    run.conversation && '需求版本 ' + run.conversation.revision,
    run.conversation?.closingCutoffSequence !== undefined &&
      '结案消息截止序号 ' + run.conversation.closingCutoffSequence,
    run.conversation?.nextRunId && '后续版本 ' + run.conversation.nextRunId,
    ...(run.conversation?.messages ?? []).map((m) =>
      [
        '消息 ' +
          (m.sequence ? '#' + m.sequence + ' ' : '') +
          m.text +
          (m.allowOutboundSearch ? '（可联网线索）' : '') +
          (m.resolvesClarification === false ? '（仅背景补充）' : '') +
          (m.afterClosingCutoff ? '（结案截止后）' : ''),
        m.reply || (m.afterClosingCutoff ? '仅作后续请求，未计入本版' :
          m.state === 'received' ? '已收到' : m.state === 'read' ? '已交给主 Agent' : '已应用'),
      ].join('\n'),
    ),
    run.question,
    run.stage === 'waiting' && run.replyMode === 'revision' &&
      '请用 show ' + run.id + ' --json 核对输入和判据。用 continue ' + run.id + ' --confirm-criteria 确认沿用或同时传入修订。',
    run.conclusion,
    run.error,
    run.operationPermissions &&
      '操作许可  ' +
      [
        `隔离试用/工作台=${run.operationPermissions.isolatedUse.allowed ? '允许' : '受限'}`,
        `自用下载=${run.operationPermissions.selfDownload.allowed ? '允许' : '受限'}`,
        `只读报告=${run.operationPermissions.reportDownload.allowed ? '允许' : '受限'}`,
        `项目选用=${run.operationPermissions.selectForProject.allowed ? '允许' : '受限'}`,
        `项目分享=${run.operationPermissions.shareProject.allowed ? '允许' : '受限'}`,
        `公开发布=${run.operationPermissions.releasePublic.allowed ? '允许' : '受限'}`,
        `内部重判=${run.operationPermissions.regrade.allowed ? '允许' : '受限'}`,
      ].join(' | '),
    run.userVerification &&
      `用户核验结果  状态=${run.userVerification.status} 必检通过=${run.userVerification.mandatoryPassed} 失败=${run.userVerification.mandatoryFailed} 未测=${run.userVerification.mandatoryUnmeasured}` +
      (run.userVerification.constraintReason ? '  ' + run.userVerification.constraintReason : ''),
    ...(run.opinions?.length
      ? run.opinions.map((op) => {
          const validityLabel =
            op.validity === 'valid'
              ? '有效'
              : op.validity === 'superseded'
                ? `已被替代(${op.supersededBy ?? ''})`
                : op.validity === 'invalidated'
                  ? '已失效'
                  : op.validity === 'pending_review'
                    ? '待核实'
                    : '访问受限'
          const meta = [
            op.id,
            op.author,
            op.purpose,
            op.action || op.decision,
            op.condition ? `条件:${op.condition}` : '',
            op.supersedes ? `更正:${op.supersedes}` : '',
            op.rebuts ? `反驳:${op.rebuts}` : '',
            `状态:${validityLabel}`,
          ]
            .filter(Boolean)
            .join(' | ')
          const body = op.text || op.validityReason || ''
          const suffix = op.text && op.validityReason ? `（${op.validityReason}）` : ''
          return `意见  [${meta}]  ${body}${suffix}`
        })
      : (run.opinionRevisions ?? []).map(
          (rev) => `意见更正  ${rev.author}${rev.decision ? ' -> ' + rev.decision : ''}  依据：${rev.basis}`,
        )),
    ...(run.acceptance && 'field' in run.acceptance && run.acceptance.field?.report?.disputes?.length
      ? run.acceptance.field.report.disputes.map((d) =>
          [
            d.ungraded ? '未判定补充' : '判分分歧',
            d.cite ?? `#${d.link.comparison}`,
            d.criterion ? `判项:${d.criterion}` : '',
            d.reason ?? '',
          ]
            .filter(Boolean)
            .join('  '),
        )
      : []),
    ...(run.limitations ?? []),
    ...(run.manualRegrades ?? []).map(
      (entry) =>
        '单独复评 #' +
        entry.id +
        '  案例 ' +
        entry.comparison +
        '  ' +
        [entry.originalVerdict?.status, entry.candidateVerdict?.status].filter(Boolean).join(' / ') +
        '  ' +
        entry.reason,
    ),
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

async function readInput<T extends object = Draft>(path: string): Promise<T> {
  try {
    const value = JSON.parse(path === '-' ? await text(process.stdin) : await readFile(path, 'utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {
    /* Never print a malformed input or parser context. */
  }
  throw new CliError('请提供可读取的 UTF-8 JSON 请求对象。')
}

function retained({ hasScoring, ...row }: AcceptanceCase): AcceptanceCase {
  return hasScoring ? { ...row, reuseScoring: true } : row
}

async function submit(options: Options, parentId?: string) {
  if ([options.input, options.scoring, options['file-task']].filter((path) => path === '-').length > 1)
    throw new CliError('请求、文件任务和评分方案只能有一个从标准输入读取。')
  const draft = options.input === undefined ? {} : await readInput(options.input)
  const { answer = options.answer, ...body } = draft
  if (options.scoring !== undefined) body.scoring = await readInput<ScoringPlan>(options.scoring)
  if (options['file-task'] !== undefined)
    body.fileTask = await readInput<NonNullable<StartRequest['fileTask']>>(options['file-task'])
  for (const key of ['goal', 'trial', 'expected', 'reference', 'exact', 'harness', 'policy'] as const) {
    if (options[key] !== undefined) Object.assign(body, { [key]: options[key] })
  }
  if (options['daily-request'] !== undefined) body.dailyRequest = options['daily-request']
  if (options['delivery-review']) body.deliveryReview = true
  const goalOutbound = parseToggle(options['goal-allow-outbound-search'], 'goal-allow-outbound-search')
  if (goalOutbound !== undefined) body.goalAllowOutboundSearch = goalOutbound
  if (options['validation-purpose'] !== undefined) {
    if (!isMaterialPurpose(options['validation-purpose']))
      throw new CliError('材料用途仅支持 development 或 user_only。')
    body.validationPurpose = options['validation-purpose']
  }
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
    (!parentId || body.goal !== undefined || typeof answer !== 'string' || !answer.trim())
  )
    throw new CliError('答复仅适用于 continue，请提供非空内容并省略 goal。')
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
    if (answer !== undefined && (previous.stage !== 'waiting' || !previous.question))
      throw new CliError('该版本没有待答复的问题。')
    const reviewing = previous.stage === 'waiting' && previous.replyMode === 'revision'
    if (!confirmed && reviewing)
      throw new CliError('请先用 show 核对试用及验收要求，编辑后加 --confirm-criteria 开始。')
    if (!confirmed && answer !== undefined) {
      // Use the same durable reply as Console. Only the service can tell a
      // user-supplied input from an example generated during the run.
      if (options.baseline !== undefined || Object.keys(body).some(key => key !== 'operationId' && key !== 'parentId'))
        throw new CliError('如需在答复时修改输入或设置，请核对原判据后加 --confirm-criteria。')
      const operationId = body.operationId
      console.error('operationId=' + clean(operationId))
      const replied = await query<Run>(runPath(parentId) + '/messages', { operationId, text: answer })
      return replied.conversation?.nextRunId ? query<Run>(runPath(replied.conversation.nextRunId)) : replied
    }
    body.parentId = parentId
    if (options.baseline !== undefined) {
      body.baselineId = options.baseline === 'bare' ? null : options.baseline
    } else if (answer === undefined && !confirmed && !body.omitSkill && !body.variant && body.baselineId === undefined) {
      const resolved = resolveDefaultBaseline(previous, body.harness, body.harnessVersion, body.reuseSkill)
      if (resolved.baselineId) body.baselineId = resolved.baselineId
      else if (resolved.incompatibleReason && !resolved.isBareSelection) {
        console.error('提示：' + clean(resolved.incompatibleReason))
      }
    }
    body.goal ??= previous.goal
    body.reference ??= previous.reference
    body.dailyRequest ??= previous.dailyRequest
    if (body.trial === undefined && !body.fileTask) {
      body.trial = previous.trial
      body.fileTask = previous.fileTask
      if (body.expected === undefined && !body.scoring) {
        body.expected = previous.expected
        body.exact ??= previous.exact
        if (previous.hasScoring && !body.exact) body.reuseScoring ??= true
      }
    }
    if (confirmed) {
      if (answer !== undefined) {
        const trimmed = answer.trim()
        const carriedInMessages = Boolean(
          previous.conversation?.messages?.some(
            (m) => m.text.trim() === trimmed && (m.runId === previous.id || m.state === 'applied'),
          ),
        )
        if (!carriedInMessages) {
          const baseGoal = previous.goal.replace(/\n\n用户补充[^\n]*\n[\s\S]*$/u, '').trim() || previous.goal
          const questionPart =
            previous.replyMode === 'revision' ? undefined : previous.question?.trim() || undefined
          body.goal = [baseGoal, questionPart, trimmed].filter(Boolean).join('\n\n')
        }
      }
      body.policy ??= previous.policy
      body.deliveryReview ??= previous.deliveryReview
      if (answer !== undefined && body.goal !== previous.goal) body.goalAllowOutboundSearch = false
      else if (body.goal === previous.goal && body.goalAllowOutboundSearch === undefined && previous.goalAllowOutboundSearch !== undefined) {
        body.goalAllowOutboundSearch = previous.goalAllowOutboundSearch
      }
      if (!options.baseline && body.baselineId === undefined) body.baselineId = previous.baselineId
      if (!body.validation && !body.materialGroups && body.policy !== 'trial') {
        if (previous.validation) {
          body.validation = retained(previous.validation)
          body.additionalValidations ??= previous.additionalValidations?.map(retained)
          if (!body.validationPurpose && previous.validationPurpose) {
            body.validationPurpose = previous.validationPurpose
          }
        } else {
          const rebuiltGroups: NonNullable<StartRequest['materialGroups']> = []
          const seenGroups = new Set<string>()
          for (const group of previous.materialGroups ?? []) {
            if (group.revokedAt !== undefined || group.purpose !== 'development') continue
            seenGroups.add(group.id)
            const cases = (previous.developmentCases ?? [])
              .filter((entry) => entry.groupId === group.id && !entry.sharedFromUserVerification)
              .map((entry) => retained(entry.case))
            if (group.id === 'development-inputs' && !cases.length && !group.allowOutboundSearch && group.allowDistribution) {
              continue
            }
            rebuiltGroups.push({
              id: group.id,
              label: group.label,
              purpose: 'development',
              mandatory: group.mandatory,
              allowOutboundSearch: group.allowOutboundSearch,
              allowDistribution: group.allowDistribution,
              ...(cases.length && { cases }),
            })
          }
          const orphanByGroup = new Map<string, AcceptanceCase[]>()
          for (const entry of previous.developmentCases ?? []) {
            if (entry.sharedFromUserVerification || seenGroups.has(entry.groupId)) continue
            const group = previous.materialGroups?.find((g) => g.id === entry.groupId)
            if (group?.revokedAt !== undefined || group?.purpose === 'user_only') continue
            const list = orphanByGroup.get(entry.groupId) ?? []
            list.push(retained(entry.case))
            orphanByGroup.set(entry.groupId, list)
          }
          for (const [groupId, cases] of orphanByGroup) {
            rebuiltGroups.push({
              id: groupId,
              purpose: 'development',
              allowOutboundSearch: false,
              allowDistribution: false,
              cases,
            })
          }
          if (rebuiltGroups.length) body.materialGroups = rebuiltGroups
        }
      }
    }
  }
  if (typeof body.goal !== 'string' || !body.goal.trim())
    throw new CliError('请用 --goal 或 --input 提供需求。')
  // Make a lost POST response recoverable even if stdout never receives a run.
  console.error('operationId=' + body.operationId)
  return query<Run>('/runs', body)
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

const controls = { pause: 'pause', resume: 'resume', stop: 'cancel', select: 'activate' } as const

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
    events: new Set(['json']),
    pause: new Set(['json']),
    resume: new Set(['json', 'follow']),
    stop: new Set(['json']),
    select: new Set(['json', 'bare', 'expected-selection', 'expected-sha256']),
    download: new Set(['json', 'format']),
    message: new Set(['json', 'operation-id', 'allow-outbound-search', 'background']),
    regrade: new Set(['json', 'input', 'operation-id']),
    'restrict-outbound': new Set(['json', 'remote-model', 'tool-network', 'hosted-search', 'allow-widen']),
    'revoke-material': new Set(['json', 'group', 'reason']),
    'share-verification': new Set(['json', 'cases', 'include-result', 'note']),
    'block-publish': new Set(['json', 'reason']),
    'add-opinion': new Set(['json', 'decision', 'basis', 'author', 'supersedes', 'rebuts', 'area', 'target', 'action', 'condition']),
    'regrade-scoped': new Set(['json', 'input', 'operation-id']),
    'user-verification': new Set(['json', 'run']),
  }
  const expectedCount =
    command === 'restrict-outbound'
      ? positionals.length === 1 || positionals.length === 2
      : ['doctor', 'status', 'list', 'start'].includes(command)
        ? positionals.length === 1
        : ['download', 'message'].includes(command)
          ? positionals.length === 3
          : positionals.length === 2
  const allowedFlags = allowedByCommand[command]
  const invalidFlag = creating
    ? ['bare', 'project', 'format', 'expected-selection', 'expected-sha256', 'group', 'cases', 'include-result', 'reason', 'note', 'decision', 'basis', 'author', 'supersedes', 'rebuts', 'area', 'target', 'action', 'condition', 'allow-widen', 'remote-model', 'tool-network', 'hosted-search', 'allow-outbound-search', 'background', 'run'].some(
        (key) => key in values,
      )
    : !allowedFlags || Object.keys(values).some((key) => !allowedFlags.has(key))
  if (!expectedCount || invalidFlag)
    throw new CliError('命令参数不匹配，请用 --help 查看用法。')
  if (command === 'doctor') return doctor(values.json)
  if (command === 'status') {
    const status = await query<Status & { outboundPolicy?: OutboundPolicy; formatVersion?: number }>('/status')
    const extra = status.outboundPolicy
      ? `\n外发策略  远端模型=${status.outboundPolicy.remoteModel ? '允许' : '禁止'} 联网检索=${status.outboundPolicy.toolNetwork ? '允许' : '禁止'} 托管搜索=${status.outboundPolicy.hostedSearch ? '允许' : '禁止'}`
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
    const receipt = await download(id, file, format)
    const lines = [
      `已保存 ${file}（格式=${receipt.format}，SHA-256=${receipt.sha256}）`,
      ...(receipt.scope?.restricted ? ['注意：该交付包存在生效的补验或发布限制。'] : []),
      ...(receipt.scope?.limitations ?? []).map((item) => '限制  ' + item),
    ]
    return print({ id, file, ...receipt }, lines.join('\n'), values.json)
  }
  if (command === 'events') return follow(id, values.json)
  if (command === 'restrict-outbound') {
    const patch: Partial<OutboundPolicy> = {}
    const rm = parseToggle(values['remote-model'], 'remote-model')
    const tn = parseToggle(values['tool-network'], 'tool-network')
    const hs = parseToggle(values['hosted-search'], 'hosted-search')
    if (rm !== undefined) patch.remoteModel = rm
    if (tn !== undefined) patch.toolNetwork = tn
    if (hs !== undefined) patch.hostedSearch = hs
    if (!Object.keys(patch).length)
      throw new CliError('请至少指定一项外发控制（--remote-model、--tool-network 或 --hosted-search）。')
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
      `已更新服务级外发策略：远端模型=${result.outboundPolicy.remoteModel ? '允许' : '禁止'} 联网检索=${result.outboundPolicy.toolNetwork ? '允许' : '禁止'} 托管搜索=${result.outboundPolicy.hostedSearch ? '允许' : '禁止'}`,
      values.json,
    )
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
  if (command === 'share-verification') {
    const caseIds = (values.cases ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    if (!caseIds.length) throw new CliError('请用 --cases 指定至少一条要显式分享的核验案例编号（逗号分隔）。')
    const updated = await query<Run>(runPath(id) + '/controls', {
      action: 'share_user_cases',
      caseIds,
      ...(values['include-result'] && { includeResult: true }),
      ...(values.note?.trim() && { note: values.note.trim() }),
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
    const decision = values.decision
    if (decision !== undefined && !['adopt', 'keep', 'alternatives', 'no_selection', 'clarify'].includes(decision)) {
      throw new CliError('选项 --decision 仅支持 adopt、keep、alternatives、no_selection 或 clarify。')
    }
    if (!values.basis?.trim()) throw new CliError('请用 --basis 说明意见依据。')
    const author = values.author ?? 'user'
    if (!['planner', 'reviewer', 'user', 'service'].includes(author)) {
      throw new CliError('选项 --author 仅支持 planner、reviewer、user 或 service。')
    }
    if (
      values.area !== undefined &&
      !['batch', 'reuse', 'replacement', 'permission', 'selection', 'note'].includes(values.area)
    ) {
      throw new CliError('选项 --area 仅支持 batch、reuse、replacement、permission、selection 或 note。')
    }
    if (
      values.action !== undefined &&
      !['trial', 'use', 'avoid', 'replace', 'retain', 'split', 'defer'].includes(values.action)
    ) {
      throw new CliError('选项 --action 仅支持 trial、use、avoid、replace、retain、split 或 defer。')
    }
    let target: Record<string, unknown> | undefined
    if (values.target !== undefined) {
      if (values.target === 'candidate') target = { kind: 'candidate', side: 'candidate' }
      else if (values.target === 'baseline') target = { kind: 'baseline', side: 'original' }
      else if (values.target === 'comparison') target = { kind: 'comparison', sides: ['candidate', 'original'] }
      else if (values.target === 'run') target = { kind: 'run' }
      else throw new CliError('选项 --target 仅支持 candidate、baseline、comparison 或 run。')
    }
    const payload: Record<string, unknown> = {
      author,
      basis: values.basis.trim(),
      ...(decision !== undefined && { decision }),
      ...(values.supersedes?.trim() && { supersedes: values.supersedes.trim() }),
      ...(values.rebuts?.trim() && { rebuts: values.rebuts.trim() }),
      ...(values.area && { area: values.area }),
      ...(target && { target }),
      ...(values.action && { action: values.action }),
      ...(values.condition?.trim() && { condition: values.condition.trim() }),
    }
    const result = await query<{ revision: unknown; run: Run }>(runPath(id) + '/opinions', payload)
    return print(result, details(result.run), values.json)
  }
  if (command === 'regrade-scoped') {
    const path = runPath(id) + '/regrade-scoped'
    if (!values.input && !values['operation-id']) {
      throw new CliError('请用 --input 提供包含 comparisons、reason 和 scoring 的 JSON，或用 --operation-id 查询回执。')
    }
    const body = values.input
      ? await readInput<{ operationId?: string; comparisons: number[]; reason: string; scoring: ScoringPlan }>(
          values.input,
        )
      : undefined
    if (body?.operationId && values['operation-id'] && values['operation-id'] !== body.operationId) {
      throw new CliError('范围重判操作编号不一致。')
    }
    const operationId = values['operation-id'] ?? body?.operationId ?? randomUUID()
    if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(operationId)) {
      throw new CliError('范围重判操作编号必须为 UUID。')
    }
    console.error('operationId=' + operationId)
    const result = await query<{
      operationId?: string
      complete: boolean
      suspended: boolean
      updatedIndices: number[]
      failedIndices: { index: number; reason: string }[]
      gaps: string[]
      run: Run
    }>(body ? path : path + '/' + operationId, body && { ...body, operationId })
    const msg =
      `范围重判完成  成功 ${result.updatedIndices.length} 项，失败 ${result.failedIndices.length} 项` +
      (result.suspended ? '（已保存已完成项并暂缓未完成范围）' : '')
    return print(result, msg + '\n' + details(result.run), values.json)
  }
  if (command === 'user-verification') {
    if (values.run) {
      const result = await query<{ report: UserVerificationReport; run: Run }>(runPath(id) + '/user-verification', {})
      return print(result, details(result.run), values.json)
    }
    const result = await query<{ report: UserVerificationReport | null; caseCount: number }>(
      runPath(id) + '/user-verification',
    )
    const msg = result.report
      ? `用户核验结果  状态=${result.report.status} 必检通过=${result.report.mandatoryPassed} 失败=${result.report.mandatoryFailed} 未测=${result.report.mandatoryUnmeasured}` +
        (result.report.constraintReason ? '\n' + result.report.constraintReason : '')
      : `已登记 ${result.caseCount} 条仅供用户核验材料，尚未执行。可使用 user-verification ${id} --run 执行。`
    return print(result, msg, values.json)
  }
  if (command === 'regrade') {
    const path = runPath(id) + '/regrade'
    if (!values.input && !values['operation-id']) throw new CliError('请提供复评请求或指定要查询的操作编号。')
    const body = values.input
      ? await readInput<{ comparison: number; reason: string; scoring: ScoringPlan; operationId?: string }>(
          values.input,
        )
      : undefined
    if (body?.operationId && values['operation-id'] && values['operation-id'] !== body.operationId)
      throw new CliError('复评操作编号不一致。')
    const operationId = values['operation-id'] ?? body?.operationId ?? randomUUID()
    if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(operationId))
      throw new CliError('复评操作编号必须为 UUID。')
    console.error('operationId=' + operationId)
    const row = await query<Comparison & { manualRegrade?: { comparison: number } }>(
      body ? path : path + '/' + operationId,
      body && { ...body, operationId },
    )
    const lines = [
      '公开案例 ' + (body?.comparison ?? row.manualRegrade?.comparison) + ' 复评，原始记录保持不变。',
    ]
    for (const [name, verdict] of [
      ['原版', row.originalVerdict],
      ['候选', row.candidateVerdict],
    ] as const) {
      if (!verdict) continue
      lines.push(name + '  ' + verdict.status + '  ' + verdict.reason)
      for (const { metric } of verdict.findings ?? []) {
        if (metric) lines.push('  ' + metric.name + '  ' + metric.value + ' ' + metric.unit)
      }
    }
    return print(row, lines.join('\n'), values.json)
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
    run = await query<Run>(runPath(id) + '/messages', payload)
  } else if (command === 'show') run = await query<Run>(runPath(id))
  else if (Object.hasOwn(controls, command)) {
    const body: Record<string, unknown> = {}
    if (command === 'select') {
      if (values.bare) body.bare = true
      if (values['expected-selection'] !== undefined) {
        body.expectedSelection = values['expected-selection'] === 'none' ? null : values['expected-selection']
      } else {
        const current = await query<Run>(runPath(id))
        body.expectedSelection = current.projectSelection?.id ?? null
        if (values['expected-sha256'] === undefined && current.delivery?.archiveSha256) {
          body.expectedArchiveSha256 = current.delivery.archiveSha256
        }
      }
      if (values['expected-sha256'] !== undefined) body.expectedArchiveSha256 = values['expected-sha256']
    }
    run = await query<Run>(runPath(id) + '/' + controls[command as keyof typeof controls], body)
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
