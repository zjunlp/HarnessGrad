import { resolveSdk, piVersion } from './planner-sdk.ts'
import {
  accessSync,
  constants,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { analysisTool } from './analysis-tool.ts'
import { Settings } from './settings.ts'
import { storageLimits } from './workbench-storage.ts'
import { plannerLimits, resolvePlannerProfile } from './planner-model.ts'
import { modelEndpoint } from './planner-relay.ts'
import { actorWireSettings, configuredModels, supportsThinking } from './config.ts'
import { privateDirectory } from './cli-client.ts'
import { answerBinaries } from './answer-runtimes.ts'
import { answerSystemCommands } from './answer-commands.ts'
import { deepseekProtocolVersions } from './fixed-runtime.ts'
import { HARNESSES, harnessName } from './harness.ts'
import { customizationHome, runDatabase } from './state-paths.ts'

export type DeploymentCheck = {
  id: string
  status: 'pass' | 'fail' | 'warning' | 'skip'
  message: string
  fix?: string
}

const executable = (file: string) => {
  if (!isAbsolute(file) || !statSync(file).isFile()) throw new Error()
  accessSync(file, constants.X_OK)
}

function dependencies() {
  const { dependencies } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const installed = []
  for (const [name, version] of Object.entries(dependencies)) {
    // Resolve with the same import conditions as the ES module service.
    const entry = fileURLToPath(import.meta.resolve(name))
    if (!statSync(entry).isFile()) throw new Error()
    let dir = dirname(entry)
    while (true) {
      const file = join(dir, 'package.json')
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
        const pkg = JSON.parse(readFileSync(file, 'utf8'))
        if (pkg.name === name) {
          if (pkg.version !== version) throw new Error()
          installed.push(name + ' ' + version)
          break
        }
      }
      if (dir === dirname(dir)) throw new Error()
      dir = dirname(dir)
    }
  }
  return installed.join('、')
}

async function stateDirectory(home: string) {
  let parent = home
  while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent)
  if (!statSync(parent).isDirectory()) throw new Error()
  accessSync(parent, constants.R_OK | constants.W_OK | constants.X_OK)
  if (parent === home) {
    await privateDirectory(home)
    // Never open the database, its WAL or the service descriptor.
    const db = join(home, runDatabase)
    const info = lstatSync(db, { throwIfNoEntry: false })
    if (info) {
      if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || info.mode & 0o077)
        throw new Error()
      accessSync(db, constants.R_OK | constants.W_OK)
    }
  }
  return { parent, exists: parent === home }
}

function sqliteProbe(home: string, parent: string) {
  const temp = realpathSync(tmpdir())
  // Resolve existing parents before comparing paths, including symlinked TMPDIRs.
  const state = parent === home ? realpathSync(home) : home
  if (temp === state || temp.startsWith(state + '/')) throw new Error()
  const probe = mkdtempSync(join(temp, 'hg-customization-sqlite-check-'))
  try {
    const file = join(probe, 'probe.sqlite')
    const writer = new DatabaseSync(file)
    try {
      const mode = writer.prepare('PRAGMA journal_mode=WAL').get()
      if (mode?.journal_mode !== 'wal') throw new Error()
      writer.exec('CREATE TABLE probe(value INTEGER) STRICT; INSERT INTO probe VALUES(1)')
      const reader = new DatabaseSync(file, { readOnly: true })
      try {
        const query = reader.prepare('SELECT value FROM probe')
        writer.exec('BEGIN IMMEDIATE; UPDATE probe SET value=2')
        if (query.get()?.value !== 1) throw new Error()
        writer.exec('COMMIT')
        if (query.get()?.value !== 2) throw new Error()
      } finally {
        reader.close()
      }
    } finally {
      writer.close()
    }
    return statSync(parent).dev === statSync(probe).dev
  } finally {
    rmSync(probe, { recursive: true, force: true })
  }
}

