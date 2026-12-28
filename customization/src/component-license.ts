import { hash, createHash } from 'node:crypto'
import type { Origin, Run, Skill } from '../contract.ts'
import type { ComponentUse } from './registry-contract.ts'
import type { Records } from './records.ts'
import type { Imported } from './registry-source.ts'
import { checkMit } from './catalog-files.ts'
import { skillField } from './bundle-files.ts'
import { sourceComponentDigest } from './components.ts'

export type { ComponentUse, LicenseReview } from './registry-contract.ts'

// Only structured declarations impose a restriction here. Preserve unfamiliar
// terms for review instead of trying to interpret free-form license text.
export function declaredUseIssue(origin: Pick<Origin, 'license' | 'trialOnly'>, use: ComponentUse) {
  const tag = origin.license?.trim().toLowerCase().replaceAll('_', '-').replaceAll(' ', '-')
  if (tag === 'no-trial') return '来源明确禁止试用。'
  if (use !== 'trial' && tag === 'conflict') return '来源许可冲突，尚不能用于此用途。'
  if (use !== 'trial' && (origin.trialOnly || tag === 'trial-only')) return '该来源仅限隔离试用。'
  if ((use === 'public' || use === 'project') && tag === 'no-redistribution')
    return '来源明确禁止再分发。'
}

export function withholdComponentText(skill: Skill, run: Pick<Run, 'trialOnly' | 'discoveries'>) {
  return !run.trialOnly && [skill.origin, skill.derivedFrom].some(origin =>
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
  const canonical = (s: string) =>
    s
      .trim()
      .replace(/^MIT License$/i, 'MIT')
      .replace(/^Apache(?: License)?[ -](?:Version )?2\.0$/i, 'Apache-2.0')
  if (!recognized || declarations.some(s => canonical(s).toLowerCase() !== recognized.toLowerCase()))
    return undefined
  return recognized
}

// Temporary imports and the library apply the same grant to identical
// external releases. A catalog wrapper cannot relax an upstream limit.
export function importLicense(
  item: Pick<Imported, 'skill' | 'license' | 'discovery' | 'upstream'>, external: boolean,
): Pick<Origin, 'license' | 'licensePending' | 'trialOnly'> {
  const sources = [item.upstream, item.skill.origin, item.skill.derivedFrom]
  const declared = skillField(item.skill.markdown, 'license')
  // CONFLICT summarizes the search result. It must never stand in for an
  // explicit prohibition in one of the underlying listings.
  const listings = item.discovery?.listings.map(listing => listing.license) ?? []
  const summary = item.discovery?.signals?.license
  const labels = [...sources.map(s => s?.license), declared, item.license, ...listings, ...(summary === 'CONFLICT' ? [] : [summary])]
    .filter((s): s is string => typeof s === 'string' && !!s.trim())
  const denied = labels.find(license => declaredUseIssue({ license }, 'trial'))
  if (denied) return { license: denied, licensePending: true }
  const conflict = (license: string) => license.trim().toLowerCase() === 'conflict'
  const restricted = labels.find(license => !conflict(license) && declaredUseIssue({ license }, 'self'))
  const trialOnly = sources.some(s => s?.trialOnly) || !!restricted
  if (trialOnly) return { trialOnly: true, ...(restricted && { license: restricted }) }
  if (labels.some(conflict)) return { licensePending: true, license: 'CONFLICT' }
  const limited = labels.find(license => declaredUseIssue({ license }, 'public'))
  // No-Redistribution still permits review of personal use. A presentation
  // summary of different labels cannot widen that restriction to all uses.
  if (limited) return { licensePending: true, license: limited }
  if (summary === 'CONFLICT') return { licensePending: true, license: summary }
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
  return hash('sha256', JSON.stringify([location, origin.upstreamVersion ?? origin.version, sha256, origin.license]))
}

export function licenseIssue(
  origin: Origin, sha256: string, records: LicenseReader | undefined, use: ComponentUse,
) {
  const denied = declaredUseIssue(origin, use)
  if (denied) return denied
  if (!origin.licensePending) return
  const review = records?.componentLicense?.(licenseKey(origin, sha256))
  if (review ? review.uses.includes(use) : use === 'trial') return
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
  }
}

export function componentLicenseIssue(skills: Skill[], records: LicenseReader | undefined, use: ComponentUse, run?: DiscoveryScope) {
  for (const skill of skills) {
    for (const origin of [skill.origin, skill.derivedFrom]) {
      if (!origin) continue
      const sha = sourceComponentDigest(skill)
      const current = currentOrigin(origin, run)
      const reason = licenseIssue(origin, sha, records, use) ??
        (current !== origin ? licenseIssue(current, sha, records, use) : undefined)
      if (reason) return '组件「' + skill.name + '」' + reason
      // Editing cannot erase an explicit prohibition on the original. A grant
      // for its old bytes, conversely, is not a grant for the edited version.
      if (origin === skill.derivedFrom && origin.licensePending) {
        for (const revision of skill.history ?? []) {
          const blocked = licenseIssue(origin, revision.sha256, records, 'trial')
          if (blocked) return '原组件「' + revision.name + '」' + blocked
        }
      }
    }
  }
}

export function reviewedUses(skill: Skill, records: LicenseReader) {
  if (!skill.origin?.licensePending && !skill.derivedFrom?.licensePending) return
  return componentUses.filter(use => !componentLicenseIssue([skill], records, use))
}
