// A workbench is a private deployment, never a development or assessment
// session. Only a server-side receipt may select the payload and executable.
import { sidebarCatalog, sidebarRoot, boundSidebar, type Sidebar } from './sidebar-registry.ts'
import { fork } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import type { Run } from '../contract.ts'
import type { Workflow } from './workflow.ts'
import type { Runtime } from './config.ts'
import { managedProject, type inspectZip } from './deploy.ts'
import {
  deliveryProblem, installationError, launchErrors as errors, LaunchError, preflight, prepareInstallation,
} from './delivery-launch.ts'
import { canCallModelDestination, canRunIsolatedUse, effectiveComponentOutbound } from './controls.ts'
import type { Records } from './records.ts'
import { customizationHome } from './state-paths.ts'
import type { DeploymentComparison } from './delivery-contract.ts'
import { deploymentComparison, installedEvaluation } from './deployment-comparison.ts'
import { answerModel } from './execution.ts'
import { prepareWorkbenchSandbox } from './workbench-sandbox.ts'
import { nativeWorkbench } from './native-workbench.ts'
import { WorkbenchPolicyError } from './workbench-conversations.ts'

const assets = fileURLToPath(new URL('../workbench/', import.meta.url))
const main = join(assets, 'dist-server/index.js')
function liveWorkbenchGate(run: Run, model: Runtime['actor'], records?: Records) {
  const digest = run.delivery?.archiveSha256
  return () => {
    const liveRun = records ? records.get(run.id) : run
    if (liveRun?.stage !== 'ready' || liveRun.delivery?.archiveSha256 !== digest ||
        liveRun.delivery?.report?.archiveSha256 !== digest)
      throw new WorkbenchPolicyError(errors.changed, 'changed')
    const isolated = canRunIsolatedUse(liveRun, records)
    if (!isolated.allowed) throw new WorkbenchPolicyError(isolated.reason)
    const dest = canCallModelDestination(model.baseUrl, effectiveComponentOutbound(liveRun, records))
    if (!dest.allowed) throw new WorkbenchPolicyError(dest.reason, 'outbound_blocked')
  }
}

function prerequisites(run: Run, runtime: Runtime, records?: Records) {
  const liveRun = records?.get(run.id) ?? run
  if (!canRunIsolatedUse(liveRun, records).allowed) return 'blocked'
  const problem = deliveryProblem(liveRun, runtime, 'workbench', records)
  if (problem) return problem
  if ((liveRun.harness ?? 'codex') === 'codex' && (!existsSync(main) || !existsSync(join(assets, 'dist/index.html'))))
    return 'not_built'
}

function privateDir(path: string, create = false) {
  if (create && !existsSync(path)) mkdirSync(path, { mode: 0o700 })
  const st = lstatSync(path)
  if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o077 || realpathSync.native(path) !== path)
    throw new LaunchError('changed')
}

function exactNames(path: string, expected: string[]) {
  const names = readdirSync(path)
  if (names.length !== expected.length || names.some(name => !expected.includes(name))) throw new LaunchError('changed')
}

function location(home: string, id: string, sha256: string) {
  const parent = join(home, 'workbenches')
  const name = createHash('sha256').update(JSON.stringify([id, sha256])).digest('hex')
  return { parent, dir: join(parent, name) }
}

// Publish a new project atomically. On subsequent opens, keep user files
// and sessions. Never merge a package into a user-selected host directory.
export function worktree(home: string, id: string, bundle: ReturnType<typeof inspectZip>, authorize?: () => void) {
  const codex = bundle.harness === 'codex'
  const { parent, dir } = location(home, id, bundle.sha256)
  privateDir(parent, true)
  let installed: ReturnType<typeof managedProject> | undefined
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    const staging = mkdtempSync(join(parent, '.install-'))
    try {
      const project = join(staging, 'project')
      privateDir(project, true)
      installed = managedProject(bundle, project, 'install', authorize)
      if (codex) {
        privateDir(join(staging, 'codex-home'), true)
        privateDir(join(project, '.codex'), true)
        // Keep the compatibility aliases for absolute rollouts out of fresh sandboxes.
        writeFileSync(join(staging, 'codex-workdir'), '/work\n', { mode: 0o400, flag: 'wx' })
      } else {
        privateDir(join(staging, 'files'), true)
        privateDir(join(staging, 'files/initial'), true)
      }
      renameSync(staging, dir)
    } catch (error) {
      rmSync(staging, { recursive: true, force: true })
      throw error
    }
  }
  return checkedTree(dir, bundle, installed)
}

