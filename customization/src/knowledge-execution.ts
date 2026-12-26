import { createHash, randomUUID } from 'node:crypto'
import type { Run } from '../contract.ts'
import { analysisTool } from './analysis-tool.ts'
import type { MethodFailure, MethodReceipt } from './knowledge-contract.ts'
import { KnowledgeError, type knowledgeStore } from './knowledge-store.ts'

export type MethodHost = Pick<Parameters<typeof analysisTool>[0], 'signal' | 'onActivity'>
export type MethodTrial = { trial: string; expected: string; reference?: string }

const errors: Record<MethodFailure, string> = {
  timeout: '方法执行超时，请缩小计算范围或核对时限。',
  sandbox: '方法隔离环境未能启动，请检查运行配置。',
  output_limit: '方法输出超限，结果已截断。请减少打印内容。',
  encoding: '方法输出不是完整的 UTF-8 文本，请检查输出编码。',
  execution: '方法执行失败，请检查脚本及内存使用。',
  withheld: '方法输出含受保护内容，无法披露或用于核对。',
}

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
    return { id, version, ok: true, result: 'referenced' }
  }
  if (!host) throw new KnowledgeError(409, '当前会话未配置隔离执行环境。')
  const generation = store.generation(run, id, version)
  host.signal.throwIfAborted()
  const rootRevoked = !test && store.rootRevoked(run)
  if (rootRevoked && (run.trial || run.reference))
    throw new KnowledgeError(403, '研发基础材料已被撤权，已阻止将其传入方法脚本。')
  const trial = (test ? test.trial : rootRevoked ? '' : run.trial) ?? ''
  const reference = (test ? test.reference : rootRevoked ? '' : run.reference) ?? ''
  function publicInputs() {
    const visible = store.projectText(run)
    if ([trial, reference, test?.expected].some((field) => field && !visible(field)))
      throw new KnowledgeError(400, '方法只能使用公开、安全的输入。')
    return visible
  }
  publicInputs()

  // No credentials, expected values, evaluation objects, downloaded files or
  // mutable directories are passed to the stored program. Use the same sandbox
  // as analyze_python. Authorization is checked both before and after the call.
  let failure: MethodFailure | undefined
  const sandbox = analysisTool({
    signal: host.signal,
    systemPython: true,
    strictOutput: true,
    onFailure(reason) { failure = reason === 'unavailable' ? 'withheld' : reason },
    onActivity: host.onActivity,
    trial,
    reference,
  })
  let output: { ok: boolean; stdout?: string; stderr?: string }
  try {
    output = await sandbox.execute({ code: item.script }) as typeof output
  } catch {
    // Configuration or launch can fail before the sandbox returns a status.
    // Do not expose host diagnostics or turn cancellation into a failed test.
    host.signal.throwIfAborted()
    failure ??= 'sandbox'
    output = { ok: false }
  }
  host.signal.throwIfAborted()
  const visible = publicInputs()
  const stdout = output.stdout ?? ''
  if (!output.ok) failure ??= 'execution'
  else if (!test && store.rootRevoked(run)) failure = 'withheld'
  else if (stdout.trim() && !visible(stdout)) failure = 'withheld'
  const result =
    failure
      ? 'error'
      : !test
        ? 'completed'
        : stdout === test.expected || stdout === test.expected + '\n'
          ? 'pass'
          : 'mismatch'
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([trial, reference, test?.expected]))
    .digest('hex')
  // Use an opaque identifier. Never expose a digest of a guessable example,
  // a traceback, a partial result or the contents of the diagnostic stream.
  const receipt: MethodReceipt = {
    observationId: randomUUID(),
    ...(failure && { failure }),
    ...(failure === 'output_limit' && { truncated: true }),
    ...(!failure && output.stderr?.trim() && { warning: true }),
  }
  store.finish(run, id, version, { operation: test ? 'test' : 'apply', result, fingerprint, receipt }, generation)
  if (failure) return { id, version, ...receipt, ok: false, result, error: errors[failure] }
  return {
    id, version, ...receipt,
    ok: result !== 'mismatch',
    result,
    stdout,
    ...(result === 'mismatch' && { error: '试用输出与预期不同，请核对示例和方法。' }),
  }
}
