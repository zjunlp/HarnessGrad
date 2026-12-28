import { isDeepStrictEqual } from 'node:util'
import { samePublicCase } from './evidence-overlap.ts'
import { comparisonView } from './assessment-score.ts'
import type { Answer, Attempt, Comparison, Component, Harness, Run } from '../contract.ts'
import { removedComponents } from './component-selection.ts'
import { assembleComponents, assembleProposal, componentDigest } from './components.ts'
import { checkSelection, readSkill } from './catalog.ts'
import { skillBody } from './bundle-files.ts'
import {
  comparisonOutcome,
  metricPairs,
  contrastScope,
  deploymentChange,
  sameDeployment,
  usedComponent,
  type ComponentObservation,
  type ContrastReport,
  type Variant,
} from './contrast-contract.ts'

export const variantFields = {
  bare: { type: 'boolean', description: '传 true 试用无插件的裸底座。省略 remove 时停用全部组件。' },
  remove: { type: 'array', uniqueItems: true, items: { type: 'string', minLength: 1 } },
  replace: {
    type: 'array',
    items: {
      type: 'object',
      required: ['name', 'catalogId'],
      additionalProperties: false,
      properties: { name: { type: 'string', minLength: 1 }, catalogId: { type: 'string', minLength: 1 } },
    },
  },
  pruneUnusedTools: { type: 'boolean' },
}

// Missing legacy snapshots must never be treated as requests for a bare run.
export function lockedReplay(run: Run): run is Run & { skills: Component[] } {
  if (!Array.isArray(run.skills)) return false
  if (run.variant?.bare || run.versionKind === 'bare')
    return run.variant?.bare === true && run.versionKind === 'bare' && !run.skills.length && !run.skill
  return !!run.skills.length
}

// Assemble once before running the comparison. Never silently update a dependency
// pin or fetch unrequested dependencies as doing so changes the experiment.
export function makeVariant(
  baseline: Component[],
  variant: Variant,
  harness: Harness,
  projectId?: string,
  load: typeof readSkill = readSkill,
  assemble: typeof assembleProposal = assembleComponents,
) {
  const { bare = false, remove = bare ? baseline.map(c => c.name) : [], replace = [], pruneUnusedTools } = variant
  if (
    typeof bare !== 'boolean' ||
    !Array.isArray(remove) ||
    !Array.isArray(replace) ||
    !replace.every((r) => r && typeof r.catalogId === 'string')
  )
    throw new Error('请用组件名和目录版本标识指定对照。')
  const names = [...remove, ...replace.map((r) => r.name)]
  if (
    !names.length ||
    new Set(names).size !== names.length ||
    names.some((name) => !baseline.some((c) => c.name === name))
  )
    throw new Error('请指定已有组件，每个组件只能替换或移除一次。')
  if (pruneUnusedTools && !remove.length) throw new Error('只在移除组件时清理工具。')
  if (bare && replace.length) throw new Error('裸底座对照不能同时替换组件。')
  const next = [...baseline]
  const changes: string[] = []
  for (const { name, catalogId } of replace) {
    const i = next.findIndex((c) => c.name === name)
    const prior = next[i]
    const replacement = load(catalogId, projectId)
    if (
      !replacement?.origin ||
      replacement.origin.id !== catalogId ||
      replacement.name !== name ||
      (replacement.kind ?? 'skill') !== (prior.kind ?? 'skill')
    )
      throw new Error('替换对照需要同名、同类型的目录版本，其他变更请另提方案。')
    if (prior.origin?.id === replacement.origin.id) throw new Error('该版本已安装，请选择不同来源或版本。')
    changes.push('替换 ' + (prior.origin?.id ?? prior.name) + ' → ' + catalogId)
    next[i] = replacement
  }
  const removed = removedComponents(next, remove, !!pruneUnusedTools, baseline)
  if (replace.some((c) => removed.has(c.name))) throw new Error('不能替换将被清理的工具。')
  const kept = next.filter((item) => !removed.has(item.name))
  if (!kept.length && !bare) throw new Error('移除后没有可试用的组件。如需比较裸底座，请明确传 bare=true。')
  if (bare && kept.length) throw new Error('裸底座对照需要停用全部组件，请核对 remove 清单。')
  changes.push(...Array.from(removed, (name) => '移除 ' + name))
  if (bare) return { skills: [], versionKind: 'bare' as const, changes }
  const skills = checkSelection(assemble(kept, harness), projectId, load)
  return { skills, versionKind: 'bundle' as const, changes }
}

