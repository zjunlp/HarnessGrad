// A tryout runs the delivered ZIP through its real answer adapter, with a
// fresh in-process simulation. It has no access to assessment cases, chat
// files, operator-registered environments or a live business system.
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { Run } from '../contract.ts'
import type { ActorInput } from './actor.ts'
import { answerAdapters } from './answer-adapters.ts'
import type { Runtime } from './config.ts'
import { deliveryProblem, launchErrors, LaunchError, preflight, prepareInstallation } from './delivery-launch.ts'
import { DependencyEnvironmentError } from './dependency-runtime.ts'
import { managedProject } from './deploy.ts'
import { installedProject } from './deploy-files.ts'
import { canCallModelDestination, canRunIsolatedUse, effectiveComponentOutbound } from './controls.ts'
import type { Records } from './records.ts'
import { sha256 } from './environments/store.ts'
import { publicTaskBrowserStatus } from './environments/task-browser.ts'
import { runWorkspace } from './environments/workspace.ts'
import { deploymentComparison } from './deployment-comparison.ts'
import { answerModel } from './execution.ts'
import { privateContent } from './planner-data.ts'
import { customizationHome } from './state-paths.ts'
import { ActorUnavailable } from './trial-failure.ts'
import { tryoutInput, tryoutSchema, type Tryout } from './tryout-input.ts'
import { pairVersion, TryoutStore, type TryoutPair } from './tryout-store.ts'
import { RequestError, type Workflow } from './workflow.ts'

type Delivery = {
  run: Run
  runtime: Runtime
  digest: string
  projectId: string
  records?: Records
  archive(): Buffer | undefined
}

export class TryoutPolicyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TryoutPolicyError'
  }
}

function prepare({ run, runtime, archive, records }: Delivery) {
  const liveRun = records?.get(run.id) ?? run
  if (!canRunIsolatedUse(liveRun, records).allowed) throw new LaunchError('blocked')
  const code = deliveryProblem(liveRun, runtime, 'tryout', records)
  if (code) throw new LaunchError(code)
  try {
    const { bundle, verifyRuntime, harness, bin, launcher, dependencySha256 } = preflight(liveRun, runtime, archive(), 'tryout')
    const model = answerModel(liveRun, runtime)
    if (!canCallModelDestination(model.baseUrl, effectiveComponentOutbound(liveRun, records)).allowed)
      throw new LaunchError('outbound_blocked')
    const checkOutbound = () => {
      const fresh = records ? records.get(run.id) : liveRun
      if (fresh?.stage !== 'ready' || fresh.delivery?.archiveSha256 !== bundle.sha256 ||
          fresh.delivery.report?.archiveSha256 !== bundle.sha256) throw new LaunchError('changed')
      const isolated = canRunIsolatedUse(fresh, records)
      if (!isolated.allowed) throw new TryoutPolicyError(isolated.reason)
      const dest = canCallModelDestination(model.baseUrl, effectiveComponentOutbound(fresh, records))
      if (!dest.allowed) throw new TryoutPolicyError(dest.reason)
    }
    const harnessVersion = liveRun.harnessVersion
    const version = sha256(JSON.stringify([
      bundle.sha256, harness, harnessVersion, runtime.launchers?.[harness].get(harnessVersion)?.sha256,
      model.baseUrl, model.model, model.wireApi, model.thinkingLevel,
    ]))
    return { version, harness, checkOutbound, bundle, verifyRuntime, dependencySha256,
      actor: { model, harnessVersion, harnessBin: bin, launcher } }
  } catch (error) {
    throw error instanceof LaunchError ? error : new LaunchError('changed')
  }
}

type Active = {
  id: string
  abort: AbortController
  done: Promise<void>
  executing?: string
  activity?: string
}

function failure(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return signal.reason?.name === 'TimeoutError' ? '试用超时，请检查服务的超时设置。' : '试用已中断。'
  if (error instanceof TryoutPolicyError || error instanceof LaunchError) return error.message
  if (error instanceof DependencyEnvironmentError) return launchErrors.no_dependencies
  if (error instanceof ActorUnavailable)
    return '无法启动模拟环境或访问答题模型，请检查本机底座、临时目录、隔离环境和模型设置。'
  return '未取得完整、安全的试用结果，请检查本机环境、答题模型和任务设置。'
}

export class Tryouts {
  private store: TryoutStore
  private readonly revisionKey = randomBytes(32)
  private active = new Map<string, Active>()
  private closing = false
  private broken = false

  constructor(home = customizationHome()) {
    this.store = new TryoutStore(home)
  }

  get busy() {
    return this.active.size > 0
  }

  // A settings change in another tab must not silently redirect the
  // prepared task. Keep the route and credential out of the browser.
  private modelRevision({ run, digest, runtime, projectId }: Delivery) {
    // The extra charge requires a new confirmation after an accepted pair.
    // Replaying that POST after completion cannot launch another two calls.
    return createHmac('sha256', this.revisionKey)
      .update(JSON.stringify([run.id, digest, run.actorWireApi, runtime.actor, this.store.latestPair(projectId)])).digest('hex')
  }

