import { customizationTimeoutMs } from './resource-limits.ts'
import { createHash } from 'node:crypto'
import { privateContent } from './planner-data.ts'
import { plannerLimits } from './planner-model.ts'
import { searchStatus } from './search-config.ts'
import { wireApi, type WireApi } from './native-search.ts'
import { isThinkingLevel, thinkingLevels, type ThinkingLevel } from './thinking.ts'
import { answerRuntimes, type AnswerRuntimes } from './answer-runtimes.ts'
import { actorWires, HARNESSES, harnessName, supportsActorWire, type ActorWires, type Harness } from './harness.ts'
import { resolveSdk, piVersion } from './planner-sdk.ts'
import { searchSkills } from './catalog.ts'
import type { Status } from '../contract.ts'

export type Model = {
  wireApi?: WireApi
  contextWindow?: number
  maxTokens?: number
  model: string
  baseUrl: string
  apiKey: string
  thinkingLevel?: ThinkingLevel
}
export type Runtime = Partial<AnswerRuntimes> & {
  planner: Model
  actor: Model
  grader?: Model
  status: Status
  modelRoute?: string
  timeoutMs?: number
}

export function modelKeys({ planner, actor, grader }: Runtime) {
  return [planner.apiKey, actor.apiKey, ...(grader ? [grader.apiKey] : [])]
}

export const example = {
  goal: '给青岚书店定制一个 R8 客服工单分流助手。\n收到补寄、自取、转寄工单时，分别给出店内代码 E4、L2、J7。凡标有“需复核”的工单，优先分到 Z9。其他情况回复“待确认”。\n按输入顺序每行输出“工单号 分流码”，保留前导零，别加说明。',
  trial:
    '请按青岚书店 R8 规则分流下面的工单，每行输出“工单号 分流码”。如果找不到本店规则，分流码填“未知”。\n0042 补寄\n1035 转寄，需复核\n8016 自取',
}

function model(prefix: string, env: NodeJS.ProcessEnv): Model {
  const val = (key: string) => env[prefix + key]?.trim() ?? ''
  const level = val('THINKING_LEVEL') || 'default'
  return {
    model: val('MODEL'),
    baseUrl: val('BASE_URL').replace(/\/+$/, ''),
    apiKey: val('API_KEY'),
    // Keep an invalid launch setting distinguishable from a deliberate default
    // without ever putting an arbitrary environment string into the response.
    thinkingLevel: isThinkingLevel(level) ? level : undefined,
  }
}

// The actor's harness is selected per run. A saved setting may be valid for
// just one of its protocols. A probe or an actual run checks its own wire.
export function supportsThinking(
  model: string,
  level: unknown,
  wire: WireApi | '' | 'actor',
): level is ThinkingLevel {
  if (!isThinkingLevel(level)) return false
  return wire === 'actor'
    ? thinkingLevels(model, 'openai-completions').includes(level) ||
        thinkingLevels(model, 'openai-responses').includes(level)
    : thinkingLevels(model, wire).includes(level)
}

export function actorWireKey(id: Harness) {
  return 'HG_CUSTOMIZATION_ACTOR_' + id.toUpperCase().replaceAll('-', '_') + '_WIRE_API'
}

// Do not pass an arbitrary launch value to the browser or interpret a broken
// override as a request to use the adapter default.
export function actorWireSettings(env: NodeJS.ProcessEnv) {
  const wireApis: ActorWires = {}
  const invalidWireApis: Harness[] = []
  for (const id of HARNESSES) {
    const value = env[actorWireKey(id)]?.trim()
    if (value === undefined) continue
    if (supportsActorWire(id, value)) wireApis[id] = value
    else invalidWireApis.push(id)
  }
  return { wireApis, invalidWireApis }
}

export const graderKeys = ['MODEL', 'BASE_URL', 'API_KEY', 'THINKING_LEVEL', 'WIRE_API']
  .map(key => 'HG_CUSTOMIZATION_GRADER_' + key)

