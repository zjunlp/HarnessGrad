import type { Run } from '../contract.ts'
import { acceptanceSourceDirectory, type AcceptanceResourcesState } from './acceptance-resources-contract.ts'
import { cleanResearchTool } from './clean-research.ts'
import { checkSessionOutboundSearch } from './controls.ts'
import type { discoveryTransport } from './discovery-http.ts'
import { discoveryTools } from './discovery-tools.ts'
import { originalTool } from './original-tool.ts'
import { nativeActivity } from './native-events.ts'
import type { runSession } from './planner.ts'
import { isMaterialGroupRevoked } from './public-execution-evidence.ts'
import type { Records } from './records.ts'
import { researchSession } from './research.ts'
import { networkResearchTools, researchGuidance, sessionSearch } from './research-access.ts'
import { researchInputs } from './research-workspace.ts'
import type { RunCatalog } from './run-catalog.ts'
import type { Request } from './trials.ts'

export type ReviewHost = {
  run: Run
  records?: Records
  catalog?: RunCatalog
  transport?: typeof discoveryTransport
  // Delegated public research must not restore a planner's private checkpoint.
  rawSession?: typeof runSession
  request: Request
  log: (text: string) => void
}

type Purpose =
  | { kind: 'consultation'; hostedSearch: boolean }
  | {
      kind: 'acceptance'
      state: AcceptanceResourcesState
      idPrefix: string
      selectFiles: NonNullable<Parameters<typeof researchSession>[0]['selectFiles']>
    }

// Consultations share the development log. A locked review gets its own files,
// receipts and job cache, even when the same model previously gave advice.
// The caller owns the conversation and adds only the tools for that purpose.
export function reviewerSession(host: ReviewHost, purpose: Purpose, grants = new Set<string>()) {
  const { run, records, catalog, rawSession, log, transport } = host
  const { model, onUsage, onMetrics, beforeSend, onWorkspaceActivity } = host.request
  const end = new AbortController()
  const signal = AbortSignal.any([host.request.signal, end.signal])
  const request = { model, signal, onUsage, onMetrics, beforeSend, onWorkspaceActivity }
  const checkOutbound = () => checkSessionOutboundSearch(records?.get?.(run.id) ?? run, records)
  const direct = checkOutbound()
  const { search, hostedSearch: nativeAvailable } = sessionSearch(model, run, records)
  const hostedSearch = nativeAvailable && (purpose.kind === 'acceptance' || purpose.hostedSearch)
  const state = purpose.kind === 'acceptance' ? purpose.state : undefined
  const owner = state ? acceptanceSourceDirectory(run.id, state.spaceId) : run.id
  const idPrefix = purpose.kind === 'acceptance' ? purpose.idPrefix : undefined
  const store = state ?? run
  const sources = store.sources ??= []
  const evidence = store.evidence ??= []
  const findings = store.findings ??= []
  const { readAttachments, canUseInputs, checkDependencies } = researchInputs(run, records)
  const research = researchSession({
    actor: 'reviewer',
    originalReader: catalog,
    runId: owner,
    cache: (store.researchCache ??= { owner }),
    idPrefix,
    records,
    signal,
    sources,
    evidence,
    findings,
    checkOutbound,
    checkDependencies,
    canUseInputs,
    ...(purpose.kind === 'acceptance' ? { selectFiles: purpose.selectFiles } : { readAttachments }),
    readMaterials: () => isMaterialGroupRevoked(run, 'development-inputs', records)
      ? {} : { trial: run.trial, reference: run.reference },
    onActivity: log,
    onSource(source) {
      sources.push(source)
      if (state) log('已保留验收资料。')
    },
    onEvidence(entry) {
      evidence.push(entry)
      if (state) log('已记录验收研究依据。')
    },
    onFinding(entry) {
      findings.push(entry)
      if (state) log('已保存验收研究判断。')
    },
    onJob(job) {
      const jobs = state?.jobs ?? (run.researchJobs ??= [])
      const old = jobs.find(entry => entry.id === job.id)
      if (old) Object.assign(old, job)
      else jobs.push(job)
      if (state) log(job.status === 'running' ? '验收后台任务已启动。' : '验收后台任务已结束。')
    },
  })
  const discovery = direct.allowed && records && catalog && typeof records.discoverySettings === 'function'
    ? discoveryTools({ run, records, catalog, signal, apiKey: request.model.apiKey, transport, checkOutbound })
    : []
  const clean = records && rawSession && cleanResearchTool({
    run, records, catalog, transport, signal, session: rawSession, log,
    request,
    work: state ? 'acceptance' : 'review',
    ...(state && { workspace: { sources, evidence, findings }, ownerId: owner, idPrefix }),
  })
  const tools = [
    ...research.tools.filter(tool => direct.allowed || !networkResearchTools.has(tool.name)),
    ...discovery,
    ...(catalog ? [originalTool(catalog, model.apiKey)] : []),
    ...(clean ? [clean] : []),
  ]
  return {
    request: {
      ...request, hostedSearch, reviewGrants: grants,
      onNativeSearch(event: Parameters<typeof nativeActivity>[0]) { log(nativeActivity(event)) },
    },
    tools,
    research,
    guidance: researchGuidance(tools, search, hostedSearch, direct),
    async close() {
      end.abort()
      await research.close()
    },
  }
}
