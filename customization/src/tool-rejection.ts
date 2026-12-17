import type { PlannerRequest } from './planner.ts'

type Tool = PlannerRequest['tools'][number]

// Pi's validation error includes a complete copy of the request. Only report
// paths traversable in our own schema and categories from a fixed vocabulary.
function fieldPath(schema: Record<string, unknown>, path: string) {
  const result: string[] = []
  for (const key of path.split('.')) {
    const fields = schema.properties as Record<string, Record<string, unknown>> | undefined
    if (fields && Object.hasOwn(fields, key)) {
      result.push(key)
      schema = fields[key]
    } else if (schema.items && /^\d+$/.test(key)) {
      result.push('[]')
      schema = schema.items as Record<string, unknown>
    } else break
    if (!schema || typeof schema !== 'object') break
  }
  return result.join('.')
}

export function rejectionHint(tool: Tool | undefined, message: string) {
  if (!tool) return '工具名或调用参数无效，请选择当前会话提供的工具。'
  const reasons = new Set<string>()
  for (const line of message.split('\n\n')[0].split('\n')) {
    const match = /^  - ([\w.\-]+): (.+)$/.exec(line)
    if (!match) continue
    const path = fieldPath(tool.parameters, match[1])
    const type = /^expected (integer|number|array|object|boolean|string)\b/.exec(match[2])
    const cause = match[2] === 'missing' ? '缺少必填字段'
      : match[2] === 'unknown field' ? '含有未声明的字段'
      : type ? '要求 ' + type[1] : '不符合工具定义'
    reasons.add([path, cause].filter(Boolean).join(' '))
  }
  const required = tool.parameters.required
  if (reasons.size === 0 && Array.isArray(required) && required.length)
    reasons.add('必填字段为 ' + required.join('、'))
  return tool.name + ' 未执行，' + ([...reasons].join('，') || '请按工具定义检查参数格式') + '。'
}
