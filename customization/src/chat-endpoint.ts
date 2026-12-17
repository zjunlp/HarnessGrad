export function chatEndpoint(base: string) {
  const url = URL.parse(base)
  if (
    !url ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  ) {
    throw new Error('答题模型地址需使用 HTTPS 或本地回环地址，不能包含凭证或查询参数。')
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:responses|chat\/completions)$/, '')
  const glm = url.origin === 'https://open.bigmodel.cn' && path === '/api/v1'
  url.pathname = (glm ? '/api/paas/v4' : path) + '/chat/completions'
  return url
}