  state(delivery: Delivery, attempt?: string) {
    if (this.broken) throw new RequestError(409, '无法保存试用记录，请检查本机磁盘和权限。')
    const { projectId, runtime, digest } = delivery
    const current = this.active.get(projectId)
    const { attempts, selected, peer } = this.store.state(projectId, attempt)
    const endpoint = URL.parse(runtime.actor.baseUrl)
    const status = {
      attempts, selected, ...(peer && { peer }), archiveSha256: digest, model: runtime.actor.model,
      modelRevision: this.modelRevision(delivery),
      modelEndpoint: endpoint && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ? 'loopback' : 'remote',
      browserAvailable: publicTaskBrowserStatus().available,
    }
    if (current) {
      const progress = (side: typeof selected) => side?.id === current.executing && side
        ? { ...side, executing: true, activity: current.activity } : side
      return { ...status, state: 'ready', active: current.id, selected: progress(selected), ...(peer && { peer: progress(peer) }) }
    }
    try {
      prepare(delivery)
      return { ...status, state: 'ready' }
    } catch (error) {
      if (!(error instanceof LaunchError)) throw error
      return { ...status, state: 'unavailable', code: error.code, message: error.message }
    }
  }

  start(delivery: Delivery, data: Tryout, modelRevision?: string) {
    const { projectId, runtime } = delivery
    if (this.closing || this.broken) throw new RequestError(409, '试用服务暂时不可用。')
    if (this.active.has(projectId)) throw new RequestError(409, '已有试用在运行，请等待结束或先中断。')
    if ((data.compare || modelRevision !== undefined) && this.modelRevision(delivery) !== modelRevision)
      throw new LaunchError('model_changed')
    const input = structuredClone(tryoutInput(data, [runtime.actor.apiKey, runtime.planner.apiKey]))
    const browser = !!input.service?.browser
    if (browser && !publicTaskBrowserStatus().available)
      throw new RequestError(409, '请先为定制服务部署离线 Chromium，或改用模拟接口。')
    const setup = prepare(delivery)
    const id = randomUUID()
    const current: Active = { id, abort: new AbortController(), done: Promise.resolve() }
    const pair: TryoutPair | undefined = data.compare === true ? {
      delivered: id, bare: randomUUID(), condition: sha256(JSON.stringify([setup.version, input])),
      model: setup.actor.model.model, harnessVersion: setup.actor.harnessVersion,
    } : undefined
    this.store.begin(projectId, id, data.prompt, browser, input.files.outputs, {
      standalone: !input.service, pair,
      pathsShown: !!input.files.outputs.length && data.shareOutputPaths !== false,
    })
    this.active.set(projectId, current)
    current.done = this.run(projectId, current, setup, input, runtime.timeoutMs, pair)
      .catch(() => { this.broken = true })
      .finally(() => this.active.delete(projectId))
    return { id }
  }

  private async run(projectId: string, current: Active, setup: ReturnType<typeof prepare>,
    input: ReturnType<typeof tryoutInput>, timeoutMs?: number, pair?: TryoutPair) {
    for (const id of pair ? [pair.delivered, pair.bare] : [current.id]) {
      if (current.abort.signal.aborted) {
        this.store.skip(projectId, id)
        continue
      }
      current.executing = id
      current.activity = undefined
      // Each side gets the same budget and a fresh workspace and browser.
      const signal = timeoutMs ? AbortSignal.any([current.abort.signal, AbortSignal.timeout(timeoutMs)]) : current.abort.signal
      await this.execute(projectId, current, id, signal, setup, structuredClone(input), pair)
    }
  }

