import { createHash } from 'node:crypto'
import type { PluginSource } from './plugin-contract.ts'
import { privateContent } from './planner-data.ts'
import { parseMetadata, checkedPlugin, declaredCapability } from './registry-manifest.ts'

const formats = {
  '.codex-plugin/plugin.json': 'codex',
  '.claude-plugin/plugin.json': 'claude',
  'plugin.json': 'native',
} as const
type Manifest = keyof typeof formats
export type NativePackage = {
  root: string
  plugin: PluginSource
  author?: string
  license?: string
  directories: string[]
  services: string[]
  dependencyNotes: string[]
}

const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const within = (path: string, base: string) => !base || path === base || path.startsWith(base + '/')
const join = (root: string, path: string) => (root ? root + '/' + path : path)
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function label(raw: unknown) {
  if (typeof raw !== 'string' || !raw.trim()) return
  const value = raw.trim()
  if (/[\\/\x00-\x1f\x7f]/.test(value) || privateContent(value))
    throw new Error('请检查原生插件的名称、版本、作者或许可证。')
  return value
}

// Only project inert identifiers. Do not return commands, service URLs,
// environment values, script bodies or arbitrary nested configuration.
function identifiers(values: unknown) {
  const keys = object(values) ? Object.keys(values) : Array.isArray(values) ? values : [values]
  return keys.filter((s): s is string => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(s))
}

const descriptive = new Set([
  '$schema',
  'name',
  'displayName',
  'version',
  'description',
  'author',
  'authors',
  'license',
  'keywords',
  'category',
  'repository',
  'homepage',
  'interface',
  'skills',
])
function warnings(
  data: Record<string, unknown>,
  gaps: Set<string>,
  services: Set<string>,
  notes: Set<string>,
) {
  for (const [key, value] of Object.entries(data)) {
    if (descriptive.has(key) || !declaredCapability(value)) continue
    switch (key) {
      case 'apps':
      case 'connectors':
        services.add('app')
        gaps.add('原生应用连接未接入，请核对服务要求。')
        break
      case 'mcp':
      case 'mcpServers':
      case 'mcp_servers':
        services.add('mcp')
        gaps.add('原生 MCP 服务未接入，工具可用性待核对。')
        break
      case 'hooks':
        gaps.add('未启用原生 Hooks。')
        break
      case 'requires':
      case 'dependencies':
        notes.add('尚未核验上游插件声明的依赖，请检查插件清单。')
        gaps.add(
          '尚未安装原生插件依赖' +
            identifiers(value)
              .map((s) => ' ' + s)
              .join('、') +
            '。',
        )
        break
      case 'extensions': {
        if (!object(value)) {
          notes.add('未能识别上游插件的扩展要求。')
          gaps.add('未识别原生扩展。')
          break
        }
        for (const [extension, config] of Object.entries(value)) {
          const names = identifiers(extension)
          if (!names.length) notes.add('未能识别上游插件的扩展要求。')
          if (object(config)) {
            names.push(...identifiers(config.requires), ...identifiers(config.connections))
          }
          for (const name of names) services.add(name)
          gaps.add('尚未接入原生扩展' + (names.length ? ' ' + names.join('、') : '') + '。')
        }
        break
      }
      default:
        gaps.add('未处理原生配置' + (identifiers(key).length ? ' ' + key : '') + '。')
    }
  }
}

