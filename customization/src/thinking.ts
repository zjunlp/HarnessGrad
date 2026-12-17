import type { Harness } from './harness.ts'

// Shared by the Console, settings validation, and the last hop before each
// model service. Expose distinct settings, not aliases a provider rounds up.
const levels = ['default', 'off', 'on', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ThinkingLevel = (typeof levels)[number]
type Wire = 'openai-completions' | 'openai-responses'
type Format = 'hy' | 'thinking' | 'zai' | 'qwen'
type Profile = { names: RegExp; chat: ThinkingLevel[]; responses?: ThinkingLevel[]; format?: Format }

const gpt6: ThinkingLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']
const profiles: Profile[] = [
  { names: /^gpt-6(?:\.2-(?:astra|sol)|\.1-sol|-astra)$/, chat: gpt6 },
  { names: /^gpt-6(?:\.1-terra|-(?:sol|luna))$/, chat: ['off', ...gpt6] },
  { names: /^gpt-5(?:-mini|-nano)?$/, chat: ['minimal', 'low', 'medium', 'high'] },
  { names: /^gpt-5\.1$/, chat: ['off', 'low', 'medium', 'high'] },
  { names: /^gpt-5\.(?:2|3-codex|4(?:-mini|-nano)?|5)$/, chat: ['off', 'low', 'medium', 'high', 'xhigh'] },
  { names: /^(?:o3(?:-mini)?|o4-mini)$/, chat: ['low', 'medium', 'high'] },
  {
    names: /^deepseek-(?:flash|v4-flash(?:-vision-exp)?|v4\.1-flash(?:-\d{4})?)$/,
    chat: ['off', 'low', 'high', 'max'], format: 'thinking',
  },
  { names: /^deepseek-v4-pro$/, chat: ['off', 'high', 'max'], format: 'thinking' },
  {
    names: /^glm-5\.(?:3(?:-flashx?)?|4)$/,
    chat: ['low', 'high', 'max'], responses: ['high', 'max'], format: 'zai',
  },
  { names: /^glm-5\.2$/, chat: ['off', 'high', 'max'], format: 'zai' },
  { names: /^glm-(?:4\.[567]|5(?:\.1)?)(?:-flash)?$/, chat: ['off', 'on'], responses: [], format: 'zai' },
  { names: /^qwen4-(?:max|35b-a3b)$/, chat: ['off', 'low', 'high', 'xhigh'] },
  { names: /^qwen3\.(?:8-(?:max(?:-0902)?|flash|2\.4t-a95b|27b)|6-flash)$/, chat: ['off', 'low', 'medium', 'xhigh'] },
  {
    names: /^qwen(?:3\.[567]-(?:max(?:-preview)?|plus|flash|\d+b(?:-a\d+b)?)|-(?:plus|flash))$/,
    chat: ['off', 'on'], format: 'qwen',
  },
  { names: /^hy4(?:-flash)?$/, chat: ['off', 'high'], responses: [], format: 'hy' },
  { names: /^hy3$/, chat: ['off', 'low', 'high'], responses: [], format: 'hy' },
  { names: /^ling-3\.(?:[012]-flash|0-(?:tiny|flash-vl)|2-air)$/, chat: ['off', 'on'], responses: [], format: 'thinking' },
  { names: /^kimi-k3(?:\.1-pro(?:-highspeed)?)?$/, chat: ['low', 'high', 'max'], responses: [], format: 'thinking' },
  { names: /^mimo-v2\.6-(?:pro|flash)(?:-ultraspeed)?$/, chat: ['off', 'on'], responses: [], format: 'thinking' },
]

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return levels.some((level) => level === value)
}

function profile(model: string) {
  const name = model.trim().toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, '')
  return profiles.find((p) => p.names.test(name))
}

export function thinkingLevels(model: string, wire: Wire | ''): ThinkingLevel[] {
  const p = profile(model)
  if (!wire || !p) return ['default']
  return ['default', ...(wire === 'openai-responses' ? p.responses ?? p.chat : p.chat)]
}

// Pi needs a session level even for a provider-managed default. Do not let
// the SDK choose a different effort for the outbound request.
export function piThinking(level: ThinkingLevel = 'default') {
  return level === 'default' ? 'off' : level === 'on' ? 'high' : level
}

// Pi constructs assistant/tool history before our relay applies the selected
// thinking effort. Keep provider-specific history rules out of unrelated IDs.
export function piChatCompat(model: string): Record<string, unknown> {
  const name = model.trim().toLowerCase()
  const deepseek = /^deepseek-/.test(name)
  const thinkingFormat = deepseek || /^ling-/.test(name) ? 'deepseek'
    : /^glm-/.test(name) ? 'zai'
    : /^qwen/.test(name) ? 'qwen' : 'openai'
  return {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: false,
    thinkingFormat,
    ...(deepseek && { requiresReasoningContentOnAssistantMessages: true }),
    ...(!/^(?:gpt-|o[134](?:-|$))/.test(name) && { maxTokensField: 'max_tokens' }),
  }
}

type Selection = { model: string; thinkingLevel?: ThinkingLevel }

export function withThinking<T extends object>(
  body: T,
  { model, thinkingLevel: level = 'default' }: Selection,
  wire: Wire,
  source: Harness | 'probe',
): T {
  if (!thinkingLevels(model, wire).includes(level)) throw new Error('该模型和协议未适配所选思考强度。')
  if (level === 'default' && (source === 'codex' || source === 'probe')) return body
  const payload = { ...body } as Record<string, unknown>
  // Remove only SDK-generated top-level controls. In particular, never
  // rewrite reasoning_content in tool history or signed response items.
  delete payload.thinking
  delete payload.enable_thinking
  delete payload.reasoning_effort
  const previous = payload.reasoning
  delete payload.reasoning
  const format = profile(model)?.format
  const enabled = level !== 'off'
  if (level !== 'default') {
    const effort = enabled ? level : 'none'
    if (format === 'qwen') payload.enable_thinking = enabled
    else if (wire === 'openai-responses') {
      payload.reasoning = { ...(typeof previous === 'object' && previous), effort }
    } else if (format === 'thinking' || format === 'zai') {
      payload.thinking = enabled
        ? { type: 'enabled', ...(format === 'zai' && { clear_thinking: false }) }
        : { type: 'disabled' }
      if (enabled && level !== 'on') payload.reasoning_effort = effort
    } else payload.reasoning_effort = format === 'hy' && !enabled ? 'no_think' : effort
  }
  return payload as T
}
