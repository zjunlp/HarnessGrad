import { CliError, query, runPath } from './cli-client.ts'
import { readFile } from 'node:fs/promises'
import { json } from 'node:stream/consumers'
import type { ComponentLicense, ComponentUse, RegistryList } from './registry-contract.ts'

type Options = {
  'catalog-id'?: string
  name?: string
  key?: string
  project?: string
  target?: string
  input?: string
  basis?: string
  uses?: string
}

const labels: Record<ComponentUse, string> = {
  trial: '隔离试用', self: '本人选用或下载', project: '项目共享', public: '公开发布',
}
const describe = (uses: ComponentUse[]) => uses.map(use => labels[use]).join('、') || '无'

export async function componentLicense(runId: string | undefined, options: Options) {
  const { 'catalog-id': catalogId, name, key, project, input, basis } = options
  let target = options.target
  const writing = input !== undefined || target !== undefined || basis !== undefined || options.uses !== undefined
  const params = new URLSearchParams()
  if ([name, catalogId, runId, key, project].some(value => value !== undefined && !value.trim()))
    throw new CliError('请提供非空的运行、组件或项目标识。')
  if (runId) {
    runPath(runId)
    if (key || project || Boolean(name) === Boolean(catalogId))
      throw new CliError('运行中的组件请用 --catalog-id 或 --name 指定一个版本。')
    params.set('runId', runId)
    if (catalogId) params.set('catalogId', catalogId)
    else params.set('name', name!)
  } else {
    if (name || catalogId || (writing && !key)) throw new CliError('请指定运行编号，或用 --key 指定库中版本。')
    if (project) params.set('projectId', project)
    if (!key) {
      const data = await query<RegistryList>('/library' + (project ? '?' + params : ''))
      const message = data.entries.map(entry =>
        [entry.name, entry.version, entry.scope, entry.state, entry.source, '--key ' + entry.key].join('  '),
      ).join('\n') || '没有库内版本。'
      return { data, message }
    }
    params.set('key', key)
  }
  const path = '/component-license?' + params
  if (writing) {
    if (input !== undefined) {
      if (target !== undefined) throw new CliError('请用 --input 或 --target 指定一份已核对的记录。')
      try {
        const reviewed = input === '-' ? await json(process.stdin) : JSON.parse(await readFile(input, 'utf8'))
        target = reviewed.target
      } catch {
        throw new CliError('无法读取已核对的许可记录，请提供 component-license --json 的输出。')
      }
    }
    if (typeof target !== 'string' || !/^[a-f0-9]{64}$/.test(target) ||
        (basis !== undefined && !basis.trim()) || !options.uses)
      throw new CliError('请用 --input 提供已核对的许可记录，并用 --uses 列出完整用途。未附许可文件时还需提供 --basis。')
    const uses = options.uses === 'none' ? [] : options.uses.split(',').map(use => use.trim())
    if (uses.some(use => !Object.hasOwn(labels, use)) || new Set(uses).size !== uses.length)
      throw new CliError('请用逗号分隔 trial、self、project、public 中的适用项，或用 none 禁止试用。')
    await query(path, { target, basis: basis?.trim(), uses })
  }
  const data = await query<ComponentLicense>(path).catch(error => {
    if (writing) throw new CliError('已登记，未能刷新当前用途。请重新查询该组件。')
    throw error
  })
  if (writing && data.target !== target) throw new CliError('已登记，但组件版本已变化，请重新查询。')
  const { origin, declarations, notices, review } = data
  const message = [
    writing && '已登记。以下为重新查询的当前记录。',
    '来源  ' + (origin.source ?? origin.id),
    '版本  ' + (origin.upstreamVersion ?? origin.version),
    '组件 SHA-256  ' + data.sha256,
    ...Object.entries(declarations).map(([name, value]) => '原始声明  ' + name + '\n' + value),
    ...Object.entries(notices).map(([name, value]) => '条款文件  ' + name + '\n' + value),
    !Object.keys(notices).length && '此版本未附许可文件。',
    data.restrictedUses.length > 0 && '明确受限用途  ' + describe(data.restrictedUses),
    data.canReview && !review && '许可待核实，尚未登记依据。',
    review && '登记依据  ' + review.basis,
    review && '登记用途  ' + describe(review.uses),
    '当前组件许可范围  ' + describe(data.allowedUses),
    data.attachedTerms?.length && '可引用条款  ' + data.attachedTerms.join('、'),
    data.canReview && '用 --json 保存本次核对结果，登记时通过 --input 文件名 引用。',
    data.canReview ? '核对标识  --target ' + data.target : '此版本不接受补录。',
    runId && '查看整包最新操作许可  show ' + runId,
  ].filter(Boolean).join('\n')
  return { data, message }
}
