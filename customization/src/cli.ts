import { randomUUID } from 'node:crypto'
import { access, lstat, readFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { text } from 'node:stream/consumers'
import { parseArgs, stripVTControlCharacters } from 'node:util'
import type { Run, RunSummary, StartRequest, Status } from '../contract.ts'
import {
  CliError,
  descriptor,
  download,
  events,
  home,
  privateDirectory,
  query,
  runPath,
} from './cli-client.ts'

const help = `用法  node customization/src/cli.ts 命令 [选项]
  doctor                       检查本机配置或正在运行的服务
  status                       查看可用的答题底座和版本
  list [--project 项目编号]    列出版本，* 表示当前选用版本
  start --input 文件           从请求 JSON 新建项目，用 - 读取标准输入
  start --goal 需求            也可直接传入 --trial、--expected、--exact、--reference
  continue 编号 [--answer 答复]  根据已有版本创建新版本，可使用 start 参数
  show 编号                    查看运行详情
  events 编号                  持续跟踪进度，Ctrl+C 仅退出跟踪
  pause | resume | stop 编号   暂停、恢复或停止这次运行
  select 编号                  选用已完成版本
  download 编号 目标文件       下载 ZIP，不覆盖已有文件

start 和 continue 可用 --harness codex|pi、--version 版本、--policy 策略、
--operation-id UUID。start、continue 和 resume 支持 --follow。
加入 --json 输出 JSON，跟踪时每行一份完整快照。详见 docs/customization/CLI.md。`

function argumentsOf(args: string[]) {
  const string = { type: 'string' } as const
  const boolean = { type: 'boolean' } as const
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { ...boolean, short: 'h' },
        json: boolean,
        follow: boolean,
        project: string,
        input: string,
        goal: string,
        answer: string,
        trial: string,
        expected: string,
        exact: boolean,
        reference: string,
        harness: string,
        version: string,
        policy: string,
        'operation-id': string,
      },
    })
  } catch {
    throw new CliError('参数有误，请用 --help 查看命令和选项。')
  }
}

type Options = ReturnType<typeof argumentsOf>['values']
type Draft = Partial<StartRequest> & { operationId?: string; answer?: string }

function clean(value: string) {
  return stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}

function print(data: unknown, message: string, json = false) {
  console.log(json ? JSON.stringify(data) : clean(message))
}

function summary(row: RunSummary) {
  return [row.active ? '*' : '', row.id, row.stage, row.harness, row.harnessVersion, row.title]
    .filter(Boolean)
    .join('  ')
}

function details(run: Run) {
  return [
    summary(run),
    '项目 ' + (run.projectId ?? run.id),
    run.parentId && '上个版本 ' + run.parentId,
    run.question,
    run.conclusion,
    run.error,
    ...(run.limitations ?? []),
    run.downloadUrl && '下载命令  download ' + run.id + ' 目标文件.zip',
  ]
    .filter(Boolean)
    .join('\n')
}

async function follow(id: string, json?: boolean) {
  let last: Run | undefined
  let count = 0
  for await (const run of events(id)) {
    if (json) console.log(JSON.stringify(run))
    else {
      if (run.stage !== last?.stage) console.log(clean(summary(run)))
      for (const item of run.activities.slice(count)) console.log(clean(item.role + '  ' + item.text))
      count = run.activities.length
    }
    last = run
  }
  if (!last) throw new CliError('未收到运行快照，请用 events 重新连接。')
  if (!json) console.log(clean(details(last)))
  if (last.stage === 'failed' || last.stage === 'cancelled') process.exitCode = 1
}

