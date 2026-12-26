import { hash } from 'node:crypto'
import { modelJSON } from './planner-data.ts'
import type { ModelBody } from './native-search.ts'

const pagedSourceTools = new Set([
  'inspect_records',
  'submit_assessment',
  'recompute_records',
  'read_calculation',
])
const sha256Hex = /^[a-f0-9]{64}$/i

type ByteRange = [number, number]
type ByteChunk = { start: number; end: number; data: Buffer }
type PagedDeliveryState = {
  resultRef: string
  sha256: string
  bytes: number
  ranges: ByteRange[]
  chunks: ByteChunk[]
}

function mergeRanges(ranges: ByteRange[]): ByteRange[] {
  if (!ranges.length) return []
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: ByteRange[] = [[sorted[0][0], sorted[0][1]]]
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i]
    const last = merged[merged.length - 1]
    if (start <= last[1]) {
      if (end > last[1]) last[1] = end
    } else {
      merged.push([start, end])
    }
  }
  return merged
}

function chunksConsistent(existing: ByteChunk[], incoming: ByteChunk): boolean {
  for (const chunk of existing) {
    const overlapStart = Math.max(chunk.start, incoming.start)
    const overlapEnd = Math.min(chunk.end, incoming.end)
    if (overlapStart >= overlapEnd) continue
    const a = chunk.data.subarray(overlapStart - chunk.start, overlapEnd - chunk.start)
    const b = incoming.data.subarray(overlapStart - incoming.start, overlapEnd - incoming.start)
    if (!a.equals(b)) return false
  }
  return true
}

function assembleRange(chunks: ByteChunk[], start: number, end: number): Buffer {
  const out = Buffer.alloc(end - start)
  for (const chunk of chunks) {
    const segStart = Math.max(chunk.start, start)
    const segEnd = Math.min(chunk.end, end)
    if (segStart >= segEnd) continue
    chunk.data.copy(out, segStart - start, segStart - chunk.start, segEnd - chunk.start)
  }
  return out
}

function readBalancedObject(text: string, start: number): { end: number; raw: string } | undefined {
  if (text[start] !== '{') return
  let depth = 0
  let inString = false
  let escape = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escape) {
        escape = false
      } else if (ch === '\\') {
        escape = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) return { end: i + 1, raw: text.slice(start, i + 1) }
    }
  }
  return undefined
}

// A host call can complete without returning any of its data to Pi. A
// script can fail, filter records, or produce a truncated result. Keep
// private per-session receipts only for the actual serialized records,
// supporting sequential reads, jump-reads, search hits, and byte-range proofs.
export class ToolDelivery {
  private connected = false
  private readonly seen = new Set<string>()
  private readonly staged = new Set<string>()
  private readonly records = new Map<string, () => void>()
  private readonly pages = new Map<string, PagedDeliveryState>()
  private readonly latestShaByRef = new Map<string, string>()
  private incoming: string[] = []
  private incomingPagedOnly: string[] = []

  expect(record: unknown, delivered: () => void) {
    // Direct in-process readers receive the returned object synchronously.
    // Pi connects via its first (pre-tool) relay request.
    if (!this.connected) return delivered()
    this.records.set(hash('sha256', modelJSON(record)), delivered)
  }

  deliveredRanges(ref: string, sha256?: string): ByteRange[] {
    const targetSha = sha256 ?? this.latestShaByRef.get(ref)
    if (!targetSha) return []
    const state = this.pages.get(`${ref}:${targetSha}`)
    return state ? state.ranges.map(([start, end]) => [start, end]) : []
  }

  stage(body: ModelBody) {
    this.connected = true
    this.staged.clear()
    this.incoming = []
    this.incomingPagedOnly = []
    const items = body.input ?? body.messages
    if (!Array.isArray(items)) return
    for (const item of items) {
      const chat = item.role === 'tool'
      if (!chat && item.type !== 'function_call_output') continue
      const id = chat ? item.tool_call_id : item.call_id
      if (typeof id !== 'string' || this.seen.has(id) || this.staged.has(id)) continue
      const texts: string[] = []
      const output = chat ? item.content : item.output
      if (typeof output === 'string') texts.push(output)
      else if (Array.isArray(output)) {
        for (const part of output) if (typeof part?.text === 'string') texts.push(part.text)
      }
      if (!this.records.size) {
        this.seen.add(id)
        for (const text of texts) {
          if (text.includes('"resultRef"') && text.includes('"content"')) {
            this.incomingPagedOnly.push(text)
          }
        }
        continue
      }
      this.staged.add(id)
      this.incoming.push(...texts)
    }
  }

  finish(completed: boolean) {
    const incoming = this.incoming
    const incomingPagedOnly = this.incomingPagedOnly
    this.incoming = []
    this.incomingPagedOnly = []
    // A failed transport can be retried with the original call IDs.
    if (completed) for (const id of this.staged) this.seen.add(id)
    this.staged.clear()
    if (!completed) return
    for (const text of incoming) {
      // Direct returns are compact JSON. Pi formats script results as
      // individual lines after its header. Require intact objects, not
      // fragments, console summaries or a mention of the citation.
      for (const line of text.split('\n')) this.match(line, true)
    }
    for (const text of incomingPagedOnly) {
      for (const line of text.split('\n')) this.match(line, false)
    }
    if (!this.records.size) {
      for (const state of this.pages.values()) state.chunks = []
    }
  }

