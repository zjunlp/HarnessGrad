const prototypeField = /^(?:__proto__|constructor|prototype)$/
const credentialKeyField =
  /^(?:apikey|authorization|accesstoken|refreshtoken|clientsecret|secretkey|privatekey|password|passwd|pwd|密钥|口令)$/i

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
]

const genericNonSecretValues = new Set([
  'yes', 'no', 'true', 'false', 'on', 'off',
  'required', 'optional', 'none', 'null', 'nil', 'undefined', 'empty', 'unset', 'unknown', 'default', 'auto',
  'enabled', 'disabled', 'allowed', 'denied', 'forbidden', 'granted', 'revoked', 'valid', 'invalid', 'expired',
  'string', 'number', 'integer', 'boolean', 'bool', 'object', 'array', 'any', 'text', 'bytes', 'base64', 'hex',
  'env', 'environment', 'config', 'file', 'stdin', 'prompt', 'header', 'query', 'cookie', 'body', 'form',
  'oauth', 'oauth2', 'oidc', 'saml', 'jwt', 'bearer', 'basic', 'digest', 'ntlm', 'kerberos', 'mtls', 'tls', 'ssl',
  'sso', 'rbac', 'abac', 'acl', 'iam', 'kms', 'vault', 'hsm', 'pkcs', 'pem', 'jwk', 'jwks', 'http2', 'https',
  'public', 'private', 'internal', 'external', 'local', 'remote', 'anonymous', 'guest', 'user', 'admin',
  'placeholder', 'redacted', 'masked', 'hidden', 'omitted', 'truncated', 'example', 'sample', 'dummy', 'fake',
  'mock', 'demo', 'test', 'todo', 'tbd', 'changeme', 'replaceme',
  'token', 'tokens', 'secret', 'secrets', 'password', 'passwords', 'apikey', 'api_key', 'api-key',
  'credential', 'credentials', 'auth', 'authorization', 'authentication', 'scheme', 'prefix', 'flow', 'format',
  'kubernetes', 'k8s', 'spec', 'samesite', 'lax', 'strict', 'httponly', 'secure',
])

