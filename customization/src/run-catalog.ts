import { isDeepStrictEqual } from 'node:util'
import type { CatalogEntry, Harness, Skill } from '../contract.ts'
import { readSkill } from './catalog.ts'
import { requireHarness, supportsHarness } from './component-selection.ts'
import { componentDigest, validateComponent } from './components.ts'
import { portableOrigin } from './delivery.ts'
import { componentInfo } from './registry-manifest.ts'

type Snapshots = {
  get(id: string): Skill | undefined
  save(skill: Skill): void
}

// Keep the initial registry ID allowlist. A fetch may add an immutable group
// of verified components to this run, never a new live registry lookup.
export class RunCatalog {
  readonly harness: Harness
  readonly #projectId?: string
  readonly #entries = new Map<string, CatalogEntry>()
  readonly #staged = new Map<string, Skill>()
  readonly #snapshots: Snapshots

  constructor(snapshot: CatalogEntry[], projectId: string | undefined, harness: Harness, snapshots?: Snapshots) {
    this.#projectId = projectId
    this.harness = harness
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
      validateComponent(item)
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
    return structuredClone([...this.#entries.values()])
  }

  isStaged(id: string) {
    return this.#staged.has(id)
  }

  // Also used as the loader callback for comparison trials.
  readonly read = (id: string): Skill => {
    const entry = this.#entries.get(id)
    if (!entry) throw new Error('技能不在本次运行的可用目录中。')
    requireHarness(entry.component, this.harness, '所选组件')
    const staged = this.#staged.get(id)
    if (staged) return structuredClone(staged)
    // Recheck publication and runtime even for pinned reads. A private copy
    // is evidence of what was seen, never permission to install a withdrawal.
    const skill = readSkill(id, this.#projectId)
    const prior = this.#snapshots.get(id)
    const snapshot = JSON.parse(JSON.stringify(skill))
    if (
      skill.origin?.id !== id ||
      skill.origin.version !== entry.version ||
      skill.origin.author !== entry.author ||
      skill.origin.source !== entry.source ||
      skill.origin.license !== entry.license ||
      skill.origin.upstreamId !== entry.upstreamId ||
      skill.name !== entry.name ||
      skill.summary !== entry.description ||
      !isDeepStrictEqual(componentInfo(skill), componentInfo(entry.component ?? {})) ||
      !isDeepStrictEqual(skill.plugin, entry.plugin ?? entry.component?.plugin) ||
      !supportsHarness(skill, this.harness) ||
      (entry.componentSha256 && componentDigest(skill) !== entry.componentSha256) ||
      (prior && !isDeepStrictEqual(prior, snapshot))
    )
      throw new Error('组件版本或来源已变更，请重新查阅目录。')
    if (!prior) this.#snapshots.save(snapshot)
    // Preserve group tokens for legacy package rows without a published
    // digest. A standalone text-catalog entry learns its digest on first use.
    if (!entry.plugin && !entry.component?.plugin) entry.componentSha256 ??= componentDigest(skill)
    return skill
  }
}
