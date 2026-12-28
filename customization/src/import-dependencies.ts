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
    Object.keys(data).some((key) => key !== 'network' && key !== 'fromScripts' && !Object.hasOwn(patterns, key)) ||
    keys.some(
      (key) =>
        !Array.isArray(data[key]) ||
        data[key].some((item) => typeof item !== 'string' || !item.trim() || !patterns[key].test(item)),
    ) ||
    (data.fromScripts !== undefined && (!data.fromScripts || typeof data.fromScripts !== 'object' ||
      Array.isArray(data.fromScripts) || Object.entries(data.fromScripts).some(([key, values]) =>
        key === 'network' ? values !== true || !data.network :
          !['packages', 'python', 'notes'].includes(key) || !Array.isArray(values) ||
          values.some(value => !data[key as keyof typeof patterns].includes(value))))) ||
    privateContent(input)
  )
    throw new Error('组件依赖声明无效，请核对版本范围、程序和服务标识，不要填写命令行、网址或凭证。')
}

export function hasDependencies(deps: ImportDependencies) {
  return deps.network || keys.some((key) => deps[key].length > 0)
}

const unsupported = '存在未能静态解析的依赖，请人工核对。'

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

const permissions = '未适配 SKILL.md 的 allowed-tools 工具权限声明，仅可保存草稿。'

export function blocksInstallation(note: string) {
  return note === permissions || unsupportedReasons.includes(note)
}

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
const nodeNetwork = 'Node.js 脚本声明了联网能力。'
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
    if (/\b(?:fetch|WebSocket|EventSource)\b/.test(source)) return nodeNetwork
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
      if (/^(?:https?|http2|dgram|dns|net|tls)(?:[/:]|$)/.test(name)) return nodeNetwork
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
function addPackage(deps: ImportDependencies, line: string) {
  const item = /[\w.-]\s+[\w.-]/.test(line) ? '' : line.replace(/\s+/g, '')
  if (requirement.test(item)) deps.packages.push(item)
  else deps.notes.push(unsupported)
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

// Recognize calls in syntax, not comments or examples in Python strings.
// The parser receives plain text on stdin and never imports the component.
const inspectPython = String.raw`
import ast, json, sys
tree = ast.parse(sys.stdin.read())
def network(call):
    if not isinstance(call, ast.Call): return False
    f = call.func
    if isinstance(f, ast.Name): return f.id in ("urlopen", "urlretrieve")
    if not isinstance(f, ast.Attribute): return False
    return f.attr in ("urlopen", "urlretrieve") or (isinstance(f.value, ast.Name)
        and f.value.id in ("requests", "httpx") and f.attr in ("get", "post", "request"))
print(json.dumps(any(network(n) for n in ast.walk(tree))))
`
const pythonCalls = new WeakMap<Record<string, string>, Map<string, { content: string; network: boolean }>>()
function callsNetwork(files: Record<string, string>, path: string, content: string) {
  if (!/\b(?:urlopen|urlretrieve|requests|httpx)\b/.test(content)) return false
  let memo = pythonCalls.get(files)
  if (!memo) pythonCalls.set(files, memo = new Map())
  const prior = memo.get(path)
  if (prior?.content === content) return prior.network
  const parsed = spawnSync('/usr/bin/python3', ['-IBS', '-c', inspectPython], {
    input: content, encoding: 'utf8', env: {}, cwd: '/', stdio: ['pipe', 'pipe', 'ignore'],
  })
  if (parsed.status !== 0) return undefined
  const network = parsed.stdout.trim() === 'true'
  memo.set(path, { content, network })
  return network
}

const scriptFields = ['python', 'packages', 'notes'] as const

// A component carries its complete effective requirements. Only recompute the
// subset contributed by scripts. Explicit manifest requirements and on-disk
// requirements files survive editing or removing a script.
export function detectDependencies(
  skill: Skill,
  services: string[] = [],
  inventory: ImportFile[] = [],
  notes: string[] = [],
): ImportDependencies {
  const declared = skill.dependencies
  if (declared !== undefined) validateDependencies(declared)
  const deps: ImportDependencies = {
    python: [...(declared?.python ?? [])],
    packages: [...(declared?.packages ?? [])],
    services: [...(declared?.services ?? []), ...services],
    commands: [...(declared?.commands ?? [])],
    network: declared?.network ?? false,
    notes: [...(declared?.notes ?? []), ...notes],
  }
  for (const key of scriptFields)
    deps[key] = deps[key].filter(value => !declared?.fromScripts?.[key]?.includes(value))
  if (declared?.fromScripts?.network) deps.network = false
  const text = skill.markdown
  if (Object.keys(skill.files ?? {}).some(isNodeHelper)) {
    deps.commands.push('node')
    const issue = nodeIssue(skill)
    if (issue === nodeNetwork) deps.network = true
    if (issue) deps.notes.push(issue)
  }
  if (skillRuntimeFields(text).includes('allowed-tools')) deps.notes.push(permissions)
  for (const { path, action } of inventory) {
    if (/^\.?mcp\.json$/i.test(path)) deps.services.push('mcp')
    if (path === '.app.json') deps.services.push('app')
    if (
      nodeManifest.test(path) ||
      /^(?:Pipfile(?:\.lock)?|pyproject\.toml|uv\.lock|poetry\.lock|environment\.ya?ml)$/i.test(
        path,
      )
    )
      deps.notes.push('组件还包含其他依赖清单，请人工核对。')
    if (testSource.test(path)) continue
    if (action === 'archive' || (action === 'exclude' && /^(?:scripts|lib|src|helpers)\//i.test(path))) {
      const reason = unsupportedScript(path)
      if (reason) {
        deps.notes.push(reason)
        continue
      }
    }
    if (action !== 'install' && (requirementsFile.test(path) || /^scripts\//i.test(path)))
      deps.notes.push('有依赖或脚本目录中的文件未安装，请人工核对。')
  }

  const scripts: ImportDependencies = { python: [], packages: [], commands: [], services: [], notes: [], network: false }
  for (const [path, content] of Object.entries(skill.files ?? {})) {
    if (requirementsFile.test(path) && !/^(?:assets|references|docs)\//i.test(path)) {
      for (const raw of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
        const line = raw.replace(/(?:^|\s)#.*$/, '').trim()
        if (line) addPackage(deps, line)
      }
    } else if (isPythonHelper(path)) {
      const source = content.replace(/^\uFEFF/, '')
      inlineScript(scripts, source)
      const network = callsNetwork(skill.files!, path, source)
      if (network === undefined) scripts.notes.push('未能核对 Python 的离线运行条件。')
      if (network) scripts.network = true
    }
  }
  for (const key of scriptFields) {
    const added = [...new Set(scripts[key])].filter(value => !deps[key].includes(value)).sort()
    if (added.length) {
      (deps.fromScripts ??= {})[key] = added
      deps[key].push(...added)
    }
  }
  if (scripts.network && !deps.network) {
    deps.network = true
    deps.fromScripts = { ...deps.fromScripts, network: true }
  }
  for (const key of keys) deps[key] = [...new Set(deps[key])].sort()
  validateDependencies(deps)
  return deps
}
