import { privateContent } from './planner-data.ts'

export interface SkillPlan {
  name: string
  markdown: string
  summary: string
  trial: string
}

export function skillMarkdown(name: string, description: string, body: string) {
  // Agent Skills naming and description limits. Own the YAML boundary so a
  // model cannot submit other metadata or choose a path outside its skill.
  if (
    name.length > 64 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ||
    description.length > 1024 ||
    /[\r\n\u0085\u2028\u2029]/.test(description) ||
    /^---\s*(?:\r?\n|$)/.test(body.trim())
  ) {
    throw new Error('技能格式无效。')
  }
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description.trim())}\n---\n\n${body.trim()}\n`
}

export function createSubmissionTool(generateTrial: boolean, apiKey: string) {
  const fields = {
    name: { type: 'string', description: '以单个短横线分隔小写英文字母或数字，最多 64 个字符。' },
    description: { type: 'string', description: '一句话说明什么情况下使用技能及其作用。' },
    body: { type: 'string', description: '可独立使用的技能 Markdown 正文，不含文件头。' },
    summary: { type: 'string', description: '面向用户的简短摘要。' },
    ...(generateTrial
      ? { trial: { type: 'string', description: '只含用户问题与具体原始材料的试用输入。' } }
      : {}),
  }
  let plan: SkillPlan | undefined
  const tool = {
    name: 'submit_skill',
    label: '提交技能',
    description: '提交一份完整的纯文本技能。',
    parameters: {
      type: 'object',
      properties: fields,
      required: Object.keys(fields),
      additionalProperties: false,
    },
    async execute(_id: string, args: Record<string, string>) {
      for (const key of Object.keys(fields)) {
        const value = args[key]
        if (typeof value !== 'string' || !value.trim() || privateContent(value, apiKey)) {
          throw new Error('提交内容无效。')
        }
      }
      const { name, description, body, summary } = args
      plan = { name, markdown: skillMarkdown(name, description, body), summary: summary.trim(), trial: generateTrial ? args.trial : '' }
      return { content: [{ type: 'text', text: '已提交。' }], details: {} }
    },
  }
  return {
    tool,
    get plan() {
      return plan
    },
  }
}
