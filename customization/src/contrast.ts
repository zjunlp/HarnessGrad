import { isDeepStrictEqual } from 'node:util'
import { sameCheck } from './evidence-overlap.ts'
import type { Answer, Attempt, Comparison, Component, Harness } from '../contract.ts'
import { removedComponents } from './component-selection.ts'
import { assembleComponents, componentDigest } from './components.ts'
import { readSkill } from './catalog.ts'
import {
  comparisonOutcome,
  metricPairs,
  contrastScope,
  type ComponentObservation,
  type ContrastReport,
  type Variant,
} from './contrast-contract.ts'

export const variantFields = {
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

// Assemble once before running the comparison. Never silently update a dependency
// pin or fetch unrequested dependencies as doing so changes the experiment.
export function makeVariant(
  baseline: Component[],
  variant: Variant,
  harness: Harness,
  projectId?: string,
  load: typeof readSkill = readSkill,
) {
  const { remove = [], replace = [], pruneUnusedTools } = variant
  if (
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
  if (!kept.length) throw new Error('移除后没有可试用的组件，请直接比较原版。')
  changes.push(...Array.from(removed, (name) => '移除 ' + name))
  return { skills: assembleComponents(kept, harness), changes }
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
      if (componentDigest(left) !== componentDigest(right)) {
        if (left.markdown !== right.markdown) parts.push('instructions')
        if (left.entry !== right.entry || (left.kind ?? 'skill') !== (right.kind ?? 'skill'))
          parts.push('entry')
        if (!isDeepStrictEqual(left.files ?? {}, right.files ?? {})) parts.push('files')
        if (
          !isDeepStrictEqual(left.requires ?? [], right.requires ?? []) ||
          !isDeepStrictEqual(left.dependencies, right.dependencies)
        )
          parts.push('dependencies')
        if (!isDeepStrictEqual(left.runtime, right.runtime)) parts.push('runtime')
      }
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

function observations(answer: Answer | undefined, components: Component[], changed: Set<string>) {
  const items = new Map<string, ComponentObservation>()
  const installed = new Map(
    components.filter((c) => changed.has(c.name)).map((c) => [c.name, c.kind ?? 'skill']),
  )
  for (const name of answer?.skillReads ?? []) {
    const kind = installed.get(name)
    if (!kind) continue
    // MCP successful calls also appear in skillReads. They are not file reads.
    if (kind !== 'mcp') items.set(name, { name, access: kind === 'instruction' ? 'loaded' : 'read' })
  }
  for (const { component: name, kind, status } of answer?.executions ?? []) {
    // A command that happens to execute the server script is evidence of
    // running Python. It cannot confirm a call through the MCP client.
    if (!installed.has(name) || (installed.get(name) === 'mcp') !== (kind === 'mcp')) continue
    const item: ComponentObservation = items.get(name) ?? { name }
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
) {
  return [
    ...observations(row.original, baseline, changed),
    ...observations(row.candidate, candidate, changed),
  ].some((item) => item.access || item.calls?.succeeded)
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
  const touched = new Set(changes.map((c) => c.name))
  // Direct replays have no author and include the original held-out checks.
  const compared = reference ? rows.filter((c) => c.kind === 'development') : rows
  const checks = compared.map((row, i) => {
    const matches = (c: Comparison) => c.kind === 'development' && sameCheck(row, c)
    const sameIndex = reference?.comparisons?.[i]
    const matched = sameIndex && matches(sameIndex) ? sameIndex : reference?.comparisons?.find(matches)
    const before = reference ? matched?.candidate : row.original
    const verdict = reference ? matched?.candidateVerdict : row.originalVerdict
    const pair: Comparison = {
      ...row,
      original: before,
      originalVerdict: verdict,
      error: row.error ?? matched?.error,
    }
    const result = comparisonOutcome(pair)
    const metrics = metricPairs(pair)
    const details = {
      before: observations(before, baseline, touched),
      after: observations(row.candidate, variant, touched),
    }
    return {
      example: i + 1,
      outcome: result === 'conflict' ? ('unresolved' as const) : result,
      ...(result === 'conflict' && { scoringConflict: true }),
      ...(metrics.length && { metrics }),
      before: details.before.map((d) => d.name),
      after: details.after.map((d) => d.name),
      observations: details,
      beforeMs: before?.durationMs,
      afterMs: row.candidate?.durationMs,
    }
  })
  return { control, scope: contrastScope(changes), changes, checks }
}
