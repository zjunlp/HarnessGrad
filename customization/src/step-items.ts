import { providers } from './discovery-contract.ts'
import { publicText } from './knowledge-filter.ts'
import { privateContent } from './planner-data.ts'
import { publicUrl } from './research-client.ts'
import { publicTerms, safeOutbound } from './research-privacy.ts'
import type { StepDetails, StepItem } from './step-contract.ts'

type Row = Record<string, unknown>
const row = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {}
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const identifier = /^[\w.-]+(?:\/(?:[\w.%~-]+\/)?[\w-]+@[\w.+-]+)?$/

// A run can outlive a knowledge entry or a revoked share. Keep only a reference
// to the exact revision, never a copy of the title, query, script or output.
function reference(record: Row, title: string, project = false): StepItem | undefined {
  const id = project ? record.runId : record.id
  if (typeof id !== 'string' || !uuid.test(id)) return
  if (project) return { title, id }
  const version = record.version
  if (typeof version === 'number' && Number.isSafeInteger(version) && version > 0)
    return { title, id, version: String(version) }
}

// Project only fields known for each successful tool. The same field names in
// unrelated results can contain private files, prompts or evaluation data.
export function stepItems(tool: string, args: Row, result: unknown, apiKey?: string): StepDetails {
  const data = row(result)
  if (!result || typeof result !== 'object' || 'error' in data || data.ok === false) return {}

  function label(value: unknown) {
    if (typeof value !== 'string' || privateContent(value, apiKey)) return
    const text = publicText(value)?.trim()
    if (!text || /\\|(?:^|[\s:：])(?:~?\/|[A-Za-z]:\/)|\b(?:https?|file):|[<>]/iu.test(text)) return
    if (safeOutbound(text)) return text
  }
  function link(value: unknown) {
    if (typeof value !== 'string' || privateContent(value, apiKey)) return
    try {
      return publicUrl(value).href
    } catch {
      return
    }
  }
  function plugin(record: Row): StepItem | undefined {
    const title = label(record.name)
    if (!title) return
    const item: StepItem = { title }
    const id = record.catalogId ?? record.id
    if (typeof id === 'string' && identifier.test(id) && label(id.replace('@', ' '))) item.id = id
    const version = label(record.version)
    const summary = label(record.unavailable ?? record.description)
    const url = link(record.url ?? record.source)
    const provider = providers.find((p) => record.provider === p)
    if (version) item.version = version
    if (summary) item.summary = summary
    if (url) item.url = url
    if (provider) item.provider = provider
    return item
  }
  function one(item?: StepItem): StepDetails {
    return item && !privateContent(item, apiKey) ? { items: [item] } : {}
  }
  function preview(
    rows: unknown,
    project: (record: Row) => StepItem | undefined,
    count?: unknown,
  ): StepDetails {
    if (!Array.isArray(rows)) return {}
    const total =
      typeof count === 'number' && Number.isSafeInteger(count) && count >= rows.length ? count : rows.length
    const items = rows.flatMap((entry) => {
      const value = row(entry)
      if ('error' in value || value.ok === false) return []
      return one(project(value)).items ?? []
    })
    return { total, items }
  }

  switch (tool) {
    case 'search_plugins': {
      if (!Array.isArray(data.candidates)) return {}
      const page = preview(
        data.candidates,
        (entry) =>
          plugin({
            name: entry.name,
            id: entry.id,
            description: entry.description,
            unavailable: entry.unavailable,
            url: entry.url,
            provider: Array.isArray(entry.platforms) ? entry.platforms[0] : undefined,
          }),
        data.total,
      )
      // Successful discovery already checked these terms against the run's
      // private inputs. Direct GitHub addresses appear as links instead.
      const query = publicTerms(label(args.query))
      if (query) page.query = query
      return page
    }
    case 'inspect_plugin': {
      const candidate = row(data.candidate)
      const listing = row(candidate.listing)
      return preview(data.components, (component) =>
        plugin({
          name: component.name,
          description: component.description,
          id: candidate.id,
          version: data.commit ?? data.ref,
          url: listing.url,
          provider: listing.provider,
        }),
      )
    }
    case 'import_plugin':
      return preview(data.components, plugin)
    case 'search_skills': {
      if (!Array.isArray(result)) return {}
      const page = preview(result, plugin)
      // A local lookup bypasses outbound privacy checks. Echo only a public
      // name or tag that the catalog actually returned.
      const query = publicTerms(label(args.query))
      if (
        query &&
        result.some((value) => {
          const { name, tags } = row(value)
          return name === query || (Array.isArray(tags) && tags.includes(query))
        })
      )
        page.query = query
      return page
    }
    case 'list_plugins':
      return preview(result, ({ plugin: owner, components }) => {
        const item = plugin(row(owner))
        if (item && Array.isArray(components)) {
          const available = components.filter((entry) => row(entry).available === true).length
          item.summary = '可用组件 ' + available + '/' + components.length
        }
        return item
      })
    case 'fetch_plugin_source':
      return one(plugin({ catalogId: data.catalogId, source: data.source, version: data.version, name: '补取插件原件' }))
    case 'read_plugin_source': {
      const { id, version, source } = row(data.origin)
      return one(plugin({ id, version, source, name: data.ref ? '插件原件' : '插件原件清单' }))
    }
    case 'inspect_skill':
    case 'read_candidate': {
      const { id, version, source } = row(data.origin)
      return one(plugin({ id, version, source, name: data.name }))
    }
    case 'read_skill_file':
      // catalogRead separately attests which relative path was opened.
      return typeof data.name === 'string' ? one(plugin({ id: args.id, name: '插件附件' })) : {}
    case 'recall_project':
      return preview(data.records, (entry) => reference(entry, '历史运行', true))
    case 'test_method':
    case 'apply_method':
      return data.ok === true ? one(reference(args, '方法')) : {}
    case 'search_knowledge':
    case 'read_knowledge':
    case 'save_knowledge':
    case 'revise_knowledge':
    case 'delete_knowledge':
    case 'cite_knowledge': {
      function knowledge(entry: Row) {
        const kind = entry.kind ?? (tool === 'save_knowledge' ? args.kind : undefined)
        return reference(entry, kind === 'method' ? '方法' : kind === 'experience' ? '经验' : '知识条目')
      }
      return tool === 'search_knowledge' ? preview(data.items, knowledge) : one(knowledge(data))
    }
    default:
      return {}
  }
}
