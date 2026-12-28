import type { Skill } from '../contract.ts'
import type { Model } from './config.ts'
import { actorWire } from './harness.ts'
import { localMcpConfig } from './mcp.ts'
import { piChatCompat } from './thinking.ts'

// The real provider address and credential stay in the host's model relay.
export const deepseekEnv = {
  DSH_HOME: '/home/actor/.dsh',
  DSH_TELEMETRY_DISABLED: '1',
  DSH_ACTOR_KEY: 'local-bridge',
}

export function deepseekArgs(patchPath: string, ...extra: (string | undefined)[]) {
  return [
    '--patch', patchPath, ...extra.flatMap(path => path ? ['--patch', path] : []),
    '--profile', 'headless', '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never',
  ]
}

export function deepseekPatch(model: Pick<Model, 'model' | 'thinkingLevel' | 'wireApi'>, skills: Skill[] = []) {
  const api = actorWire('deepseek-harness', model.wireApi)
  const provider = {
    api, apiKeyEnv: 'DSH_ACTOR_KEY', baseURL: 'http://127.0.0.1:7240/v1',
    models: [{ id: model.model }], transport: 'sse',
    retryPolicy: { mode: 'normal', maxRetries: 0 },
    compat: api === 'openai-responses'
      ? { supportsDeveloperRole: false, supportsMaxOutputTokens: false, supportsStrictMode: false }
      : piChatCompat(model.model),
  }
  return JSON.stringify([
    { id: 'llm-pi-ai', config: { providers: { customization: provider } } },
    { id: 'agent-default-model', config: { provider: 'customization', model: model.model } },
    // The headless profile otherwise sends a separate request to title the session.
    { id: 'session-title-llm', disabled: true },
    { id: 'tool-bash', config: { enableRunInBackground: false, promoteOnTimeout: false } },
    ...JSON.parse(localMcpConfig(skills, 'deepseek-harness') || '[]'),
  ])
}
