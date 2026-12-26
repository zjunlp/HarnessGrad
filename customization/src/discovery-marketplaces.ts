import type { DiscoveryHit, DiscoverySource, Marketplace } from './discovery-contract.ts'
import { isBase64 } from './file-evaluator.ts'
import { asText, sensitiveAttachment } from './import-files.ts'
import { parseMetadata } from './registry-manifest.ts'
import { checkBytes, resolveGitHub, type GitReader } from './registry-source.ts'

export const defaultMarketplaces: Marketplace[] = [
  { format: 'codex', repo: 'openai/plugins' },
  { format: 'claude', repo: 'anthropics/claude-plugins-official' },
]

const manifests = {
  codex: '.agents/plugins/marketplace.json',
  claude: '.claude-plugin/marketplace.json',
}

type GitHub = Extract<DiscoverySource, { kind: 'github' }>
type Row = Record<string, unknown>
const commitId = /^[a-f\d]{40}$/
const row = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {}

export function cleanLabel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !!value &&
    value === value.trim() &&
    value.isWellFormed() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\b(?:gh[pousr]_|github_pat_|xox[baprs]-|sk-)[a-z\d_-]+/iu.test(value) &&
    !/\b(?:(?:authorization|token|cookie|auth)\s*[:=]|bearer\s+\S+)/i.test(value) &&
    !sensitiveAttachment('label.txt', value)
  )
}

