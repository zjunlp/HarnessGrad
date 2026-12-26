import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { simulationSandbox } from './simulation-worker.ts'
import { sha256 } from './store.ts'

export interface RoboCasaResources {
  python: string
  dataset: string
  bridge: string
  launcher?: string
}

export const roboCasa = {
  cameras: ['video.robot0_agentview_left', 'video.robot0_agentview_right', 'video.robot0_eye_in_hand'] as const,
  maxBatch: 32,
  runtime: () => roboCasaRuntime({
    python: process.env.HG_ROBOCASA_PYTHON ?? '',
    dataset: process.env.HG_DATA_ROBOCASA365 ?? '',
    bridge: process.env.HG_ROBOCASA_BRIDGE ?? '',
  }),
}

export function roboCasaRuntime({ python, dataset, bridge, launcher }: RoboCasaResources) {
  if (!python || !isAbsolute(dataset) || !isAbsolute(bridge)) throw new Error('请提供仿真虚拟环境解释器、桥接目录和数据目录的绝对路径。')
  const prepared = join(dataset, 'prepared-v1')
  const mesa = join(dataset, 'native/libOSMesa.so.8')
  const worker = fileURLToPath(new URL('./simulation.py', import.meta.url))
  const files = ['simulator.py', 'protocol.py', 'bundle.py', 'archives.json', 'tasks.json']
  const hash = (path: string) => sha256(readFileSync(path))
  const sandbox = simulationSandbox(worker, python, [
    [prepared, '/prepared'], [mesa, '/libOSMesa.so.8'],
    ...files.map((name): [string, string] => [join(bridge, name), '/bridge/' + name]),
  ], launcher)
  return {
    ...sandbox,
    identity: {
      ...sandbox.identity, renderer: hash(mesa), preparation: hash(join(prepared, 'prepared.json')),
      bridge: files.map(file => hash(join(bridge, file))),
    },
  }
}
