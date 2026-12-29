import { hash, createHash } from 'node:crypto'
import type { Origin, Run, Skill } from '../contract.ts'
import { isLicenseConflict, type ComponentUse } from './registry-contract.ts'
import type { Records } from './records.ts'
import type { Imported } from './registry-source.ts'
import { checkMit } from './catalog-files.ts'
import { skillField } from './bundle-files.ts'
import { reuseSources } from './component-reuse.ts'
import type { ReusedSource } from './component-contract.ts'
export { bindReuse, reuseSources } from './component-reuse.ts'
import { canonicalLabel } from './discovery-listings.ts'

export type { ComponentUse, LicenseReview } from './registry-contract.ts'

export function needsLicenseReview(source: Pick<Origin, 'license' | 'licensePending'>) {
  return source.licensePending || isLicenseConflict(source.license)
}

// Only structured declarations impose a restriction here. Preserve unfamiliar
// terms for review instead of trying to interpret free-form license text.
export function adaptationDenied(origin: Pick<Origin, 'license' | 'noAdaptation'>) {
  return origin.noAdaptation || /^(no[-_ ]derivatives|no[-_ ]adaptation)$/i.test(origin.license?.trim() ?? '')
}

export function declaredUseIssue(origin: Pick<Origin, 'license' | 'trialOnly' | 'noAdaptation'>, use: ComponentUse, adapted = false) {
  const tag = origin.license?.trim().toLowerCase().replaceAll('_', '-').replaceAll(' ', '-')
  if (adapted && adaptationDenied(origin)) return '来源明确禁止改编。'
  if (tag === 'no-trial') return '来源明确禁止试用。'
  if (use !== 'trial' && (origin.trialOnly || tag === 'trial-only')) return '该来源仅限隔离试用。'
  if ((use === 'public' || use === 'project') && tag === 'no-redistribution')
    return '来源明确禁止再分发。'
}

export function withholdComponentText(skill: Skill, run: Pick<Run, 'trialOnly' | 'discoveries'>) {
  return !run.trialOnly && [skill.origin, skill.derivedFrom, ...(skill.reuse ?? []).map(s => s.origin)].some(origin =>
    origin && (origin.trialOnly || currentOrigin(origin, run).trialOnly))
}

// Labels on a listing cannot establish permission to distribute the actual files.
function verifiedLicense(skill: Skill, declarations: string[]): 'MIT' | 'Apache-2.0' | undefined {
  const notices = Object.entries(skill.files ?? {}).filter(([name]) =>
    /^(?:licen[sc]e|copying)(?:\.(?:md|txt))?$/i.test(name),
  )
  if (notices.length !== 1) return undefined
  const text = notices[0][1]
  let recognized: 'MIT' | 'Apache-2.0' | undefined
  if (/^\s*Apache License\s+Version 2\.0, January 2004/.test(text)) {
    // Full www.apache.org/licenses/LICENSE-2.0.txt including its appendix.
    // Only whitespace and the scheme of the Apache URLs vary.
    const normalized = text
      .trim()
      .replaceAll('https://www.apache.org/', 'http://www.apache.org/')
      .replace(/\s+/g, ' ')
    if (
      createHash('sha256').update(normalized).digest('hex') ===
      '0ffddef9e48f8a09aed5caf2d44f7ba1c1be2d9b8e0a6f693b1635b2d5566645'
    )
      recognized = 'Apache-2.0'
  } else {
    try {
      checkMit(text)
      recognized = 'MIT'
    } catch {
      // No automatic grant. Preserve the original text for review.
    }
  }
  if (!recognized || declarations.some(s => canonicalLabel(s) !== recognized.toLowerCase()))
    return undefined
  return recognized
}

export function fileLicense(skill: Skill) {
  const declared = skillField(skill.markdown, 'license')
  return verifiedLicense(skill, declared ? [declared] : []) ?? declared
}

export function checkReceiptLicense(files: string | undefined, published: string | undefined) {
  if (files && published && canonicalLabel(files) !== canonicalLabel(published))
    throw new Error('组件清单与所附许可不一致。')
}