function checkedTree(dir: string, bundle: ReturnType<typeof inspectZip>, installed?: ReturnType<typeof managedProject>) {
  const project = join(dir, 'project')
  const codexHome = join(dir, 'codex-home')
  for (const path of [dir, project]) privateDir(path)
  try {
    installed ??= managedProject(bundle, project, 'check-installed')
  } catch (error) {
    throw installationError(error)
  }
  const { paths, runtime } = installed
  // Unlike a user project, the workbench owns the entire .agents tree.
  const managed = new Set(paths.filter(path => path.startsWith('.agents/')).map(path => path.split('/')[1]))
  exactNames(join(project, '.agents'), [...managed])
  exactNames(join(project, '.agents/skills'), bundle.skills.map(s => s.name))
  if (bundle.harness === 'codex') {
    for (const path of [codexHome, join(project, '.codex')]) privateDir(path)
    exactNames(join(project, '.codex'), bundle.native['.codex/config.toml'] ? ['config.toml'] : [])
    for (const file of ['AGENTS.override.md', ...(!bundle.native['AGENTS.md'] ? ['AGENTS.md'] : [])]) {
      if (lstatSync(join(project, file), { throwIfNoEntry: false })) throw new LaunchError('changed')
    }
  } else {
    privateDir(join(dir, 'files'))
    const native = Object.keys(bundle.native)
    exactNames(project, ['.agents', ...native.map(path => path.split('/')[0])])
    for (const path of native) {
      const [folder, file] = path.split('/')
      if (file) exactNames(join(project, folder), [file])
    }
  }
  return { project, codexHome, dir, projectLauncher: runtime.launcher }
}

// A lightweight ZIP describes the trial environment but does not grant
// access to its tools or services. Only advertise the missing capabilities.
function trialResources(run: Run, profiles: ReturnType<typeof inspectZip>['profiles'] = []):
    'both' | 'external' | 'tools' | undefined {
  // Inline task services (including browser simulations) have no runtime
  // profile in the manifest. Inspect only public trial metadata, never
  // validation cases, private payloads, paths or credentials.
  const rows = [...(run.comparisons ?? []), ...(run.delivery?.trials ?? []), run.delivery?.trial]
  const types = new Set(profiles.flatMap(p => p.components.map(c => c.type)))
  if (run.fileTask?.service) types.add('service')
  for (const row of rows) {
    if (!row || row.kind !== 'development') continue
    if (row.check.fileTask?.service || row.candidate?.service) types.add('service')
    for (const { type } of row.candidate?.environment?.components ?? []) types.add(type)
  }
  if (types.has('runtime')) return types.size > 1 ? 'both' : 'tools'
  if (types.size) return 'external'
}

function prepare(home: string, run: Run, runtime: Runtime, archive?: Buffer, records?: Records) {
  const { bundle, verifyRuntime, launcher, bin, harness, dependencySha256 } = preflight(run, runtime, archive, 'workbench')
  const { parent, dir } = location(home, run.id, bundle.sha256)
  const recheck = () => {
    if (verifyRuntime() !== launcher) throw new LaunchError('changed')
    privateDir(parent)
    checkedTree(dir, bundle)
  }
  const install = async (signal: AbortSignal, authorize: () => void) => {
    if (lstatSync(parent, { throwIfNoEntry: false })) privateDir(parent)
    if (!lstatSync(dir, { throwIfNoEntry: false })) await prepareInstallation(bundle, signal, authorize)
    signal.throwIfAborted()
    authorize()
    if (verifyRuntime() !== launcher) throw new LaunchError('changed')
    const tree = worktree(home, run.id, bundle, authorize)
    return { ...tree, skills: bundle.skills, bin, launcher, dependencySha256, harness, recheck, timeoutMs: runtime.timeoutMs }
  }
  return { install, evaluation: installedEvaluation(run, runtime, records),
    taskEnvironment: trialResources(run, bundle.profiles) }
}

