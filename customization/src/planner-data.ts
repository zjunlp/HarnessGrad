const privateField =
  /^(?:apiKey|authorization|accessToken|refreshToken|thinking|thinkingSignature|reasoning|reasoningContent|reasoningDetails|constructor|prototype)$/i

function hasCredential(text: string, key?: string) {
  // Short local fixture keys can be substrings of ordinary words, e.g. "k" in "task".
  if (!key || !text.includes(key)) return false
  if (text === key || key.length >= 8) return true
  for (const value of text.matchAll(/(?:Bearer\s+|(?:key|token|secret|密钥)\s*[:=：]\s*["']?)(\S+)/gi)) {
    if (value[1].startsWith(key)) return true
  }
  return false
}

export function privateContent(value: unknown, apiKey?: string): boolean {
  if (typeof value === 'string') {
    return (
      hasCredential(value, apiKey) ||
      /\0|<\/?(?:think|thinking|reasoning)\b|["'](?:reasoning_?(?:content|details)|thinking_?signature|api_?key|authorization)["']\s*:/i.test(
        value,
      )
    )
  }
  if (Array.isArray(value)) return value.some((item) => privateContent(item, apiKey))
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(
    ([name, item]) =>
      name === '__proto__' ||
      privateField.test(name.replace(/[_-]/g, '')) ||
      hasCredential(name, apiKey) ||
      privateContent(item, apiKey),
  )
}