// Temporary imports and the library apply the same grant to identical
// external releases. A catalog wrapper cannot relax an upstream limit.
export function importLicense(
  item: Pick<Imported, 'skill' | 'license' | 'discovery' | 'upstream'>, external: boolean,
): Pick<Origin, 'license' | 'licensePending' | 'trialOnly' | 'noAdaptation'> {
  const sources = [item.upstream, item.skill.origin, item.skill.derivedFrom]
  const declared = skillField(item.skill.markdown, 'license')
  // CONFLICT summarizes the search result. It must never stand in for an
  // explicit prohibition in one of the underlying listings.
  const listings = item.discovery?.listings.map(listing => listing.license) ?? []
  const summary = item.discovery?.signals?.license
  const native = Object.values(item.skill.plugin?.licenses ?? {})
  const labels = [...sources.map(s => s?.license), declared, item.license, ...native, ...listings, summary]
    .filter((s): s is string => typeof s === 'string' && !!s.trim())
  const denied = labels.find(license => declaredUseIssue({ license }, 'trial'))
  if (denied) return { license: denied, licensePending: true }
  const noAdaptation = labels.find(license => adaptationDenied({ license }))
  const extra = noAdaptation || sources.some(s => s?.noAdaptation) ? { noAdaptation: true as const } : {}
  const restricted = labels.find(license => declaredUseIssue({ license }, 'self'))
  const trialOnly = sources.some(s => s?.trialOnly) || !!restricted
  if (trialOnly) return { trialOnly: true, ...(restricted && { license: restricted }), ...extra }
  const limited = labels.find(license => declaredUseIssue({ license }, 'public'))
  // No-Redistribution still permits review of personal use. A presentation
  // summary of different labels cannot widen that restriction to all uses.
  if (limited) return { licensePending: true, license: limited, ...extra }
  if (noAdaptation) return { licensePending: true, license: noAdaptation }
  if (labels.some(isLicenseConflict) || new Set(labels.map(canonicalLabel)).size > 1)
    return { licensePending: true, license: 'CONFLICT' }
  if (sources.some(s => s?.licensePending)) return { licensePending: true, license: labels[0] }
  if (!external) return {}
  const license = verifiedLicense(item.skill, labels)
  if (license) return { license }
  return { licensePending: true, ...(labels[0] && { license: labels[0] }) }
}

export const componentUses = ['trial', 'self', 'project', 'public'] as const

export type LicenseReader = Partial<Pick<Records, 'componentLicense'>>

// Bind the decision to the actual component, not its name, an archive's
// marketing label or the run in which the files happened to be acquired.
export function licenseKey(origin: Origin, sha256: string) {
  const location = origin.source ?? origin.id
  return hash('sha256', JSON.stringify([location, origin.upstreamVersion ?? origin.version, sha256]))
}

export function licenseIssue(
  origin: Origin, sha256: string, records: LicenseReader | undefined, use: ComponentUse, adapted = false,
) {
  const denied = declaredUseIssue(origin, use, adapted)
  if (denied) return denied
  const review = records?.componentLicense?.(licenseKey(origin, sha256))
  if (review ? review.uses.includes(use) : !needsLicenseReview(origin) || use === 'trial') {
    if (adapted && use !== 'trial' && review && !review.adaptationUses?.includes(use))
      return '当前用途仅核实过原版，尚无允许改编的依据。'
    return
  }
  const target = { trial: '隔离试用', self: '本人选用或下载', project: '项目共享', public: '公开发布' }[use]
  return '该版本尚无允许' + target + '的许可依据。'
}

export type DiscoveryScope = Pick<Run, 'discoveries'>

// The saved bytes and historical proposals describe what was seen then.
// An additional declaration can restrict future uses of that exact release.
export function currentOrigin(origin: Origin, run?: DiscoveryScope): Origin {
  const entry = run?.discoveries?.find(item => item.catalogId === origin.id &&
    item.version === origin.version && item.source === origin.source)
  if (!entry || (!entry.licensePending && !entry.trialOnly)) return origin
  const { license: _, trialOnly: _trial, licensePending: _pending, ...identity } = origin
  return {
    ...identity,
    ...(entry.license && { license: entry.license }),
    ...(entry.licensePending && { licensePending: true }),
    ...(entry.trialOnly && { trialOnly: true }),
    ...(entry.noAdaptation && { noAdaptation: true }),
  }
}

export function scopeOrigin(source: ReusedSource, run?: DiscoveryScope) {
  const origin = currentOrigin(source.origin, run)
  return source.componentSha256 ? { ...origin, licensePending: true as const } : origin
}

export function reuseIssue(source: ReusedSource, records: LicenseReader | undefined, use: ComponentUse, run?: DiscoveryScope) {
  const { origin, sha256, files } = source
  const adapted = files.some(file => file.adapted)
  return declaredUseIssue(origin, use, adapted) ?? licenseIssue(scopeOrigin(source, run), sha256, records, use, adapted)
}

export function componentLicenseIssue(skills: Skill[], records: LicenseReader | undefined, use: ComponentUse, run?: DiscoveryScope) {
  for (const skill of skills) {
    for (const source of reuseSources(skill)) {
      const reason = reuseIssue(source, records, use, run)
      if (reason) {
        const file = source.files.find(file => file.adapted) ?? source.files[0]
        const location = skill.reuse?.length || source.componentSha256 ? '（' + source.origin.id + ' · ' + file.path + '）' : ''
        return '组件「' + skill.name + '」' + location + reason
      }
    }
  }
}

export function reviewedUses(skill: Skill, records: LicenseReader) {
  const sources = reuseSources(skill)
  if (!sources.some(source =>
    needsLicenseReview(scopeOrigin(source)) || adaptationDenied(source.origin) ||
    records.componentLicense?.(licenseKey(source.origin, source.sha256)))) return
  return componentUses.filter(use => !sources.some(source => reuseIssue(source, records, use)))
}
