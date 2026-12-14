import { privateContent } from './planner-data.ts'

// Run before any network operation, including DNS. Never echo rejected input.
// This is a guard against accidental disclosure, not a semantic classifier.
const sensitive = [
  /[\p{Cc}\p{Cf}@]/u,
  /\b(?:bearer|passwd|password|authorization|credentials?|sessionid|secret|confidential|intranet|internal[ _-]?only)\b/iu,
  /\b(?:(?:api|access|private)[ _-]?key|(?:refresh|access)[ _-]?token)\b/iu,
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[a-z0-9_-]+|(?:token|pwd|cookie|auth)\s*[:=]|\beyJ[\w-]+\.[\w-]+\.[\w-]+/iu,
  /内部(?:专用|资料|数据|项目|规则|文档|编号|工单|客户|使用|业务)|内网|保密|涉密|机密|隐私|不公开|禁止外传/u,
  /密码|口令|密钥|秘钥|验证码|令牌|身份证|手机号|银行卡|客户(?:姓名|电话|账号|编号|地址)|工号|工单号|订单号/u,
  /收货地址|家庭住址|联系方式|联系电话|真实姓名/u,
  /(?<!\d)(?:1[3-9](?:[ -.]*\d){9}|(?:\d[ -]?){15,18}[\dx])(?!\d)/iu,
]

function compact(value: string) {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')
}

export function researchSecret(value: unknown) {
  return (
    privateContent(value) ||
    [
      process.env.HG_CUSTOMIZATION_SEARCH_API_KEY,
      process.env.HG_CUSTOMIZATION_WEB_PROXY,
      process.env.HG_CUSTOMIZATION_API_KEY,
      process.env.HG_CUSTOMIZATION_ACTOR_API_KEY,
    ].some((key) => key?.trim() && privateContent(value, key.trim()))
  )
}

// Match copied private fields and records, even when punctuation changes.
// A user-supplied public URL remains usable. It passes the URL-specific checks.
function copied(candidate: string, data: unknown): boolean {
  if (typeof data === 'string') {
    const lines = data.replace(/https?:\/\/[^\s<>"'，。]+/giu, ' ').split(/[\r\n。；;]/u)
    return lines.some((line) => {
      const record = compact(line)
      if (record && (record === candidate || (record.length >= 4 && candidate.includes(record)))) return true
      // A business name or a labelled private value may be only one
      // component of a longer prompt.
      const names = candidate.match(/[\p{Script=Han}]{2}(?:公司|集团|书店|门店|诊所|工厂|银行)/gu)
      if (names?.some((name) => record.includes(name))) return true
      for (const [, field] of line.matchAll(
        /(?:代号|保密|密钥|密码|姓名|客户|账号|编号|工号|口令|token|secret)\s*[:：=]\s*([^\s，,;；]+)/giu,
      )) {
        const token = compact(field)
        if (token && candidate.includes(token)) return true
      }
      // Keep distinctive record identifiers out of search terms and DNS labels.
      return line
        .match(/[a-zA-Z\d_-]+/gu)
        ?.some(
          (part) =>
            /\d/.test(part) &&
            /[a-z]/i.test(part) &&
            compact(part).length >= 5 &&
            candidate.includes(compact(part)),
        )
    })
  }
  if (!data || typeof data !== 'object') return false
  return Object.entries(data).some(
    ([key, value]) => (/\.[a-z\d]+$/i.test(key) && copied(candidate, key)) || copied(candidate, value),
  )
}

export function safeOutbound(value: string, privateInput?: unknown) {
  if (!value.isWellFormed()) return false
  if (researchSecret(value)) return false
  let text = value.normalize('NFKC')
  // Decode nested URL escapes for checks only. A malformed escape is never
  // forwarded to a downstream server that could interpret it differently.
  while (/%[a-f\d]{2}/iu.test(text)) {
    try {
      text = decodeURIComponent(text).normalize('NFKC')
    } catch {
      return false
    }
  }
  if (researchSecret(text)) return false
  text = text.replaceAll('+', ' ')
  if (sensitive.some((pattern) => pattern.test(text))) return false
  const flat = compact(text)
  const terms = process.env.HG_CUSTOMIZATION_RESEARCH_BLOCKLIST?.split(/[,，\n]/u) ?? []
  if (terms.some((term) => compact(term) && flat.includes(compact(term)))) return false
  return !copied(flat, privateInput)
}

export function publicTerms(value: unknown, privateInput?: unknown) {
  if (typeof value !== 'string' || !safeOutbound(value, privateInput)) return ''
  const terms = value.normalize('NFKC').trim()
  if (/[%=\\/]|:\/\/|\b(?:file|https?|ftp):|[{}\[\]]/iu.test(terms)) return ''
  return terms
}