type InstalledWorkbench = Awaited<ReturnType<ReturnType<typeof prepare>['install']>>

type Session = {
  sidebar?: Sidebar
  direct?: boolean
  comparison: DeploymentComparison
  runRef?: string
  evaluation?: ReturnType<typeof installedEvaluation>
  sha256: string
  harnessVersion: string
  recheck?: () => void
  model: string
  taskEnvironment?: ReturnType<typeof trialResources>
  abort: AbortController
  ready: Promise<string>
  closed: Promise<void>
  url?: string
}

function activeVersion(session: Session) {
  const { sha256, harnessVersion } = session
  if (!session.recheck) return
  try {
    session.recheck()
    return { sha256, harnessVersion, disk: 'verified' as const }
  } catch (error) {
    const code = error instanceof LaunchError && error.code
    const disk = code === 'no_dependencies' || code === 'no_harness' || code === 'no_codex' ? code : 'changed'
    return { sha256, harnessVersion, disk }
  }
}

export class Workbenches {
  private active = new Map<string, Session>()
  private closing = false
  private home: string

  constructor(home = customizationHome()) {
    this.home = home
  }

  get busy() {
    return this.active.size > 0
  }

  comparison(run: Run, runtime: Runtime) {
    return this.active.get(run.id)?.comparison ?? deploymentComparison(run, runtime)
  }

  status(run: Run, runtime: Runtime, archive?: () => Buffer | undefined, records?: Records) {
    const liveRun = records?.get(run.id) ?? run
    if (!canRunIsolatedUse(liveRun, records).allowed) {
      return { state: 'unavailable', code: 'blocked' as const, message: errors.blocked }
    }
    const session = this.active.get(run.id)
    if (session) {
      if (liveRun.delivery?.archiveSha256 !== session.sha256)
        return { state: 'unavailable', code: 'changed' as const, message: errors.changed }
      const liveEvaluation = installedEvaluation(liveRun, runtime, records)
      return {
        state: session.url ? 'running' : 'starting',
        model: session.model,
        ...(session.sidebar && { sidebar: session.sidebar.digest, direct: session.direct }),
        active: activeVersion(session),
        ...(liveEvaluation && { evaluation: { ...liveEvaluation, sha256: session.sha256 } }),
        ...(session.taskEnvironment && { taskEnvironment: session.taskEnvironment }),
      }
    }
    let code = prerequisites(liveRun, runtime, records)
    if (!code) {
      try {
        const bundle = archive && preflight(liveRun, runtime, archive(), 'workbench').bundle
        // A status request must not install a project or repair an old one.
        if (bundle) {
          const { parent, dir } = location(this.home, liveRun.id, bundle.sha256)
          if (lstatSync(parent, { throwIfNoEntry: false })) {
            privateDir(parent)
            if (lstatSync(dir, { throwIfNoEntry: false })) checkedTree(dir, bundle)
          }
        }
        const taskEnvironment = trialResources(liveRun, bundle?.profiles)
        const evaluation = installedEvaluation(liveRun, runtime, records)
        return { state: 'stopped', model: runtime.actor.model, ...(taskEnvironment && { taskEnvironment }),
          ...(evaluation && bundle && { evaluation: { ...evaluation, sha256: bundle.sha256 } }) }
      } catch (error) {
        code = error instanceof LaunchError ? error.code : 'changed'
      }
    }
    return { state: 'unavailable', code, message: errors[code] }
  }

