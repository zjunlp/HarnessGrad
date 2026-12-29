import type { DiscoveryCandidate } from './discovery-contract.ts'
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import https from 'node:https'
import { basename, join, relative, resolve } from 'node:path'
import { pipeline } from 'node:stream'
import { json, text } from 'node:stream/consumers'
import { createGunzip } from 'node:zlib'
import { unzipSync } from 'fflate'
import { isDeepStrictEqual } from 'node:util'
import type { ImportInventory } from './import-contract.ts'
import { detectDependencies, hasDependencies } from './import-dependencies.ts'
import { asText, checkPlan, classifyImport, collectFiles, planFiles, sourceFileProblem } from './import-files.ts'
import { checkOriginalPaths, collectRelated, pluginManifest, relatedFiles } from './import-related.ts'
import { RequestFailure } from './research-diagnostics.ts'
import { componentDigest, validateStoredDeclaration } from './components.ts'
import { previewAvailability } from './dependency-check.ts'
import { declaration, parseMetadata, receiptManifest, restoreReceipt } from './registry-manifest.ts'
import { HARNESSES, mcpPaths } from './harness.ts'
import { requireHarness } from './component-selection.ts'
import type { Skill, Origin } from '../contract.ts'
import { projectFiles } from './delivery.ts'
import { skillField, validateBundle, validateSkillPath } from './bundle-files.ts'
import { readRegular } from './catalog-files.ts'
import { fileLicense, checkReceiptLicense } from './component-license.ts'

import { nativePackages, nativeRequirements, ownerOf } from './registry-native.ts'
import type { Availability, ImportInput, ReleasedSkill, RegistryInspection } from './registry-contract.ts'
import { publicAddress } from './research-client.ts'
import { privateContent } from './planner-data.ts'

export type Imported = {
  discovery?: DiscoveryCandidate
  skill: Skill
  inventory?: ImportInventory
  archive?: Record<string, string>
  upstream?: Origin
  upstreamGroup?: string
  componentSha256?: string
  source: string
  subdir?: string
  pluginChild?: true
  commit?: string
  ref?: string
  author?: string
  upstreamVersion?: string
  upstreamSource?: string
  sha256?: string
  license?: string
}
type FileMap = Map<string, (used?: number) => Promise<Uint8Array>>
type GitFile = { path: string; mode: string; sha: string; type: string; size?: number }
type GitResult = {
  type?: string
  size?: number
  path?: string
  submodule_git_url?: string | null
  sha?: string
  tree?: GitFile[]
  truncated?: boolean
  encoding?: string
  content?: string
}
export type GitReader = (path: string) => Promise<GitResult>

export function importByteLimit() {
  return Number(process.env.HG_CUSTOMIZATION_IMPORT_BYTES || 1024 * 1024)
}

export function checkBytes(bytes: number) {
  const limit = importByteLimit()
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(bytes) || bytes > limit)
    throw new Error('导入内容超出 HG_CUSTOMIZATION_IMPORT_BYTES 的字节限制。')
}

