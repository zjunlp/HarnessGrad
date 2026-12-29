import { isDeepStrictEqual } from 'node:util'
import { isHarness } from './harness.ts'
import type { FastifyInstance } from 'fastify'
import { actorWireSettings, configuration, configuredModels } from './config.ts'
import { canCallModelDestination, effectiveOutboundPolicy } from './controls.ts'
import { ModelProbeFailure, probeHarness, probeModel } from './model-probe.ts'
import { canRequestNative } from './native-search.ts'
import { probeSearch } from './search-probe.ts'
import { searchSelection } from './search-config.ts'
import { SettingsError, type Settings } from './settings.ts'
import { RequestError, type Workflow } from './workflow.ts'
import type { HarnessProbe, SettingsTarget } from './settings-contract.ts'

const path = '/api/customization/settings'

export function registerSettings(app: FastifyInstance, flow: Workflow, settings: Settings, sessions: { readonly busy: boolean }) {
  function preview(body: unknown, testing = false) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new RequestError(400, '请检查设置字段。')
    const { revision, target: choice, ...changes } = body as Record<string, unknown>
    if (revision !== settings.revision) throw new RequestError(412, '设置已在其他地方更新，请刷新后再试。')
    let trial: HarnessProbe | undefined
    if (testing && choice === 'harness') {
      const { harness, harnessVersion } = changes
      if (!isHarness(harness) || typeof harnessVersion !== 'string' || !harnessVersion)
        throw new RequestError(400, '请选择有效的答题底座和版本。')
      trial = { target: choice, harness, harnessVersion }
      delete changes.harness
      delete changes.harnessVersion
    }
    const target = trial?.harness ?? choice
    if (
      testing
        ? target !== 'planner' && target !== 'grader' && target !== 'search' && !isHarness(target)
        : target !== undefined
    )
      throw new RequestError(400, '请选择测试对象。')
    try {
      return { ...settings.preview(changes), target: target as SettingsTarget, trial }
    } catch (error) {
      if (error instanceof SettingsError) throw new RequestError(400, error.message)
      throw error
    }
  }
  app.get(path, async (_req, reply) => {
    reply.header('Cache-Control', 'no-store')
    return settings.view()
  })
  app.post(path, async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const { env, data } = preview(req.body)
    if (flow.busy) throw new RequestError(409, '有定制任务正在运行或排队。请在暂停或结束后保存设置。')
    // No asynchronous work between checking the queue, persisting the
    // overrides and replacing the runtime used by new and resumed jobs.
    const runtime = configuration(env)
    // A chat or simulation owns a snapshot of the model route and credential.
    // Neither retain a revoked key nor move a conversation mid-turn.
    if (sessions.busy && !isDeepStrictEqual(flow.runtime.actor, runtime.actor))
      throw new RequestError(409, '请先在交付页停止正在运行的工作台或模拟试用，再更改答题模型。')
    settings.commit(data)
    flow.runtime = runtime
    flow.records?.notifyAuthChange?.()
    return settings.view()
  })
  app.post(path + '/test', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const { env, target, trial } = preview(req.body, true)
    const { planner, grader, actor } = configuredModels(env)
    const outboundPolicy = effectiveOutboundPolicy(undefined, flow.records, env)
    const client = new AbortController()
    const disconnect = () => client.abort()
    reply.raw.once('close', disconnect)
    const budget = flow.runtime.timeoutMs
    const signal = budget ? AbortSignal.any([client.signal, AbortSignal.timeout(budget)]) : client.signal
    function probeModelSettings(target: Parameters<typeof probeModel>[1]) {
      const { wireApis, invalidWireApis } = actorWireSettings(env)
      if (isHarness(target) && invalidWireApis.includes(target))
        throw new RequestError(400, '请选择当前底座支持的答题协议。')
      const model = isHarness(target) ? { ...actor, wireApi: wireApis[target] } :
        target === 'grader' ? grader ?? planner : planner
      if (!isHarness(target) && !model.wireApi)
        throw new RequestError(400, target === 'grader' ? '请选择评分模型的请求协议。' : '请选择定制模型的请求协议。')
      // configuredModels returns an explicit default for an unset level. Only
      // an invalid launch value is absent. probeModel checks the target wire.
      if (!model.thinkingLevel)
        throw new RequestError(400, '请选择当前模型和请求协议支持的思考强度。')
      const dest = canCallModelDestination(model.baseUrl, outboundPolicy)
      if (!dest.allowed) throw new RequestError(403, dest.reason)
      return model
    }
    function probe(target: Parameters<typeof probeModel>[1]) {
      return probeModel(probeModelSettings(target), target, signal)
    }
    try {
      if (trial) {
        const model = probeModelSettings(trial.harness)
        const revision = settings.revision
        const check = () => {
          if (revision !== settings.revision) throw new RequestError(412, '设置已在其他地方更新，请刷新后再试。')
          const dest = canCallModelDestination(model.baseUrl, effectiveOutboundPolicy(undefined, flow.records, env))
          if (!dest.allowed) throw new RequestError(403, dest.reason)
        }
        try {
          return { message: await probeHarness(flow.runtime, trial, model, signal, check) }
        } finally {
          check()
        }
      }
      if (target === 'search') {
        const { config, status } = searchSelection(env)
        if (config) {
          if (outboundPolicy.research === false || !outboundPolicy.toolNetwork)
            throw new RequestError(403, '当前外发策略已停用联网检索与下载，无法测试搜索服务。')
          return { message: await probeSearch(config, signal) }
        }
        if (status.provider !== 'native' || !canRequestNative(status.state))
          throw new RequestError(
            400,
            status.reason ?? (status.state === 'off' ? '请先开启联网研究。' : '请先选择搜索服务。'),
          )
        if (outboundPolicy.research === false || !outboundPolicy.toolNetwork || !outboundPolicy.hostedSearch)
          throw new RequestError(403, '当前外发策略已停用联网检索或供应商托管搜索，无法测试原生搜索。')
        const revision = settings.revision
        const record = settings.nativeProbe.begin(status, planner)
        let message: string
        let passed = false
        try {
          message = await probe('native')
          passed = true
        } catch (error) {
          if (!(error instanceof ModelProbeFailure) || client.signal.aborted) throw error
          message = error.message
        }
        const search = revision === settings.revision && record(passed ? 'passed' : 'failed')
        if (!search) throw new RequestError(412, '配置或测试结果已更新，请刷新后再试。')
        return reply.code(passed ? 200 : 400).send({ message, search })
      }
      return { message: await probe(target) }
    } catch (error) {
      // Probes return fixed diagnostics; never include a vendor response.
      if (error instanceof RequestError) throw error
      throw new RequestError(400, error instanceof Error ? error.message : '测试未完成。')
    } finally {
      reply.raw.removeListener('close', disconnect)
    }
  })
}