function directory(value: unknown) {
  if (!cleanLabel(value) || /[\\:?#%]/.test(value) || value.startsWith('/')) return
  if (value === '.' || value === './') return ''
  const path = value.replace(/^\.\//, '').replace(/\/$/, '')
  if (path.split('/').every((part) => part && part !== '.' && part !== '..' && part === part.trim()))
    return path
}

function validRef(value: unknown): value is string {
  return cleanLabel(value) && /^[\w./-]+$/.test(value) && !value.includes('..') && directory(value) === value
}

// Parse the original URL before any URL library can collapse dot segments.
// Some indexes link to a directory via /blob/ instead of /tree/.
export function githubSource(input: unknown): GitHub | undefined {
  if (!cleanLabel(input)) return
  const match =
    /^(?:https:\/\/github\.com\/)?([\w-]+)\/([\w.-]+)(?:\/(tree|blob)\/([^/?#]+)(?:\/(.+?))?)?\/?$/i.exec(
      input,
    )
  if (!match) return
  const [, owner, rawRepo, mode, rawRef, rawPath] = match
  const repo = rawRepo.replace(/\.git$/, '')
  if (!repo || /^\.+$/.test(repo) || repo.endsWith('.git')) return
  const result: GitHub = { kind: 'github', repo: owner + '/' + repo }
  if (!mode) return result
  try {
    const ref = decodeURIComponent(rawRef)
    if (!validRef(ref)) return
    result.ref = ref
    if (!rawPath) return mode === 'tree' ? result : undefined
    if (/%2f/i.test(rawPath)) return
    const path = decodeURIComponent(rawPath)
    if (directory(path) !== path) return
    const subdir =
      mode === 'blob'
        ? path.replace(/(?:^|\/)(?:SKILL\.md|(?:\.(?:codex|claude)-plugin\/)?plugin\.json)$/, '')
        : path
    if (subdir) result.subdir = subdir
    return result
  } catch {
    return
  }
}

function localPath(value: unknown, pluginRoot: unknown) {
  if (!cleanLabel(value)) return
  if (value === '.' || value.startsWith('./')) return directory(value)
  if (value.includes('/') || value === '..') return
  const root = directory(pluginRoot)
  if (root !== undefined) return directory(root ? root + '/' + value : value)
}

function target(value: unknown, catalog: GitHub, pluginRoot: unknown): GitHub | undefined {
  const data = row(value)
  if (typeof value === 'string' || data.source === 'local') {
    const path = typeof value === 'string' ? localPath(value, pluginRoot) : directory(data.path)
    if (path === undefined) return
    const subdir = [catalog.subdir, path].filter(Boolean).join('/')
    return { ...catalog, ...(subdir && { subdir }) }
  }
  if (data.source !== 'github' && data.source !== 'url' && data.source !== 'git-subdir') return
  const source = githubSource(data.source === 'github' ? data.repo : data.url)
  if (!source) return
  if (data.path !== undefined || data.source === 'git-subdir') {
    const subdir = directory(data.path)
    if (subdir === undefined || source.subdir) return
    if (subdir) source.subdir = subdir
  }
  // A malformed pin must never silently downgrade to a moving branch.
  if (data.sha !== undefined) {
    if (!cleanLabel(data.sha) || !commitId.test(data.sha)) return
    source.ref = data.sha
  } else if (data.ref !== undefined) {
    if (!validRef(data.ref)) return
    source.ref = data.ref
  }
  return source
}

const capabilities = [
  'permissions',
  'userConfig',
  'mcpServers',
  'lspServers',
  'hooks',
  'commands',
  'agents',
  'dependencies',
]

function label(value: unknown) {
  if (typeof value !== 'string') return
  const text = value.replace(/\s+/gu, ' ').trim()
  if (cleanLabel(text)) return text
}

// GitHub may resolve an in-repo symlink to a normal file at this commit.
// Consume only inline content or the same repository's immutable Git blob.
// Never follow a redirect, download_url, submodule or explicit symlink.
async function readIndex(base: string, path: string, commit: string, read: GitReader) {
  const encoded = path.split('/').map(encodeURIComponent).join('/')
  const file = await read(base + '/contents/' + encoded + '?ref=' + commit)
  if (
    file.type !== 'file' ||
    file.path !== path ||
    file.submodule_git_url != null ||
    typeof file.size !== 'number'
  )
    throw new Error('未找到普通文件格式的插件市场清单。')
  checkBytes(file.size)
  const body =
    file.encoding === 'none' && typeof file.sha === 'string' && commitId.test(file.sha)
      ? await read(base + '/git/blobs/' + file.sha)
      : file
  const content = typeof body.content === 'string' ? body.content.replace(/[\r\n]/g, '') : undefined
  if (
    (body.sha !== undefined && body.sha !== file.sha) ||
    body.encoding !== 'base64' ||
    !isBase64(content) ||
    Buffer.byteLength(content, 'base64') !== file.size
  )
    throw new Error('插件市场清单内容不完整。')
  const index = parseMetadata(asText(Buffer.from(content, 'base64'))) as Row
  if (!Array.isArray(index.plugins)) throw new Error('插件市场清单缺少有效的 plugins 数组。')
  return { entries: index.plugins, pluginRoot: row(index.metadata).pluginRoot, encoded }
}

export async function searchMarketplace(
  marketplace: Marketplace,
  query: string,
  read: GitReader,
): Promise<DiscoveryHit[]> {
  const catalog = githubSource(marketplace.repo)
  const { format, ref = catalog?.ref } = marketplace
  if (!catalog || !Object.hasOwn(manifests, format) || (ref !== undefined && !validRef(ref)))
    throw new Error('请检查插件市场的 GitHub 仓库、格式和版本。')
  const {
    base,
    sha: commit,
    ref: requested,
  } = await resolveGitHub(
    {
      kind: 'github',
      source: catalog.repo,
      ref,
      expectedCommit: ref && commitId.test(ref) ? ref : undefined,
    },
    read,
  )
  const path = [catalog.subdir, manifests[format]].filter(Boolean).join('/')
  const { entries, pluginRoot, encoded } = await readIndex(base, path, commit, read)
  const url = 'https://github.com/' + catalog.repo + '/blob/' + commit + '/' + encoded
  const terms = query.trim().toLowerCase().split(/\s+/)
  const pinnedCatalog = { ...catalog, ref: commit }
  const hits: DiscoveryHit[] = []
  for (const entry of entries) {
    const plugin = row(entry)
    const name = plugin.name
    if (!cleanLabel(name) || !/^[\w.-]+$/.test(name)) continue
    const author = label(row(plugin.author).name ?? plugin.author)
    const description = label(plugin.description) ?? ''
    const category = label(plugin.category)
    const keywords = Array.isArray(plugin.keywords) ? plugin.keywords.map(label).filter(Boolean) : []
    const permissions = capabilities.filter((key) => Object.hasOwn(plugin, key))
    const fields = [name, description, category, author, ...keywords, ...permissions].join(' ').toLowerCase()
    if (!terms.every((term) => fields.includes(term))) continue

    const policy = row(plugin.policy)
    const github = target(plugin.source, pinnedCatalog, pluginRoot)
    const sourceType = row(plugin.source).source
    const signals: NonNullable<DiscoveryHit['signals']> = {
      format,
      marketplace: catalog.repo,
      marketplaceRef: requested,
      marketplaceCommit: commit,
    }
    if (category) signals.category = category
    for (const key of ['license', 'version']) {
      const text = label(plugin[key])
      if (text) signals[key] = text
    }
    for (const key of ['authentication', 'installation']) {
      const text = label(policy[key])
      if (text && /^[A-Z_]+$/.test(text)) signals[key] = text
      else if (Object.hasOwn(policy, key)) signals[key] = 'UNKNOWN'
    }
    if (Array.isArray(policy.products)) {
      const products = policy.products.filter((product) => cleanLabel(product) && /^[A-Z_]+$/.test(product))
      if (products.length) signals.products = products
    }
    // Expose only declaration types. Never forward command, hook, permission or server payloads.
    if (permissions.length) signals.permissions = permissions
    let unavailable
    if (
      policy.installation !== undefined &&
      policy.installation !== 'AVAILABLE' &&
      policy.installation !== 'INSTALLED_BY_DEFAULT'
    )
      unavailable = '上游市场未开放此插件的安装。'
    else if (sourceType === 'command') unavailable = '此插件要求在本机执行命令获取内容，当前仅展示清单。'
    else if (sourceType === 'npm' || sourceType === 'archive')
      unavailable = '暂不支持从市场安装 npm 包或下载归档文件。'
    else if (!github) unavailable = '暂不支持此来源或版本，仅支持市场内相对目录和公开 GitHub 仓库。'
    hits.push({
      name,
      description,
      ...(author && { author }),
      listing: { provider: 'marketplace', id: [format, catalog.repo, requested, name].join(':'), url },
      signals,
      source: unavailable || !github ? { kind: 'metadata' } : github,
      ...(unavailable && { unavailable }),
    })
  }
  return hits
}
