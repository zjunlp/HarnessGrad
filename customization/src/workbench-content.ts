// Scan raw project files without materializing the decoded file. Keep key
// matching byte-for-byte equivalent after removing NUL padding. Compact only
// the marker view's whitespace so even a separator split over many chunks is
// recognized without retaining an unbounded suffix.
import { StringDecoder } from 'node:string_decoder'
import { privateContent, credentialMarker, longestKnownKey } from './planner-data.ts'

// Longest real-credential marker prefix (incl. quotes and separator). Retain
// enough context for a split credential marker across arbitrary chunk boundaries.
const markerContext = 64

export function contentCheck(path: string, apiKey: string) {
  const decoder = new StringDecoder('utf8')
  const overlap = Math.max(markerContext, longestKnownKey())
  let sensitive = privateContent(path, apiKey)
  let literal = '', tail = '', initial = ''
  let size = 0
  function check(text: string, end = false) {
    if (sensitive) return
    if (apiKey.length >= 8) {
      const match = literal + text
      if (match.includes(apiKey)) sensitive = true
      literal = match.slice(1 - apiKey.length)
    } else if (apiKey) {
      // A short key on its own is sensitive. A substring of a normal
      // word is not, even if it happens to be the entire first chunk.
      size += text.length
      if (size <= apiKey.length) initial += text
      if (end && size === apiKey.length && initial === apiKey) sensitive = true
    }
    const joined = (tail + text).replace(/\s+/g, ' ')
    // Defer a trailing word boundary (e.g. "<think" + "er") until EOF
    // or until the next character arrives.
    const complete = joined + (end ? '' : '_')
    if (privateContent(complete)) sensitive = true
    if (apiKey && apiKey.length < 8 && credentialMarker(complete, apiKey)) sensitive = true
    tail = joined.slice(-overlap)
  }
  return {
    push(data: Buffer) {
      if (sensitive) return
      if (!data.includes(0)) return check(decoder.write(data))
      const clean = Buffer.allocUnsafe(data.length)
      let length = 0
      for (const byte of data) if (byte) clean[length++] = byte
      check(decoder.write(clean.subarray(0, length)))
    },
    private() {
      check(decoder.end(), true)
      return sensitive
    },
  }
}
