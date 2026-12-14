import { piVersions } from './pi-actor.ts'
import { installations } from './codex.ts'
import { accessSync, constants } from 'node:fs'
import { searchSkills } from './catalog.ts'
import type { Status } from '../contract.ts'

export type Model = { model: string; baseUrl: string; apiKey: string }
export type Runtime = {
  planner: Model
  actor: Model
  status: Status
  timeoutMs?: number
  piBinaries?: Map<string, string>
  binaries?: Map<string, string>
}
export const example = {
  goal: '给青岚书店定制一个 R8 客服工单分流助手。\n收到补寄、自取、转寄工单时，分别给出店内代码 E4、L2、J7。凡标有“需复核”的工单，优先分到 Z9。其他情况回复“待确认”。\n按输入顺序每行输出“工单号 分流码”，保留前导零，别加说明。',
  trial:
    '请按青岚书店 R8 规则分流下面的工单，每行输出“工单号 分流码”。如果找不到本店规则，分流码填“未知”。\n0042 补寄\n1035 转寄，需复核\n8016 自取',
}

function model(prefix: string): Model {
  const val = (key: string) => process.env[prefix + key]?.trim() ?? ''
  return { model: val('MODEL'), baseUrl: val('BASE_URL').replace(/\/+$/, ''), apiKey: val('API_KEY') }
}

export function configuration(): Runtime {
  const planner = model('HG_CUSTOMIZATION_')
  planner.baseUrl = planner.baseUrl.replace(/\/chat\/completions$/, '')
  const actor = model('HG_CUSTOMIZATION_ACTOR_')
  const missing: string[] = []
  for (const [label, cfg] of [
    ['定制模型', planner],
    ['答题模型', actor],
  ] as const) {
    if (!cfg.model || !cfg.baseUrl || !cfg.apiKey) missing.push(label)
  }
  const binaries = new Map(installations().map((item) => [item.version, item.bin]))
  const codexVersions = [...binaries.keys()]
  const codexVersion = codexVersions[0] ?? ''
  const piBinaries = new Map(piVersions().map((item) => [item.version, item.bin]))
  if (!codexVersion && !piBinaries.size) missing.push('可用的答题底座和 Bubblewrap')
  try {
    accessSync(process.env.HG_CUSTOMIZATION_PI_BIN!, constants.X_OK)
  } catch {
    missing.push('Pi 1.10.0')
  }
  const status: Status = {
    mode: 'live',
    available: !missing.length,
    example,
    codexVersion,
    codexVersions,
    harnesses: [
      ...(codexVersions.length ? [{ id: 'codex' as const, versions: codexVersions }] : []),
      ...(piBinaries.size ? [{ id: 'pi' as const, versions: [...piBinaries.keys()] }] : []),
    ],
    catalog: searchSkills(''),
    planner: planner.model,
    actor: actor.model,
  }
  if (missing.length) status.problem = '请在快速定制服务中配置好' + missing.join('、')
  const seconds = process.env.HG_PREVIEW_TIMEOUT_SECONDS?.trim()
  const timeoutMs = seconds ? Number(seconds) * 1000 : undefined
  // Node timers use signed 32-bit millisecond delays.
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1)
  )
    throw new Error('HG_PREVIEW_TIMEOUT_SECONDS 超出 Node 定时器的有效范围')
  return { planner, actor, status, timeoutMs, binaries, piBinaries }
}
