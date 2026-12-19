import { isDeepStrictEqual } from 'node:util'
import type { Answer, Comparison, FileTask, Run, Verdict } from '../contract.ts'
import type { KnowledgeText } from './knowledge-contract.ts'
import type { Control, ScoringPlan } from './evaluation/types.ts'
import { deliveryPaths } from './file-contract.ts'
import { isGenericCommandLabel } from './command-label.ts'
import { originContrasts } from './evidence-overlap.ts'
import { privateContent } from './planner-data.ts'
import { normalize, type Records } from './records.ts'

// Only scalar text is eligible. Reject the whole field on credential or reasoning markers,
// including in the search index. The session boundary checks the active planner key again.
export function publicText(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return
  if (
    privateContent(value, process.env.HG_CUSTOMIZATION_API_KEY?.trim()) ||
    privateContent(value, process.env.HG_CUSTOMIZATION_ACTOR_API_KEY?.trim()) ||
    privateContent(value, process.env.HG_CUSTOMIZATION_SEARCH_API_KEY?.trim()) ||
    /\b(?:bearer\s+\S+|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{20,}|github_pat_\w+|AKIA[A-Z0-9]{16})/i.test(
      value,
    ) ||
    /-----BEGIN [^\n]*PRIVATE KEY-----|\b\w{1,40}:\/\/[^\s/:]+:[^\s/]+@/i.test(value) ||
    /(?:api[_-]?key|authorization|(?:access[_-]?|refresh[_-]?)?token|password|secret|密钥|口令)["']?\s*[:=：]/i.test(
      value,
    )
  )
    return
  return value
}

// Only summaries authored separately from a run may be stored. The values below are
// exclusively deny-list inputs, never material for the search index, receipts or errors.
function fileFields(files?: Record<string, string>, publicPaths?: ReadonlySet<string>) {
  return Object.entries(files ?? {}).flatMap(([path, value]) => publicPaths?.has(path) ? [value] : [path, value])
}

function files(input?: FileTask, publicPaths?: ReadonlySet<string>) {
  return [...fileFields(input?.inputs, publicPaths), ...fileFields(input?.outputs, publicPaths),
    ...(input?.deliverables ?? []).filter(path => !publicPaths?.has(path))]
}

function answer(input?: Answer, publicPaths?: ReadonlySet<string>) {
  return [
    input?.output,
    ...fileFields(input?.artifacts, publicPaths),
    ...(input?.commands ?? [])
      .filter(({ command }) => !isGenericCommandLabel(command))
      .map(({ command }) => command),
  ]
}

function check(row: Comparison, publicPaths?: ReadonlySet<string>) {
  return [
    row.check.prompt,
    row.check.expected,
    ...files(row.check.fileTask, publicPaths),
    ...answer(row.original, publicPaths),
    ...answer(row.candidate, publicPaths),
    ...(row.repetitions ?? []).flatMap((repeat) => [
      ...answer(repeat.original, publicPaths), ...answer(repeat.candidate, publicPaths),
      repeat.originalVerdict?.reason, repeat.candidateVerdict?.reason, repeat.error,
    ]),
    row.review?.reason,
    row.originalVerdict?.reason,
    row.candidateVerdict?.reason,
    row.error,
  ]
}

function controls(tests: Control[] = []) {
  return tests.flatMap((test) => [test.output, ...Object.values(test.artifacts ?? {})])
}

function evaluatorText(plan?: ScoringPlan) {
  if (!plan) return []
  return [
    ...Object.values(plan.scripts ?? {}),
    ...plan.criteria.flatMap((rule) => [rule.expected, ...Object.values(rule.modules ?? {})]),
    ...controls(plan.tests),
  ]
}

function privateReasons(verdict?: Verdict) {
  return [
    verdict?.reason,
    ...(verdict?.findings ?? []).map((finding) => finding.reason),
    ...(verdict?.initialFindings ?? []).map((finding) => finding.reason),
  ]
}

function privateCheck(row: Comparison) {
  return restrictedFields(row)
}

