import type { Origin, Skill } from '../contract.ts'
import { portableOrigin } from './delivery.ts'
import { validateComponent } from './components.ts'
import { privateContent } from './planner-data.ts'

// Only copy portable, component-level fields. A delivery may include an
// evaluation summary but it must never become part of a registry record.
type Receipt = Omit<Partial<Skill>, 'files'> & { files: string[]; path: string; sha256?: string }

function cleanOrigin(raw: Origin): Origin {
  const origin = portableOrigin(raw)
  if (
    ['HG_CUSTOMIZATION_API_KEY', 'HG_CUSTOMIZATION_ACTOR_API_KEY', 'HG_CUSTOMIZATION_SEARCH_API_KEY'].some(
      (key) => privateContent(origin, process.env[key]),
    )
  )
    throw new Error('请检查来源字段和授权信息。')
  return origin
}

export function receipts(bytes: Uint8Array | undefined) {
  const rows = new Map<string, Receipt>()
  if (!bytes) return rows
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!Array.isArray(value?.components)) return rows
  for (const row of value.components) {
    if (
      !row ||
      typeof row.name !== 'string' ||
      row.path !== 'skills/' + row.name ||
      !Array.isArray(row.files) ||
      rows.has(row.path)
    )
      throw new Error('组件清单路径或文件列表不符。')
    rows.set(row.path, row)
  }
  return rows
}

export function restoreReceipt(skill: Skill, row?: Receipt) {
  if (!row) return
  const files = ['SKILL.md', ...Object.keys(skill.files ?? {})].sort()
  if (
    row.name !== skill.name ||
    !Array.isArray(row.files) ||
    JSON.stringify([...row.files].sort()) !== JSON.stringify(files)
  )
    throw new Error('组件与交付清单中的文件不一致。')
  if (row.kind !== undefined) skill.kind = row.kind
  if (row.entry !== undefined) skill.entry = row.entry
  if (row.requires !== undefined) skill.requires = row.requires
  if (row.runtime !== undefined) skill.runtime = row.runtime
  if (row.derivedFrom !== undefined) skill.derivedFrom = cleanOrigin(row.derivedFrom)
  if (row.history !== undefined) skill.history = row.history.map(({ name, sha256 }) => ({ name, sha256 }))
  validateComponent(skill)
  return row.origin ? cleanOrigin(row.origin) : undefined
}