const host = 'api.github.com'
// Marketplace and direct imports share GitHub's anonymous REST quota. Honor
// the server's reset time without blocking other providers or waiting in a run.
let githubRetryAt = 0
function githubLimit(status?: number) {
  const retry = githubRetryAt > Date.now()
    ? '在 ' + new Date(githubRetryAt).toISOString().slice(0, 19).replace('T', ' ') + ' UTC 后'
    : '稍后'
  const error = new RequestFailure('rate_limit', status, githubRetryAt > Date.now() ? githubRetryAt : undefined)
  error.message = (status ? '请求返回 HTTP ' + status + '，未保留响应正文。' : '本次未发送请求。') +
    '已达到 GitHub 匿名请求限额，请' + retry + '重试，或使用已有的 ZIP 文件导入。'
  return error
}
// Public GitHub REST only. Pin the validated DNS address to this connection,
// use no proxy, credentials or redirects, and never expose upstream errors.
export const github = (path: string, signal?: AbortSignal): ReturnType<GitReader> =>
  new Promise((done, fail) => {
    if (githubRetryAt > Date.now()) return fail(githubLimit())
    // Resolving a ref needs only its object ID. The default response may
    // include a large patch for files unrelated to the selected components.
    const commit = /^\/repos\/[^/]+\/[^/]+\/commits\//.test(path)
    const operation = commit ? '核对 GitHub 提交' : path.includes('/git/trees/') ? '读取 GitHub 目录' : '读取 GitHub 文件'
    const invalid = () => fail(new RequestFailure('invalid_response', 200).during(operation))
    https
      .get(
        {
          hostname: host,
          signal,
          path,
          family: 4,
          agent: false,
          headers: {
            Accept: commit ? 'application/vnd.github.sha' : 'application/vnd.github+json',
            'Accept-Encoding': 'gzip',
            'User-Agent': 'HarnessGrad-local-library',
          },
          rejectUnauthorized: true,
          lookup: publicAddress,
        },
        (response) => {
          const { headers, statusCode } = response
          const exhausted = headers['x-ratelimit-remaining'] === '0'
          const limited = statusCode === 429 || (statusCode === 403 && (exhausted || !!headers['retry-after']))
          if (exhausted || limited) {
            const after = headers['retry-after']
            const reset = exhausted ? Number(headers['x-ratelimit-reset']) * 1000 : 0
            const retry = !after ? 0 : /^\d+$/.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after)
            for (const time of [reset, retry]) {
              if (time > githubRetryAt && Number.isFinite(new Date(time).getTime())) githubRetryAt = time
            }
          }
          if (limited) {
            response.destroy()
            return fail(githubLimit(statusCode))
          }
          const encoding = headers['content-encoding'] ?? 'identity'
          if (response.statusCode !== 200 || !['gzip', 'identity'].includes(encoding)) {
            response.destroy()
            return statusCode === 200 ? invalid() : fail(RequestFailure.http(statusCode, headers['retry-after']).during(operation))
          }
          const body =
            encoding === 'gzip'
              ? pipeline(response, createGunzip(), (error) => {
                  if (error) invalid()
                })
              : response
          if (commit) text(body).then(sha => /^[a-f0-9]{40}$/.test(sha.trim()) ? done({ sha: sha.trim() }) : invalid(), invalid)
          else json(body).then(result => done(result as GitResult), invalid)
        },
      )
      .on('error', error => fail(signal?.aborted ? signal.reason : RequestFailure.transport(error).during(operation)))
  })

function safePath(path: string) {
  return !/[\\:\0-\x1f]/.test(path) && path.split('/').every((s) => s && s !== '.' && s !== '..')
}

