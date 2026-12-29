import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Run, Skill } from '../contract.ts'
import type { ProjectOperation } from './deploy-project.ts'
import type { PackageDiagnostic } from './wheel-source.ts'
import type { Records } from './records.ts'
import { pin } from './dependency-pins.ts'
import {
  componentSources, effectiveOutboundPolicy, effectiveSessionOutbound, hasRestrictedSessionMaterial, isSnapshotArchived,
} from './controls.ts'
import { componentDigest } from './components.ts'
import { approvedPackageDeclaration } from './catalog.ts'
import { producers } from './component-reuse.ts'
import { componentLicenseIssue } from './component-license.ts'
import { publishedComponent, registryComponentSources, registryId } from './registry-store.ts'
import { OutboundBlockedError } from './research-client.ts'
import { withOutboundPermission } from './research-access.ts'
import { restrictedLookup } from './package-lookup.ts'
import { DependencyEnvironmentError, DependencyError, prepareSkillDependencies, resolveDependencies, skillPackages } from './dependency-runtime.ts'
import { applyFiles } from './deploy-files.ts'
import { projectPackages, pythonPrerequisites } from './deploy-python.ts'

// An active proposal has not yet been selected for delivery. Its original
// producers still control what can leave the session, including declarations
// inherited by a local edit. Never persist a draft's sources as delivery grants.
function packageSession(live: Run, skill: Skill, records: Records) {
  const project = live.projectId ?? live.id
  const refs = [...(live.reusedComponentSources ?? [])]
  let restricted = live.sessionOutboundTainted
  if (live.baselineId) {
    const base = records.get(live.baselineId, project)
    if (!base?.skills?.length) throw new OutboundBlockedError('无法核实起始版的外发权限。')
    refs.push(...componentSources(base.skills, base))
  }
  for (const { origin: { id } } of producers(skill)) {
    if (registryId(id)) {
      const original = publishedComponent(id, project, records)
      if (!original) throw new OutboundBlockedError('无法核实本次查包的组件来源。')
      if (['local', 'zip'].includes(original.entry.kind)) restricted = true
      refs.push(...registryComponentSources([original.skill], project, records))
    } else if (!runOriginal(live, records, id) && !approvedPackageDeclaration(id)) {
      throw new OutboundBlockedError('组件没有将依赖声明外发给包源的授权。')
    }
  }
  return { ...live, reusedComponentSources: refs, sessionOutboundTainted: restricted }
}

function runOriginal(run: Run, records: Records, id: string) {
  const receipt = run.discoveries?.find(d => d.catalogId === id)
  if (!receipt || receipt.candidate.source.kind === 'metadata') return
  const original = records.savedComponent(run.id, id)
  if (original?.origin?.version === receipt.version) return original
}

// Trust the host's pinned download or deployment grant. Visibility in a
// catalog, an upstream URL in an uploaded ZIP and a copied ID grant nothing.
function approvedOriginal(run: Run, records: Records, skill: Skill) {
  const origin = skill.origin ?? skill.derivedFrom
  const id = origin?.id
  if (!id) return false
  let original: Skill | undefined
  if (registryId(id)) {
    const row = publishedComponent(id, run.projectId ?? run.id, records)
    if (!row) return false
    const { kind, commit, sha256 } = row.entry
    if ((kind === 'github' && /^[a-f0-9]{40}$/i.test(commit ?? '')) ||
        (kind === 'index' && /^[a-f0-9]{64}$/i.test(sha256 ?? '')))
      original = row.skill
  } else original = runOriginal(run, records, id) ?? approvedPackageDeclaration(id)
  if (!original || !isDeepStrictEqual(original.origin, origin)) return false
  // A derivative may use the very same declaration. The edit must still
  // refer to the host's frozen original, not merely copy a source label.
  return (skill.origin || skill.history?.some(item => item.sha256 === componentDigest(original))) &&
    isDeepStrictEqual(skillPackages(original), skillPackages(skill))
}

