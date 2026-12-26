import { lstatSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { roboCasa } from './robocasa.ts'
import { simulationSandbox } from './simulation-worker.ts'

interface Adapter {
  cameras?: readonly string[]
  maxBatch?: number
  runtime: () => ReturnType<typeof simulationSandbox>
}

// Discovery needs the protocol limits, never the worker or its resources.
const builtins = new Map<string, Adapter>([['robocasa', roboCasa]])

export function simulationBatchLimit(adapter: unknown, horizon: number) {
  const cap = typeof adapter === 'string' ? builtins.get(adapter)?.maxBatch : undefined
  return Math.min(horizon, cap ?? horizon)
}

export function simulationAdapter(id: unknown): Adapter {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id))
    throw new Error('请明确指定仿真适配器 adapter。')
  return builtins.get(id) ?? {
    runtime() {
      const dir = process.env.HG_CUSTOMIZATION_SIMULATORS
      if (!dir || !isAbsolute(dir)) throw new Error()
      const worker = join(dir, id + '.py')
      if (!lstatSync(worker).isFile()) throw new Error()
      return simulationSandbox(worker, process.env.HG_CUSTOMIZATION_SIMULATION_PYTHON)
    },
  }
}
