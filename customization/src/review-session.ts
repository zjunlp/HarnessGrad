import { digest } from './execution.ts'
import { privateContent } from './planner-data.ts'
import { requestDecision, runSession, SessionSubmissionError, SubmissionIssue, type DecisionInput } from './planner.ts'
import type { ReviewAttempt, ReviewDetail } from './task-draft.ts'
import type { ReviewLibrary } from './research-review.ts'

type Fields = Record<string, unknown>

export class ReviewIssue extends SubmissionIssue {
  readonly detail: ReviewDetail
  constructor(message: string, detail: ReviewDetail) {
    super(message)
    this.detail = detail
  }
}

export interface ReviewRepair {
  scope?: string
  saved?: ReviewAttempt
  save: (attempt?: ReviewAttempt) => void
}

function editable(tool: DecisionInput['tool']) {
  const { required, properties, ...schema } = tool.parameters
  const names = required as string[]
  const fields = properties as Record<string, { type?: string }>
  const indices = Object.fromEntries(Object.keys(fields).filter(k => fields[k].type === 'array')
    .map(k => [k, { type: 'integer', minimum: 0 }]))
  const optional = Object.keys(fields).filter(k => !names.includes(k))
  const parameters = {
    ...schema,
    properties: {
      ...fields,
      baseRevision: { type: 'integer', minimum: 1, description: '仅修订时填写上次返回的 revision。省略未修改的字段。' },
      replaceAt: {
        type: 'object', additionalProperties: false, properties: indices,
        description: '只替换一个数组元素时填写数组名和从 0 开始的序号，并在同名数组中仅提交该元素。',
      },
      ...(optional.length && { unset: { type: 'array', items: { type: 'string', enum: optional }, uniqueItems: true } }),
    },
    anyOf: [{ required: names }, { required: ['baseRevision'] }],
  }

  function merge(prior: ReviewAttempt | undefined, args: Fields) {
    const { baseRevision, replaceAt = {}, unset = [], ...patch } = args
    const editing = baseRevision !== undefined
    if (editing && (!prior || baseRevision !== prior.revision))
      throw new ReviewIssue('请用当前修订号修改已提交的内容。', { code: 'revision', path: 'baseRevision' })
    if (!Array.isArray(unset) || !replaceAt || typeof replaceAt !== 'object' ||
        (!editing && (unset.length || Object.keys(replaceAt).length)))
      throw new ReviewIssue('修改已有字段时请提供 baseRevision。', { code: 'patch', path: 'baseRevision' })
    const next = structuredClone(editing ? prior!.fields : {})
    for (const key of unset) {
      if (!optional.includes(key) || Object.hasOwn(patch, key))
        throw new ReviewIssue('只能删除本次没有提交的可选字段。', { code: 'unset', path: 'unset', allowed: optional })
      delete next[key]
    }
    for (const [key, i] of Object.entries(replaceAt)) {
      const value = patch[key]
      const list = next[key]
      if (!Object.hasOwn(indices, key) || !Array.isArray(list) || !Number.isSafeInteger(i) ||
          i < 0 || i >= list.length || !Array.isArray(value) || value.length !== 1)
        throw new ReviewIssue('指定已有数组的有效序号，并提交一个替换项。', { code: 'index', path: 'replaceAt' })
      list[i] = value[0]
      delete patch[key]
    }
    const result = { ...next, ...patch }
    for (const name of names) {
      if (!Object.hasOwn(result, name))
        throw new ReviewIssue('请补齐必填项。', { code: 'missing', path: name })
    }
    return result
  }
  return { parameters, merge, names }
}