function restrictedFields(row: Comparison, publicPaths?: ReadonlySet<string>) {
  return [
    row.check.label,
    row.check.purpose,
    ...check(row, publicPaths),
    ...(row.repeatRequests ?? []).map(r => r.reason),
    ...(row.repetitions ?? []).flatMap(r => [...privateReasons(r.originalVerdict), ...privateReasons(r.candidateVerdict)]),
    ...evaluatorText(row.check.scoring),
    ...controls(row.review?.controls),
    ...(row.review?.origins ?? []).flatMap(originContrasts).flatMap((c) => [c.hypothesis, c.derivation]),
    row.reassessment?.reason,
    ...privateReasons(row.reassessment?.original),
    ...privateReasons(row.reassessment?.candidate),
    ...privateReasons(row.originalVerdict),
    ...privateReasons(row.candidateVerdict),
    row.grading?.reason,
    ...(row.grading?.checks ?? []).map((test) => test.reason),
    ...(row.revisions ?? []).flatMap((prior) => [
      ...evaluatorText(prior.scoring), prior.pendingScript?.code,
      prior.reason, prior.dispute?.reason, prior.basis, prior.grading?.reason,
      ...(prior.grading?.checks ?? []).map((test) => test.reason),
      ...privateReasons(prior.original), ...privateReasons(prior.candidate),
    ]),
  ]
}

// Reinstallation replays successful public checks on the candidate alone.
// Do not erase a measured development pair merely because the same prompt
// was replayed. The replay itself and its answer are never public evidence.
function deliveryText(run: Run, trial: Comparison) {
  const replay =
    trial.kind === 'development' && !trial.seal && !trial.sealed &&
    !trial.original &&
    !trial.originalVerdict &&
    run.comparisons?.some(
      (row) =>
        (row.kind === 'development' || row.kind === 'ablation') &&
        !row.seal && !row.sealed && row.source === trial.source &&
        !row.error &&
        (!row.review || row.review.status === 'accept') &&
        row.candidate &&
        row.candidateVerdict?.status === 'pass' &&
        isDeepStrictEqual(row.check, trial.check),
    )
  if (!replay) return privateCheck(trial)
  // Redeploying a public file task also repeats its public paths. Keep all
  // bodies, undeclared paths, grading fields and unrelated reservations hidden.
  const task = trial.check.fileTask
  const paths = task && new Set([...Object.keys(task.inputs), ...deliveryPaths(task)])
  // An exact public replay can use part of the task wording as its expected
  // delivery description. Do not count those public instructions as a secret.
  const { prompt, expected } = trial.check
  return restrictedFields({ ...trial, check: {
    ...trial.check, prompt: '', expected: prompt.includes(expected) ? '' : expected,
  } }, paths)
}

// A checkpoint can precede any comparison. Include abandoned drafts, files,
// private research and notes in the exclusions, even for interrupted rounds.
function acceptanceText(space: Run['acceptance'], goal: string) {
  if (!space) return []
  const hidden = new Set<string>()
  function collect(value: unknown, field = '') {
    if (typeof value === 'string') {
      // Requirement anchors quote the public goal. Keep that goal searchable.
      if (field === 'requirement' && goal.includes(value)) return
      if (field === 'command' && isGenericCommandLabel(value)) return
      hidden.add(value)
    } else if (Array.isArray(value)) {
      for (const item of value) collect(item)
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        if (field === 'inputs' || field === 'outputs' || field === 'artifacts') {
          hidden.add(key)
          collect(item)
        } else if (
          !/^(?:status|stage|kind|tool|match|relation|encoding|encodings|artifactEncodings)$/.test(key)
        ) {
          collect(item, key)
        }
      }
    }
  }
  collect(space)
  for (const { detail } of space.proofs) {
    if (!detail) continue
    // A copied output can be just one value inside a JSON proof receipt.
    try {
      collect(JSON.parse(detail))
    } catch {
      // Plain text was already collected above.
    }
  }
  return [...hidden]
}

