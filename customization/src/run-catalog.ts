import { isDeepStrictEqual } from 'node:util'
import type { CatalogEntry, Harness, Run, Skill } from '../contract.ts'
import { readSkill, searchSkills } from './catalog.ts'
import { requireHarness, supportsHarness } from './component-selection.ts'
import { currentOrigin, type DiscoveryScope, withholdComponentText } from './component-license.ts'
import { originalIndex } from './component-originals.ts'
import type { ComponentOriginals, OriginalRef } from './import-contract.ts'
import { componentDigest, validateStoredComponent } from './components.ts'
import type { DiscoveryCandidate } from './discovery-contract.ts'
import type { AuthorityRecords } from './controls.ts'
import { portableOrigin } from './delivery.ts'
import { deliveryGroup } from './plugins.ts'
import type { Records } from './records.ts'
import { componentInfo } from './registry-manifest.ts'
import { publishedOriginals, registryCatalog, registryId } from './registry-store.ts'

type Snapshots = {
  get(id: string): Skill | undefined
  save(skill: Skill, source?: ComponentOriginals): void
  originals?(id: string): ComponentOriginals | undefined
  scope?(): Pick<Run, 'trialOnly' | 'discoveries'>
}

// Keep the initial registry ID allowlist. A fetch may add a verified
// snapshot to this run. Library refreshes can only restrict its choices.
export class RunCatalog {
  // Share one live directory across the run. Only explicit import receipts
  // restore staged entries, never snapshots saved just for later inspection.
  static forRun(run: Run, records: Records) {
    const projectId = run.projectId ?? run.id
    const snapshot = searchSkills('', projectId, { includeHistory: true, records })
    const catalog = new RunCatalog(snapshot, projectId, run.harness ?? 'codex', {
      get: id => records.savedComponent(run.id, id),
      save: (skill, source) => records.storeComponents(run.id, [skill],
        source && new Map([[skill.origin!.id, source]])),
      originals: id => records.savedOriginals(run.id, id),
      scope: () => run,
    }, records)
    if (run.discoveries?.length) {
      catalog.add(records.loadedComponents(run))
      catalog.refreshRestrictions(run)
    }
    return catalog
  }

  readonly harness: Harness
  // Inspection tickets stay session-local. A colleague can learn additional
  // terms for the same release before the original ticket is redeemed.
  readonly inspected = new Map<string, DiscoveryCandidate>()
  readonly #projectId?: string
  readonly #entries = new Map<string, CatalogEntry>()
  readonly #staged = new Map<string, Skill>()
  readonly #originals = new Map<string, ComponentOriginals>()
  readonly #snapshots: Snapshots
  readonly #records?: AuthorityRecords

  constructor(
    snapshot: CatalogEntry[],
    projectId: string | undefined,
    harness: Harness,
    snapshots?: Snapshots,
    records?: AuthorityRecords,
  ) {
    this.#projectId = projectId
    this.harness = harness
    this.#records = records
    const local = new Map<string, Skill>()
    this.#snapshots = snapshots ?? {
      get: (id) => local.get(id),
      save: (skill) => local.set(skill.origin!.id, skill),
    }
    for (const entry of structuredClone(snapshot)) {
      if (this.#entries.has(entry.id)) throw new Error('组件目录 ID 冲突，请核对来源和版本。')
      this.#entries.set(entry.id, entry)
    }
  }