export async function resolveGitHub(input: ImportInput, read: GitReader) {
  const match = /^(?:https:\/\/github\.com\/)?([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+?)\/?$/.exec(input.source)
  const ref = input.ref?.trim() || 'HEAD'
  const repo = match?.[2].replace(/\.git$/, '')
  if (!match || !repo || !safePath(repo) || !/^[\w./-]+$/.test(ref) || !safePath(ref))
    throw new Error('请填写公开 GitHub 仓库地址及有效的分支、标签或提交号。')
  if (privateContent([input.source, ref])) throw new Error('请勿在仓库地址或版本名中填写凭证。')
  const base = '/repos/' + match[1] + '/' + repo
  const { sha } = await read(base + '/commits/' + encodeURIComponent(ref))
  if (!sha || !/^[a-f\d]{40}$/.test(sha)) throw new Error()
  if (input.expectedCommit !== undefined && input.expectedCommit !== sha)
    throw new Error('预览后仓库提交已更改，请刷新后重新选取组件。')
  return { base, sha, ref, repo, owner: match[1] }
}

export async function fromGitHub(input: ImportInput, read: GitReader, preview = false) {
  const { base, sha, ref, repo, owner } = await resolveGitHub(input, read)
  let tree: GitResult
  let problem: string | undefined
  try {
    tree = await read(base + '/git/trees/' + sha + '?recursive=1')
    if (!tree.tree || tree.truncated) throw new Error('仓库文件树不完整，请下载所需组件后通过 ZIP 导入。')
  } catch (error) {
    if (!preview) throw error
    problem = sourceFileProblem(error)
    tree ??= {}
  }
  const files: FileMap = new Map()
  const cache = new Map<string, Uint8Array>()
  for (const item of tree.tree ?? []) {
    if (item.type === 'tree') continue
    files.set(item.path, async (used = 0) => {
      if (!/^100(?:644|755)$/.test(item.mode) || item.type !== 'blob' || !/^[a-f\d]{40}$/.test(item.sha))
        throw new Error('组件含链接或不支持的文件类型。')
      if (item.size !== undefined) checkBytes(used + item.size)
      const cached = cache.get(item.sha)
      if (cached) return cached
      const blob = await read(base + '/git/blobs/' + item.sha)
      if (blob.encoding !== 'base64' || typeof blob.content !== 'string') throw new Error()
      const value = Buffer.from(blob.content, 'base64')
      cache.set(item.sha, value)
      return value
    })
  }
  return { files, source: 'https://github.com/' + owner + '/' + repo, commit: sha, ref, author: owner, ...(problem && { problem }) }
}

function localFiles(source: string, root: string) {
  const path = resolve(root, source)
  const rel = relative(root, path)
  if (
    (rel && !safePath(rel)) ||
    !lstatSync(root).isDirectory() ||
    realpathSync(path) !== path ||
    !lstatSync(path).isDirectory()
  )
    throw new Error('请指定导入目录内的组件文件夹。')
  const files: FileMap = new Map()
  function visit(dir: string) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.name === '.git') continue
      const full = join(dir, item.name)
      if (item.isDirectory()) visit(full)
      else if (item.isFile())
        files.set(relative(path, full), async () => {
          const stat = lstatSync(full)
          if (stat.nlink !== 1) throw new Error()
          checkBytes(stat.size)
          return readRegular(full)
        })
      else throw new Error('导入目录中不能包含链接或特殊文件。')
    }
  }
  visit(path)
  return { files, source: rel || '.' }
}

function zipFiles(bytes: Uint8Array) {
  const seen = new Set<string>()
  let total = 0
  const payload = unzipSync(bytes, {
    filter({ name, originalSize, size, compression }) {
      const path = name.replace(/\/$/, '')
      if (!safePath(path) || seen.has(path)) throw new Error()
      seen.add(path)
      total += originalSize
      if ((compression === 0 && size !== originalSize) || ![0, 8].includes(compression)) throw new Error()
      checkBytes(total)
      return path === name
    },
  })
  return new Map(Object.entries(payload).map(([name, value]) => [name, async () => value]))
}

function checkRelease(
  files: FileMap,
  row: ReleasedSkill,
  components: ReturnType<typeof receiptManifest>['components'],
  nativeFiles: Record<string, string>,
) {
  const component = components.size === 1 ? components.values().next().value : undefined
  const origin = component?.origin
  if (
    component?.name !== row.name ||
    component.path !== 'skills/' + row.name ||
    origin?.version !== row.version ||
    origin.source !== row.source ||
    origin.author !== row.author ||
    origin.license !== row.license ||
    !Array.isArray(component.files) ||
    !component.files.includes('SKILL.md')
  )
    throw new Error('索引与组件包内的来源、作者、许可或版本不一致。')
  const wanted = new Set(['manifest.json', 'README.md', ...Object.keys(nativeFiles)])
  for (const file of component.files) {
    if (file !== 'SKILL.md') validateSkillPath(file)
    wanted.add(component.path + '/' + file)
  }
  if (files.size !== wanted.size || [...files.keys()].some((path) => !wanted.has(path)))
    throw new Error('公开组件包文件与清单不一致。')
}

