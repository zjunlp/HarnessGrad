import type { Check, FileTask } from '../contract.ts'
import { serviceInput } from './service-contract.ts'

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function canonicalBytesBase64(body: string, encoding?: 'base64'): string {
  if (encoding === 'base64') {
    const clean = body.replace(/\s+/g, '')
    try {
      return btoa(atob(clean))
    } catch {
      return `raw-base64:${clean}`
    }
  }
  return bytesToBase64(new TextEncoder().encode(body))
}

// Single browser-safe definition of which fields identify a case input.
// Server callers pass SHA-256 encoders so private bytes never appear in stored keys.
export function canonicalInputKey(
  prompt: string,
  files?: FileTask,
  opts?: {
    encodeInput?: (body: string, encoding?: 'base64') => string
    encodeService?: (service: ReturnType<typeof serviceInput>) => unknown
  },
): string {
  const encodeInput = opts?.encodeInput ?? canonicalBytesBase64
  const encodeService = opts?.encodeService ?? ((service: ReturnType<typeof serviceInput>) => service)
  return JSON.stringify([
    prompt,
    Object.keys(files?.inputs ?? {})
      .sort()
      .map((path) => [path, encodeInput(files!.inputs[path], files?.encodings?.[path])]),
    ...(files?.service ? [encodeService(serviceInput(files.service))] : []),
    ...(files?.environment ? [{ environment: files.environment }] : []),
  ])
}

export function usesDailyRequest(check: Check, request: string): boolean {
  return check.prompt === request && (!check.fileTask || check.fileTask.actorView === 'daily')
}