// Treat all temporary evaluations as reserved irrespective of their legacy kind.
// This includes interrupted tasks before the final comparison list was published.
function reservedText(run: Run) {
  return [
    run.question,
    ...acceptanceText(run.acceptance, run.goal),
    ...[run.validation, ...(run.additionalValidations ?? [])].flatMap((test) =>
      test ? [test.prompt, test.expected, ...files(test.fileTask), ...evaluatorText(test.scoring)] : [],
    ),
    ...(run.reservedChecks ?? []).flatMap(privateCheck),
    ...(run.rounds ?? []).flatMap((round) => [
      round.feedback,
      ...acceptanceText(round.acceptance, run.goal),
      ...round.comparisons.flatMap(privateCheck),
    ]),
    ...(run.delivery?.trial ? deliveryText(run, run.delivery.trial) : []),
    ...(run.delivery?.trials ?? []).flatMap((trial) => deliveryText(run, trial)),
    ...(run.comparisons ?? []).filter((row) => row.kind === 'validation').flatMap(privateCheck),
    ...(run.attempts ?? []).flatMap((attempt) =>
      (attempt.comparisons ?? []).filter((row) => row.kind === 'validation').flatMap(privateCheck),
    ),
  ]
}

function protectedText(run: Run) {
  return [
    run.title,
    run.goal,
    run.reference,
    run.trial,
    run.expected,
    ...files(run.fileTask),
    ...evaluatorText(run.scoring),
    ...answer(run.original),
    ...answer(run.candidate),
    ...reservedText(run),
    ...(run.comparisons ?? []).flatMap((row) => [
      ...check(row), ...controls(row.review?.controls), ...evaluatorText(row.check.scoring),
    ]),
    ...(run.attempts ?? []).flatMap((attempt) => [
      ...answer(attempt.answer),
      attempt.verdict?.reason,
      ...(attempt.comparisons ?? []).flatMap(row => check(row)),
    ]),
  ]
}

function canonical(value: string) {
  return normalize(value)
    .toLowerCase()
    .replace(/[\s\p{Cf}]/gu, '')
}

export function cleanText(item: KnowledgeText) {
  const fields = [item.title, item.body, item.basis, ...(item.script ? [item.script] : [])]
  return (
    fields.every((field) => publicText(field) && publicText(normalize(field))) &&
    !!publicText(fields.join(''))
  )
}

// Build the predicate once per proposed summary when comparing many records.
function containsCopy(source: string[]) {
  const fields = source.map(canonical)
  const tokens = new Set(
    normalize(source.join(' '))
      .toLowerCase()
      .match(/[a-z0-9]+|[\p{Script=Han}]+|[\p{L}\p{N}]+/gu),
  )
  const combined = fields.join('')
  return (protectedValues: (string | undefined)[]) => {
    for (const raw of protectedValues) {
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
}

// Apply the same protection to old records and pre-existing notes on every read.
// A later review can make material private that predated the evaluation.
export function visibleText(runs: Run[], records?: Records) {
  const hidden = runs.flatMap(reservedText)
  if (records) {
    // A reserved comparison can belong to a different run of the same
    // project. Include those exclusions without projecting another record.
    const projects = new Set(runs.map((run) => run.projectId ?? run.id))
    for (const row of records.list()) {
      if (!projects.has(row.projectId ?? row.id)) continue
      const past = records.get(row.id)
      if (past && projects.has(past.projectId ?? past.id))
        for (const field of reservedText(past)) hidden.push(field)
    }
  }
  return (value: unknown) => {
    const text = publicText(value)
    if (!text || containsCopy([text])(hidden)) return
    return text
  }
}

export function safeSummary(item: KnowledgeText, records: Records, current: Run, allProjects = false) {
  if (!cleanText(item)) return false
  const source = [item.title, item.body, item.basis, ...(item.script ? [item.script] : [])]
  if (source.some((value) => !canonical(value))) return false
  const copied = containsCopy(source)
  if (copied(protectedText(current))) return false
  // Only the local user can select the source project manually or share a
  // version. Check these actions against all known source material.
  for (const row of records.list()) {
    if (!allProjects && row.projectId !== (current.projectId ?? current.id)) continue
    const stored = records.get(row.id)
    if (stored && copied(protectedText(stored))) return false
  }
  return true
}