// The source tree alone controls file reads. A malicious manifest cannot
// redirect a lookup to an arbitrary repository blob or a host path.
function declaredPaths(raw: unknown, root: string) {
  if (raw === undefined) return []
  const result: string[] = []
  for (const value of Array.isArray(raw) ? raw : [raw]) {
    if (typeof value !== 'string') throw new Error('原生插件的 skills 需要使用相对目录。')
    if (value === '.' || value === './') {
      result.push(root)
      continue
    }
    const path = value.replace(/^\.\//, '').replace(/\/$/, '')
    if (!path || /[\\:\x00-\x1f]/.test(path) || path.split('/').some((s) => !s || s === '.' || s === '..'))
      throw new Error('原生插件包含无效的相对目录。')
    result.push(join(root, path))
  }
  return result
}

export async function nativePackages(
  paths: string[],
  decode: (path: string) => Promise<string>,
  origin: { source: string; commit?: string },
  kind: string,
  scope: string,
  selected?: string[],
): Promise<NativePackage[]> {
  const manifests = new Map<string, Manifest[]>()
  const variants = Object.keys(formats) as Manifest[]
  const tree = new Set(paths)
  for (const path of paths) {
    const manifest = variants.find((name) => path === name || path.endsWith('/' + name))
    if (!manifest) continue
    // A plugin.json in a Skill's sample assets remains an ordinary attachment.
    if (
      [...path.matchAll(/(^|\/)(?:assets|references|scripts)\//gi)].some((match) =>
        tree.has(path.slice(0, match.index + match[1].length) + 'SKILL.md'),
      )
    )
      continue
    const root = path === manifest ? '' : path.slice(0, -manifest.length - 1)
    if (selected ? !selected.some((dir) => within(dir, root)) : !within(root, scope) && !within(scope, root))
      continue
    const list = manifests.get(root) ?? []
    list.push(manifest)
    manifests.set(root, list)
  }
  const helpers = new Set<string>()
  for (const path of paths) {
    const key = path.split('/').at(-1)!
    const dir = path.slice(0, Math.max(0, path.lastIndexOf('/')))
    if (/\.py$/.test(key) && /(^|\/)(?:scripts|lib|src|helpers)\//.test(path)) helpers.add(dir)
  }
  const groups: NativePackage[] = []
  for (const [root, names] of manifests) {
    const gaps = new Set<string>()
    const services = new Set<string>()
    const notes = new Set<string>()
    const directories = new Set([join(root, 'skills')])
    const proofs: string[][] = []
    const authors = new Set<string>()
    let name: string | undefined, version: string | undefined, license: string | undefined
    names.sort((a, b) => variants.indexOf(a) - variants.indexOf(b))
    for (const file of names) {
      const text = await decode(join(root, file))
      proofs.push([file, text])
      const data = parseMetadata(text)
      if (
        file === 'plugin.json' &&
        data.$schema !== undefined &&
        data.$schema !== 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
      )
        gaps.add('该插件清单使用未识别的格式，需核对原生能力。')
      const current = label(data.name)
      if (!current) throw new Error('原生插件清单缺少名称。')
      const tag = label(data.version)
      if ((name && current !== name) || (tag && version && version !== tag))
        gaps.add('不同宿主清单的名称或版本有差异，请核对来源。')
      name ??= current
      version ??= tag
      for (const item of [data.author, ...(Array.isArray(data.authors) ? data.authors : [])]) {
        const author = label(object(item) ? item.name : item)
        if (author) authors.add(author)
      }
      const rights = label(data.license)
      if (license && rights && license !== rights) throw new Error('原生插件清单中的许可相互冲突。')
      license ??= rights
      for (const dir of declaredPaths(data.skills, root)) directories.add(dir)
      warnings(data, gaps, services, notes)
      if (data.hooks === undefined && tree.has(join(root, 'hooks/hooks.json'))) gaps.add('未启用原生 Hooks。')
      if (tree.has(join(root, '.app.json'))) {
        gaps.add('原生应用连接未接入，请核对服务要求。')
        services.add('app')
      }
      if (['mcp.json', '.mcp.json'].some((path) => tree.has(join(root, path)))) {
        gaps.add('原生 MCP 服务未接入，工具可用性待核对。')
        services.add('mcp')
      }
    }
    for (const feature of ['agents', 'commands', 'output-styles']) {
      if (paths.some((path) => path.startsWith(join(root, feature + '/'))))
        gaps.add('未启用原生目录 ' + feature + '。')
    }
    const member = (path: string) => [...directories].some((dir) => within(path, dir))
    if ([...helpers].some(member)) gaps.add('仅保留 Python 脚本源码，尚未验证运行依赖。')
    const source = kind === 'github' ? origin.source.toLowerCase() : origin.source
    const revision = origin.commit ?? hash([proofs, [...gaps]])
    const manifest = names[0]
    const plugin = checkedPlugin({
      id: 'upstream-' + hash([kind, source, root, name]).slice(0, 24),
      name,
      version: version ?? revision.slice(0, 12),
      format: formats[manifest],
      manifest,
      revision,
      ...(gaps.size && { gaps: [...gaps] }),
    })
    groups.push({
      root,
      plugin,
      author: [...authors].join('、') || undefined,
      license,
      directories: [...directories],
      services: [...services].sort(),
      dependencyNotes: [...notes].sort(),
    })
  }
  return groups.sort((a, b) => b.root.length - a.root.length)
}

export function ownerOf(packages: NativePackage[], dir: string) {
  const nearest = packages.find((p) => within(dir, p.root))
  if (nearest && (dir === nearest.root || nearest.directories.some((base) => within(dir, base))))
    return nearest
}

// The host plugin may offer optional integrations beside a standalone
// child. Explicit requirements of that child still come from its own files.
export function nativeRequirements(parent: NativePackage | undefined, dir: string) {
  return dir === parent?.root ? parent : undefined
}
