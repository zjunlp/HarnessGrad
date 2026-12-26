import { containsRealCredential, securitySecret } from './planner-data.ts'

// Plan §2.4, §4.2, §7.2:
// Outbound authorization is enforced at the session and material-group boundary,
// never by business-word regexes or generic prose censorship.
// This module enforces ONLY real credential/token/auth-secret hygiene and
// control-char / percent-escape structural validation before any network operation.
const controlCharPattern = /[\p{Cc}\p{Cf}]/u

function runtimeOutboundSecrets(): string[] {
  const secrets: string[] = []
  const proxy = process.env.HG_CUSTOMIZATION_WEB_PROXY?.trim()
  if (proxy && proxy.length >= 8) secrets.push(proxy)
  for (const [name, raw] of Object.entries(process.env)) {
    if (!/^HG_CUSTOMIZATION_.*API_KEY$/i.test(name)) continue
    const trimmed = raw?.trim()
    if (trimmed && trimmed.length >= 8) secrets.push(trimmed)
  }
  return secrets
}

export function researchSecret(value: unknown) {
  if (securitySecret(value)) return true
  return runtimeOutboundSecrets().some((key) => securitySecret(value, key))
}

function hasOutboundSecret(value: string): boolean {
  if (!value.isWellFormed() || researchSecret(value)) return true
  let text = value.normalize('NFKC')
  // Decode nested URL escapes for credential/control-char checks only.
  // Reject malformed escapes so downstream servers cannot interpret them differently.
  while (/%[a-f\d]{2}/iu.test(text)) {
    try {
      text = decodeURIComponent(text).normalize('NFKC')
    } catch {
      return true
    }
  }
  if (researchSecret(text) || (text.trim() !== text && researchSecret(text.trim()))) return true
  text = text.replaceAll('+', ' ')
  return controlCharPattern.test(text) || containsRealCredential(text)
}

// Structural credential and control-character guard for outbound URLs, redirects,
// DOIs and repository identifiers.
export function safeOutbound(value: string) {
  return !hasOutboundSecret(value)
}

const withheld = '已阻止外发。请移除凭据、密钥、令牌或控制字符。'
const format = '请提供公开关键词，不要填写网址、路径或结构化参数。'

export function checkPublicTerms(value: unknown): { terms: string } | { error: string } {
  if (typeof value !== 'string') return { error: format }
  if (hasOutboundSecret(value)) return { error: withheld }
  const terms = value.normalize('NFKC').trim()
  if (!terms || /[%=\\/]|:\/\/|\b(?:file|https?|ftp):|[{}\[\]]/iu.test(terms)) return { error: format }
  return { terms }
}

export function publicTerms(value: unknown) {
  const checked = checkPublicTerms(value)
  return 'terms' in checked ? checked.terms : ''
}
