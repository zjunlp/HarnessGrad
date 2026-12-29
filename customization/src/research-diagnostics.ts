// Only local descriptions and allowlisted response metadata may leave the
// transport. Provider bodies, redirect targets and Node errors can carry keys.
const issues = {
  authentication: ['服务未接受凭据。', '请用户检查服务配置，或改用其他来源。'],
  forbidden: ['服务拒绝访问。', '核对访问权限或换用其他公开来源。'],
  not_found: ['资源不存在。', '核对资源地址或换用其他来源。'],
  rate_limit: ['服务限制了请求频率。', '稍后重试或先用其他来源。'],
  upstream: ['服务端暂时无法完成请求。', '稍后重试或换用其他来源。'],
  redirect: ['服务要求重定向，未跟随。', '请检查服务地址或改用其他来源。'],
  http: ['服务未接受请求。', '检查请求和服务配置，或换用其他来源。'],
  invalid_response: ['返回内容不符合接口格式。', '请检查服务及接口版本，或改用其他来源。'],
  dns: ['未能解析或确认公开地址。', '核对地址或换用其他来源。'],
  tls: ['HTTPS 连接验证失败。', '请检查服务证书或换用其他来源。'],
  timeout: ['请求超时。', '稍后重试或先用其他来源。'],
  connection: ['连接失败或中断。', '检查网络连接或换用其他来源。'],
} as const

export type RequestIssue = {
  reason: keyof typeof issues
  httpStatus?: number
  retryAfterSeconds?: number
  retryAt?: number
  next: string
}

function retryTime(value?: string) {
  if (!value) return
  if (/^\d+$/.test(value)) {
    const time = Date.now() + Number(value) * 1000
    if (Number.isFinite(new Date(time).getTime())) return time
  } else {
    const time = Date.parse(value)
    if (Number.isFinite(time) && new Date(time).toUTCString() === value) return time
  }
}

function reasonFor(status: number) {
  if (status === 401) return 'authentication'
  if (status === 403) return 'forbidden'
  if (status === 404 || status === 410) return 'not_found'
  if (status === 429) return 'rate_limit'
  if (status === 408 || status === 504) return 'timeout'
  if (status >= 500) return 'upstream'
  if (status >= 300 && status < 400) return 'redirect'
  return 'http'
}

export class RequestFailure extends Error {
  issue: RequestIssue

  // Keep the operation visible even when a partial inspection can only
  // return a file-level reason. Never attach provider text or request URLs.
  during(operation: string, held = false) {
    this.message = (held ? '本次未发送请求。上次' : '') + operation + '失败。' + this.message +
      (this.issue.httpStatus ? '响应正文可能包含敏感信息，未保留。' : '')
    return this
  }

  constructor(reason: RequestIssue['reason'], httpStatus?: number, retryAt?: number) {
    const [message, action] = issues[reason]
    const next = retryAt === undefined ? action : '服务建议在 ' + new Date(retryAt).toISOString() + ' 之后再试。'
    super(message + (httpStatus ? 'HTTP ' + httpStatus + '。' : '') + next)
    this.issue = {
      reason,
      ...(httpStatus !== undefined && { httpStatus }),
      ...(retryAt !== undefined && {
        retryAt,
        retryAfterSeconds: Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)),
      }),
      next,
    }
  }

  static http(status?: number, retryAfter?: string) {
    if (!status) return new RequestFailure('invalid_response')
    return new RequestFailure(reasonFor(status), status, retryTime(retryAfter))
  }

  static transport(error: unknown) {
    if (error instanceof RequestFailure) return error
    const code = (error as NodeJS.ErrnoException)?.code ?? ''
    if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return new RequestFailure('dns')
    if (['ETIMEDOUT', 'ESOCKETTIMEDOUT'].includes(code)) return new RequestFailure('timeout')
    if (/^(?:ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_ISSUER_|DEPTH_ZERO_)/.test(code))
      return new RequestFailure('tls')
    return new RequestFailure('connection')
  }
}

export function requestFields(error: unknown) {
  return error instanceof RequestFailure ? error.issue : undefined
}