  async open(run: Run, runtime: Runtime, sha256: string, archive: () => Buffer | undefined, selected?: string, direct = false, records?: Records) {
    if (this.closing) throw new LaunchError('unavailable')
    const liveRun = records?.get(run.id) ?? run
    if (!canRunIsolatedUse(liveRun, records).allowed) throw new LaunchError('blocked')
    if (liveRun.delivery?.archiveSha256 !== sha256 || liveRun.delivery?.report?.archiveSha256 !== sha256) throw new LaunchError('changed')
    let session = this.active.get(run.id)
    if (session && (session.sha256 !== sha256 || session.abort.signal.aborted)) throw new LaunchError('changed')
    const codex = (liveRun.harness ?? 'codex') === 'codex'
    const requested = selected ?? (session ? session.sidebar?.digest : codex ? boundSidebar(sha256) : undefined)
    if (session && (session.sidebar?.digest ?? '') !== (requested ?? '')) throw new LaunchError('changed')
    if (!session) {
      const sidebar = requested && codex
        ? sidebarCatalog().find(s => s.digest === requested) : undefined
      if (requested && !sidebar) throw new LaunchError('changed')
      const problem = prerequisites(liveRun, runtime, records)
      if (problem) throw new LaunchError(problem)
      const initialModel = answerModel(liveRun, runtime)
      if (!canCallModelDestination(initialModel.baseUrl, effectiveComponentOutbound(liveRun, records)).allowed)
        throw new LaunchError('outbound_blocked')
      let setup
      try {
        setup = prepare(this.home, liveRun, runtime, archive(), records)
      } catch (err) {
        throw err instanceof LaunchError ? err : new LaunchError('changed')
      }
      const { promise, resolve, reject } = Promise.withResolvers<string>()
      // Match Console history even when two projects have exactly the same ZIP.
      // Never send the project title, task text or full run ID into the workbench.
      const runRef = /^[a-f0-9]{8}-/i.test(run.id) ? run.id.slice(0, 7) : undefined
      const current: Session = { sidebar, direct: !!sidebar && direct, comparison: deploymentComparison(liveRun, runtime),
        sha256, runRef, evaluation: setup.evaluation, harnessVersion: liveRun.harnessVersion,
        model: runtime.actor.model, taskEnvironment: setup.taskEnvironment, abort: new AbortController(),
        ready: promise, closed: Promise.resolve() }
      session = current
      this.active.set(run.id, current)
      const authorize = liveWorkbenchGate(liveRun, initialModel, records)
      current.closed = setup.install(current.abort.signal, authorize)
        .catch(error => { throw installationError(error) })
        .then(installed => this.launch(current, installed, initialModel, liveRun.harnessVersion, resolve, authorize))
        .catch(error => reject(error instanceof LaunchError ? error : new LaunchError('startup_failed')))
        .finally(() => {
          reject(new LaunchError('startup_failed'))
          this.active.delete(run.id)
        })
    }
    const url = await session.ready
    if (session.abort.signal.aborted) throw new LaunchError('unavailable')
    return { state: 'running', model: session.model, url,
      ...(session.taskEnvironment && { taskEnvironment: session.taskEnvironment }) }
  }

