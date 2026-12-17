import { createHash } from 'node:crypto'
import { privateContent } from './planner-data.ts'
import { searchStatus } from './search-config.ts'
import { wireApi, type WireApi } from './native-search.ts'
import { isThinkingLevel, thinkingLevels, type ThinkingLevel } from './thinking.ts'
import { answerRuntimes, type AnswerRuntimes } from './answer-runtimes.ts'
import { HARNESSES } from './harness.ts'
import { accessSync, constants } from 'node:fs'
import { searchSkills } from './catalog.ts'
import type { Status } from '../contract.ts'

export type Model = {
  wireApi?: WireApi
  model: string
  baseUrl: string
  apiKey: string
  thinkingLevel?: ThinkingLevel
}
export type Runtime = Partial<AnswerRuntimes> & {
  planner: Model
  actor: Model
  status: Status
  modelRoute?: string
  timeoutMs?: number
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

export function configuredModels(env: NodeJS.ProcessEnv) {
  const planner = model('HG_CUSTOMIZATION_', env)
  planner.wireApi = wireApi(env.HG_CUSTOMIZATION_PI_WIRE_API)
  return { planner, actor: model('HG_CUSTOMIZATION_ACTOR_', env) }
}

export function configuration(env: NodeJS.ProcessEnv = process.env): Runtime {
  const { planner, actor } = configuredModels(env)
  const missing: string[] = []
  if (!planner.wireApi) missing.push('定制模型请求协议（openai-completions 或 openai-responses）')
  for (const [label, cfg, wire] of [
    ['定制模型', planner, planner.wireApi ?? ''],
    ['答题模型', actor, 'actor'],
  ] as const) {
    if (!supportsThinking(cfg.model, cfg.thinkingLevel, wire)) missing.push(label + '支持的思考强度')
    if (
      !cfg.model ||
      !cfg.baseUrl ||
      !cfg.apiKey ||
      [planner.apiKey, actor.apiKey, env.HG_CUSTOMIZATION_SEARCH_API_KEY].some((key) =>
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
    .map((id) => ({ id, versions: [...binaries[id].keys()] }))
  if (!harnesses.length) missing.push('可用的答题底座和 Bubblewrap')
  try {
    accessSync(process.env.HG_CUSTOMIZATION_PI_BIN!, constants.X_OK)
  } catch {
    missing.push('Pi 1.10.0')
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
  }
  if (missing.length) status.problem = '请在定制设置中配置' + missing.join('、')
  const seconds = process.env.HG_CUSTOMIZATION_TIMEOUT_SECONDS?.trim()
  const timeoutMs = seconds ? Number(seconds) * 1000 : undefined
  // Node timers use signed 32-bit millisecond delays.
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1)
  )
    throw new Error('HG_CUSTOMIZATION_TIMEOUT_SECONDS 超出 Node 定时器的有效范围')
  // Model names alone do not identify an endpoint. Keep private addresses and
  // rotatable credentials out of run records and calculate this once per config.
  const modelRoute = createHash('sha256')
    .update(JSON.stringify([planner.baseUrl, planner.wireApi, actor.baseUrl]))
    .digest('hex')
  return { planner, actor, status, timeoutMs, binaries, launchers, modelRoute }
}
