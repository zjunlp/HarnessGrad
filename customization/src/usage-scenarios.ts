import { hash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Check, EvaluationProtocol, FileTask, Run } from '../contract.ts'
import { effectiveFileTask } from './file-contract.ts'
import { conditionTitle, type AcceptanceCondition } from './acceptance-contract.ts'
import { usesDailyRequest } from './case-identity.ts'
import type { UsageScenario } from './evidence-report-contract.ts'
import { privateContent } from './planner-data.ts'
import { SubmissionIssue } from './planner.ts'
import { knowledgeInstructions, knowledgeSources, validQuote } from './protocol.ts'

const text = { type: 'string', minLength: 1 }
export const scenarioSchema = {
  type: 'array', minItems: 1,
  description: '日常请求固定或比示例简短时登记。按实际工作方式区分多个场景。只描述公开条件，不要填写答案、判据或私有材料。',
  items: { type: 'object', additionalProperties: false, required: ['request'],
    properties: {
      request: { ...text, description: '日常交给底座的原话。若用户明确给出则原样截取，不扩写。' },
      source: { type: 'string', enum: ['agent', 'goal'], description: '仅在用户目标明确给出这句日常原话时填 goal。其他拟议场景默认 agent。用户专门提交的日常请求由程序记录。' },
      materials: { ...text, description: '随每次请求提供的文件和信息。' },
      capabilities: { ...text, description: '可用的环境和工具，不代替用户指定操作。' },
      retained: { ...text, description: '应由定制成果提供哪些能力或知识，不会作为答题提示。' },
      knowledge: { type: 'string', enum: knowledgeSources, description: knowledgeInstructions },
      knowledgeEvidence: {
        type: 'object', additionalProperties: false, required: ['source', 'quote'],
        description: '只有用户明确说明日常资料来源时填写。引用足以核对这一约定的原文，不能仅引用请求用语。',
        properties: { source: { type: 'string', enum: ['goal', 'reference'] }, quote: text },
      },
    } },
}

function definition(run: Run, request: string, declared?: 'agent' | 'goal', materials = '', capabilities = '', retained = '',
  knowledge?: UsageScenario['knowledge'], knowledgeEvidence?: UsageScenario['knowledgeEvidence']): UsageScenario {
  const source = run.dailyRequest === request ? 'user' : declared ?? 'agent'
  const revision = run.conversation?.revision ?? 1
  const id = hash('sha256', JSON.stringify([run.projectId ?? run.id, request]))
  const version = hash('sha256', JSON.stringify([id, revision, run.goal, source, materials, capabilities, retained, knowledge, knowledgeEvidence]))
  return { id, version, revision, source, request, materials, capabilities, retained,
    ...(knowledge && { knowledge }), ...(knowledgeEvidence && { knowledgeEvidence }) }
}

// A reviewer may independently identify a request from the user's words.
// These additions stay in validation until the review is released.
export function validationScenarios(run: Run) {
  const items = [...(run.usageScenarios ?? [])]
  for (const { dailyRequest } of run.acceptance?.conditions ?? []) {
    if (dailyRequest && !items.some(item => item.request === dailyRequest))
      items.push(definition(run, dailyRequest, validQuote(run.goal, dailyRequest) ? 'goal' : 'agent'))
  }
  return items
}

// Append immutable definitions; a new project revision does not rewrite earlier observations.
export function declareScenarios(run: Run, raw: unknown, key: string) {
  if (!Array.isArray(raw) || !raw.length || privateContent(raw, key))
    throw new SubmissionIssue('请列出公开的日常请求，不要填写凭据。')
  const existing = run.usageScenarios ?? []
  const scenarios = [...existing]
  for (const entry of raw) {
    if (!entry || typeof entry.request !== 'string' || !entry.request.trim() ||
        !entry.request.isWellFormed() || entry.request.includes('\0'))
      throw new SubmissionIssue('请提供有效的日常请求原文。')
    const { request, materials = '', capabilities = '', retained = '' } = entry
    if (![materials, capabilities, retained].every(v => typeof v === 'string'))
      throw new SubmissionIssue('请用文字说明日常材料、工具和应掌握的能力。')
    const { knowledge, knowledgeEvidence: evidence, source } = entry
    if (source !== undefined && source !== 'agent' && (source !== 'goal' || !validQuote(run.goal, request)))
      throw new SubmissionIssue('日常请求来源请填 agent 或用 goal 引用目标中的原话。')
    if (knowledge !== undefined && !knowledgeSources.includes(knowledge))
      throw new SubmissionIssue('请说明日常知识来源，尚不确定时填 unknown。')
    if (evidence !== undefined && (!knowledge || knowledge === 'unknown' || !evidence ||
        !['goal', 'reference'].includes(evidence.source) ||
        !validQuote(evidence.source === 'goal' ? run.goal : run.reference, evidence.quote)))
      throw new SubmissionIssue('请用 knowledgeEvidence 引用说明日常资料来源的用户原文，无法定位时省略依据。')
    const item = definition(run, request, source, materials, capabilities, retained, knowledge,
      evidence && { source: evidence.source, quote: evidence.quote })
    const { id, version } = item
    const saved = scenarios.find(s => s.id === id)
    if (saved?.version === version) continue
    if (run.acceptance || run.comparisons?.length)
      throw new SubmissionIssue('试用或验收已经开始，保留本轮的场景定义。修改需求请另开版本。')
    if (saved) scenarios[scenarios.indexOf(saved)] = item
    else scenarios.push(item)
  }
  run.usageScenarios = scenarios
}