export function configuredModels(env: NodeJS.ProcessEnv) {
  const planner = model('HG_CUSTOMIZATION_', env)
  Object.assign(planner, plannerLimits(env))
  planner.wireApi = wireApi(env.HG_CUSTOMIZATION_PI_WIRE_API)
  // A partial independent configuration must not borrow a credential or
  // silently send the grading request to the planner.
  const grader = graderKeys.some(key => env[key]?.trim()) ? model('HG_CUSTOMIZATION_GRADER_', env) : undefined
  if (grader) grader.wireApi = wireApi(env.HG_CUSTOMIZATION_GRADER_WIRE_API)
  return { planner, grader, actor: model('HG_CUSTOMIZATION_ACTOR_', env) }
}

export function configuration(env: NodeJS.ProcessEnv = process.env): Runtime {
  const { planner, grader, actor } = configuredModels(env)
  const { wireApis, invalidWireApis } = actorWireSettings(env)
  const missing: string[] = []
  for (const id of invalidWireApis) missing.push(harnessName(id) + ' 支持的答题协议')
  for (const [label, cfg, wire] of [
    ['定制模型', planner, planner.wireApi],
    ['答题模型', actor, 'actor'],
    ['评分模型', grader, grader?.wireApi],
  ] as const) {
    if (!cfg) continue
    if (!wire) missing.push(label + '请求协议（openai-completions 或 openai-responses）')
    if (!supportsThinking(cfg.model, cfg.thinkingLevel, wire ?? '')) missing.push(label + '支持的思考强度')
    if (
      !cfg.model ||
      !cfg.baseUrl ||
      !cfg.apiKey ||
      [planner.apiKey, actor.apiKey, grader?.apiKey, env.HG_CUSTOMIZATION_SEARCH_API_KEY].some((key) =>
        privateContent(cfg.model, key),
      ) ||
      /^(?:sk-|github_pat_|gh[pousr]_|Bearer\s+)/i.test(cfg.model)
    ) {
      missing.push(label)
      cfg.model = ''
    }
  }
  const { binaries, launchers } = answerRuntimes()
  const harnesses = HARNESSES
    .filter((id) => binaries[id].size)
    .map((id) => {
      const supported = actorWires(id)
      const first = wireApis[id] ?? supported[0]
      return {
        id, versions: [...binaries[id].keys()],
        ...(supported.length > 1 && { wireApis: [first, ...supported.filter(wire => wire !== first)] }),
      }
    })
  if (!harnesses.length) missing.push('可用的答题底座和 Bubblewrap')
  try {
    resolveSdk()
  } catch {
    missing.push('Pi ' + piVersion)
  }
  const status: Status = {
    mode: 'live',
    search: searchStatus(env),
    available: !missing.length,
    example,
    harnesses,
    catalog: searchSkills(''),
    planner: planner.model,
    actor: actor.model,
    plannerThinkingLevel: planner.thinkingLevel,
    actorThinkingLevel: actor.thinkingLevel,
    ...(grader && { grader: grader.model, graderThinkingLevel: grader.thinkingLevel }),
  }
  if (missing.length) status.problem = '请在定制设置中配置' + missing.join('、')
  const timeoutMs = customizationTimeoutMs()
  // Model names alone do not identify an endpoint. Keep private addresses and
  // rotatable credentials out of run records and calculate this once per config.
  const modelRoute = createHash('sha256')
    .update(JSON.stringify([
      planner.baseUrl, planner.wireApi, actor.baseUrl,
      ...(planner.contextWindow || planner.maxTokens ? [planner.contextWindow, planner.maxTokens] : []),
      ...(grader ? [grader.baseUrl, grader.wireApi] : []),
    ]))
    .digest('hex')
  return { planner, grader, actor, status, timeoutMs, binaries, launchers, modelRoute }
}