// A provider's own content already appears in the comparison. Do not
// count its digest propagated to every consumer as a second intervention.
// Keep original pins in the installation, lineage and provenance records.
function directRequirements(item: Component) {
  return (item.requires ?? []).map(({ name, optional }) => ({ name, optional: !!optional }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

export function componentChanges(before: Component[], after: Component[]) {
  const lookup = (items: Component[]) => new Map(items.map((c) => [c.name, c]))
  const a = lookup(before),
    b = lookup(after)
  const changes: ContrastReport['changes'] = []
  for (const name of new Set([...a.keys(), ...b.keys()])) {
    const left = a.get(name),
      right = b.get(name)
    const parts: string[] = []
    if (left && right) {
      if (!isDeepStrictEqual(left.origin, right.origin) || !isDeepStrictEqual(left.plugin, right.plugin))
        parts.push('source')
      // Match the installer: e.g. reordering dependency declarations does
      // not change the execution contract. Keep attribution changes visible.
      const leftEdges = directRequirements(left), rightEdges = directRequirements(right)
      const changed = componentDigest({ ...left, requires: leftEdges }) !== componentDigest({ ...right, requires: rightEdges })
      if (changed) {
        if (left.markdown !== right.markdown) parts.push('instructions')
        if (left.entry !== right.entry || (left.kind ?? 'skill') !== (right.kind ?? 'skill'))
          parts.push('entry')
        if (!isDeepStrictEqual(left.files ?? {}, right.files ?? {})) parts.push('files')
        if (
          !isDeepStrictEqual(leftEdges, rightEdges) ||
          !isDeepStrictEqual(left.dependencies, right.dependencies)
        )
          parts.push('dependencies')
      }
      if (left.dependencyPin !== right.dependencyPin || (changed && !isDeepStrictEqual(left.runtime, right.runtime)))
        parts.push('runtime')
      if (!parts.length) continue
    }
    changes.push({
      name,
      action: !left ? 'add' : !right ? 'remove' : parts.includes('source') ? 'replace' : 'edit',
      parts,
      before: left?.origin?.id,
      after: right?.origin?.id,
    })
  }
  // Order is observable for project instructions even when every file is identical.
  const commonRules = (items: Component[], other: Map<string, Component>) =>
    items
      .filter((s) => s.kind === 'instruction' && other.get(s.name)?.kind === 'instruction')
      .map((s) => s.name)
  const one = commonRules(before, b),
    two = commonRules(after, a)
  one.forEach((name, i) => {
    if (two[i] === name) return
    const row = changes.find((c) => c.name === name)
    if (row) row.parts.push('order')
    else changes.push({ name, action: 'edit', parts: ['order'] })
  })
  return changes
}

function observations(
  answer: Answer | undefined, components: Component[], other: Component[], changed: Set<string>,
  reordered: ReadonlySet<string>,
) {
  const items = new Map<string, ComponentObservation>()
  const installed = new Map(components.filter(c => changed.has(c.name)).map(c => [c.name, c]))
  const opposite = new Map(other.map(c => [c.name, c]))
  for (const name of answer?.skillReads ?? []) {
    const component = installed.get(name)
    if (!component) continue
    const kind = component.kind ?? 'skill'
    const prior = opposite.get(name)
    // A read of the same SKILL.md does not establish use of a changed
    // attachment. References and templates have a separate read target.
    if (prior && kind === (prior.kind ?? 'skill')) {
      if (kind === 'reference' || kind === 'template') {
        if (component.entry === prior.entry && component.entry &&
            component.files?.[component.entry] === prior.files?.[component.entry]) continue
      } else if (kind === 'instruction') {
        if (!reordered.has(name) && skillBody(component.markdown) === skillBody(prior.markdown)) continue
      } else if (component.markdown === prior.markdown) continue
    }
    // Reading a service's documentation does not establish MCP use.
    if (kind !== 'mcp') items.set(name, { name, access: kind === 'instruction' ? 'loaded' : 'read',
      ...(kind === 'tool' && { entry: component.entry }) })
  }
  for (const { component: name, kind, status, entry } of answer?.executions ?? []) {
    // A command that happens to execute the server script is evidence of
    // running Python. It cannot confirm a call through the MCP client.
    const component = installed.get(name)
    if (!component || (component.kind === 'mcp') !== (kind === 'mcp')) continue
    if (component.kind === 'tool' && component.entry !== entry) continue
    const prior = opposite.get(name)
    const path = kind === 'mcp' ? component.entry : entry
    const changedRuntime = kind === 'python' && path && component.files?.[path] !== undefined &&
      prior?.dependencyPin !== component.dependencyPin
    if (prior && !changedRuntime && (kind !== 'mcp' || (prior.kind === 'mcp' && prior.entry === path)) &&
        (!path || component.files?.[path] === prior.files?.[path])) continue
    const item: ComponentObservation = items.get(name) ?? { name, ...(component.kind === 'tool' && { entry }) }
    item.calls ??= {}
    item.calls[status] = (item.calls[status] ?? 0) + 1
    items.set(name, item)
  }
  return [...items.values()]
}

// A removed component can have influenced the baseline. Do not infer an
// effect from a common component or from an unattributed legacy boolean.
export function observedChange(
  row: Comparison,
  baseline: Component[],
  candidate: Component[],
  changed: Set<string>,
  reordered: ReadonlySet<string> = new Set(),
) {
  return observations(row.original, baseline, candidate, changed, reordered).some(usedComponent) ||
    observations(row.candidate, candidate, baseline, changed, reordered).some(usedComponent)
}

// For an in-session comparison use public observations only. Pair by the
// complete check, including grading rules, never by a display label alone.
export function contrastReport(
  control: number,
  baseline: Component[],
  variant: Component[],
  rows: Comparison[],
  reference?: Attempt,
): ContrastReport {
  const changes = componentChanges(baseline, variant)
  const scope = contrastScope(changes)
  const touched = new Set(changes.filter(deploymentChange).map((c) => c.name))
  const reordered = new Set(changes.filter(c => c.parts.includes('order')).map(c => c.name))
  // Direct replays have no author and include the original held-out checks.
  const compared = rows.filter(c => c.kind === 'development' ? !!c.publicCase : !reference)
  const checks = compared.map((row, i) => {
    const matches = (c: Comparison) => c.kind === 'development' && samePublicCase(row, c)
    const sameIndex = reference?.comparisons?.[i]
    const matched = sameIndex && matches(sameIndex) ? sameIndex : reference?.comparisons?.find(matches)
    const pair = reference ? comparisonView(row, matched, 'candidate') : row
    const before = pair.original
    const result = comparisonOutcome(pair)
    const metrics = metricPairs(pair)
    const details = {
      before: observations(before, baseline, variant, touched, reordered),
      after: observations(row.candidate, variant, baseline, touched, reordered),
    }
    return {
      example: row.kind === 'development' ? row.publicCase!.example : i + 1,
      outcome: result === 'conflict' || sameDeployment(scope) ? ('unresolved' as const) : result,
      ...(result === 'conflict' && { scoringConflict: true }),
      ...(metrics.length && { metrics }),
      before: details.before.map((d) => d.name),
      after: details.after.map((d) => d.name),
      observations: details,
      beforeMs: before?.durationMs,
      afterMs: row.candidate?.durationMs,
    }
  })
  return { control, scope, changes, checks }
}