const standardTest = `
import csv, io, json, os, pathlib, statistics, sys
assert os.uname().nodename == 'analysis' and sys.flags.isolated
rows = list(csv.reader(io.StringIO("1,3")))
assert statistics.mean(map(int, rows[0])) == 2
p = pathlib.Path("/tmp/synthetic.json")
p.write_text(json.dumps(rows))
assert json.loads(p.read_text()) == rows
`

async function python(systemPython: boolean) {
  const packages = !systemPython && !!process.env.HG_CUSTOMIZATION_ANALYSIS_PACKAGES?.trim()
  const code =
    standardTest + (packages ? 'assert "/opt/packages" in sys.path and os.path.isdir("/opt/packages")\n' : '')
  const tool = analysisTool({
    systemPython,
    signal: new AbortController().signal,
    onActivity: () => {},
  })
  const result = (await tool.execute({ code })) as { ok: boolean }
  if (!result.ok) throw new Error()
  return systemPython
    ? 'Bubblewrap 用户、网络与进程隔离，libseccomp、Python 标准库和临时读写通过'
    : packages
      ? '分析解释器通过，受控依赖目录已挂载，未加载第三方包'
      : '分析解释器通过标准库检查'
}

function consoleFiles() {
  const python = process.env.HG_CUSTOMIZATION_PYTHON || 'python3'
  const options = python.includes('/')
    ? [python]
    : (process.env.PATH ?? '').split(':').map((dir) => join(dir, python))
  if (
    !options.some((file) => {
      try {
        executable(file)
        return true
      } catch {
        return false
      }
    })
  )
    throw new Error()
  accessSync(new URL('../../console/server.py', import.meta.url), constants.R_OK)
  const distDir = process.env.HG_CONSOLE_DIST_DIR?.trim() ||
    fileURLToPath(new URL('../../console/static/dist-v2', import.meta.url))
  accessSync(join(distDir, 'index.html'), constants.R_OK)
  return 'Console Python 可执行，服务脚本和独立 v2 前端入口可读，未启动服务'
}

function limits() {
  plannerLimits(process.env)
  storageLimits()
  const seconds = process.env.HG_CUSTOMIZATION_TIMEOUT_SECONDS?.trim()
  const ms = Number(seconds) * 1000
  if (seconds && (!Number.isSafeInteger(ms) || ms < 1 || ms > 2 ** 31 - 1)) throw new Error()
  for (const key of ['HG_CUSTOMIZATION_IMPORT_BYTES', 'HG_CUSTOMIZATION_DOWNLOAD_BYTES']) {
    const value = process.env[key]
    if (value && (!Number.isSafeInteger(Number(value)) || Number(value) < 1)) throw new Error()
  }
  return '运行时限、定制模型窗口与输出上限、导入、下载和工作台容量设置格式有效'
}

