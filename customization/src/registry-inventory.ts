import { createHash } from 'node:crypto'
import { strToU8, zipSync } from 'fflate'
import type { Skill } from '../contract.ts'
import type { Availability, RegistryEntry } from './registry-contract.ts'
import type { ImportFile, ImportInventory } from './import-contract.ts'
import { packageSnapshot } from './dependency-runtime.ts'
import { dependencyStatus } from './dependency-check.ts'
import { validateDependencies } from './import-dependencies.ts'

type Originals = Record<string, string>
const mismatch = '文件清单、附件或归档原件与入库内容不一致，请核对来源。'

function verify(file: ImportFile, bytes: Uint8Array) {
  if (file.bytes !== bytes.byteLength || file.sha256 !== createHash('sha256').update(bytes).digest('hex'))
    throw new Error(mismatch)
}

function originals(inventory: ImportInventory, archive: Originals) {
  const pending = new Map(Object.entries(archive))
  const raw: { file: ImportFile; bytes: Buffer }[] = []
  for (const file of inventory.files) {
    if (file.action !== 'archive') continue
    const value = pending.get(file.path)
    if (typeof value !== 'string') throw new Error(mismatch)
    const bytes = Buffer.from(value, 'base64')
    if (bytes.toString('base64') !== value) throw new Error(mismatch)
    verify(file, bytes)
    raw.push({ file, bytes })
    pending.delete(file.path)
  }
  if (pending.size) throw new Error(mismatch)
  return raw
}

// Verify the import boundary once, before writing either store. The library,
// the model-facing catalog and portable drafts never include raw archives.
export function verifyInventory(skill: Skill, inventory?: ImportInventory, archive: Originals = {}) {
  if (!inventory) {
    if (Object.keys(archive).length) throw new Error(mismatch)
    return
  }
  if (inventory.phase !== 'imported') throw new Error(mismatch)
  validateDependencies(inventory.dependencies)
  const installed = new Map(Object.entries({ 'SKILL.md': skill.markdown, ...skill.files }))
  const seen = new Set<string>()
  for (const file of inventory.files) {
    if (!file.path || seen.has(file.path)) throw new Error(mismatch)
    seen.add(file.path)
    if (file.action === 'install') {
      const value = installed.get(file.path)
      if (value === undefined) throw new Error(mismatch)
      verify(file, Buffer.from(value))
      installed.delete(file.path)
    } else if (!['archive', 'exclude'].includes(file.action) || !file.reason) throw new Error(mismatch)
  }
  if (installed.size) throw new Error(mismatch)
  originals(inventory, archive)
}

// Do not write upstream paths as ZIP names. A user unpacking the originals
// should not accidentally activate dotfiles, configuration or executables.
export function originalZip(entry: RegistryEntry, archive: Originals) {
  if (!entry.inventory) throw new Error(mismatch)
  const files: Record<string, Uint8Array> = {}
  const records = originals(entry.inventory, archive).map(({ file, bytes }, i) => {
    const stored = 'originals/' + (i + 1) + '.bin'
    files[stored] = bytes
    return { path: file.path, stored, sha256: file.sha256, bytes: file.bytes, reason: file.reason }
  })
  if (!records.length) throw new Error(mismatch)
  const index = { name: entry.name, version: entry.version, files: records }
  files['index.json'] = strToU8(JSON.stringify(index, null, 2) + '\n')
  files['README.txt'] = strToU8(
    '仅供私下核对的原件，不是安装包。index.json 列出原路径和摘要。请勿直接执行或发布。\n',
  )
  return zipSync(files, { mtime: new Date(2000, 0, 1) })
}

export function availability(
  entry: Pick<RegistryEntry, 'component' | 'inventory'>,
  inspect = packageSnapshot(),
): Availability {
  const component = entry.component ?? {}
  const current = dependencyStatus(component, inspect)
  const required = component.requires?.filter((item) => !item.optional).map((item) => item.name)
  if (current.status === 'ready' && required?.length)
    current.reasons.push('当前只核验单个组件。组合试用和交付还需匹配依赖组件 ' + required.join('、') + '。')
  const detected = entry.inventory?.dependencies
  if (!detected || current.status !== 'ready') return current
  // A legacy receipt may have been signed before requirements were recorded.
  // Never mutate that locked component or silently drop newly discovered needs.
  const declared = component.dependencies
  const additional =
    (detected.network && !declared?.network) ||
    (['commands', 'packages', 'services', 'python', 'notes'] as const).some((key) =>
      detected[key].some(
        (item) =>
          !declared?.[key].includes(item) &&
          !(key === 'packages' && component.runtime?.packages?.includes(item)) &&
          !(key === 'python' && component.runtime?.python === item),
      ),
    )
  if (!additional) return current
  const found = dependencyStatus({ ...component, dependencies: detected }, inspect)
  return {
    status: found.status === 'blocked' ? 'blocked' : 'unverified',
    reasons: [...found.reasons, '检测出的依赖未写入原清单，请从原始目录重新导入。'],
  }
}
