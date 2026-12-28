import { containsRealCredential, securitySecret } from './planner-data.ts'

// Plan §2.4, §4.2, §7.2:
// Outbound authorization is enforced at the session and material-group boundary,
// never by business-word regexes or generic prose censorship.
// This module enforces ONLY real credential/token/auth-secret hygiene and
// control-char / percent-escape structural validation before any network operation.
const controlCharPattern = /[\p{Cc}\p{Cf}]/u

export function researchSecret(value: unknown) {
  return securitySecret(value, process.env.HG_CUSTOMIZATION_WEB_PROXY?.trim())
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
const format = '请提供公开关键词或技术表达式。公开网址请使用按地址下载。'

export function checkPublicTerms(value: unknown): { terms: string } | { error: string } {
  if (typeof value !== 'string') return { error: format }
  if (hasOutboundSecret(value)) return { error: withheld }
  const terms = value.trim()
  if (!terms || /:\/\/|\b(?:file|https?|ftp):/iu.test(terms.normalize('NFKC'))) return { error: format }
  return { terms }
}

export function publicTerms(value: unknown) {
  const checked = checkPublicTerms(value)
  return 'terms' in checked ? checked.terms : ''
}
