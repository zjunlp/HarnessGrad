import { constants as bufferLimits } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { isBuiltin } from 'node:module'
import { posix } from 'node:path'
import type { Skill } from '../contract.ts'
import type { ImportDependencies, ImportFile } from './import-contract.ts'
import { isNodeHelper, isPythonHelper, skillRuntimeFields } from './bundle-files.ts'
import { privateContent } from './planner-data.ts'

const version = String.raw`(?:~=|==|!=|<=|>=|<|>)\d[\w.+!*-]*`
const range = String.raw`${version}(?:,${version})*`
const python = new RegExp('^' + range + '$')
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/
const requirement = new RegExp(
  String.raw`^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\[[\w.-]+(?:,[\w.-]+)*\])?(?:${range})?$`,
)
const review = /^[\p{L}\p{N} 。、：，；（）：().,_+\-]+$/u
const patterns = { python, packages: requirement, services: identifier, commands: identifier, notes: review }
const keys = Object.keys(patterns) as (keyof typeof patterns)[]

export function validateDependencies(input: unknown): asserts input is ImportDependencies {
  const data = input as ImportDependencies
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    typeof data.network !== 'boolean' ||
    Object.keys(data).some((key) => key !== 'network' && key !== 'restrictions' && key !== 'fromFiles' && !Object.hasOwn(patterns, key)) ||
    keys.some(
      (key) =>
        !Array.isArray(data[key]) ||
        data[key].some((item) => typeof item !== 'string' || !item.trim() || !patterns[key].test(item)),
    ) ||
    (data.restrictions !== undefined && (!Array.isArray(data.restrictions) ||
      data.restrictions.some(value => typeof value !== 'string' || !review.test(value)))) ||
    (data.fromFiles !== undefined && (!data.fromFiles || typeof data.fromFiles !== 'object' ||
      Array.isArray(data.fromFiles) || Object.entries(data.fromFiles).some(([key, values]) =>
        !['packages', 'python', 'commands', 'notes'].includes(key) || !Array.isArray(values) ||
        values.some(value => !data[key as keyof typeof patterns].includes(value))))) ||
    privateContent(input)
  )
    throw new Error('组件依赖声明无效，请核对版本范围、程序和服务标识，不要填写命令行、网址或凭证。')
}

export function hasDependencies(deps: ImportDependencies) {
  return !!deps.restrictions?.length || deps.network || keys.some((key) => deps[key].length > 0)
}

const unsupported = '存在未能静态解析的依赖，请核对并补充实际需要的包。'

export const testSource =
  /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|(?:^|\/)(?:test_[^/]+|[^/]+_test)\.(?:py|[mc]js)$|\.(?:test|spec)\.[mc]js$/i

const unsupportedScripts = [
  [/\.(?:sh|bash|zsh|fish|ksh)$/i, 'Shell'],
  [/\.(?:ps1|psm1|bat|cmd)$/i, 'PowerShell 或 Windows 命令'],
  [/\.(?:js|cjs|mjs|ts|tsx|jsx)$/i, 'JavaScript 或 TypeScript'],
  [/\.(?:php|pl|rb|r|lua|jl)$/i, '其他语言'],
  [/\.py$/i, '非标准路径的 Python'],
] as const
const unsupportedReasons = unsupportedScripts.map(
  ([, language]) => '无法安装 ' + language + ' 脚本，仅支持指定目录中的 Python、mjs 和 cjs 文件。',
)

const permissions = '未适配 SKILL.md 的 allowed-tools 工具权限声明，请在派生时重写说明。'

export function unsupportedScript(path: string) {
  if (testSource.test(path)) return
  const index = unsupportedScripts.findIndex(([pattern]) => pattern.test(path))
  return unsupportedReasons[index]
}

const requirementsFile = /(?:^|\/)requirements(?:[-_.][\w.-]+)?\.txt$/i
export const nodeManifest = /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/i

// The parser receives source only on stdin. It constructs syntax objects but
// never links modules, runs scripts, resolves packages or loads a user loader.
const parseModules = `
const vm = require('node:vm')
const chunks = []
process.stdin.on('data', chunk => chunks.push(chunk))
process.stdin.on('end', () => {
  const files = JSON.parse(Buffer.concat(chunks).toString())
  try {
    const requests = files.map(([path, source]) => {
      if (path.endsWith('.mjs'))
        return new vm.SourceTextModule(source).moduleRequests.map(item => item.specifier)
      new vm.Script(source)
      return []
    })
    process.stdout.write(JSON.stringify(requests))
  } catch { process.exitCode = 2 }
})
`

