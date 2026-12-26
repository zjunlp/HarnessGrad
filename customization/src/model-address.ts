// Compare the literal host before URL parsing can turn an IP alias into a
// loopback address. The probe also checks actual DNS answers on its connection.
export function modelAddressKind(baseUrl: string, url: URL) {
  if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(baseUrl)) return 'local'
  // URL.hostname normalizes IPv4 spellings and brackets IPv6 literals.
  const host = url.hostname
  if (
    url.protocol === 'https:' &&
    host.includes('.') &&
    !host.endsWith('.') &&
    !host.startsWith('[') &&
    !/^[0-9.]+$/.test(host) &&
    !/\.(localhost|local|internal|lan|home\.arpa)$/i.test(host)
  )
    return 'public'
}