  private creditCandidate(row: unknown): boolean {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false
    const record = row as Record<string, unknown>
    if (record.truncated === true) return false
    if (typeof record.cite !== 'string' && !Array.isArray(record.cites)) return false
    const key = hash('sha256', JSON.stringify(record))
    const handler = this.records.get(key)
    if (!handler) return false
    this.records.delete(key)
    handler()
    return true
  }

  private creditRowsFromParsed(page: unknown) {
    if (!page || typeof page !== 'object') return
    if (!Array.isArray(page) && (page as Record<string, unknown>).truncated === true) return
    const rows = Array.isArray((page as { records?: unknown }).records)
      ? ((page as { records: unknown[] }).records)
      : Array.isArray(page)
        ? page
        : [page]
    for (const row of rows) this.creditCandidate(row)
  }

  private matchEmbeddedRecords(slice: string) {
    if (!this.records.size) return
    if (!slice.includes('"cite"') && !slice.includes('"cites"')) return
    let i = 0
    while (i < slice.length && this.records.size) {
      const start = slice.indexOf('{', i)
      if (start < 0) break
      let nextNonSpace = start + 1
      while (nextNonSpace < slice.length && /\s/.test(slice[nextNonSpace])) nextNonSpace++
      if (slice[nextNonSpace] !== '"') {
        i = start + 1
        continue
      }
      const balanced = readBalancedObject(slice, start)
      if (!balanced) {
        i = start + 1
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(balanced.raw)
      } catch {
        i = start + 1
        continue
      }
      if (this.creditCandidate(parsed)) {
        i = balanced.end
      } else {
        i = start + 1
      }
    }
  }

  private match(line: string, creditDirect: boolean) {
    let page: Record<string, unknown>
    try {
      const parsed = JSON.parse(line)
      if (!parsed || typeof parsed !== 'object') return
      page = parsed as Record<string, unknown>
    } catch {
      return
    }
    // Truncated outputs never credit full record delivery.
    if (page.truncated === true) return

    if (creditDirect) {
      this.creditRowsFromParsed(page)
    }

    // read_tool_result pages contain sliced UTF-8 JSON content.
    // Track merged byte ranges per (resultRef, sha256) to support arbitrary-order
    // jump-reads and search hits alongside sequential pagination.
    if (
      typeof page.content !== 'string' ||
      typeof page.resultRef !== 'string' ||
      typeof page.sha256 !== 'string' ||
      !sha256Hex.test(page.sha256) ||
      typeof page.sourceTool !== 'string' ||
      !pagedSourceTools.has(page.sourceTool)
    ) {
      return
    }
    const { resultRef, content, offset, nextOffset, bytes, sha256 } = page
    if (
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof bytes !== 'number' ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      (nextOffset !== undefined && (typeof nextOffset !== 'number' || !Number.isSafeInteger(nextOffset)))
    ) {
      return
    }
    const data = Buffer.from(content, 'utf8')
    const end = offset + data.length
    if (end !== (nextOffset ?? bytes) || end > bytes) return
    if (bytes > 0 && end === offset) return

    const pageKey = `${resultRef}:${sha256}`
    let state = this.pages.get(pageKey)
    if (!state) {
      state = { resultRef, sha256, bytes, ranges: [], chunks: [] }
      this.pages.set(pageKey, state)
    } else if (state.bytes !== bytes) {
      return
    }

    const incomingChunk: ByteChunk = { start: offset, end, data }
    if (!chunksConsistent(state.chunks, incomingChunk)) return

    state.chunks.push(incomingChunk)
    state.ranges = mergeRanges([...state.ranges, [offset, end]])
    this.latestShaByRef.set(resultRef, sha256)

    if (!creditDirect || !this.records.size) return

    // If arbitrary-order/overlapping/sequential reads cover [0, bytes),
    // require full sha256 integrity before crediting any records from this payload.
    if (state.ranges.length === 1 && state.ranges[0][0] === 0 && state.ranges[0][1] === bytes) {
      const fullText = assembleRange(state.chunks, 0, bytes).toString('utf8')
      state.chunks = []
      if (hash('sha256', fullText) === sha256) {
        try {
          this.creditRowsFromParsed(JSON.parse(fullText))
        } catch {
          // Malformed full payload never credits delivery.
        }
      }
      return
    }

    // For partial/jump-read/find slices, credit any verifiable complete record
    // embedded in the contiguous merged range containing this slice.
    const enclosing = state.ranges.find(([rStart, rEnd]) => rStart <= offset && end <= rEnd)
    if (enclosing) {
      const mergedSlice = assembleRange(state.chunks, enclosing[0], enclosing[1]).toString('utf8')
      this.matchEmbeddedRecords(mergedSlice)
    }
  }
}
