import type { Comparison, Run, TaskReview } from '../contract.ts'

// Only a reviewer can interpret "all allowed inputs". The service checks
// literal grounding and consistency. Examples and output labels alone never
// cause it to infer a closed domain.
export const inputDomainField = {
  type: 'object',
  additionalProperties: false,
  required: ['rule', 'values'],
  description:
    '仅当 goal 明确列全所有合法的整条文本输入时填写。rule 摘录排他性限定原句，values 列出全部完整输入，每条逐字出自 goal。举例、输出选项、参数枚举、模板或文件任务均省略。',
  properties: {
    rule: { type: 'string', minLength: 1 },
    values: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', minLength: 1 } },
  },
}

export function groundedDomain(goal: string, value: unknown): TaskReview['inputDomain'] {
  if (!value || typeof value !== 'object') return
  const { rule, values } = value as NonNullable<TaskReview['inputDomain']>
  if (
    typeof rule !== 'string' ||
    !rule.trim() ||
    !goal.includes(rule) ||
    !Array.isArray(values) ||
    !values.length ||
    new Set(values).size !== values.length ||
    values.some((v) => typeof v !== 'string' || !v.trim() || !goal.includes(v))
  )
    return
  return { rule, values: [...values] }
}

// Never infer the domain from a generated example, a past project version,
// or a private answer. Conflicting user cases invalidate the restriction.
export function inputDomain(run: Run, rows: Comparison[]) {
  if (run.fileTask) return
  const supplied = rows.filter((row) => row.source === 'user')
  const limits = supplied.flatMap(({ review }) => {
    const d = review?.status === 'accept' && groundedDomain(run.goal, review.inputDomain)
    return d ? [d] : []
  })
  if (!limits.length) return
  const { rule, values } = limits[0]
  const allowed = new Set(values)
  if (
    limits.some((d) => d.values.length !== allowed.size || d.values.some((v) => !allowed.has(v))) ||
    supplied.some((row) => row.check.fileTask || !allowed.has(row.check.prompt))
  )
    return
  const known = new Set(rows.map((row) => row.check.prompt))
  return { rule, values, remaining: values.filter((v) => !known.has(v)) }
}