function planComponent(files: FileMap, subdir: string, pluginRoot?: string) {
  const plan = planFiles(files, subdir)
  if (pluginRoot === subdir) {
    for (const file of plan) if (pluginManifest.test(file.path)) {
      file.action = 'archive'
      file.reason = '插件声明仅用于核对元数据，不启用其中的配置。'
    }
  }
  return plan
}

async function assemble(files: FileMap, subdir: string, read: (path: string) => Promise<Uint8Array>, pluginRoot?: string) {
  const prefix = subdir ? subdir + '/' : ''
  const markdown = asText(await read(prefix + 'SKILL.md'))
  const name = skillField(markdown, 'name') ?? ''
  const summary = skillField(markdown, 'description') ?? ''
  const header = markdown.replace(/^\uFEFF/, '').split(/^---[ \t]*\r?$/m)[1] ?? ''
  const upstreamVersion = header.match(/^[ \t]*version:[ \t]*['"]?([\w.+-]+)/m)?.[1]
  const plan = planComponent(files, subdir, pluginRoot)
  checkPlan(plan, markdown)
  const { attachments, fileEncodings, inventory, archive } = await collectFiles(plan, read)
  const skill: Skill = { name, markdown, summary, files: attachments, ...(fileEncodings && { fileEncodings }) }
  return {
    skill,
    inventory,
    ...(archive && { archive }),
    subdir: subdir || undefined,
    upstreamVersion,
    license: fileLicense(skill),
  }
}

async function openSource(input: ImportInput, root: string, archive: Uint8Array | undefined, get: GitReader, preview = false) {
  if (input.expectedCommit !== undefined && input.kind !== 'github')
    throw new Error('仅 GitHub 预览可以指定提交号。')
  if (input.kind === 'index') throw new Error('请使用公开索引导入。')
  const dir = input.subdir?.replace(/^\.\//, '').replace(/\/$/, '') || ''
  if (dir && !safePath(dir)) throw new Error('请填写有效的组件子目录。')
  const bytes =
    input.kind === 'zip' || input.kind === 'run'
      ? (archive ?? Buffer.from(input.source, 'base64'))
      : undefined
  const label = input.zipSource?.trim()
  if (label && (!/^[\p{L}\p{N}_.-]+$/u.test(label) || !safePath(label)))
    throw new Error('ZIP 来源名只支持字母、数字、点、横线和下划线。')
  const { files, ...origin } =
    input.kind === 'github'
      ? await fromGitHub(input, get, preview)
      : input.kind === 'local'
        ? localFiles(input.source, root)
        : {
            files: zipFiles(bytes!),
            source: archive
              ? input.source
              : label
                ? 'ZIP · ' + label
                : 'ZIP SHA-256 · ' + createHash('sha256').update(bytes!).digest('hex'),
          }
  const roots = [...files.keys()]
    .filter((path) => basename(path) === 'SKILL.md' && safePath(path) && (!dir || path.startsWith(dir + '/')))
    .map((path) => path.slice(0, -'SKILL.md'.length).replace(/\/$/, ''))
  let size = 0
  const cache = new Map<string, Uint8Array>()
  const read = async (path: string) => {
    const cached = cache.get(path)
    if (cached) return cached
    let bytes
    try {
      bytes = await files.get(path)!(size)
      checkBytes(size + bytes.byteLength)
    } catch (error) {
      if (input.kind !== 'github' || privateContent(path)) throw error
      const reason = '未能读取 ' + path + '。' + sourceFileProblem(error)
      if (error instanceof RequestFailure) {
        error.message = reason
        throw error
      }
      throw new Error(reason)
    }
    size += bytes.byteLength
    cache.set(path, bytes)
    return bytes
  }
  const decode = async (path: string) => asText(await read(path))
  const hasManifest =
    files.has('manifest.json') && (bytes || roots.some((path) => path.startsWith('skills/')))
  let problem = 'problem' in origin ? origin.problem as string : undefined
  let manifest = receiptManifest(undefined)
  if (hasManifest && !problem) {
    try { manifest = receiptManifest(await decode('manifest.json')) }
    catch (error) {
      if (!preview || input.kind !== 'github') throw error
      problem = sourceFileProblem(error)
    }
  }
  const source: Pick<Imported, 'source' | 'commit' | 'ref' | 'author'> = origin
  const packages = (selected?: string[]) =>
    nativePackages([...files.keys()].filter(safePath), decode, source, input.kind, dir, selected)
  return { files, origin: source, roots, ...manifest, dir, read, decode, bytes, packages, problem }
}

// Discovery is read-only. It opens manifests and Skill headers but never
// fetches a script, service definition or other attachment for presentation.
export async function inspectSource(
  input: ImportInput,
  root: string,
  get: GitReader = github,
  archive?: Buffer,
  skillName?: string,
): Promise<RegistryInspection> {
  if (!['github', 'local', 'zip'].includes(input.kind)) throw new Error('仅支持预览本地目录、GitHub 或 ZIP。')
  const { files, origin, roots, components, decode, packages, problem, dir } = await openSource(input, root, archive, get, true)
  function listing(reason: string, incomplete = false): RegistryInspection {
    const sourceFiles = [...files.keys()].filter(p => safePath(p) && (!dir || p.startsWith(dir + '/')) &&
      !privateContent(p) && classifyImport(p).action !== 'exclude')
    return { source: origin.source, commit: origin.commit, ref: origin.ref, plugins: [], components: [],
      problem: reason, sourceFiles, ...(incomplete && { incomplete: true }) }
  }
  if (problem) return listing(problem, true)
  // Catalogs such as skills.sh often give only a repository and Skill name.
  // Prefer exact directory matches to avoid opening every sibling in a monorepo.
  const matched = skillName ? roots.filter((path) => basename(path) === skillName) : []
  const paths = matched.length ? matched : roots
  let groups
  try { groups = await packages(skillName ? paths : undefined) }
  catch (error) {
    if (input.kind !== 'github') throw error
    return listing(sourceFileProblem(error))
  }
  const plugins = new Map(groups.map((p) => [p.plugin.id, p.plugin]))
  const choices: RegistryInspection['components'] = []
  for (const subdir of paths) {
    const prefix = subdir ? subdir + '/' : ''
    let text
    try { text = await decode(prefix + 'SKILL.md') }
    catch (error) {
      const problem = sourceFileProblem(error)
      choices.push({ subdir, name: basename(subdir) || 'SKILL.md', description: '', problem,
        availability: { status: 'blocked', reasons: [problem] } })
      continue
    }
    const parent = ownerOf(groups, subdir)
    const receipt = components.get(subdir)
    const plugin = receipt?.plugin ?? parent?.plugin
    if (plugin) plugins.set(plugin.id, plugin)
    const name = skillField(text, 'name') ?? ''
    if (skillName && name !== skillName) continue
    const description = skillField(text, 'description') ?? ''
    let problem: string | undefined
    let inventory: ImportInventory | undefined
    let availability: Availability
    try {
      const plan = planComponent(files, subdir, parent?.root)
      // Preview deliberately does not read scripts. Preserve the signed
      // declarations until the attachment contents can be checked at import.
      const sidecar = prefix + 'component.json'
      if (receipt) validateStoredDeclaration(receipt)
      const declared = receipt ?? (files.has(sidecar) ? declaration(parseMetadata(await decode(sidecar)), name) : undefined)
      const dependencies = declared?.dependencies && { ...declared.dependencies, fromFiles: undefined }
      const skill = { name, markdown: text, summary: description, dependencies }
      const native = nativeRequirements(parent, subdir)
      const { related } = relatedFiles(files, subdir, plan, parent?.root)
      inventory = {
        phase: 'preview',
        files: plan.map(({ source, ...row }) => row),
        ...(related.length && { related }),
        dependencies: detectDependencies(skill, native?.services, plan, native?.dependencyNotes),
      }
      checkPlan(plan, text)
      validateBundle([skill])
      availability = previewAvailability({
        kind: declared?.kind, runtime: declared?.runtime, dependencies: inventory.dependencies,
      })
    } catch (error) {
      problem = sourceFileProblem(error)
      availability = { status: 'blocked', reasons: [problem] }
    }
    choices.push({
      subdir,
      name: name || basename(subdir) || 'SKILL.md',
      description,
      pluginId: plugin?.id,
      availability,
      ...(inventory && { inventory }),
      ...(problem && { problem }),
    })
  }
  if (!choices.length) return { ...listing('此版本没有找到匹配的 SKILL.md，无法导入。'), plugins: [...plugins.values()] }
  if (choices.every(c => c.problem)) return {
    ...listing('本版组件均未通过预览检查，请核对各目录的具体原因。'), plugins: [...plugins.values()], components: choices,
  }
  return {
    source: origin.source,
    commit: origin.commit,
    ref: origin.ref,
    plugins: [...plugins.values()],
    components: choices,
  }
}

export async function importSkills(
  input: ImportInput,
  root: string,
  archive?: Uint8Array,
  get: GitReader = github,
  release?: ReleasedSkill,
) {
  const { files, origin, roots, components, harness, dir, read, decode, bytes, packages } = await openSource(
    input,
    root,
    archive,
    get,
  )
  const selected = input.subdirs ?? (!input.batch && roots.includes(dir) ? [dir] : roots)
  if (
    input.subdirs &&
    (new Set(selected).size !== selected.length || selected.some((path) => !roots.includes(path)))
  )
    throw new Error('请选择预览范围内的组件目录，不能重复。')
  if (!selected.length) throw new Error('指定位置没有找到 SKILL.md。')
  if (!input.subdirs && !input.batch && selected.length > 1)
    throw new Error('找到多个组件，请指定子目录或启用批量导入。')
  const groups = await packages(selected)
  const items: Imported[] = []
  if (components.size && selected.some((path) => !components.has(path)))
    throw new Error('交付清单中缺少所选组件。')
  // A single selection from a multi-component delivery still needs the
  // ordered instruction bodies and MCP entries for the project-wide check.
  const selectedPaths = new Set(selected)
  const skills: Skill[] = []
  for (const path of components.size ? components.keys() : selected) {
    const prefix = path ? path + '/' : ''
    if (!files.has(prefix + 'SKILL.md')) throw new Error('交付清单引用了缺失的组件。')
    const receipt = components.get(path)
    if (!selectedPaths.has(path) && receipt?.kind !== 'instruction' && receipt?.kind !== 'mcp') continue
    const parent = ownerOf(groups, path)
    const item = await assemble(files, path, read, parent?.root)
    const sidecar = prefix + 'component.json'
    const upstream = restoreReceipt(
      item.skill,
      receipt,
      files.has(sidecar) ? await decode(sidecar) : undefined,
    )
    if (harness) requireHarness(item.skill, harness, item.skill.name)
    if (parent && receipt && !isDeepStrictEqual(receipt.plugin, parent.plugin))
      throw new Error('原生插件与交付清单中的来源不一致。')
    if (parent) item.skill.plugin = parent.plugin
    const native = nativeRequirements(parent, path)
    const dependencies = detectDependencies(item.skill, native?.services, item.inventory, native?.dependencyNotes)
    // A receipt binds the original digest. Keep any newly discovered
    // requirements in the inventory for review without rewriting its pins.
    if (!receipt && hasDependencies(dependencies)) item.skill.dependencies = dependencies
    const componentSha256 = componentDigest(item.skill)
    if (receipt?.sha256 !== undefined && componentSha256 !== receipt.sha256)
      throw new Error('组件摘要与交付清单不一致。')
    const attribution = upstream ?? item.skill.derivedFrom
    // Check a pinned receipt against the files. Independent native manifests
    // are declarations for review, not integrity checks on a child skill.
    if (receipt && !attribution?.licensePending) checkReceiptLicense(item.license, attribution?.license)
    skills.push(item.skill)
    if (!selectedPaths.has(path)) continue
    items.push({
      ...origin,
      ...item,
      ...(parent && parent.root !== path && { pluginChild: true }),
      inventory: { phase: 'imported', files: item.inventory, dependencies },
      upstream,
      ...(receipt?.pluginGroup && { upstreamGroup: receipt.pluginGroup }),
      componentSha256,
      upstreamVersion: attribution?.version ?? item.upstreamVersion ?? parent?.plugin.version,
      upstreamSource: attribution?.source,
      license: attribution?.license ?? item.license ?? Object.values(parent?.plugin.licenses ?? {})[0],
      author: attribution?.author ?? parent?.author ?? origin.author,
    })
  }
  // Treat native files as evidence only. Never persist upstream config.
  const nativeFiles = components.size ? projectFiles(skills, harness) : {}
  for (const path of ['AGENTS.md', ...HARNESSES.map((target) => mcpPaths(target).archive)]) {
    if (!components.size && (!bytes || groups.length)) continue
    const supplied = files.has(path) ? await decode(path) : undefined
    if (supplied !== nativeFiles[path]) throw new Error('交付包中的 ' + path + ' 与组件清单不一致。')
  }
  if (release) checkRelease(files, release, components, nativeFiles)
  checkOriginalPaths(input.originalPaths)
  const selectedSources = items.map(item => {
    const subdir = item.subdir ?? ''
    return { item, ...relatedFiles(files, subdir, item.inventory!.files, ownerOf(groups, subdir)?.root) }
  })
  if (input.originalPaths?.some(path => !selectedSources.some(s => s.related.some(f => f.path === path))))
    throw new Error('所选原件不在本版组件的共享文件清单中。')
  for (const { item, root, related } of selectedSources) {
    if (!related.length) continue
    const archive = item.archive ?? {}
    await collectRelated(related, root, read, archive, !!origin.commit, input.originalPaths)
    if (Object.keys(archive).length) item.archive = archive
    item.inventory!.related = related
  }
  // Only a pinned download whose entire contents qualified for this
  // selection may be retained. A partial import must never recover excluded
  // files or a sibling Skill through its enclosing ZIP.
  if (archive && input.kind === 'zip' && input.sha256 && items.length === 1) {
    const [item] = items
    const inventory = item.inventory!
    const members = [...inventory.files, ...inventory.related ?? []]
    const total = members.reduce((n, f) => n + (f.bytes ?? 0), archive.byteLength)
    if (files.size === members.length && members.every(f => f.sha256 && !f.missing && f.action !== 'exclude') &&
        total <= importByteLimit() && createHash('sha256').update(archive).digest('hex') === input.sha256 &&
        !privateContent(Buffer.from(archive).toString().replaceAll('\0', ''))) {
      // '/' addresses the source itself and cannot collide with a member.
      const path = '/'
      const related = inventory.related ??= []
      related.push({ path, action: 'archive', bytes: archive.byteLength, sha256: input.sha256,
        reason: '下载的完整发布包，仅供核对，不随组件安装。' })
      const originals = item.archive ??= {}
      originals['/' + path] = Buffer.from(archive).toString('base64')
    }
  }
  // Different subdirectories can supply alternatives with the same install name.
  return items
}