const nodeSyntax = 'Node.js 脚本未通过语法检查。'
const nodeReview = 'Node.js 脚本需要外部模块、缺失文件或动态加载，请人工核对。'
const nodeUnavailable = '无法完成 Node.js 静态检查，请检查 Node.js 26 运行环境。'
type NodeSources = [string, string][]
const nodeResults = new WeakMap<Record<string, string>, { sources: NodeSources; result: string }>()

function inspectModules(files: NodeSources) {
  const parsed = spawnSync(
    process.execPath,
    ['--permission', '--no-addons', '--no-warnings', '--experimental-vm-modules', '--input-type=commonjs', '-e', parseModules],
    {
      input: JSON.stringify(files),
      encoding: 'utf8',
      env: {},
      cwd: '/',
      maxBuffer: bufferLimits.MAX_STRING_LENGTH,
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  )
  if (parsed.status !== 0) return parsed.status === 2 ? nodeSyntax : nodeUnavailable
  const imports: string[][] = JSON.parse(parsed.stdout)
  const installed = new Set(files.map(([path]) => path))
  for (const [i, [path, source]] of files.entries()) {
    // Treat ambiguous loaders as review-only, including aliases of require.
    // False positives in comments or strings are preferable to guessing.
    if (/\b(?:import\s*[(/]|eval\b|Function\b|createRequire\b|getBuiltinModule\b|dlopen\b|_load\b|mainModule\b|binding\b)|\\u/.test(source))
      return nodeReview
    const remaining = path.endsWith('.cjs')
      ? source.replace(/\brequire\s*\(\s*(['"])([^'"\\\r\n]+)\1\s*\)/g, (_, _quote, specifier) => {
          imports[i].push(specifier)
          return ''
        })
      : source
    if (/\brequire\b/.test(remaining)) return nodeReview
    for (const specifier of imports[i]) {
      const name = specifier.replace(/^node:/, '')
      if (/^(?:module|vm|child_process|worker_threads|cluster|inspector)(?:\/|$)/.test(name)) return nodeReview
      if (isBuiltin(specifier)) continue
      if (!/^\.\.?\//.test(specifier) || !installed.has(posix.join(posix.dirname(path), specifier)))
        return nodeReview
    }
  }
  return ''
}

export function nodeIssue(skill: Skill): string {
  if (!skill.files) return ''
  const sources = Object.entries(skill.files).filter(([path]) => isNodeHelper(path))
  if (!sources.length) return ''
  if (Object.keys(skill.files).some((path) => nodeManifest.test(path) || /(?:^|\/)node_modules\//i.test(path)))
    return nodeReview
  // Repeated validation can share the syntax result while the exact file map
  // is alive. In-place additions, removals and edits all invalidate the result.
  const prior = nodeResults.get(skill.files)
  if (
    prior && sources.length === prior.sources.length &&
    sources.every(([path, source], i) => prior.sources[i][0] === path && prior.sources[i][1] === source)
  )
    return prior.result
  try {
    const result = inspectModules(sources)
    if (result !== nodeUnavailable) nodeResults.set(skill.files, { sources, result })
    return result
  } catch {
    return nodeUnavailable
  }
}

// Parse inert names and version ranges only. Do not follow includes, evaluate
// markers, interpolate variables or fetch URLs from a package declaration.
export function normalizePackage(line: string) {
  const item = typeof line === 'string' && !/[\r\n]|[\w.-]\s+[\w.-]/.test(line) ? line.replace(/\s+/g, '') : ''
  if (!requirement.test(item))
    throw new Error('请只提供 Python 包名、可选扩展和版本约束，例如 sample[table]>=1.0,<3。不接受网址、安装选项或多行声明。')
  return item
}

function addPackage(deps: ImportDependencies, line: string) {
  try { deps.packages.push(normalizePackage(line)) }
  catch { deps.notes.push(unsupported) }
}

// Strict subset of PEP 723. Unrecognised TOML remains reviewable but cannot
// silently turn into an empty requirements list.
function inlineScript(deps: ImportDependencies, text: string) {
  const lines = text.split(/\r?\n/)
  let found = false
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== '# /// script') continue
    if (found) deps.notes.push(unsupported)
    found = true
    const block: string[] = []
    while (++i < lines.length && lines[i] !== '# ///') {
      if (!/^#(?: |$)/.test(lines[i])) break
      block.push(
        lines[i]
          .slice(2)
          .replace(/(?:^|\s)#.*$/, '')
          .trim(),
      )
    }
    if (lines[i] !== '# ///') {
      deps.notes.push(unsupported)
      continue
    }
    let content = block.join('\n').trim()
    content = content.replace(
      /^requires-python\s*=\s*(['"])([^'"\n]*)\1\s*$/gm,
      (_, _quote, value: string) => {
        const spec = value.replace(/\s/g, '')
        if (python.test(spec)) deps.python.push(spec)
        else deps.notes.push(unsupported)
        return ''
      },
    )
    content = content.replace(
      /^dependencies\s*=\s*\[((?:[^\]"']|"[^"\n]*"|'[^'\n]*')*)\]\s*$/gm,
      (_, list: string) => {
        const rest = list.replace(/(['"])([^'"\n]*)\1\s*(?:,|$)/g, (_, _quote, value: string) => {
          addPackage(deps, value)
          return ''
        })
        if (rest.trim()) deps.notes.push(unsupported)
        return ''
      },
    )
    if (content.trim()) deps.notes.push(unsupported)
  }
}

const fileFields = ['python', 'packages', 'commands', 'notes'] as const

// Remove contributions of the previous file set before recomputing them.
// A matching independent declaration survives even if a script is removed.
export function detectDependencies(
  skill: Skill,
  integrations: string[] = [],
  inventory: ImportFile[] = [],
  notes: string[] = [],
): ImportDependencies {
  const declared = skill.dependencies
  if (declared !== undefined) validateDependencies(declared)
  const deps: ImportDependencies = {
    python: [...(declared?.python ?? [])],
    packages: [...(declared?.packages ?? [])],
    services: [...(declared?.services ?? [])],
    commands: [...(declared?.commands ?? [])],
    network: declared?.network ?? false,
    notes: [...(declared?.notes ?? [])],
  }
  for (const key of fileFields)
    deps[key] = deps[key].filter(value => !declared?.fromFiles?.[key]?.includes(value))
  const files: ImportDependencies = { python: [], packages: [], commands: [], services: [], network: false, notes: [...notes] }
  const paths = Object.keys(skill.files ?? {})
  if (paths.some(isNodeHelper)) {
    files.commands.push('node')
    const issue = nodeIssue(skill)
    if (issue) deps.restrictions = [issue]
  }
  if (skillRuntimeFields(skill.markdown).includes('allowed-tools'))
    (deps.restrictions ??= []).push(permissions)

  // Native hosts may expose additional integrations. None is enabled just
  // because its config is present. Required services live in the declaration.
  const offered = new Set(integrations)
  for (const { path, action } of inventory) {
    if (/^\.?mcp\.json$/i.test(path)) offered.add('mcp')
    if (path === '.app.json') offered.add('app')
    if (nodeManifest.test(path) || /^(?:Pipfile(?:\.lock)?|pyproject\.toml|uv\.lock|poetry\.lock|environment\.ya?ml)$/i.test(path))
      files.notes.push('附加清单未自动解析，请核对脚本实际需要的依赖。')
    if (testSource.test(path) || action === 'install') continue
    if (action === 'archive' || /^(?:scripts|lib|src|helpers)\//i.test(path)) {
      const reason = unsupportedScript(path)
      if (reason) files.notes.push(reason)
    }
    if (requirementsFile.test(path) || /^scripts\//i.test(path))
      files.notes.push('部分依赖清单或脚本目录中的文件未安装，请核对文件列表。')
  }
  for (const id of offered)
    files.notes.push('未启用上游集成 ' + id + '，请核对所选用法是否需要该服务。')

  // The component's requirements.txt is the default. A standalone scripts/
  // directory may carry its own when the component has no root manifest.
  const primary = paths.find(path => /^requirements\.txt$/i.test(path)) ??
    paths.find(path => /^scripts\/requirements\.txt$/i.test(path))
  for (const [path, content] of Object.entries(skill.files ?? {})) {
    if (path === primary) {
      for (const [i, raw] of content.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
        const line = raw.replace(/(?:^|\s)#.*$/, '').trim()
        if (!line) continue
        try { files.packages.push(normalizePackage(line)) }
        catch { files.notes.push('主依赖清单第 ' + (i + 1) + ' 行' + unsupported) }
      }
    } else if (requirementsFile.test(path) && !/^(?:assets|references|docs)\//i.test(path)) {
      files.notes.push('其他依赖清单未自动启用，请查阅附件并按需改写主清单或声明 runtime.packages。')
    } else if (isPythonHelper(path)) {
      inlineScript(files, content.replace(/^\uFEFF/, ''))
    }
  }
  for (const key of fileFields) {
    const added = [...new Set(files[key])].filter(value => !deps[key].includes(value)).sort()
    if (added.length) {
      (deps.fromFiles ??= {})[key] = added
      deps[key].push(...added)
    }
  }
  for (const key of keys) deps[key] = [...new Set(deps[key])].sort()
  validateDependencies(deps)
  return deps
}
