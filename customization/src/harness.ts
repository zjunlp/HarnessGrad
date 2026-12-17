// Shared with the Console. Keep CLI paths, launchers and credentials on the host.
export const HARNESSES = ['codex', 'pi', 'opencode'] as const
export type Harness = (typeof HARNESSES)[number]

const targets = {
  codex: {
    name: 'Codex',
    wire: 'openai-responses',
    mcp: { archive: 'codex-mcp.toml', project: '.codex/config.toml' },
  },
  pi: {
    name: 'Pi',
    wire: 'openai-completions',
    mcp: { archive: 'pi-mcp.json', project: '.pi/mcp.json' },
  },
  opencode: {
    name: 'OpenCode',
    wire: 'openai-completions',
    mcp: { archive: 'opencode-mcp.json', project: 'opencode.jsonc' },
  },
} as const satisfies Record<Harness, {
  name: string
  wire: 'openai-responses' | 'openai-completions'
  mcp: { archive: string; project: string }
}>

export function isHarness(value: unknown): value is Harness {
  return HARNESSES.some((id) => value === id)
}

export function harnessName(harness: Harness) {
  return targets[harness].name
}

export function actorWire(harness: Harness) {
  return targets[harness].wire
}

export function mcpPaths(harness: Harness) {
  return targets[harness].mcp
}

export function supportsMcp(harness: Harness) {
  return isHarness(harness) && !!mcpPaths(harness)
}
