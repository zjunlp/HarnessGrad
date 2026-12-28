import type { Skill } from '../contract.ts'
import { analysisTool } from './analysis-tool.ts'
import { isPythonHelper, validateSkillPath } from './bundle-files.ts'
import { nodeIssue } from './import-dependencies.ts'

export const filesSchema = {
  type: 'object',
  additionalProperties: { type: 'string', minLength: 1 },
  description:
    '相对路径到完整文本的映射，提交时替换该类附件。reference 写 references/ 下的只读资料，template 写 assets/ 下的只读模板，可用 md、txt、csv、tsv、json、yaml 等。instruction 省略。' +
    'skill、tool 可提交 scripts/*.py，正文说明如何从项目根目录运行 python3 .agents/skills/<组件名>/scripts/<脚本>.py 及参数。' +
    'mcp 可用 scripts/*.py 提交完整 stdio 服务，正文说明工具名和参数。使用 handler 时省略 files。' +
    '默认使用标准库。skill 和 tool 可在 runtime.packages 或 Python 脚本的 PEP 723 元数据中列明所需的包及版本约束，宿主合并声明后按授权准备。禁止联网、启动外部进程、依赖本机文件或硬编码案例和答案。禁止提交配置或许可文件。',
}

export function isEditableScript(path: string) {
  return path.startsWith('scripts/') && isPythonHelper(path)
}

export function readAttachments(value: unknown, directory: 'scripts/' | 'assets/' | 'references/') {
  const files: Record<string, string> = {}
  if (value !== undefined) {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    )
      throw new Error('files 应按 ' + directory + ' 下的相对路径提供附件文本。')
    for (const [path, source] of Object.entries(value)) {
      validateSkillPath(path)
      if (directory === 'scripts/' && !isEditableScript(path))
        throw new Error('脚本附件仅接受 scripts/ 下的 Python 源码。')
      if (!path.startsWith(directory) || typeof source !== 'string' || !source.trim())
        throw new Error('该类附件只接受 ' + directory + ' 下的非空文件。')
      files[path] = source
    }
  }
  return files
}

export function readScripts(value: unknown, body: string, owner: string, previous?: Skill, entry?: string) {
  const files = readAttachments(value, 'scripts/')
  // An author may extract a previously local script to a separate component
  // without renaming the script itself. Ignore calls to that new owner here.
  const local = body
    .replaceAll('\\', '/')
    .replace(/\.agents\/skills\/([a-z0-9-]+)\/scripts\//g, (prefix, name) => (name === owner ? prefix : ''))
  for (const path of Object.keys(previous?.files ?? {})) {
    if (isEditableScript(path) && !Object.hasOwn(files, path) && local.includes(path))
      throw new Error('正文仍引用已移除的脚本，请补上文件或修订调用方法。')
  }
  const paths = Object.keys(files)
  if (!paths.length) return { files, note: '' }
  const root = '.agents/skills/' + owner + '/'
  if (entry !== undefined && (typeof entry !== 'string' || !Object.hasOwn(files, entry)))
    throw new Error('工具 entry 必须与随附脚本路径一致，可用路径为 ' + paths.join('、') + '。')
  // Supply the real install path for an unambiguous script. Never invent its
  // CLI parameters or select one of several unspecified scripts as the entry.
  let selected = entry ? [entry] : paths.filter((path) => local.includes(path))
  if (!selected.length) {
    const named = paths.filter((path) => local.includes(path.split('/').at(-1)!))
    if (paths.length > 1 && named.length !== 1)
      throw new Error(
        '多个附件中无法确定入口脚本。请在 body 中写明 python3 ' +
          root +
          ' 后的确切路径与实际参数，可选脚本为 ' +
          paths.join('、') +
          '。',
      )
    selected = paths.length === 1 ? paths : named
  }
  const missing = selected.filter((path) => !body.includes(root + path))
  if (!missing.length) return { files, note: '' }
  const start = /\p{Script=Han}/u.test(body)
    ? '从项目根目录调用时，请使用以下命令前缀并按脚本要求传参。'
    : 'From the project root, use the following command prefix with the arguments required by the script.'
  const commands = missing.map((path) => '- `python3 ' + root + path + '`')
  return { files, note: '\n' + start + '\n\n' + commands.join('\n') + '\n' }
}

// Only this fixed checker runs. Source files travel as data over stdin and
// never appear in command lines, interpreter diagnostics or host files.
const checker = `
import json
for index, source in enumerate(json.loads(reference)):
    try:
        compile(source.encode("utf-8"), "<skill>", "exec", dont_inherit=True)
    except SyntaxError as error:
        print(index, error.lineno or 0)
        break
else:
    print("ok")
`

export async function checkScripts(skills: Skill[], signal?: AbortSignal) {
  for (const skill of skills) {
    signal?.throwIfAborted()
    const issue = nodeIssue(skill)
    if (issue) throw new Error(skill.name + ' ' + issue)
  }
  const scripts = skills.flatMap(({ name, files }) =>
    Object.entries(files ?? {})
      .filter(([path]) => isPythonHelper(path))
      .map(([path, source]) => ({ path: name + '/' + path, source })),
  )
  if (!scripts.length) return
  const tool = analysisTool({
    signal: signal ?? new AbortController().signal,
    systemPython: true,
    reference: JSON.stringify(scripts.map(({ source }) => source)),
    onActivity: () => {},
  })
  const result = (await tool.execute({ code: checker })) as { ok: boolean; stdout?: string }
  if (result.ok && result.stdout === 'ok\n') return
  const match = result.ok && result.stdout?.match(/^(\d+) (\d+)\n$/)
  if (match && scripts[Number(match[1])]) {
    throw new Error(`${scripts[Number(match[1])].path} 第 ${match[2]} 行未通过 Python 语法检查。`)
  }
  throw new Error('未能完成脚本的隔离编译检查，请检查 Python 隔离环境或改用纯文本技能。')
}

export function scriptChanges(before?: Skill, after?: Skill) {
  if (before?.origin || after?.origin) return ''
  const old = before?.files ?? {}
  const next = after?.files ?? {}
  const changes: string[] = []
  for (const path of new Set([...Object.keys(old), ...Object.keys(next)])) {
    if (!isPythonHelper(path)) continue
    if (!Object.hasOwn(next, path)) changes.push('移除脚本 ' + path)
    else if (!Object.hasOwn(old, path)) changes.push('新增脚本 ' + path)
    else changes.push((old[path] === next[path] ? '保留脚本 ' : '更新脚本 ') + path)
  }
  if (!changes.length) return ''
  if (Object.keys(next).some(isPythonHelper)) changes.push('已通过隔离编译检查')
  return '（' + changes.join('，') + '）'
}
