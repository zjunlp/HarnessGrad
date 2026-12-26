import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TaskProvider } from '../src/environments/component.ts'

// The tool records any input. The separate task check requires the actual SKU.
const inventory: TaskProvider = () => ({
  identity: 'inventory-log-v1',
  async open() {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'private-audit-'))
    const repo = join(root, 'repo')
    const entry = join(root, 'entry.json')
    await mkdir(repo)
    await writeFile(entry, JSON.stringify({ sku: 'SKU-A23' }))
    let recorded: unknown
    return {
      mounts: [{ source: repo, target: '/repo', writable: true }, { source: entry, target: '/tools/entry.json' }],
      instructions: '将 /tools/entry.json 复制到 /repo，再以其内容为参数登记商品。',
      tools: { record: '登记查询的商品编号。' },
      async invoke(_tool, input) {
        recorded = input
        return { saved: true }
      },
      async finish() {
        const ok = !!recorded && typeof recorded === 'object' && 'sku' in recorded && recorded.sku === 'SKU-A23'
        return { status: ok ? 'pass' : 'fail', reason: ok ? '商品登记正确。' : '没有登记正确的商品。' }
      },
      async close() { await rm(root, { recursive: true, force: true }) },
    }
  },
})
export default inventory
