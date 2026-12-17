import { createHash } from 'node:crypto'
import type { Run } from '../contract.ts'
import { analysisTool } from './analysis-tool.ts'
import { KnowledgeError, type knowledgeStore } from './knowledge-store.ts'

export type MethodHost = Pick<Parameters<typeof analysisTool>[0], 'signal' | 'onActivity'>
export type MethodTrial = { trial: string; expected: string; reference?: string }

export async function useMethod(
  store: ReturnType<typeof knowledgeStore>,
  run: Run,
  id: string,
  version: number,
  host?: MethodHost,
  test?: MethodTrial,
) {
  const item = store.ready(run, id, version, !!test)
  if (!item.script) {
    store.finish(run, id, version)
    return { ok: true, result: 'referenced' }
  }
  if (!host) throw new KnowledgeError(409, '当前会话未配置隔离执行环境。')
  const generation = store.generation(run, id, version)
  host.signal.throwIfAborted()
  const trial = (test ? test.trial : run.trial) ?? ''
  const reference = (test ? test.reference : run.reference) ?? ''
  const visible = store.projectText(run)
  if ([trial, reference, test?.expected].some((field) => field && !visible(field)))
    throw new KnowledgeError(400, '方法只能使用公开、安全的输入。')

  // No credentials, expected values, evaluation objects, downloaded files or
  // mutable directories are passed to the stored program. Use the same sandbox
  // as analyze_python. Authorization is checked both before and after the call.
  const sandbox = analysisTool({
    signal: host.signal,
    systemPython: true,
    onActivity: host.onActivity,
    trial,
    reference,
  })
  const output = (await sandbox.execute({ code: item.script })) as { ok: boolean; stdout?: string }
  host.signal.throwIfAborted()
  const stdout = output.stdout ?? ''
  const result =
    !output.ok || (stdout.trim() && !store.projectText(run)(stdout))
      ? 'error'
      : !test
        ? 'completed'
        : stdout === test.expected || stdout === test.expected + '\n'
          ? 'pass'
          : 'mismatch'
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([trial, reference, test?.expected]))
    .digest('hex')
  store.finish(run, id, version, { operation: test ? 'test' : 'apply', result, fingerprint }, generation)
  if (result === 'error')
    return { ok: false, result, error: '隔离执行失败或输出含受保护内容。请检查方法脚本和执行环境。' }
  return {
    ok: result !== 'mismatch',
    result,
    stdout,
    ...(result === 'mismatch' && { error: '试用输出与预期不同，请核对示例和方法。' }),
  }
}
