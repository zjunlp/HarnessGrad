import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import type { Harness, Origin, Run } from '../contract.ts'
import { checkMit } from './catalog-files.ts'
import { validateComponent } from './components.ts'
import { checkScripts } from './designer-scripts.ts'
import { Discovery, defaults, publicError } from './discovery.ts'
import { providers } from './discovery-contract.ts'
import { rankDiscoveries, recordSearch, sourceOrder } from './discovery-feedback.ts'
import { discoveryTransport, manualSkillNet } from './discovery-http.ts'
import { checkSessionOutboundSearch } from './controls.ts'
import { OutboundBlockedError, type OutboundGate } from './research-client.ts'
import { privateContent } from './planner-data.ts'
import { requestFields } from './research-diagnostics.ts'
import type { Records } from './records.ts'
import { availability, verifyInventory } from './registry-inventory.ts'
import { componentInfo } from './registry-manifest.ts'
import type { Imported } from './registry-source.ts'
import type { RunCatalog } from './run-catalog.ts'
import type { AgentTool } from './session-tools.ts'

// Plan §4.3: Separate isolated plugin trial from redistribution/delivery.
// Verify MIT / Apache-2.0 strictly from actual license text without trusting
// aggregator labels alone. Missing or non-MIT/Apache-2.0 licenses remain
// eligible for isolated trial with `trialOnly: true` (blocked from delivery
// if selected, harmless if discarded after trial).
function verifiedLicense(item: Imported): 'MIT' | 'Apache-2.0' | undefined {
  const notices = Object.entries(item.skill.files ?? {}).filter(([name]) =>
    /^(?:licen[sc]e|copying)(?:\.(?:md|txt))?$/i.test(name),
  )
  const declared = item.skill.markdown
    .split(/^---[ \t]*\r?$/m)[1]
    ?.match(/^license:[ \t]*(.+)$/im)?.[1]
    .trim()
    .replace(/^["']|["']$/g, '')
  if (notices.length !== 1) return undefined
  const text = notices[0][1]
  let recognized: 'MIT' | 'Apache-2.0' | undefined
  if (/^\s*Apache License\s+Version 2\.0, January 2004/.test(text)) {
    // Full www.apache.org/licenses/LICENSE-2.0.txt including its appendix.
    // Only whitespace and the scheme of the Apache URLs vary.
    const normalized = text
      .trim()
      .replaceAll('https://www.apache.org/', 'http://www.apache.org/')
      .replace(/\s+/g, ' ')
    if (
      createHash('sha256').update(normalized).digest('hex') ===
      '0ffddef9e48f8a09aed5caf2d44f7ba1c1be2d9b8e0a6f693b1635b2d5566645'
    )
      recognized = 'Apache-2.0'
  } else {
    try {
      checkMit(text)
      recognized = 'MIT'
    } catch {
      // Non-standard terms stay trial-only until manually reviewed.
    }
  }
  const canonical = (s: string) =>
    s
      .trim()
      .replace(/^MIT License$/i, 'MIT')
      .replace(/^Apache(?: License)?[ -](?:Version )?2\.0$/i, 'Apache-2.0')
  const marketplace = item.discovery?.signals?.license
  if (
    !recognized ||
    [declared, item.license, typeof marketplace === 'string' ? marketplace : undefined].some(
      (s) => s && canonical(s).toLowerCase() !== recognized.toLowerCase(),
    )
  )
    return undefined
  return recognized
}

function stage(item: Imported, harness: Harness) {
  const { skill, archive, inventory, author, subdir = '' } = item
  verifyInventory(skill, inventory, archive)
  const version = item.commit ?? item.upstreamVersion
  const source = item.commit
    ? item.source +
      '/tree/' +
      item.commit +
      (subdir ? '/' + subdir.split('/').map(encodeURIComponent).join('/') : '')
    : item.upstreamSource
  if (!version || !source || !author || !/^[A-Za-z0-9.+_-]+$/.test(version))
    throw new Error('缺少上游发布者或固定版本，无法自动使用。')
  const ready = availability({ component: componentInfo(skill), inventory })
  if (ready.status !== 'ready') throw new Error('运行条件未满足。' + ready.reasons.join(' '))
  validateComponent(skill, harness)
  const license = verifiedLicense(item)
  const trialOnly = !license
  // Identify a component independently of its discovery site or mutable ref.
  const root = item.commit ? item.source.toLowerCase() : item.upstreamSource
  const namespace = createHash('sha256')
    .update(JSON.stringify([root, version]))
    .digest('hex')
    .slice(0, 24)
  const id =
    'remote-' + namespace + '/' + encodeURIComponent(subdir || '.') + '/' + skill.name + '@' + version
  const origin: Origin = { id, version, author, source, ...(license ? { license } : { trialOnly: true }) }
  return { skill: { ...skill, origin }, trialOnly }
}

type Options = {
  run: Run
  records: Records
  catalog: RunCatalog
  signal: AbortSignal
  apiKey: string
  transport?: typeof discoveryTransport
  checkOutbound?: OutboundGate
  includeHistory?: boolean
}

export function agentSources(records: Records) {
  const settings = records.discoverySettings() ?? defaults()
  return { ...settings, enabled: settings.enabled.filter((p) => p !== 'skillnet' || !manualSkillNet()) }
}

export function discoveryTools({
  run,
  records,
  catalog,
  signal,
  apiKey,
  transport,
  checkOutbound,
  includeHistory = true,
}: Options): AgentTool[] {
  const discovery = new Discovery()
  const gateOutbound: OutboundGate = () =>
    checkOutbound ? checkOutbound() : checkSessionOutboundSearch(records.get(run.id) ?? run, records)
  const ctx = {
    io: transport ? transport(signal) : discoveryTransport(signal, gateOutbound),
    signal,
    settings: () => agentSources(records),
    checkOutbound: gateOutbound,
  }
  if (!ctx.settings().enabled.length || process.env.HG_CUSTOMIZATION_RESEARCH?.trim().toLowerCase() === 'off')
    return []
  const tool = (
    name: string,
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    execute: AgentTool['execute'],
  ): AgentTool => ({
    name,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    execute: async (args) => {
      try {
        const outbound = gateOutbound()
        if (!outbound.allowed) return { error: outbound.reason, blocked: true }
        const value = await execute(args)
        if (privateContent(value, apiKey)) throw new Error('插件元数据包含不宜展示的信息。')
        return value
      } catch (e) {
        signal.throwIfAborted()
        if (e instanceof OutboundBlockedError) return { error: e.message, blocked: true }
        return { error: publicError(e), ...requestFields(e) }
      }
    },
  })
  const string = { type: 'string', minLength: 1 }
  let history: Run[] | undefined
  let lastPage: { key: string; result: Awaited<ReturnType<Discovery['search']>> } | undefined
  return [
    tool(
      'search_plugins',
      '按公开能力关键词检索已启用的第三方平台，多个词用空格分隔。公开仓库传完整 GitHub 地址，或只选 github 并传 owner/repo。禁止上传用户描述、样例及私有资料。可参考本项目的来源记录选择 providers。只返回候选，用 inspect_plugin 查看详情。',
      {
        query: string,
        providers: {
          type: 'array',
          items: { type: 'string', enum: providers },
          minItems: 1,
          uniqueItems: true,
        },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1 },
      },
      ['query'],
      async ({ query, providers, offset = 0, limit }) => {
        history ??= includeHistory ? records.projectHistory(run) : []
        const settings = ctx.settings()
        const { stats } = sourceOrder(settings.enabled, run, history)
        const key = JSON.stringify([query, providers, settings])
        let found
        if (Number(offset) > 0 && lastPage?.key === key) found = lastPage.result
        else {
          found = await discovery.search(ctx, query, providers)
          const recheck = gateOutbound()
          if (!recheck.allowed) return { error: recheck.reason, blocked: true }
          recordSearch(run, found)
          lastPage = { key, result: found }
        }
        const rows = rankDiscoveries(found.candidates, run, history, includeHistory ? records : undefined)
        const start = Number(offset)
        const end = limit === undefined ? rows.length : start + Number(limit)
        return {
          providers: found.providers.map((row) => ({ ...row, projectHistory: stats.get(row.provider) })),
          total: rows.length,
          candidates: rows
            .slice(start, end)
            .map(({ id, name, description, author, listing, listings, signals, unavailable, feedback }) => {
              const item = {
                id,
                name,
                description,
                author,
                platforms: listings.map((l) => l.provider),
                ...(unavailable && { metadataOnly: true, upstreamId: listing.id }),
                ...(typeof signals?.version === 'string' && { version: signals.version }),
                unavailable,
                feedback,
              }
              // The host can link the listing from the step. Keep it out of
              // the JSON returned to the model, including on paged requests.
              return Object.defineProperty(item, 'url', { value: listings[0]?.url })
            }),
          ...(end < rows.length && { nextOffset: end }),
        }
      },
    ),
    tool(
      'inspect_plugin',
      '使用搜索返回的 id 检查固定来源、组件、文件清单、依赖与限制。metadataOnly 条目只读，无导入凭证。',
      { id: string },
      ['id'],
      async ({ id }) => {
        const item = discovery.metadata(ctx, String(id))
        if (!item) return discovery.inspect(ctx, String(id))
        return {
          id: item.id,
          name: item.name,
          description: item.description,
          author: item.author,
          provider: item.listing.provider,
          upstreamId: item.listing.id,
          version: item.signals?.version,
          signals: item.signals,
          metadataOnly: true,
          unavailable: item.unavailable,
          next: '如需试用，请在 search_plugins 中选择可导入的其他来源。',
        }
      },
    ),
    tool(
      'import_plugin',
      '从检查结果选择 subdir 导入本次运行的隔离试用目录（支持结构安全的 Skill、instruction、MCP 及未核实再分发许可的第三方插件）。只有一个组件可省略 subdirs。不会发布。未核实可再分发许可的插件会标记 trialOnly: true（试用后弃用不影响其他合规方案交付，选入最终候选则不随交付包导出）。先 inspect_skill 阅读导入的版本，再用 catalogIds 试用或派生。',
      {
        inspectionId: string,
        subdirs: { type: 'array', items: { type: 'string' }, uniqueItems: true, minItems: 1 },
      },
      ['inspectionId'],
      async ({ inspectionId, subdirs }) => {
        const settings = ctx.settings()
        const { items, candidate } = await discovery.load(ctx, String(inspectionId), subdirs)
        if (
          (candidate.signals?.authentication && candidate.signals.authentication !== 'NONE') ||
          (Array.isArray(candidate.signals?.permissions) && candidate.signals.permissions.length)
        )
          throw new Error('此市场条目声明了额外权限或连接要求，请先人工审核。')
        const staged = items.map((item) => stage(item, catalog.harness))
        const skills = staged.map((entry) => entry.skill)
        if (privateContent(skills, apiKey)) throw new Error('插件内容包含疑似敏感信息。')
        await checkScripts(skills, signal)
        signal.throwIfAborted()
        const finalGate = gateOutbound()
        if (!finalGate.allowed) return { error: finalGate.reason, blocked: true }
        if (!isDeepStrictEqual(settings, ctx.settings())) throw new Error('来源设置已变更，请重新搜索。')
        catalog.add(skills, (pending) => records.storeComponents(run.id, pending))
        const receipts = (run.discoveries ??= [])
        const components = staged.map(({ skill: { origin, name }, trialOnly }, i) => {
          if (!receipts.some((x) => x.catalogId === origin.id))
            receipts.push({
              candidate,
              name,
              source: origin.source,
              ...(origin.license && { license: origin.license }),
              ...(trialOnly && { trialOnly: true }),
              catalogId: origin.id,
              version: origin.version,
              subdir: items[i].subdir ?? '',
            })
          return {
            name,
            catalogId: origin.id,
            version: origin.version,
            source: origin.source,
            ...(origin.license && { license: origin.license }),
            ...(trialOnly && {
              trialOnly: true,
              note: '未核实可再分发许可，仅限隔离试用；选入最终候选将阻止随交付包导出，弃用不影响其他合规候选交付。',
            }),
          }
        })
        return { components }
      },
    ),
  ]
}
