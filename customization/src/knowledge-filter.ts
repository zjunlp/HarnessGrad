import type { Answer, Comparison, FileTask, Run } from '../contract.ts'
import type { KnowledgeText } from './knowledge-contract.ts'
import { publicText } from './project-memory.ts'
import { normalize, type Records } from './records.ts'

// Only summaries authored separately from a run may be stored. The values below are
// exclusively deny-list inputs, never material for the search index, receipts or errors.
function files(input?: FileTask) {
  return [...Object.values(input?.inputs ?? {}), ...Object.values(input?.outputs ?? {})]
}

function answer(input?: Answer) {
  return [input?.output, ...Object.values(input?.artifacts ?? {})]
}

function check(row: Comparison) {
  return [
    row.check.prompt,
    row.check.expected,
    ...files(row.check.fileTask),
    ...answer(row.original),
    ...answer(row.candidate),
    row.review?.reason,
    row.originalVerdict?.reason,
    row.candidateVerdict?.reason,
    ...(row.kind === 'validation' ? [row.check.label, row.check.purpose] : []),
  ]
}

function protectedText(run: Run) {
  return [
    run.title,
    run.goal,
    run.reference,
    run.question,
    run.trial,
    run.expected,
    ...files(run.fileTask),
    ...answer(run.original),
    ...answer(run.candidate),
    ...[run.validation, ...(run.additionalValidations ?? [])].flatMap((test) =>
      test ? [test.prompt, test.expected, ...files(test.fileTask)] : [],
    ),
    ...(run.comparisons ?? []).flatMap(check),
    ...(run.attempts ?? []).flatMap((attempt) => [
      ...answer(attempt.answer),
      attempt.verdict?.reason,
      ...(attempt.comparisons ?? []).flatMap(check),
    ]),
  ]
}

function canonical(value: string) {
  return normalize(value)
    .toLowerCase()
    .replace(/[\s\p{Cf}]/gu, '')
}

export function cleanText(item: KnowledgeText) {
  const fields = [item.title, item.body, item.basis]
  return (
    fields.every((field) => publicText(field) && publicText(normalize(field))) &&
    !!publicText(fields.join(''))
  )
}

export function safeSummary(item: KnowledgeText, records: Records, current: Run, allProjects = false) {
  if (!cleanText(item)) return false
  const source = [item.title, item.body, item.basis]
  const fields = source.map(canonical)
  const tokens = new Set(
    normalize(source.join(' '))
      .toLowerCase()
      .match(/[a-z0-9]+|[\p{Script=Han}]+|[\p{L}\p{N}]+/gu),
  )
  const combined = fields.join('')
  if (fields.some((value) => !value)) return false
  function copied(run: Run) {
    for (const raw of protectedText(run)) {
      if (!raw) continue
      const value = canonical(raw)
      if (!value) continue
      // Single labels like "A" are often part of ordinary words. Check these as
      // a complete field or token, not an arbitrary substring of a word.
      if (value.length < 3) {
        if (fields.includes(value) || tokens.has(value)) return true
      } else if (combined.includes(value)) return true
      // Also catch standalone lines of pasted multiline material.
      if (
        raw.includes('\n') &&
        raw.split('\n').some((line) => {
          const fragment = canonical(line)
          return fragment.length >= 8 && combined.includes(fragment)
        })
      )
        return true
    }
    return false
  }
  if (copied(current)) return false
  // Only the local user can select the source project manually or share a
  // version. Check these actions against all known source material.
  for (const row of records.list()) {
    if (!allProjects && row.projectId !== (current.projectId ?? current.id)) continue
    const stored = records.get(row.id)
    if (stored && copied(stored)) return false
  }
  return true
}
