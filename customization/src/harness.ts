// Shared with the Console. Keep CLI paths, launchers and credentials on the host.
export const HARNESSES = ['codex', 'pi', 'opencode', 'deepseek-harness'] as const
export type Harness = (typeof HARNESSES)[number]
export const ACTOR_WIRES = ['openai-completions', 'openai-responses'] as const
export type ActorWire = (typeof ACTOR_WIRES)[number]
export type ActorWires = Partial<Record<Harness, ActorWire>>

const targets = {
  codex: {
    name: 'Codex',
    wires: ['openai-responses'],
    mcp: { archive: 'codex-mcp.toml', project: '.codex/config.toml' },
  },
  pi: {
    name: 'Pi',
    wires: ['openai-completions'],
    mcp: { archive: 'pi-mcp.json', project: '.pi/mcp.json' },
  },
  opencode: {
    name: 'OpenCode',
    wires: ['openai-completions'],
    mcp: { archive: 'opencode-mcp.json', project: 'opencode.jsonc' },
  },
  'deepseek-harness': {
    name: 'DeepSeek Harness',
    wires: ['openai-completions', 'openai-responses'],
    mcp: { archive: 'deepseek-mcp.yml', project: '.dsh/harnessgrad-mcp.yml' },
  },
} as const satisfies Record<Harness, {
  name: string
  wires: readonly [ActorWire, ...ActorWire[]]
  mcp: { archive: string; project: string }
}>

export function isHarness(value: unknown): value is Harness {
  return HARNESSES.some((id) => value === id)
}

export function harnessName(harness: Harness) {
  return targets[harness].name
}

// The first wire is the adapter's historical default. Additional protocols
// require an explicit implementation in both the adapter and its probes.
export function actorWires(harness: Harness): readonly ActorWire[] {
  return targets[harness].wires
}

export function supportsActorWire(harness: Harness, value: unknown): value is ActorWire {
  return actorWires(harness).some(wire => wire === value)
}

export function actorWire(harness: Harness, selection?: ActorWire): ActorWire {
  if (selection === undefined) return targets[harness].wires[0]
  if (!supportsActorWire(harness, selection)) throw new Error(harnessName(harness) + ' 不支持所选答题协议。')
  return selection
}

export function mcpPaths(harness: Harness) {
  return targets[harness].mcp
}

export function supportsMcp(harness: Harness) {
  return isHarness(harness) && !!mcpPaths(harness)
}