  private async launch(session: Session, setup: InstalledWorkbench, model: Runtime['actor'],
      harnessVersion: string, ready: (url: string) => void, beforeSend: () => void) {
    session.abort.signal.throwIfAborted()
    beforeSend()
    session.recheck = setup.recheck
    const base = '/' + randomBytes(32).toString('base64url') + '/'
    if (setup.harness !== 'codex') {
      return nativeWorkbench({
        ...setup, evaluation: session.evaluation, harness: setup.harness, model, harnessVersion, runRef: session.runRef,
        sha256: session.sha256, beforeSend,
      }, base, session.abort.signal, url => {
        session.url = url
        ready(url)
      })
    }
    // Linux Unix-domain sockets have a small address space. Never use a
    // potentially long project path for this short-lived relay.
    const root = mkdtempSync('/tmp/hg-wb-')
    const home = join(root, 'home')
    const signal = session.abort.signal
    let sandbox: Awaited<ReturnType<typeof prepareWorkbenchSandbox>> | undefined
    try {
      privateDir(home, true)
      const legacyPaths = !existsSync(join(setup.dir, 'codex-workdir'))
      sandbox = await prepareWorkbenchSandbox({ ...setup, legacyPaths, root, signal, model, beforeSend() {
        beforeSend()
        setup.recheck()
      } })
      signal.throwIfAborted()
      beforeSend()
      const child = fork(main, [], {
        cwd: assets, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [],
        env: {
          HOME: home, TMPDIR: home, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin', CODEX_HOME: setup.codexHome,
          CODEX_WEB_PORT: '0', CODEX_WEB_BASE_PATH: base, CODEX_WEB_DEFAULT_WORKSPACE: setup.project,
          ...(session.sidebar && {
            HG_WORKBENCH_SIDEBAR_ROOT: sidebarRoot(),
            HG_WORKBENCH_DIRECT: session.direct ? "1" : "0",
            HG_WORKBENCH_SIDEBAR_DIGEST: session.sidebar.digest,
            CODEX_WEB_WORKBENCH_DIR: join(root, 'sidebar'),
            ...(session.sidebar.key.startsWith('blender@') && {
              BLENDER_WORKBENCH_BIN: process.env.BLENDER_WORKBENCH_BIN,
              BLENDER_WORKBENCH_VNC: process.env.BLENDER_WORKBENCH_VNC,
            }),
          }),
          HG_WORKBENCH_CODEX_BIN: sandbox.executable,
          HG_WORKBENCH_DELIVERY: JSON.stringify({ sha256: session.sha256, harnessVersion, runRef: session.runRef,
            sidebar: session.sidebar?.key, components: setup.skills.map(s => s.name), model: model.model, evaluation: session.evaluation }),
        },
      })
      const stop = () => { child.kill('SIGTERM') }
      signal.addEventListener('abort', stop, { once: true })
      try {
        await new Promise<void>((done) => {
          child.once('error', stop)
          child.once('close', () => done())
          child.on('message', (event: { type?: string; port?: number }) => {
            if (signal.aborted || session.url) return
            if (event.type !== 'ready' || !event.port || !Number.isInteger(event.port) ||
                event.port < 1 || event.port > 65535) return stop()
            session.url = 'http://127.0.0.1:' + event.port + base
            ready(session.url)
          })
        })
      } finally {
        signal.removeEventListener('abort', stop)
      }
    } finally {
      session.abort.abort()
      try {
        await sandbox?.close()
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    }
  }

  async stop(id: string, sha256: string) {
    const session = this.active.get(id)
    if (session && session.sha256 !== sha256) throw new LaunchError('changed')
    session?.abort.abort()
    await session?.closed
    return { state: 'stopped' }
  }

  async close() {
    this.closing = true
    await Promise.all([...this.active].map(([id, session]) => this.stop(id, session.sha256)))
  }
}

export function registerWorkbench(app: FastifyInstance, flow: Workflow, route: string, get: (id: string) => Run) {
  const workbenches = new Workbenches()
  // preClose also handles shutdown with an open() still waiting on RPC.
  app.addHook('preClose', async () => workbenches.close())
  type Params = { id: string }
  app.get<{ Params: Params }>(route + '/workbench', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const run = get(req.params.id)
    if (!canRunIsolatedUse(run, flow.records).allowed) {
      return reply.code(409).send({ code: 'blocked', message: errors.blocked })
    }
    const status = workbenches.status(run, flow.runtime, () => flow.records.archive(run.id, run.delivery!.archiveSha256!), flow.records)
    const sidebars = (run.harness ?? 'codex') === 'codex' ? sidebarCatalog() : []
    const suggested = (run.harness ?? 'codex') === 'codex' && run.delivery?.archiveSha256
      ? boundSidebar(run.delivery.archiveSha256) : undefined
    const choices = sidebars.length || suggested ? { sidebars, suggested } : {}
    return status.state === 'unavailable' ? status : { ...status, ...choices, comparison: workbenches.comparison(run, flow.runtime) }
  })
  type Body = { direct?: boolean, sidebar?: string, action: 'open' | 'stop'; archiveSha256: string }
  app.post<{ Params: Params; Body: Body }>(route + '/workbench', {
    schema: { body: {
      type: 'object', required: ['archiveSha256', 'action'], additionalProperties: false,
      properties: { direct: { type: 'boolean' }, sidebar: { type: 'string', pattern: '^(?:[a-f0-9]{64})?$' }, archiveSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' }, action: { enum: ['open', 'stop'] } },
    } },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const { action, archiveSha256 } = req.body
    const run = get(req.params.id)
    try {
      if (action === 'stop') return await workbenches.stop(run.id, archiveSha256)
      if (!canRunIsolatedUse(run, flow.records).allowed) throw new LaunchError('blocked')
      return await workbenches.open(run, flow.runtime, archiveSha256, () => flow.records.archive(run.id, archiveSha256), req.body.sidebar, req.body.direct, flow.records)
    } catch (err) {
      const code = err instanceof LaunchError ? err.code : 'unavailable'
      return reply.code(409).send({ code, message: errors[code] })
    }
  })
  return workbenches
}
