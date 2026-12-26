import type { Comparison, Run } from '../contract.ts'
import type { KnowledgeText } from './knowledge-contract.ts'
import { containsRealCredential } from './planner-data.ts'
import { normalize, type Records } from './records.ts'

// Plan Section 2.4 & 4.2:
// Authorization is enforced at entry, read, and execution boundaries — NEVER by
// word-overlap matching or word-form censorship against ordinary technical prose.
// This module enforces ONLY real credential hygiene (runtime API keys, concrete
// secret tokens, PEM private keys, URL credentials, and real secret assignments).

function runtimeApiKeys(): string[] {
  const keys: string[] = []
  for (const [name, raw] of Object.entries(process.env)) {
    if (!/^HG_CUSTOMIZATION_.*API_KEY$/i.test(name)) continue
    const trimmed = raw?.trim()
    if (trimmed && trimmed.length >= 8) keys.push(trimmed)
  }
  return keys
}

function hasAnySecret(value: string, apiKey?: string): boolean {
  if (containsRealCredential(value, apiKey)) return true
  for (const key of runtimeApiKeys()) {
    if (containsRealCredential(value, key)) return true
  }
  return false
}

export function publicText(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return
  if (hasAnySecret(value)) return
  return value
}

export function securityCleanText(value: unknown, apiKey?: string) {
  if (typeof value !== 'string' || !value.trim()) return
  if (hasAnySecret(value, apiKey)) return
  return value
}

export function cleanText(item: KnowledgeText) {
  const fields = [item.title, item.body, item.basis, ...(item.script ? [item.script] : [])]
  return (
    fields.every((field) => publicText(field) && publicText(normalize(field))) &&
    !!publicText(fields.join(''))
  )
}

export function visibleText(_runs: Run[], _records?: Records) {
  return (value: unknown) => publicText(value)
}

export function historyPrompt(_run: Run, _current: Run, _records: Records, visible: typeof publicText) {
  return (row: Comparison) => visible(row.check.prompt)
}

export function visibleTrialText(
  _run: Run,
  _records: Records | undefined,
  _rows: Comparison[],
  _options?: Record<string, unknown>,
) {
  return (value: unknown) => publicText(value)
}

// Knowledge summaries are governed by explicit project sharing & real credential
// hygiene — never by word-overlap blacklists or ordinary prose censorship (Plan §4.2 & 4.3).
export function safeSummary(item: KnowledgeText, _records?: Records, _current?: Run, _allProjects = false) {
  return cleanText(item)
}
