import { isDeepStrictEqual } from 'node:util'
import type { Harness, Origin, Run } from '../contract.ts'
import { declaredUseIssue, importLicense, reviewedUses } from './component-license.ts'
import { validateStoredComponent } from './components.ts'
import { supportsHarness } from './component-selection.ts'
import { Discovery, defaults, publicError } from './discovery.ts'
import { providers, type DiscoverySearch } from './discovery-contract.ts'
import { mergeListings, remoteCatalogId } from './discovery-listings.ts'
import { discoveryTransport, manualSkillNet } from './discovery-http.ts'
import { checkSessionOutboundSearch } from './controls.ts'
import { withOutboundPermission } from './research-access.ts'
import { OutboundBlockedError, type OutboundGate } from './research-client.ts'
import { privateContent } from './planner-data.ts'
import { requestFields } from './research-diagnostics.ts'
import type { Records } from './records.ts'
import { missingRequirements } from './dependency-check.ts'
import { availability, verifyInventory } from './registry-inventory.ts'
import { componentInfo } from './registry-manifest.ts'
import { checkBytes, fromGitHub, type Imported } from './registry-source.ts'
import { checkOriginalPaths, collectRelated, sourcePath } from './import-related.ts'
import type { ComponentOriginals } from './import-contract.ts'
import type { RunCatalog } from './run-catalog.ts'
import type { AgentTool } from './session-tools.ts'
import { bindReceipt, confirmed, refused } from './tool-operations.ts'

// Count provider responses, not keywords, result positions or vendor popularity.
// Opening a second page is not a new search. A partial failure can still yield hits.
export function recordSearch(run: Run, result: DiscoverySearch) {
  const searches = (run.pluginSearches ??= {})
  for (const { provider, count, error } of result.providers) {
    const row = (searches[provider] ??= { searches: 0, withResults: 0, failures: 0 })
    row.searches++
    if (count) row.withResults++
    if (error) row.failures++
  }
}

type Imports = NonNullable<Run['discoveries']>
export function saveDiscovery(target: Imports, receipt: Imports[number]) {
  const index = target.findIndex(d => d.catalogId === receipt.catalogId)
  if (index === -1) target.push(receipt)
  else {
    // A clean research session can finish with an older view of this run.
    // Only accept additional evidence for the same pinned component.
    const prior = target[index]
    if (prior.source !== receipt.source || prior.version !== receipt.version || prior.subdir !== receipt.subdir ||
        prior.name !== receipt.name || prior.candidate.listings.length >= receipt.candidate.listings.length ||
        prior.candidate.listings.some(l => !receipt.candidate.listings.some(r => isDeepStrictEqual(l, r)))) return false
    target[index] = receipt
  }
  return true
}

function stage(item: Imported, harness: Harness) {
  const { skill, archive, inventory, author, subdir = '' } = item
  verifyInventory(skill, inventory, archive)
  if (inventory && missingRequirements(skill, inventory.dependencies))
    throw new Error('交付清单未包含实际组件所需的运行依赖。')
  const version = item.commit ?? item.upstreamVersion
  const root = item.commit ? item.source.toLowerCase() : item.upstreamSource
  if (!version || !root || !author || !/^[A-Za-z0-9.+_-]+$/.test(version))
    throw new Error('缺少上游发布者或固定版本，无法自动使用。')
  const source = item.commit
    ? root +
      '/tree/' +
      item.commit +
      (subdir ? '/' + subdir.split('/').map(encodeURIComponent).join('/') : '')
    : root
  const entry = { component: componentInfo(skill), inventory }
  // This catalog is for inspection, not execution. A proposed selection
  // checks the complete component's runtime before it can be tried.
  validateStoredComponent(skill)
  // Identify a component independently of its discovery site or mutable ref.
  const id = remoteCatalogId(root, version, subdir, skill.name, item.sha256)
  const origin: Origin = {
    id, version, source,
    author: item.commit && item.source.startsWith('https://github.com/' + author + '/') ? author.toLowerCase() : author,
    ...importLicense(item, true),
  }
  const status = availability(entry)
  if (!supportsHarness(skill, harness)) {
    status.status = 'blocked'
    status.reasons.push('当前执行器与组件不兼容，可查阅原件。')
  }
  return { skill: { ...skill, origin }, status }
}

