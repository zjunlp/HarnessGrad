import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { unzipSync } from 'fflate'
import type { CatalogEntry, Skill } from '../contract.ts'
import { validateBundle, validateSkillPath } from './bundle-files.ts'

const defaults = resolve(import.meta.dirname, '../catalog/local-library.json')
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes)

export function libraryRoot() {
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local/share')
  const root = process.env.HG_PLUGIN_LIBRARY || join(data, 'harnessgrad/plugins')
  if (existsSync(root)) return realpathSync(root)
}

// Resolve the configured root once. Never follow links inside a package.
export function readRegular(path: string) {
  if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw new Error('目录文件无效。')
  return readFileSync(path)
}

export function checkMit(license: string) {
  const copyright = /^Copyright \(c\) .+$/m
  const terms = (text: string) => text.trim().replace(copyright, '').replace(/\s+/g, ' ')
  const template = readRegular(resolve(import.meta.dirname, '../../LICENSE'))
  if (!copyright.test(license) || terms(license) !== terms(decode(template))) throw new Error('许可不匹配。')
}

type Approval = { entry: CatalogEntry; sha256: string; path: string }

function approvals(): Approval[] {
  // A replacement text catalog also replaces the built-in local approvals.
  if (process.env.HG_PREVIEW_CATALOG_DIR && !process.env.HG_PREVIEW_LOCAL_CATALOG) return []
  try {
    const file = resolve(process.env.HG_PREVIEW_LOCAL_CATALOG || defaults)
    const rows = JSON.parse(decode(readRegular(file)))
    if (!Array.isArray(rows)) throw new Error()
    const seen = new Set<string>()
    return rows.map(({ id, sha256, author, description, tags }) => {
      const match = /^([a-z0-9]+(?:-[a-z0-9]+)*\/)?([a-z0-9]+(?:-[a-z0-9]+)*)@(\d+\.\d+\.\d+)$/.exec(id)
      if (
        !match ||
        seen.has(id) ||
        !/^[a-f0-9]{64}$/.test(sha256) ||
        !Array.isArray(tags) ||
        ![id, sha256, author, description, ...tags].every(
          (s) => typeof s === 'string' && s.trim() && !/[\0\r\n]/.test(s),
        )
      )
        throw new Error()
      seen.add(id)
      const [, publisher, name, version] = match
      return {
        entry: {
          id,
          name,
          version,
          description,
          author,
          tags,
          license: 'MIT',
          source: 'local-library/' + id,
        },
        sha256,
        path: join(publisher || '_local', name, version),
      }
    })
  } catch {
    throw new Error('无法读取本机插件审核清单，请检查 HG_PREVIEW_LOCAL_CATALOG。')
  }
}

// Discovery only inspects receipts for approved versions. Untrusted sidecar
// descriptions, local checkout paths and unrelated archives stay off the model.
function installed(root: string, approval: Approval) {
  const dir = join(root, approval.path)
  const archive = join(dir, 'package.zip')
  if (!existsSync(archive)) return
  const meta = JSON.parse(decode(readRegular(join(dir, 'metadata.json'))))
  const component = meta.components?.[0]
  if (
    meta.schema !== 2 ||
    meta.ref !== approval.entry.id ||
    meta.sha256 !== approval.sha256 ||
    meta.network !== false ||
    meta.external_knowledge !== false ||
    !Array.isArray(meta.components) ||
    meta.components.length !== 1 ||
    component.kind !== 'skill' ||
    component.format !== 'agent-skills' ||
    component.name !== approval.entry.name ||
    component.path !== '.'
  )
    return
  const notices = Object.entries(meta.licenses ?? {})
  if (notices.length !== 1) return
  const [[notice, hash]] = notices
  if (!/^license(?:\.md|\.txt)?$/i.test(notice) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))
    return
  const license = join(root, '.licenses', hash)
  if (existsSync(license)) return { archive, license, notice, hash }
}

export function localCatalog(): CatalogEntry[] {
  const root = libraryRoot()
  if (!root) return []
  return approvals().flatMap((row) => {
    try {
      return installed(root, row) ? [row.entry] : []
    } catch {
      // A partial installation cannot disable the other approved packages.
      return []
    }
  })
}

// Match the receipt in harnessgrad/plugins/library.py for non-executable text
// files. Only the selected package is read and each file is hashed once.
function checkReceipt(content: Record<string, Uint8Array>, notice: string, hash: string, sha256: string) {
  const files = Object.fromEntries(
    Object.keys(content)
      .sort()
      .map((key) => [key, [digest(content[key]), false]]),
  )
  const json = JSON.stringify({ external_knowledge: false, files, network: false }).replace(
    /[^\x20-\x7e]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
  if (files[notice][0] !== hash || digest(json) !== sha256) throw new Error()
}

export function readLocalSkill(id: string): Skill | undefined {
  const root = libraryRoot()
  if (!root) return
  const row = approvals().find((a) => a.entry.id === id)
  if (!row) return
  try {
    const receipt = installed(root, row)
    if (!receipt) return
    const paths = new Set<string>()
    const content = unzipSync(readRegular(receipt.archive), {
      filter({ name, size, originalSize, compression }) {
        // HarnessGrad's local writer uses ZIP_STORED. Never expand arbitrary
        // compressed content or extract into a host directory.
        if (compression !== 0 || size !== originalSize || paths.has(name)) throw new Error()
        paths.add(name)
        if (name !== 'SKILL.md') {
          if (!name.startsWith('references/')) throw new Error()
          validateSkillPath(name)
        }
        return true
      },
    })
    content[receipt.notice] = readRegular(receipt.license)
    checkReceipt(content, receipt.notice, receipt.hash, row.sha256)
    const { 'SKILL.md': body, ...attachments } = content
    const markdown = decode(body)
    const header = markdown.split(/^---\s*$/m)[1] ?? ''
    const licenses = header.match(/^license:.*$/gim) ?? []
    if (
      licenses.some((s) => !/^license:\s*MIT(?: license)?\s*$/i.test(s)) ||
      licenses.length > 1 ||
      /^(?:hooks|allowed-tools|compatibility|context|agent):/im.test(header)
    )
      throw new Error()
    const files = Object.fromEntries(
      Object.entries(attachments).map(([name, bytes]) => [name, decode(bytes)]),
    )
    checkMit(files[receipt.notice])
    const { name, description, tags, ...origin } = row.entry
    const skill = { name, markdown, files, summary: description, origin }
    validateBundle([skill])
    return skill
  } catch {
    throw new Error('本机插件的文件、版本或许可与审核记录不匹配。')
  }
}