// Exercise the installer's package selection, launcher and file receipts in
// a fresh project. This check never runs a plugin or a model. The actual
// archive and harness are verified independently after packaging.
function checkProject(
  skills: Skill[], lock: ReturnType<typeof resolveDependencies>, onOperation?: (operation: ProjectOperation) => void,
) {
  const packages = projectPackages(skills, lock.sha256, lock)
  const bundle = { skills, sha256: lock.sha256, native: {} }
  let project: string | undefined
  let operation: ProjectOperation = { action: 'install', files: [] }
  try {
    project = mkdtempSync(join(tmpdir(), 'hg-candidate-'))
    applyFiles(project, bundle, 'install', packages, undefined, operation)
    onOperation?.(operation)
    operation = { action: 'check-installed', files: [] }
    const issues = applyFiles(project, bundle, 'verify', packages, undefined, operation)
    if (issues.length) {
      operation.failedPath = issues[0].path
      throw new DependencyError('文件执行权限不符合声明。' + issues.map(issue => issue.path).join('、'))
    }
  } catch (error) {
    const reason = error instanceof DependencyError || error instanceof DependencyEnvironmentError
    operation.error ??= (error as NodeJS.ErrnoException)?.code ??
      (reason ? error.message : '未能在空项目中按锁安装并核对 Python 依赖文件和启动器。')
    if (reason) throw error
    throw new DependencyError('候选安装预检失败。' + operation.error + (operation.failedPath ? ' ' + operation.failedPath : ''))
  } finally {
    onOperation?.(operation)
    if (project) rmSync(project, { recursive: true, force: true })
  }
}

export async function prepareCandidatePackages(
  skills: Skill[], run: Run, records: Records, signal: AbortSignal,
  { refresh = false, preflight = false, onActivity, diagnostics, onOperation }: {
    onOperation?: (operation: ProjectOperation) => void
    refresh?: boolean; preflight?: boolean; diagnostics?: PackageDiagnostic[]; onActivity?: (text: string) => void
  } = {},
) {
  const issue = componentLicenseIssue(skills, records, 'trial', run)
  if (issue) throw new DependencyError(issue)
  if (!skills.some(s => skillPackages(s).length)) return { skills, prerequisites: [] }
  const prepared: Skill[] = []
  for (const skill of skills) {
    const packages = skillPackages(skill)
    if (!packages.length) {
      prepared.push(skill)
      continue
    }
    // A restricted session may choose a fixed public component. Only the host
    // reads its original requirements. A local or edited declaration never
    // inherits the public component's permission to send queries.
    let outbound = false
    const check = () => {
      // Local cache and wheelhouse operations do not need search grants.
      if (!outbound) return { allowed: true as const }
      const live = records.get(run.id)
      if (!live) return { allowed: false as const, reason: '无法核实当前委托的外发权限。' }
      if (isSnapshotArchived(live) || !effectiveOutboundPolicy(live, records).toolNetwork)
        return { allowed: false as const, reason: '当前委托已停用联网取包。' }
      const revoked = componentLicenseIssue(skills, records, 'trial', run)
      if (revoked) return { allowed: false as const, reason: revoked }
      try {
        const current = { ...live, discoveries: run.discoveries ?? live.discoveries }
        if (approvedOriginal(current, records, skill)) return { allowed: true as const }
        const session = packageSession(current, skill, records)
        if (run.sessionOutboundTainted) session.sessionOutboundTainted = true
        if (!effectiveSessionOutbound(session, records).toolNetwork)
          return { allowed: false as const, reason: '来源版本已停用联网取包。' }
        if (hasRestrictedSessionMaterial(session, records))
          return restrictedLookup(current, 'plugin', packages)
        return { allowed: true as const }
      } catch (error) {
        if (error instanceof OutboundBlockedError)
          return { allowed: false as const, reason: error.message }
        return { allowed: false as const, reason: '无法核实候选组件来源的外发权限。' }
      }
    }
    const authorize = (url: URL) => {
      outbound = true
      const current = check()
      if (!current.allowed) throw new OutboundBlockedError(current.reason)
      onActivity?.('按候选组件 ' + skill.name + ' 的依赖声明向 ' + url.host + ' 请求 Python 包。')
    }
    const resolve = (active: AbortSignal) =>
      prepareSkillDependencies([skill], { signal: active, authorize, diagnostics }, refresh)
    const [ready] = await withOutboundPermission(records, check, signal, resolve)
    prepared.push(ready)
  }
  signal.throwIfAborted()
  const lock = resolveDependencies(prepared)
  const pinned = prepared.map((skill, i) => {
    if (!skillPackages(skill).length) return skill
    const dependencyPin = pin(lock, i)
    if (!refresh && skill.dependencyPin && dependencyPin !== skill.dependencyPin)
      throw new DependencyError(skill.name + ' 的依赖已变化。若要测试新组合，请用 refreshDependencies 明确更新。')
    return { ...skill, dependencyPin }
  })
  const prerequisites = pythonPrerequisites(lock)
  if (preflight) {
    checkProject(pinned, lock, onOperation)
    prerequisites.unshift('已在空项目安装并核对 Python 依赖和启动器文件。预检未执行插件，请用 probe_script 或试用核实。')
  }
  return { skills: pinned, prerequisites }
}
