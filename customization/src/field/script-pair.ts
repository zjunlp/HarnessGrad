import { isDeepStrictEqual } from 'node:util'
import type { ScriptBatch, ScriptRequest } from '../script-probe-contract.ts'

type Observed = ScriptBatch['results'][number]
type Entry = Pick<ScriptRequest, 'component' | 'path'>

function material({ component: _, path: __, ...input }: ScriptRequest) {
  return input
}

function observed(r: Observed | undefined) {
  if (!r) return { state: 'unobserved' }
  const timing = r.timing
  return {
    state: timing?.timedOut ? 'timeout' : r.ok ? 'completed' : 'error',
    extraFiles: r.extraArtifactCount, durationMs: timing?.durationMs, limitMs: timing?.limitMs, ready: timing?.sandboxReady,
  }
}

function complete(result: Observed | undefined, files: string[]) {
  return result?.ok && !result.truncated && !result.timing?.timedOut &&
    files.length > 0 && files.every(name =>
      Object.hasOwn(result.artifacts ?? {}, name) && typeof result.artifacts?.[name] === 'string')
}

// Never search for a favorable run with the same input. Compare exactly the
// replay source named by this batch. The caller verifies both receipts first.
export function scriptPair(batch: ScriptBatch, source: ScriptBatch | undefined, item?: number) {
  if (!source || source.index !== batch.replay || source.index >= batch.index ||
      source.variants.length !== batch.variants.length ||
      !source.variants.every((v, i) => isDeepStrictEqual(material(v.request), material(batch.variants[i].request)))) return {}
  return { comparison: {
    from: source.index, to: batch.index, fromSide: source.side, toSide: batch.side,
    meaning: '同一批脚本输入。仅比较本次观测和指定文本文件，未核实业务正确性或整次作答提速。超时只表示到观测结束仍未完成。',
    items: batch.variants.flatMap(({ request }, i) => {
      if (item !== undefined && item !== i + 1) return []
      const a = source.results[i], b = batch.results[i]
      const files = request.outputs ?? []
      const dependenciesEqual = a?.dependencySha256 && b?.dependencySha256
        ? a.dependencySha256 === b.dependencySha256 : undefined
      return [{
        item: i + 1, first: observed(a), replay: observed(b), dependenciesEqual,
        requestedText: complete(a, files) && complete(b, files)
          ? files.every(name => a.artifacts![name] === b.artifacts![name]) ? 'identical' : 'different'
          : 'unknown',
      }]
    }),
  } }
}

// A same-path entry is a callable option, not a claim that the interfaces
// are equivalent. Never schedule another invocation on the reviewer's behalf.
export function scriptActions(batch: ScriptBatch, otherEntries: Entry[]) {
  const { index, side, component, path } = batch
  const other = side === 'original' ? 'candidate' : 'original'
  const sameEntry = otherEntries.some(e => e.component === component && e.path === path)
  return { actions: {
    read: { read: index },
    ...(!batch.replay && sameEntry && { replayOther: { replay: index, side: other, component, path } }),
  } }
}