  private async execute(projectId: string, current: Active, id: string, signal: AbortSignal,
    setup: ReturnType<typeof prepare>, input: ReturnType<typeof tryoutInput>, pair?: TryoutPair) {
    const start = performance.now()
    const { harness, bundle, actor, checkOutbound } = setup
    const version = pair ? pairVersion(pair, id) : setup.version
    let pending: Promise<unknown> | undefined
    let project: string | undefined
    try {
      checkOutbound()
      let deployed: Pick<ActorInput, typeof installedProject | 'skills' | 'dependencySha256'> | undefined
      if (id !== pair?.bare) {
        await prepareInstallation(bundle, signal, checkOutbound)
        project = mkdtempSync(join(tmpdir(), 'hg-tryout-project-'))
        const { runtime } = managedProject(bundle, project, 'install', checkOutbound)
        deployed = { [installedProject]: runtime, skills: bundle.skills, dependencySha256: setup.dependencySha256 }
      }
      const { receipt } = await runWorkspace({
        root: this.store.root, projectId, operationId: id, attemptId: id, version, signal, ...input,
      }, async view => {
        signal.throwIfAborted()
        checkOutbound()
        if (setup.verifyRuntime() !== actor.launcher) throw new LaunchError('changed')
        const answer = answerAdapters[harness].answer({
          ...actor, ...deployed, ...view, signal,
          beforeSend: checkOutbound,
          onActivity(text) {
            if (!privateContent(text, actor.model.apiKey)) current.activity = text
          },
        })
        pending = answer
        // No shell command, tool result, credential or provider diagnostic
        // belongs in the user-facing simulation's journal.
        const { output, artifacts, artifactEncodings, extraArtifactCount, artifactOmissions, skillRead, usage } = await answer
        return { output, artifacts, artifactEncodings, extraArtifactCount, artifactOmissions, skillRead, usage }
      })
      signal.throwIfAborted()
      this.store.complete(projectId, id, receipt, Math.round(performance.now() - start))
    } catch (error) {
      // The simulator can observe cancellation before the CLI has exited.
      // Keep the slot reserved until both the browser and adapter are done.
      await pending?.catch(() => {})
      const interrupted = signal.aborted && signal.reason?.name !== 'TimeoutError'
      this.store.fail(projectId, id, interrupted ? 'interrupted' : 'failed', failure(error, signal), Math.round(performance.now() - start))
    } finally {
      if (project) rmSync(project, { recursive: true, force: true })
    }
  }

  async cancel(projectId: string, id: string) {
    const current = this.active.get(projectId)
    if (!current || current.id !== id) throw new RequestError(409, '该次试用已结束。')
    current.abort.abort()
    await current.done
    return { id }
  }

  download(projectId: string, id: string, path: string) {
    return this.store.download(projectId, id, path)
  }

  async close() {
    this.closing = true
    const tasks = Array.from(this.active.values())
    for (const task of tasks) task.abort.abort()
    await Promise.all(tasks.map(t => t.done))
    this.store.close()
  }
}

type Params = { id: string }
type StartQuery = { modelRevision?: string }
type Body = Tryout | { action: 'cancel'; id: string; archiveSha256: string }

export function registerTryouts(app: FastifyInstance, flow: Workflow, route: string, get: (id: string) => Run) {
  const tryouts = new Tryouts()
  app.addHook('preClose', async () => tryouts.close())
  function deployment(id: string, expected?: string, checkGovernance = true): Delivery {
    const run = get(id)
    const digest = run.delivery?.archiveSha256
    if (run.stage !== 'ready' || !digest || run.delivery?.report?.archiveSha256 !== digest ||
        (expected !== undefined && digest !== expected))
      throw new RequestError(409, '无法确认交付版本，请刷新后重试。')
    if (checkGovernance && !canRunIsolatedUse(run, flow.records).allowed)
      throw new LaunchError('blocked')
    return { run, digest, projectId: sha256(JSON.stringify([run.id, digest])), runtime: flow.runtime,
      records: flow.records, archive: () => flow.records.archive(run.id, digest) }
  }
  app.get<{ Params: Params; Querystring: { attempt?: string } }>(route, async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const { attempt } = req.query
    if (attempt !== undefined && typeof attempt !== 'string') throw new RequestError(400, '试用编号无效。')
    try {
      const current = deployment(req.params.id)
      const status = tryouts.state(current, attempt)
      return status.state === 'unavailable' ? status : { ...status, comparison: deploymentComparison(current.run, current.runtime) }
    } catch (error) {
      if (!(error instanceof LaunchError)) throw error
      return reply.code(409).send({ code: error.code, message: error.message })
    }
  })
  app.post<{ Params: Params; Body: Body; Querystring: StartQuery }>(route, { schema: { body: tryoutSchema } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const body = req.body
    try {
      const delivery = deployment(req.params.id, body.archiveSha256, body.action !== 'cancel')
      if (body.action === 'cancel') return await tryouts.cancel(delivery.projectId, body.id)
      return tryouts.start(delivery, body, req.query.modelRevision)
    } catch (error) {
      if (!(error instanceof LaunchError)) throw error
      return reply.code(409).send({ code: error.code, message: error.message })
    }
  })
  app.get<{ Params: Params; Querystring: { attempt: string; path: string } }>(route + '/download', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const { attempt, path } = req.query
    if (typeof attempt !== 'string' || typeof path !== 'string') throw new RequestError(400, '请指定试用和文件。')
    try {
      const bytes = tryouts.download(deployment(req.params.id).projectId, attempt, path)
      const name = encodeURIComponent(basename(path)).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
      reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + name)
      reply.header('X-Content-Type-Options', 'nosniff')
      return reply.type('application/octet-stream').send(bytes)
    } catch (error) {
      if (!(error instanceof LaunchError)) throw error
      return reply.code(409).send({ code: error.code, message: error.message })
    }
  })
  return tryouts
}
