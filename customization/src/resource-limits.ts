import { constants as bufferLimits } from 'node:buffer'
import { getDefaultHighWaterMark } from 'node:stream'

export function customizationTimeoutMs() {
  const seconds = process.env.HG_CUSTOMIZATION_TIMEOUT_SECONDS?.trim()
  const timeoutMs = seconds ? Number(seconds) * 1000 : undefined
  // Node timers use signed 32-bit millisecond delays.
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1)
  )
    throw new Error('HG_CUSTOMIZATION_TIMEOUT_SECONDS 超出 Node 定时器的有效范围')
  return timeoutMs
}

const MiB = 1024 ** 2
function setting(name: string, fallback: number, max: number) {
  const key = 'HG_CUSTOMIZATION_ANALYSIS_' + name
  const value = process.env[key]?.trim()
  if (!value) return fallback
  const limit = Number(value)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) throw new Error(key + ' 需要有效的正整数。')
  return limit
}

export function analysisLimits(runtime: 'python' | 'node' = 'python') {
  // Match a single actor scratch mount. Budget four such regions for the
  // interpreter, decoded input, working data and results. No extra clock by
  // default: the caller supplies the overall deadline and cancellation signal.
  const maxMiB = Math.floor(Number.MAX_SAFE_INTEGER / MiB)
  const scratch = setting('SCRATCH_MIB', 64, maxMiB) * MiB
  // V8 reserves a larger address space at startup, as in the repository verifier.
  const memory = setting('MEMORY_MIB', runtime === 'node' ? 2048 : 256, maxMiB) * MiB
  const timeout = setting('TIMEOUT_MS', 0, 2 ** 31 - 1)
  // One binary stream buffer shared by stdout and stderr. Allow for worst-case
  // JSON escaping when this result is passed back to Pi.
  const output = setting(
    'OUTPUT_BYTES',
    getDefaultHighWaterMark(false),
    Math.floor(bufferLimits.MAX_STRING_LENGTH / 6),
  )
  return { scratch, memory, timeout, output }
}
