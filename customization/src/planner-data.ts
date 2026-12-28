const prototypeField = /^(?:__proto__|constructor|prototype)$/

const concreteSecretPatterns: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bsk_(?:live|test)_[A-Za-z0-9]{12,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{3,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\b[a-z][a-z0-9+.-]{0,39}:\/\/[^\s/:@]+:[^\s/@]+@/i,
  /\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer|basic)\s+\S+/i,
  /\bhttps?:\/\/[^\s?#]+\?(?:[^\s#]*&)?(?:access[_-]?token|token|api[_-]?key|password|secret)=\S+/i,
]

// Text can be source code, prose or a data sample. An assignment says
// nothing about whether the value is a credential. Structured fields (e.g.
// URL search parameters and component JSON) are validated by their owners.
function basicAuth(text: string) {
  // A standalone Basic value carries an encoded user:password pair.
  // Explicit Authorization headers are checked independently above.
  for (const [, value] of text.matchAll(/\bBasic\s+([a-z0-9+/]+={0,2})(?=\s|$|["'\x60,;)\]}。，；！？])/gi)) {
    try {
      if (atob(value).includes(':')) return true
    } catch { /* ordinary text */ }
  }
  return false
}

function hasCredential(text: string, key?: string) {
  // Short local fixture keys can be substrings of ordinary words, e.g. "k" in "task".
  if (!key || !text.includes(key)) return false
  if (text === key || key.length >= 8) return true
  return credentialMarker(text, key)
}

export function credentialMarker(text: string, key: string) {
  for (const value of text.matchAll(
    /(?:Bearer\s+|(?:api[_-]?key|apikey|key|token|secret|password|passwd|authorization|密钥|口令)["']?\s*[:=：]\s*["']?)(\S+)/gi,
  )) {
    const token = value[1]
    if (token.startsWith(key) && (token.length === key.length || /["',;)}\]。，；！？]/.test(token[key.length]))) return true
  }
  return false
}

function knownKeys(apiKey?: string) {
  // Read at each boundary so rotated keys and changes of recipient take
  // effect on a restored session as well as a new one.
  const keys = new Set<string>()
  if (apiKey) keys.add(apiKey)
  for (const name of Object.keys(process.env)) {
    if (!/^HG_CUSTOMIZATION_.*API_KEY$/i.test(name)) continue
    const key = process.env[name]?.trim()
    if (key) keys.add(key)
  }
  return [...keys]
}

export function longestKnownKey() {
  return Math.max(0, ...knownKeys().map(key => key.length))
}

function matchesCredential(text: string, keys: readonly string[]) {
  return keys.some(key => hasCredential(text, key)) ||
    concreteSecretPatterns.some(pattern => pattern.test(text)) || basicAuth(text)
}

function credential(text: string, keys: readonly string[]): boolean {
  if (matchesCredential(text, keys)) return true
  if (!/[^\x01-\x7f]/.test(text)) return false
  const normalized = text.replaceAll('\0', '').normalize('NFKC')
  return normalized !== text && matchesCredential(normalized, keys)
}

export function containsRealCredential(text: string, apiKey?: string): boolean {
  return text.includes('\0') || credential(text, knownKeys(apiKey))
}

// Invalid object keys and embedded NULs prevent execution, but by themselves
// do not make the rejected arguments confidential. Inspect the entire object
// before permitting a correction. A credential always takes precedence.
export function protectedContent(value: unknown, apiKey?: string, serialized = false): 'credential' | 'invalid' | undefined {
  const keys = knownKeys(apiKey)
  let invalid = false
  function visit(item: unknown): boolean {
    if (typeof item === 'string') {
      if (item.includes('\0')) invalid = true
      if (credential(item, keys)) return true
      // Pi embeds JSON strings for arguments and tool output in both wire
      // formats. Recheck decoded values, including escaped and restored calls.
      if (serialized && /^\s*[\[{]/.test(item)) {
        let decoded: unknown
        try { decoded = JSON.parse(item) } catch { return false }
        return protectedContent(decoded, apiKey) === 'credential'
      }
      return false
    }
    if (Array.isArray(item)) return item.some(visit)
    if (!item || typeof item !== 'object') return false
    return Object.entries(item).some(([name, field]) => {
      if (prototypeField.test(name)) invalid = true
      if (/^(?:proxy-)?authorization$/i.test(name)) {
        const values = Array.isArray(field) ? field : [field]
        if (values.some(v => typeof v === 'string' && credential(name + ': ' + v, keys))) return true
      }
      return visit(name) || visit(field)
    })
  }
  return visit(value) ? 'credential' : invalid ? 'invalid' : undefined
}

export function securitySecret(value: unknown, apiKey?: string): boolean {
  return protectedContent(value, apiKey) !== undefined
}

// The actor reads binary files from its isolated project. Planner and review
// sessions need the evidence and byte size (manifest carries SHA-256) — not a Base64 dump.
export function modelJSON(data: unknown): string {
  return JSON.stringify(data, function (key, value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    const encodings =
      key === 'artifacts'
        ? this.artifactEncodings
        : key === 'inputs' || key === 'outputs'
          ? this.encodings
          : undefined
    if (!encodings || typeof encodings !== 'object') return value
    return Object.fromEntries(
      Object.entries(value).map(([name, content]) => {
        if (encodings[name] === 'base64' && typeof content === 'string') {
          const bytes = Buffer.from(content, 'base64')
          return [name, { binary: true, bytes: bytes.length, contentOmitted: true }]
        }
        return [name, content]
      }),
    )
  })
}

export function privateContent(value: unknown, apiKey?: string): boolean {
  return securitySecret(value, apiKey)
}