export async function checkDeployment({ headless = false }: { headless?: boolean } = {}) {
  const checks: DeploymentCheck[] = []
  const pass = (id: string, message: string) => checks.push({ id, status: 'pass', message })
  const fail = (id: string, message: string, fix: string) => checks.push({ id, status: 'fail', message, fix })
  const skip = (id: string, message: string) => checks.push({ id, status: 'skip', message })
  async function probe(id: string, message: string, fix: string, check: () => string | Promise<string>) {
    // Never include raw subprocess diagnostics, user paths, URLs or keys.
    try {
      pass(id, await check())
    } catch {
      fail(id, message, fix)
    }
  }

  if (process.platform === 'linux' && Number(process.versions.node.split('.')[0]) >= 26)
    pass('host', 'Linux / Node.js ' + process.versions.node)
  else fail('host', '系统或 Node.js 版本不符合要求', '请使用 Linux 和 Node.js 26 或更新版本。')
  await probe(
    'dependencies',
    '服务依赖缺失或版号不匹配',
    '在仓库根目录运行 pnpm --dir customization install --frozen-lockfile --ignore-scripts。',
    dependencies,
  )
  let sdk: string | undefined
  await probe(
    'planner',
    '定制端 Pi SDK 不可用',
    '将 HG_CUSTOMIZATION_PI_BIN 设为 Pi ' + piVersion + ' npm 安装的 node_modules/.bin/pi 绝对路径。',
    () => {
      sdk = resolveSdk()
      return '定制端 Pi ' + piVersion + ' 包、入口文件和执行权限已核对'
    },
  )
  if (headless) skip('console', '无界面模式不需要 Console')
  else
    await probe(
      'console',
      'Console 入口或解释器不可用',
      '核对 HG_CUSTOMIZATION_PYTHON，运行 npm --prefix console/frontend run build:v2 生成 console/static/dist-v2/index.html（或设置 HG_CONSOLE_DIST_DIR）。',
      consoleFiles,
    )

  const home = customizationHome()
  let parent: string | undefined
  let models = process.env
  await probe(
    'storage',
    '状态目录、数据库或定制设置检查失败',
    '数据目录不存在时，请核对上级目录的写入权限。已有目录应由服务用户独占（0700），customization.sqlite 和 settings.json 存在时应为私有普通文件（0600）。请同时检查设置格式。',
    async () => {
      const state = await stateDirectory(home)
      if (state.exists) models = new Settings(home).current
      parent = state.parent
      return state.exists ? '状态目录及运行库文件权限检查通过，未检查数据库格式' : '状态目录尚未创建，现有上级目录可写'
    },
  )
  if (!parent) skip('sqlite', '请先修复状态目录权限')
  else {
    try {
      if (sqliteProbe(home, parent)) pass('sqlite', '同一文件系统的独立临时库通过 SQLite WAL 并发读写检查')
      else
        checks.push({
          id: 'sqlite',
          status: 'warning',
          message: '临时 SQLite WAL 检查通过，状态目录位于另一文件系统',
          fix: '将 TMPDIR 指向与 HG_CUSTOMIZATION_DIR 同一文件系统上的独立目录后重试。',
        })
    } catch {
      fail(
        'sqlite',
        '临时 SQLite WAL 检查失败',
        '请检查 Node SQLite 支持，将 TMPDIR 放在可写且支持 WAL 的本地文件系统上，位于状态目录之外。',
      )
    }
  }

  await probe(
    'utilities',
    '基础命令或运行库不可用',
    '检查 /usr/lib、/usr/lib64 以及 /usr/bin 下的 Python 3、prlimit、Bash 和常用命令。',
    () => {
      for (const path of ['/usr/lib', '/usr/lib64']) if (!statSync(path).isDirectory()) throw new Error()
      for (const cmd of ['prlimit', ...answerSystemCommands]) executable('/usr/bin/' + cmd)
      return '答题隔离环境所需系统路径与工具可访问'
    },
  )

  const binaries = answerBinaries()
  for (const id of HARNESSES) {
    const targets = binaries[id]
    const requirement = id === 'deepseek-harness'
      ? '。工具权限和隔离协议目前仅在 Linux x86-64 固定版 ' + deepseekProtocolVersions.join('、') + ' 上通过验证。'
      : ''
    if (targets.size)
      pass(id, harnessName(id) + ' 隔离启动版本 ' + [...targets.keys()].join('、') + requirement)
    else skip(id, harnessName(id) + ' 未发现可隔离启动的答题版本' + requirement)
  }
  if (!HARNESSES.some((id) => binaries[id].size))
    fail(
      'harness',
      '没有可启动的答题底座',
      '请安装已验证的固定版本（' + HARNESSES.map(harnessName).join('、') +
        '），检查安装回执、运行依赖和 Bubblewrap。DeepSeek Harness 需要配套 Node.js 和完整 npm 目录。自定义目录可设置 HG_HARNESS_INSTALL_ROOT，也可用 HG_CODEX_BIN 指定原生 Codex。',
    )

  await probe(
    'sandbox',
    '系统 Python 隔离实测失败',
    '检查 HG_BWRAP_BIN、用户命名空间、/usr/bin/python3、libseccomp.so.2 和 HG_CUSTOMIZATION_ANALYSIS_* 资源设置。',
    () => python(true),
  )
  if (process.env.HG_CUSTOMIZATION_ANALYSIS_PACKAGES?.trim() || process.env.HG_CUSTOMIZATION_ANALYSIS_PYTHON?.trim())
    await probe(
      'analysis',
      '可选分析环境实测失败',
      '检查 HG_CUSTOMIZATION_ANALYSIS_PYTHON、HG_CUSTOMIZATION_ANALYSIS_PACKAGES 的绝对路径和资源设置。',
      () => python(false),
    )
  else skip('analysis', '分析环境沿用已检查的系统 Python')
  await probe(
    'limits',
    '运行时限或容量设置无效',
    '检查 HG_CUSTOMIZATION_TIMEOUT_SECONDS、HG_CUSTOMIZATION_IMPORT_BYTES、HG_CUSTOMIZATION_DOWNLOAD_BYTES、HG_CUSTOMIZATION_WORKBENCH_BYTES、HG_CUSTOMIZATION_WORKBENCH_ENTRIES、HG_CUSTOMIZATION_PI_CONTEXT_WINDOW 和 HG_CUSTOMIZATION_PI_MAX_TOKENS。',
    limits,
  )
  const complete = ['HG_CUSTOMIZATION_', 'HG_CUSTOMIZATION_ACTOR_'].every((prefix) =>
    ['MODEL', 'BASE_URL', 'API_KEY'].every((name) => models[prefix + name]?.trim()),
  )
  if (complete) {
    await probe(
      'models',
      '模型地址、请求协议、思考强度或限额不匹配',
      '请检查定制、答题及独立评分模型的地址、协议及思考强度。独立评分需配置 HG_CUSTOMIZATION_GRADER_ 的 MODEL、BASE_URL 和 API_KEY。最大输出不可超过定制模型上下文窗口。',
      async () => {
        const { planner, actor, grader } = configuredModels(models)
        const wire = planner.wireApi
        const { wireApis, invalidWireApis } = actorWireSettings(models)
        if (!wire || !supportsThinking(planner.model, planner.thinkingLevel, wire) ||
            !supportsThinking(actor.model, actor.thinkingLevel, 'actor') || invalidWireApis.length ||
            Object.values(wireApis).some(api => !supportsThinking(actor.model, actor.thinkingLevel, api))) {
          throw new Error()
        }
        modelEndpoint(planner.baseUrl, wire)
        if (grader) {
          if (!grader.model || !grader.apiKey || !grader.wireApi ||
              !supportsThinking(grader.model, grader.thinkingLevel, grader.wireApi)) throw new Error()
          modelEndpoint(grader.baseUrl, grader.wireApi)
        }
        const profile = await resolvePlannerProfile(planner, wire, sdk)
        const origin = { pi: 'Pi 模型表', override: '显式设置', fallback: '本地默认，服务端未确认' }
        return '定制模型 ' + wire + '，上下文窗口 ' + profile.contextWindow +
          '（' + origin[profile.source.contextWindow] + '），最大输出 ' + profile.maxTokens +
          '（' + origin[profile.source.maxTokens] + '），输入 ' + profile.input.join('/') +
          '（' + origin[profile.source.input] + '）。' +
          (grader ? '独立评分模型 ' + grader.wireApi : '评分共用定制模型') + '。未调用模型。'
      },
    )
  } else
    checks.push({
      id: 'models',
      status: 'warning',
      message: '模型配置未齐，离线检查不调用模型',
      fix: '正式运行前为 HG_CUSTOMIZATION_ 和 HG_CUSTOMIZATION_ACTOR_ 配置 MODEL、BASE_URL 和 API_KEY。',
    })
  return { ok: checks.every((row) => row.status !== 'fail'), checks }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: { headless: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean' } },
    })
    if (values.help) console.log('node customization/src/deployment-check.ts [--headless] [--json]')
    else {
      const result = await checkDeployment({ headless: values.headless })
      if (values.json) console.log(JSON.stringify(result))
      else
        for (const row of result.checks)
          console.log(
            '[' + row.status + '] ' + row.id + '  ' + row.message + (row.fix ? '\n  ' + row.fix : ''),
          )
      if (!result.ok) process.exitCode = 1
    }
  } catch {
    console.error('请检查命令选项及本机安装，使用 --help 查看用法。')
    process.exitCode = 2
  }
}