async function readInput(path: string): Promise<Draft> {
  try {
    const value = JSON.parse(path === '-' ? await text(process.stdin) : await readFile(path, 'utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {
    /* Never print a malformed input or parser context. */
  }
  throw new CliError('请提供可读取的 UTF-8 JSON 请求对象。')
}

async function submit(options: Options, parentId?: string) {
  const draft = options.input === undefined ? {} : await readInput(options.input)
  const { answer = options.answer, ...body } = draft
  for (const key of ['goal', 'trial', 'expected', 'reference', 'exact', 'harness', 'policy'] as const) {
    if (options[key] !== undefined) Object.assign(body, { [key]: options[key] })
  }
  if (options.version !== undefined) body.harnessVersion = options.version
  if (
    answer !== undefined &&
    (!parentId || body.goal !== undefined || typeof answer !== 'string' || !answer.trim())
  )
    throw new CliError('答复仅适用于 continue，请提供非空内容并省略 goal。')
  if (parentId) {
    if (body.parentId !== undefined && body.parentId !== parentId) throw new CliError('上个版本编号不一致。')
    const previous = await query<Run>(runPath(parentId))
    if (previous.id !== parentId) throw new CliError('未找到指定版本。')
    body.parentId = parentId
    body.goal ??= previous.goal
    body.reference ??= previous.reference
    if (body.trial === undefined && !body.fileTask) {
      body.trial = previous.trial
      body.fileTask = previous.fileTask
      if (body.expected === undefined) {
        body.expected = previous.expected
        body.exact ??= previous.exact
      }
    }
    if (answer !== undefined) {
      if (previous.stage !== 'waiting' || !previous.question) throw new CliError('该版本没有待答复的问题。')
      body.goal = [previous.goal, previous.question, '用户补充\n' + answer.trim()].join('\n\n')
      body.policy ??= previous.policy
      body.baselineId ??= previous.baselineId
      if (!body.validation && body.policy !== 'trial') {
        body.validation = previous.validation
        body.additionalValidations ??= previous.additionalValidations
      }
    }
  }
  if (typeof body.goal !== 'string' || !body.goal.trim())
    throw new CliError('请用 --goal 或 --input 提供需求。')
  if (
    body.operationId !== undefined &&
    options['operation-id'] !== undefined &&
    body.operationId !== options['operation-id']
  )
    throw new CliError('操作编号不一致。')
  body.operationId ??= options['operation-id'] ?? randomUUID()
  if (
    typeof body.operationId !== 'string' ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(body.operationId)
  )
    throw new CliError('operationId 需要标准 UUID。')
  // Make a lost POST response recoverable even if stdout never receives a run.
  console.error('operationId=' + body.operationId)
  return query<Run>('/runs', body)
}

function searchState(search: NonNullable<Status['search']>) {
  if (search.tested === 'passed') return '测试通过'
  if (search.tested === 'failed') return '测试失败'
  if (search.state === 'unverified') return '待验证'
  return search.reason ?? (search.state === 'ready' ? '已配置' : '未启用')
}

function statusText(status: Status) {
  const search = status.search
  return [
    status.available ? '环境就绪' : (status.problem ?? '服务未就绪'),
    ...(search ? ['联网搜索  ' + search.label + '  ' + searchState(search)] : []),
    ...status.harnesses.map(({ id, versions }) => id + '  ' + versions.join(', ')),
  ].join('\n')
}

async function doctor(json?: boolean) {
  if (process.platform !== 'linux' || Number(process.versions.node.split('.')[0]) < 26)
    throw new CliError('需要 Linux 和 Node.js 26 或更新版本。')
  const exists = (path: string) =>
    lstat(path).catch((error) => {
      if (error.code === 'ENOENT') return undefined
      throw new CliError('请检查 HG_CUSTOMIZATION_DIR 及其访问权限。')
    })
  const running = !!(await exists(descriptor))
  let status: Status
  if (running) status = await query<Status>('/status')
  else {
    if (await exists(home)) {
      await privateDirectory(home)
      await access(home, constants.R_OK | constants.W_OK | constants.X_OK)
    }
    try {
      // The service already probes native versions in a networkless sandbox.
      // Keep the credential-bearing Runtime out of the command's output.
      const { configuration } = await import('./config.ts')
      const { Settings } = await import('./settings.ts')
      status = configuration(new Settings(home).current).status
    } catch {
      throw new CliError('本机预检失败，请检查依赖、技能目录和服务环境配置。')
    }
  }
  const { available, harnesses, problem } = status
  print(
    { running, available, harnesses, problem, search: status.search, node: process.versions.node },
    (running ? '已连接本地服务' : '服务未启动，使用当前进程环境预检') + '\n' + statusText(status),
    json,
  )
  if (!available) process.exitCode = 1
}

const controls = { pause: 'pause', resume: 'resume', stop: 'cancel', select: 'activate' } as const

async function main() {
  const { values, positionals } = argumentsOf(process.argv.slice(2))
  const [command, id, file] = positionals
  if (values.help || !command || command === 'help') return console.log(help)
  const creating = command === 'start' || command === 'continue'
  const followable = creating || command === 'resume'
  const count = ['doctor', 'status', 'list', 'start'].includes(command) ? 1 : command === 'download' ? 3 : 2
  const flags = Object.keys(values).filter(
    (key) =>
      key !== 'json' && !(key === 'follow' && followable) && !(key === 'project' && command === 'list'),
  )
  if (
    positionals.length !== count ||
    (!creating && flags.length) ||
    flags.includes('follow') ||
    flags.includes('project')
  )
    throw new CliError('命令参数不匹配，请用 --help 查看用法。')
  if (command === 'doctor') return doctor(values.json)
  if (command === 'status') {
    const status = await query<Status>('/status')
    return print(status, statusText(status), values.json)
  }
  if (command === 'list') {
    const runs = (await query<RunSummary[]>('/runs')).filter(
      (row) => !values.project || (row.projectId ?? row.id) === values.project,
    )
    return print(runs, runs.map(summary).join('\n') || '没有运行记录。', values.json)
  }
  if (command === 'download') {
    await download(id, file)
    return print({ id, file }, '已保存 ' + file, values.json)
  }
  if (command === 'events') return follow(id, values.json)
  let run: Run
  if (creating) run = await submit(values, id)
  else if (command === 'show') run = await query<Run>(runPath(id))
  else if (Object.hasOwn(controls, command))
    run = await query<Run>(runPath(id) + '/' + controls[command as keyof typeof controls], {})
  else throw new CliError('未知命令，请用 --help 查看用法。')
  if (values.follow) {
    console.error('runId=' + clean(run.id))
    await follow(run.id, values.json)
  } else print(run, details(run), values.json)
}

main().catch((error) => {
  console.error(clean(error instanceof CliError ? error.message : '请求未完成，请检查服务状态和文件权限。'))
  process.exitCode = 1
})