export function scenarioContext(run: Run) {
  const scenes = run.usageScenarios ?? []
  return scenes.length ? {
    usageScenarios: scenes.map(({ request, source, materials, capabilities, retained, knowledge, knowledgeEvidence }) =>
      ({ request, source, materials, capabilities, retained, ...(knowledge && { knowledge }),
        ...(knowledgeEvidence && { knowledgeEvidence }) })),
  } : {}
}

// A matching daily request supplies a default. Explicit instructions still
// bind even on that exact prompt, and can't certify unassisted behavior.
function scenarioFiles(task: FileTask | undefined, daily: boolean) {
  return daily && task && !task.actorView ? { ...task, actorView: 'daily' as const } : task
}

export function sameFileAgreement(a: FileTask | undefined, b: FileTask | undefined, daily: boolean) {
  return isDeepStrictEqual(effectiveFileTask(scenarioFiles(a, daily)), effectiveFileTask(scenarioFiles(b, daily)))
}

// Never rewrite a supplied task to make it resemble a production request.
// Only the exact registered request can attest to that particular scenario.
export function scenarioCheck(run: Run, check: Check, validation = false): Check {
  const scene = (validation ? validationScenarios(run) : run.usageScenarios)?.find(s => s.request === check.prompt)
  const daily = !!scene || run.dailyRequest === check.prompt || check.protocol?.dailyRequest === check.prompt
  const { scenarioVersion: _, ...task } = check
  return {
    ...task,
    ...(scene && { scenarioVersion: scene.version }),
    ...(task.fileTask && { fileTask: scenarioFiles(task.fileTask, daily) }),
  }
}

export { usesDailyRequest }

// Testing the right prompt can still measure only an unrelated behavior.
// Keep the released report and selection on the same proof rule.
export function triggerMeasured(
  request: string, conditions: AcceptanceCondition[] | undefined, titles: string[] | undefined, required: boolean,
) {
  const bound = conditions?.filter(c => c.kind === 'behavior' && c.dailyRequest === request)
  return bound?.length ? bound.some(c => titles?.includes(conditionTitle(c))) : !required
}

export function scenarioProtocol(run: Run, request?: string, authored?: EvaluationProtocol): EvaluationProtocol | undefined {
  const dailyRequest = request ?? run.dailyRequest ??
    (run.usageScenarios?.length === 1 ? run.usageScenarios[0].request : undefined)
  const current = authored ?? run.protocol
  const requirements = run.interpretation?.requirements
  // Attach a snapshot to the next case. Correcting an interpretation never
  // mutates a check that has already been prepared or graded.
  const prior: EvaluationProtocol | undefined = requirements === undefined ? current : {
    scenario: 'unknown', basis: 'inferred', information: '日常资料来源未确定。',
    ...current, requirements, interpretationVersion: run.interpretation!.version,
  }
  if (!dailyRequest) return prior
  const scene = run.usageScenarios?.find(s => s.request === dailyRequest)
  // Only the material agreement is request-specific. Keep project obligations
  // when the reviewer asks about a different daily request.
  const common = { requirements: prior?.requirements ?? [],
    ...(prior?.interpretationVersion && { interpretationVersion: prior.interpretationVersion }) }
  const same = prior && (!prior.dailyRequest || prior.dailyRequest === dailyRequest)
  if (same && prior.scenario !== 'unknown' && (!scene?.knowledge || scene.knowledge === 'unknown'))
    return { ...prior, dailyRequest }
  const evidence = scene?.knowledgeEvidence
  // A direct source takes priority over an inference. Two conflicting
  // interpretations of equal standing need an explicit resolution.
  const explicit = same && prior.basis === 'explicit' && !!prior.scenarioEvidence
  if (explicit && !evidence) return { ...prior, dailyRequest }
  if (same && scene?.knowledge && scene.knowledge !== 'unknown' && prior.scenario !== 'unknown' &&
      prior.scenario !== scene.knowledge && (!!explicit === !!evidence))
    throw new SubmissionIssue('出题与日常场景的资料约定冲突，请对照用户原文重新核对。')
  return {
    ...common,
    dailyRequest,
    scenario: scene?.knowledge ?? 'unknown',
    basis: evidence ? 'explicit' : 'inferred',
    ...(evidence && { scenarioEvidence: evidence }),
    information: [
      scene?.materials && '随题材料为' + scene.materials,
      scene?.capabilities && '可用能力为' + scene.capabilities,
      scene?.retained && '定制成果应提供' + scene.retained,
    ].filter(Boolean).join('\n') || evidence?.quote || (same && prior.information) || '日常资料来源未确定。',
  }
}
