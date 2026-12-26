import { hash } from 'node:crypto'

// Binary data stays in the execution workspace. Its identity is verifiable,
// its content is not a textual fact the reviewer can infer from the digest.
export function binaryDescription(encoded: string) {
  const bytes = Buffer.from(encoded, 'base64')
  return {
    parser: 'base64-v1' as const, scope: 'metadata' as const,
    bytes: bytes.length, sha256: hash('sha256', bytes),
  }
}
