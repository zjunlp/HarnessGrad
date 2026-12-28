import { privateContent } from './planner-data.ts'

// JSON attachments can carry structured authentication settings. Keep this
// format-specific boundary on import, authoring, reuse and export. Never
// apply JSON field names to arbitrary text or to source-code identifiers.
const protectedField = /^(?:token|secret|bearer|credentials?|password|(?:api|secret|private)[_-]?key|client[_-]?secret|(?:access|refresh|auth)[_-]?token)$/i

export function sensitiveAttachment(path: string, text: string) {
  if (privateContent(text)) return true
  if (!/\.json$/i.test(path)) return false
  try {
    const decoded = JSON.parse(text, (name, value) => {
      if (protectedField.test(name)) throw new Error()
      // An authorization checklist can describe business permissions.
      if (/^authorization$/i.test(name) && (
        !value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).some(field => /^(?:key|cookie|headers?)$/i.test(field))
      )) throw new Error()
      return value
    })
    return privateContent(decoded)
  } catch (error) {
    if (!(error instanceof SyntaxError)) return true
    // A malformed attachment may still contain a protected JSON field.
    return [...text.matchAll(/"([^"\\\r\n]+)"\s*:/g)].some(([, name]) =>
      protectedField.test(name) || /^authorization$/i.test(name))
  }
}