  add(skills: Skill[], persist?: (skills: Skill[]) => void) {
    // Check the entire batch before exposing any member to pluginIds or
    // dependency resolution. Replaying a previously staged release is safe.
    const pending = new Map<string, { skill: Skill; entry: CatalogEntry }>()
    for (const item of skills) {
      if (!item.origin) throw new Error('临时组件缺少可核对的来源。')
      const origin = portableOrigin(item.origin)
      validateStoredComponent(item)
      // Use the same representation as a resumed run, including omitted
      // optional fields. The caller never receives the catalog's own copy.
      const skill: Skill = JSON.parse(JSON.stringify({ ...item, origin }))
      const { id } = origin
      const prior = pending.get(id)?.skill ?? this.#staged.get(id)
      if (prior && isDeepStrictEqual(prior, skill)) continue
      if (prior || this.#entries.has(id)) throw new Error('临时组件与已有目录 ID 冲突，请核对来源和版本。')
      // The host assigns a distinct source namespace to each remote archive.
      // A third-party manifest alone cannot join a local plugin group.
      const { name, summary, plugin } = skill
      const entry: CatalogEntry = {
        ...origin,
        name,
        description: summary,
        tags: ['run'],
        componentSha256: componentDigest(skill),
        component: componentInfo(skill),
        ...(plugin && { plugin, catalogGroup: id.split('/')[0] }),
      }
      pending.set(id, { skill, entry })
    }
    if (!pending.size) return
    // The synchronous write must commit before any component becomes visible.
    persist?.(structuredClone(Array.from(pending.values(), ({ skill }) => skill)))
    for (const [id, { skill, entry }] of pending) {
      this.#entries.set(id, entry)
      this.#staged.set(id, skill)
    }
  }

  entries(): CatalogEntry[] {
    // Intersect with the launch snapshot. A withdrawal can shrink a group
    // but cannot silently add a newly published member to an old selection.
    const entries = [...this.#entries.values()]
    if (!entries.some(entry => registryId(entry.id))) return structuredClone(entries)
    const live = new Map(
      registryCatalog(this.#projectId, { includeHistory: true, records: this.#records }).map(entry => [entry.id, entry]),
    )
    const visible: CatalogEntry[] = []
    for (const entry of entries) {
      if (!registryId(entry.id)) {
        visible.push(entry)
        continue
      }
      const current = live.get(entry.id)
      if (!current || current.catalogGroup !== entry.catalogGroup ||
          (current.componentSha256 && current.componentSha256 !== entry.componentSha256)) continue
      // The previous published revision can become current again on withdrawal.
      if (entry.historical && !current.historical) {
        const { historical: _, ...promoted } = entry
        visible.push(promoted)
      } else visible.push(entry)
    }
    return structuredClone(visible)
  }

  has(id: string) {
    const entry = this.#entries.get(id)
    return !!entry && supportsHarness(entry.component, this.harness)
  }

  get projectId() {
    return this.#projectId
  }

  isStaged(id: string) {
    return this.#staged.has(id)
  }

  rememberOriginals(id: string, source: ComponentOriginals) {
    if (!this.#snapshots.originals) this.#originals.set(id, structuredClone(source))
  }

  private originalIndex(id: string) {
    const skill = this.readSource(id)
    if (withholdComponentText(skill, this.#snapshots.scope?.() ?? {}))
      throw new Error('该组件仅限内部试验，当前委托不能读取原件。')
    return originalIndex(skill, this.#snapshots.originals?.(id) ?? this.#originals.get(id) ??
      (registryId(id) ? publishedOriginals(id, this.#projectId, this.#records) : undefined))
  }

  originals(catalogId: string) {
    return this.originalIndex(catalogId).view
  }

  original({ catalogId, path }: OriginalRef) {
    return this.originalIndex(catalogId).read(path)
  }

  // Only update the local view of the grant. add() still compares every
  // other field before accepting a repeated import of this catalog ID.
  refreshRestrictions(scope: DiscoveryScope) {
    for (const { catalogId } of scope.discoveries ?? []) {
      const skill = this.#staged.get(catalogId)
      if (!skill?.origin) continue
      skill.origin = currentOrigin(skill.origin, scope)
      const entry = this.#entries.get(catalogId)!
      delete entry.license
      delete entry.trialOnly
      delete entry.licensePending
      delete entry.noAdaptation
      Object.assign(entry, skill.origin)
    }
  }

  // Also used as the loader callback for comparison trials.
  readonly read = (id: string): Skill => {
    const entry = this.#entries.get(id)
    if (!entry) throw new Error('技能不在本次运行的可用目录中。')
    requireHarness(entry.component, this.harness, '所选组件')
    return this.readSource(id)
  }

  // A different runtime can prevent installation without preventing review.
  readonly readSource = (id: string): Skill => {
    const entry = this.#entries.get(id)
    if (!entry) throw new Error('技能不在本次运行的可用目录中。')
    const staged = this.#staged.get(id)
    if (staged) return structuredClone(staged)
    // Recheck publication and runtime even for pinned reads. A private copy
    // is evidence of what was seen, never permission to install a withdrawal.
    const skill = readSkill(id, this.#projectId, this.#records)
    const prior = this.#snapshots.get(id)
    const snapshot = JSON.parse(JSON.stringify(skill))
    // Compare old inspection receipts against their original shape.
    if (prior && prior.pluginGroup === undefined) delete snapshot.pluginGroup
    if (
      skill.origin?.id !== id ||
      skill.origin.version !== entry.version ||
      skill.origin.author !== entry.author ||
      skill.origin.source !== entry.source ||
      skill.origin.license !== entry.license ||
      skill.origin.licensePending !== entry.licensePending ||
      skill.origin.noAdaptation !== entry.noAdaptation ||
      skill.origin.trialOnly !== entry.trialOnly ||
      skill.origin.upstreamId !== entry.upstreamId ||
      skill.origin.upstreamVersion !== entry.upstreamVersion ||
      skill.name !== entry.name ||
      skill.summary !== entry.description ||
      !isDeepStrictEqual(componentInfo(skill), componentInfo(entry.component ?? {})) ||
      !isDeepStrictEqual(skill.plugin, entry.plugin ?? entry.component?.plugin) ||
      (registryId(id) && skill.pluginGroup !== deliveryGroup(entry)) ||
      (entry.componentSha256 && componentDigest(skill) !== entry.componentSha256) ||
      (prior && !isDeepStrictEqual(prior, snapshot))
    )
      throw new Error('组件版本或来源已变更，请重新查阅目录。')
    if (!prior) {
      const source = registryId(id) ? publishedOriginals(id, this.#projectId, this.#records) : undefined
      this.#snapshots.save(snapshot, source)
      if (source) this.rememberOriginals(id, source)
    }
    // Preserve group tokens for legacy package rows without a published
    // digest. A standalone text-catalog entry learns its digest on first use.
    if (!entry.plugin && !entry.component?.plugin) entry.componentSha256 ??= componentDigest(skill)
    return skill
  }
}