// Keep the independent role alive until the host has checked the whole
// submission. No reviewer tool gets access to candidate answers or the author.
export async function submitReview<T>(
  input: DecisionInput,
  validate: (raw: Fields) => T,
  options: {
    ask: typeof requestDecision
    library?: ReviewLibrary
    addReference: Parameters<ReviewLibrary['reader']>[0]
    repair?: ReviewRepair
    fallback?: (raw: Fields, issue: ReviewIssue) => T
  },
): Promise<T> {
  const { signal, tool, context, instructions, ...request } = input
  const { ask, library, addReference, repair, fallback } = options
  signal.throwIfAborted()
  // Embedders providing a single decision keep their original contract.
  if (!library && ask !== requestDecision) {
    const raw = await ask(input)
    signal.throwIfAborted()
    return validate(raw)
  }

  const { model, baseUrl, wireApi, thinkingLevel } = request.model
  const { parameters, merge, names } = editable(tool)
  const identity = digest([repair?.scope, context, instructions, tool, !!library, model, baseUrl, wireApi, thinkingLevel])
  let prior = repair?.saved?.identity === identity ? repair.saved : undefined
  const stopped = () => new SubmissionIssue('独立验题重复提交相同问题，已保留题稿和待核对项。')
  if (prior?.stopped) throw stopped()
  if (!prior && repair?.saved) repair.save()
  let accepted: { value: T } | undefined
  const execute = library?.execute ?? runSession
  await execute({
    ...request,
    signal,
    context: prior ? {
      ...(context as Fields),
      pendingReview: { revision: prior.revision, fields: prior.fields, issue: prior.issue },
    } : context,
    hostedSearch: false,
    instructions: instructions +
      (library ? '\n可用 read_review_context 查阅已引用文档的原文上下文。只核对事实，返回的 source 和行号可用于反例 basis。' : '') +
      '\n首次完整提交，必填 ' + names.join('、') + '。若收到错误或有 pendingReview，沿用同一工具填写 baseRevision 和需改动的字段。' +
      '其他内容保留，删除可选项用 unset。若只修正 origins 首项，传 replaceAt 为 {"origins":0}，并在 origins 数组中只放修正后的首项。先读结果再提交。',
    finish: tool.name,
    isDone: () => !!accepted || !!prior?.stopped,
    tools: [
      ...(library ? [library.reader(addReference)] : []),
      {
        ...tool,
        parameters,
        async execute(args) {
          signal.throwIfAborted()
          if (accepted || prior?.stopped) return
          let fields: Fields | undefined
          try {
            fields = merge(prior, args)
            accepted = { value: validate(structuredClone(fields)) }
          } catch (error) {
            signal.throwIfAborted()
            if (!(error instanceof SubmissionIssue)) throw error
            const issue = {
              ...(error instanceof ReviewIssue ? error.detail : { code: 'submission', path: 'review' }),
              error: error.message,
            }
            if (privateContent([issue, args], request.model.apiKey)) throw new SubmissionIssue('验题提交含受保护的内容。')
            const seen = prior?.seen ?? []
            const key = digest([issue, fields ?? [prior?.fields ?? {}, args]])
            const repeated = seen.includes(key)
            prior = {
              identity, fields: fields ?? prior?.fields ?? {},
              revision: (prior?.revision ?? 0) + Number(!!fields || !prior),
              issue, seen: repeated ? seen : [...seen, key],
              ...(repeated && { stopped: true }),
            }
            if (repeated && fields && error instanceof ReviewIssue && fallback) {
              try {
                accepted = { value: fallback(structuredClone(fields), error) }
              } catch (failure) {
                if (!(failure instanceof SubmissionIssue)) throw failure
              }
            }
            if (!accepted) repair?.save(prior)
            return { ...issue, revision: prior.revision }
          }
        },
      },
    ],
  }).catch(error => {
    signal.throwIfAborted()
    if (!(error instanceof SessionSubmissionError)) throw error
    if (error.repeated) {
      repair?.save({
        identity, revision: prior?.revision ?? 0, fields: prior?.fields ?? {}, seen: prior?.seen ?? [],
        issue: { code: 'schema', path: 'review', error: error.message }, stopped: true,
      })
      throw stopped()
    }
    throw new SubmissionIssue(error.message)
  })
  signal.throwIfAborted()
  if (!accepted) throw prior?.stopped ? stopped() : new SubmissionIssue('未收到独立验题结论。')
  if (prior) repair?.save()
  return accepted.value
}