const bearerPattern = /\bBearer\s+([^\s"'`,;)\]}。，；！？]+)/gi
const basicPattern = /\bBasic\s+([A-Za-z0-9+/]{16,}={0,2})(?=\s|$|["'`,;)\]}。，；！？])/gi
const credentialAssignmentPattern =
  /(?:^|[^\p{L}\p{N}_])["']?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|pwd|authorization|token|secret|session[_-]?id|密钥|口令)["']?\s*[:=：]\s*(?:"([^"\r\n]{1,256})"|'([^'\r\n]{1,256})'|(\$\{[^{}\r\n]{1,128}\}|\{\{[^{}\r\n]{1,128}\}\}|<[^<>\r\n]{1,128}>)|([^\s,;)\]}<>'"`。，；！？]{1,256}))/giu

function isPlaceholderToken(value: string): boolean {
  if (!value) return true
  if (
    /^<[^<>]+>$/.test(value) ||
    /^\{\{[^{}]+\}\}$/.test(value) ||
    /^\$\{[^{}]+\}$/.test(value) ||
    /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value) ||
    /^%[A-Za-z_][A-Za-z0-9_]*%$/.test(value) ||
    /^\[[^\[\]]+\]$/.test(value)
  )
    return true
  if (/^(?:process\.env\.|os\.environ|env\.|vault:|kms:|secret:\/\/|https?:\/\/)/i.test(value)) return true
  if (/^[*._xX?#-]+$/.test(value)) return true
  if (/^(?:SameSite=(?:Lax|Strict|None)|HttpOnly|Secure|Path=\S*|Max-Age=\d+)$/i.test(value)) return true
  const lower = value.toLowerCase()
  if (genericNonSecretValues.has(lower)) return true
  if (/^rfc\d+$/i.test(value)) return true
  if (/^(?:your|example|sample|dummy|fake|placeholder|replace|change|insert|enter|todo)[_-]/i.test(value))
    return true
  if (/[_-](?:placeholder|example|here|template)$/i.test(value)) return true
  if (/^[A-Z][A-Z0-9_]*(?:_API_KEY|_APIKEY|_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_PWD|_AUTH)$/.test(value))
    return true
  return false
}

function hasBearerOrBasicSecret(text: string): boolean {
  for (const match of text.matchAll(bearerPattern)) {
    const tok = match[1]
    if (!tok || isPlaceholderToken(tok)) continue
    if (tok.length >= 10 && /^[A-Za-z0-9._~+/=-]+$/.test(tok)) return true
    if (tok.length >= 6 && /[A-Za-z]/.test(tok) && /[0-9]/.test(tok) && /^[A-Za-z0-9._~+/=-]+$/.test(tok))
      return true
    if (looksLikeSecretValue(tok)) return true
  }
  for (const match of text.matchAll(basicPattern)) {
    const tok = match[1]
    if (!tok || isPlaceholderToken(tok)) continue
    if (/^[a-z]+$/.test(tok) || /^[A-Z]+$/.test(tok)) continue
    return true
  }
  return false
}

export function looksLikeSecretValue(raw: string): boolean {
  const value = raw.trim()
  if (!value) return false
  if (hasBearerOrBasicSecret(value)) return true
  if (concreteSecretPatterns.some((pattern) => pattern.test(value))) return true
  if (/\s/.test(value)) return false
  // Non-ASCII prose (e.g. explanatory Chinese text like "从环境变量读取") is not a raw secret token.
  if (/[^\x21-\x7e]/.test(value)) return false
  if (isPlaceholderToken(value)) return false
  if (/^(?:sk|pk|rk|ak|tok|pat|key|sec|whsec|hf|r8|gsk|xai|nvapi|pplx)[_-][A-Za-z0-9_-]{8,}$/i.test(value))
    return true
  if (/^\d+$/.test(value)) return false
  if (/^[a-z]+$/.test(value)) return false
  if (value.length < 12) return false
  const classes =
    Number(/[a-z]/.test(value)) +
    Number(/[A-Z]/.test(value)) +
    Number(/[0-9]/.test(value)) +
    Number(/[-_./+~=!@#$%^&*:]/.test(value))
  return classes >= 2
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
    if (value[1].startsWith(key)) return true
  }
  return false
}

function matchesRealCredential(text: string): boolean {
  if (text.includes('\0')) return true
  if (concreteSecretPatterns.some((pattern) => pattern.test(text))) return true
  if (hasBearerOrBasicSecret(text)) return true
  for (const match of text.matchAll(credentialAssignmentPattern)) {
    const candidate = match[1] ?? match[2] ?? match[3] ?? match[4] ?? ''
    if (candidate && looksLikeSecretValue(candidate)) return true
  }
  return false
}

export function containsRealCredential(text: string, apiKey?: string): boolean {
  if (hasCredential(text, apiKey)) return true
  if (matchesRealCredential(text)) return true
  if (/[^\x00-\x7f]/.test(text)) {
    const normalized = text.normalize('NFKC')
    if (normalized !== text && (hasCredential(normalized, apiKey) || matchesRealCredential(normalized))) {
      return true
    }
  }
  return false
}

// Strict security guard for real credentials, tokens, private keys, and
// dangerous prototype keys only — never rejects ordinary technical prose,
// generic JSON keys (e.g. authorization/thinking/reasoning), or `<think>` tags.
export function securitySecret(value: unknown, apiKey?: string): boolean {
  if (typeof value === 'string') {
    return containsRealCredential(value, apiKey)
  }
  if (Array.isArray(value)) return value.some((item) => securitySecret(item, apiKey))
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(([name, item]) => {
    if (prototypeField.test(name) || hasCredential(name, apiKey)) return true
    const normalized = name.replace(/[_-]/g, '')
    if (typeof item === 'string' && credentialKeyField.test(normalized)) {
      if (hasCredential(item, apiKey) || (apiKey && item.startsWith(apiKey)) || looksLikeSecretValue(item)) {
        return true
      }
    }
    return securitySecret(item, apiKey)
  })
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