type Additions = { discoveries: Imports; search?: DiscoverySearch }
type Options = {
  records: Records
  catalog: RunCatalog
  signal: AbortSignal
  apiKey: string
  transport?: typeof discoveryTransport
} & (
  | { run: Run; checkOutbound?: OutboundGate }
  | {
      runId: string
      checkOutbound: OutboundGate
      knownImports: () => Run['discoveries']
      localSources?: Map<string, ComponentOriginals>
      publish: (items: Additions) => void
    }
)

export function agentSources(records: Records) {
  const settings = records.discoverySettings() ?? defaults()
  return { ...settings, enabled: settings.enabled.filter((p) => p !== 'skillnet' || !manualSkillNet()) }
}

export function discoveryTools(options: Options): AgentTool[] {
  const { records, catalog, signal, apiKey, transport } = options
  const run = 'run' in options ? options.run : undefined
  const runId = 'run' in options ? options.run.id : options.runId
  const knownImports = 'run' in options ? () => options.run.discoveries : options.knownImports
  const discovery = new Discovery(catalog.inspected)
  // A delegated session cannot use a guessed ID to inspect another
  // session's discoveries or send its file choices to the provider.
  const localSources = 'run' in options ? undefined : options.localSources ?? new Map<string, ComponentOriginals>()
  function observe(catalogId: string, candidate: NonNullable<Imported['discovery']>, additions: Additions) {
    const prior = knownImports()?.find(d => d.catalogId === catalogId)
    if (!prior) return
    const combined = mergeListings(prior.candidate, candidate)
    if (!isDeepStrictEqual(combined.listings, prior.candidate.listings)) {
      const skill = records.savedComponent(runId, catalogId)
      if (!skill?.origin || skill.origin.version !== prior.version || skill.origin.source !== prior.source)
        throw new Error('无法核对已导入的固定来源。')
      const grant = importLicense({ skill, discovery: combined }, true)
      const { license: _, trialOnly: _trial, licensePending: _pending, ...identity } = prior
      const receipt = { ...identity, candidate: combined, ...grant }
      saveDiscovery(run ? (run.discoveries ??= []) : additions.discoveries, receipt)
      catalog.refreshRestrictions({ discoveries: [receipt] })
    }
    return combined
  }
  const gateOutbound: OutboundGate = 'run' in options
    ? options.checkOutbound ?? (() => checkSessionOutboundSearch(records.get(runId) ?? options.run, records))
    : options.checkOutbound
  const context = (signal: AbortSignal) => {
    const io = transport ? transport(signal) : discoveryTransport(signal, gateOutbound)
    const additions: Additions = { discoveries: [] }
    const effect = { dispatched: false, uncertain: false }
    // A failed local selection is conclusive. A dropped service request or
    // failed persistence can leave the effect on that particular target unknown.
    const request = <A, R>(read: (arg: A) => Promise<R>) => async (arg: A) => {
      effect.dispatched = true
      try { return await read(arg) }
      catch (error) {
        const issue = requestFields(error)
        if (!(error instanceof OutboundBlockedError) && !issue?.httpStatus && issue?.reason !== 'dns' && issue?.reason !== 'tls')
          effect.uncertain = true
        throw error
      }
    }
    return {
      io: { read: request(io.read), bytes: request(io.bytes), git: request(io.git) },
      signal, effect, additions, settings: () => agentSources(records), checkOutbound: gateOutbound,
      observe(id: string, candidate: NonNullable<Imported['discovery']>) {
        effect.dispatched = true
        return observe(id, candidate, additions)
      },
    }
  }
  if (!agentSources(records).enabled.length || process.env.HG_CUSTOMIZATION_RESEARCH?.trim().toLowerCase() === 'off')
    return []
  const tool = (
    name: string,
    operationKey: NonNullable<AgentTool['operationKey']>,
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    execute: (args: Record<string, unknown>, ctx: ReturnType<typeof context>) => Promise<unknown>,
  ): AgentTool => ({
    name,
    operationKey,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    execute: async (args) => {
      let ctx: ReturnType<typeof context> | undefined
      let value: unknown
      try {
        value = await withOutboundPermission(records, gateOutbound, signal, active => {
          ctx = context(active)
          return execute(args, ctx)
        })
        if (privateContent(value, apiKey)) throw new Error('插件元数据包含不宜展示的信息。')
      } catch (e) {
        signal.throwIfAborted()
        const failure = e instanceof OutboundBlockedError
          ? { error: e.message, blocked: true } : { error: publicError(e), ...requestFields(e) }
        value = ctx?.effect.uncertain ? failure
          : ctx?.effect.dispatched ? confirmed(failure) : refused(failure, name, [failure.error])
      }
      // A delegated call owns exactly one delta. Publish it only after the
      // outbound check, outside the provider error handler.
      if ('publish' in options && ctx) {
        const post = gateOutbound()
        if (!post.allowed) return bindReceipt({ error: post.reason, blocked: true, withheld: true }, value)
        if (ctx.additions.search || ctx.additions.discoveries.length) options.publish(ctx.additions)
      }
      return value
    },
  })
  const string = { type: 'string', minLength: 1 }
  let lastPage: { key: string; result: Awaited<ReturnType<Discovery['search']>> } | undefined
  return [
    tool(
      'search_plugins',
      ({ query, providers }) => [typeof query === 'string' ? query.trim() : query,
        Array.isArray(providers) ? [...providers].sort() : providers],
      '按公开能力关键词检索已启用的第三方平台，多个词用空格分隔。公开仓库传完整 GitHub 地址，或只选 github 并传 owner/repo。只用获准的线索，可包含技术表达式，不提交未授权资料、凭据或整个文件。' +
        '按平台顺序返回本次候选。用 inspect_plugin 核对固定来源、版本与限制。',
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
      async ({ query, providers, offset = 0, limit }, ctx) => {
        const settings = ctx.settings()
        const key = JSON.stringify([query, providers, settings])
        const cached = Number(offset) > 0 && lastPage?.key === key ? lastPage.result : undefined
        const found = cached ?? await discovery.search(ctx, query, providers)
        if (!cached) {
          const recheck = gateOutbound()
          if (!recheck.allowed) throw new OutboundBlockedError(recheck.reason)
          ctx.effect.dispatched = true
          if (run) recordSearch(run, found)
          else ctx.additions.search = found
          lastPage = { key, result: found }
        }
        const rows = found.candidates
        const start = Number(offset)
        const end = limit === undefined ? rows.length : start + Number(limit)
        return {
          providers: found.providers,
          total: rows.length,
          candidates: rows
            .slice(start, end)
            .map(({ id, name, description, author, listing, listings, signals, unavailable, source }) => {
              const item = {
                id,
                name,
                description,
                author,
                platforms: listings.map((l) => l.provider),
                ...(unavailable && { metadataOnly: true }),
                ...(source.kind === 'github' ? { repo: source.repo, ref: source.ref, subdir: source.subdir, skillName: source.skillName }
                  : { upstreamId: source.kind === 'clawhub' ? source.owner + '/' + source.slug
                    : source.kind === 'opensauce' ? source.id : listing.id }),
                ...('version' in source && source.version ? { version: source.version }
                  : typeof signals?.version === 'string' && { version: signals.version }),
                unavailable,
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
      ({ id }) => id,
      '使用搜索返回的 id 检查固定来源、组件、文件清单、依赖与限制。metadataOnly 条目只读，无导入凭证。',
      { id: string },
      ['id'],
      async ({ id }, ctx) => {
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
      ({ inspectionId }) => inspectionId,
      '从检查结果选择 subdir 导入本次运行共享的隔离试用目录。只有一个组件可省略 subdirs。可用 originalPaths 指定 inventory.related 中需要取得的共享文件。不会发布。缺包时可先导入并准备依赖。按 allowedUses 试用。用 catalogId 调用 read_plugin_source 读原件或 inspect_skill 查安装内容，用 catalogIds 选择试用或派生。',
      {
        inspectionId: string,
        subdirs: { type: 'array', items: { type: 'string' }, uniqueItems: true, minItems: 1 },
        originalPaths: { type: 'array', items: string, uniqueItems: true },
      },
      ['inspectionId'],
      async ({ inspectionId, subdirs, originalPaths }, ctx) => {
        const settings = ctx.settings()
        const { items, candidate } = await discovery.load(ctx, String(inspectionId), subdirs, originalPaths)
        // A marketplace can list integrations that belong to the whole
        // plugin. Child skills never install those integrations. Explicit
        // access requests and requirements of the selected files still bind.
        const attached = ['mcpServers', 'lspServers', 'hooks', 'commands', 'agents', 'dependencies']
        for (const item of items) {
          const { source, signals } = item.discovery ?? candidate
          const child = source.kind === 'github' && item.pluginChild
          if ((!child && signals?.authentication && signals.authentication !== 'NONE') ||
              (Array.isArray(signals?.permissions) && signals.permissions.some(key => !child || !attached.includes(key))))
            throw new Error('此市场条目声明了额外权限或连接要求，请先人工审核。')
        }
        const staged = items.map((item) => stage(item, catalog.harness))
        const skills = staged.map((entry) => entry.skill)
        const originals = new Map<string, ComponentOriginals>()
        items.forEach(({ subdir, inventory, archive }, i) => {
          if (inventory) originals.set(skills[i].origin.id, { subdir: subdir ?? '', inventory, archive })
        })
        if (privateContent(skills, apiKey)) throw new Error('插件内容包含疑似敏感信息。')
        ctx.signal.throwIfAborted()
        const finalGate = gateOutbound()
        if (!finalGate.allowed) throw new OutboundBlockedError(finalGate.reason)
        if (!isDeepStrictEqual(settings, ctx.settings())) throw new Error('来源设置已变更，请重新搜索。')
        ctx.effect.dispatched = true
        let written = false
        catalog.add(skills, (pending) => {
          ctx.effect.uncertain = true
          records.storeComponents(runId, pending, originals)
          written = true
        })
        if (!written && originals.size) records.storeComponents(runId, [], originals)
        for (const [id, source] of originals) {
          catalog.rememberOriginals(id, source)
          localSources?.set(id, source)
        }
        const receipts = run ? (run.discoveries ??= []) : ctx.additions.discoveries
        const components = staged.map(({ skill: { origin, name }, status }, i) => {
          if (!receipts.some((x) => x.catalogId === origin.id))
            receipts.push({
              candidate: items[i].discovery ?? candidate,
              name,
              source: origin.source,
              ...(origin.license && { license: origin.license }),
              ...(origin.trialOnly && { trialOnly: true }),
              ...(origin.licensePending && { licensePending: true }),
              ...(origin.noAdaptation && { noAdaptation: true }),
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
            availability: status,
            inventory: items[i].inventory,
            ...(origin.license === 'CONFLICT' && { note: '来源许可声明不一致。请按 allowedUses 使用，其他用途需用户核对该版本条款。' }),
            ...(declaredUseIssue(origin, 'trial') && { note: '来源明确禁止试用。' }),
            ...(origin.trialOnly && { trialOnly: true, note: '仅限隔离试用，不能选用或交付。' }),
            ...(origin.licensePending && { licensePending: true }),
            allowedUses: reviewedUses(skills[i], records),
          }
        })
        ctx.effect.uncertain = false
        return { components }
      },
    ),
    tool(
      'fetch_plugin_source',
      ({ catalogId, paths }) => [catalogId, paths],
      '仅从已导入的 GitHub 固定版本补取归档和共享文件。paths 选 read_plugin_source 中标为 missing 的原路径，不改变候选或安装内容。',
      { catalogId: string, paths: { type: 'array', minItems: 1, uniqueItems: true, items: string } },
      ['catalogId', 'paths'],
      async ({ catalogId, paths }, ctx) => {
        checkOriginalPaths(paths)
        if (typeof catalogId !== 'string' || (localSources && !localSources.has(catalogId)) || !paths?.length)
          throw new Error('请使用本次会话中已导入的版本及原件路径。')
        const receipt = knownImports()?.find(d => d.catalogId === catalogId)
        const settings = ctx.settings()
        if (!receipt || receipt.candidate.source.kind !== 'github' ||
            !receipt.candidate.listings.some(l => settings.enabled.includes(l.provider)) ||
            !/^[a-f0-9]{40}$/.test(receipt.version))
          throw new Error('此版本无可用的固定 GitHub 来源，请核对来源与授权。')
        const skill = catalog.readSource(catalogId)
        const saved = localSources ? structuredClone(localSources.get(catalogId)) : records.savedOriginals(runId, catalogId)
        const repo = receipt.candidate.source.repo
        const address = 'https://github.com/' + repo.toLowerCase().replace(/\.git$/, '') + '/tree/' + receipt.version +
          (receipt.subdir ? '/' + receipt.subdir.split('/').map(encodeURIComponent).join('/') : '')
        if (!saved || !skill.origin || saved.subdir !== receipt.subdir || address !== receipt.source ||
            receipt.source !== skill.origin.source || skill.origin.version !== receipt.version)
          throw new Error('无法核对该版本的原件清单。')
        const related = saved.inventory.related ?? []
        const selected = related.filter(f => f.missing && paths.includes(f.path))
        const archived = saved.inventory.files.filter(f => f.missing && paths.includes(sourcePath(saved.subdir, f)))
        if (selected.length + archived.length !== paths.length)
          throw new Error('请使用该固定版本清单中尚未取得的文件路径。')
        const { files } = await fromGitHub({
          kind: 'github', source: repo, ref: receipt.version, expectedCommit: receipt.version,
        }, async path => {
          const gate = gateOutbound()
          if (!gate.allowed) throw new OutboundBlockedError(gate.reason)
          return ctx.io.git(path)
        })
        let used = [...saved.inventory.files, ...related].reduce((total, file) => total + (file.bytes ?? 0), 0)
        const read = async (path: string) => {
          const value = await files.get(path)!(used)
          checkBytes(used + value.byteLength)
          used += value.byteLength
          return value
        }
        const archive = saved.archive ??= {}
        await collectRelated(archived, '', read, archive, false, paths, saved.subdir)
        await collectRelated(selected, '', read, archive, false, paths)
        ctx.signal.throwIfAborted()
        const gate = gateOutbound()
        if (!gate.allowed) throw new OutboundBlockedError(gate.reason)
        if (!isDeepStrictEqual(settings, ctx.settings())) throw new Error('来源设置已变更，请重新核对。')
        records.storeComponents(runId, [], new Map([[catalogId, saved]]))
        catalog.rememberOriginals(catalogId, saved)
        localSources?.set(catalogId, saved)
        return { catalogId, source: receipt.source, version: receipt.version, files: [
          ...archived.map(f => ({ ...f, path: sourcePath(saved.subdir, f) })), ...selected,
        ] }
      },
    ),
  ]
}
