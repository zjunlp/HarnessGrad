import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { Skill } from '../contract.ts'
import type { DeliveryReport } from '../src/delivery-contract.ts'
import { example, type Runtime } from '../src/config.ts'
import { designTool } from '../src/designer.ts'
import type { Engines } from '../src/experiment.ts'

export const demoSkill: Skill = {
  name: 'order-router',
  kind: 'skill',
  summary: 'Route orders',
  markdown: '---\nname: order-router\ndescription: Route orders.\n---\nRoute orders cleanly.\n',
}

export function makeRuntime(overrides: Partial<Runtime> = {}): Runtime {
  const model = {
    model: 'offline-model',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'fixture-secret-key-9999',
    wireApi: 'openai-responses' as const,
    thinkingLevel: 'default' as const,
  }
  return {
    planner: model,
    actor: model,
    modelRoute: 'offline-route',
    status: {
      mode: 'offline',
      available: true,
      planner: model.model,
      actor: model.model,
      example,
      harnesses: [
        { id: 'codex', versions: ['1.0.0'], wireApis: ['openai-responses'] },
        { id: 'deepseek-harness', versions: ['2.0.0'], wireApis: ['openai-completions', 'openai-responses'] },
      ],
    },
    ...overrides,
  }
}

export function makeEngines(overrides: Partial<Engines> = {}): Engines {
  const unexpected = async (): Promise<never> => assert.fail('unexpected engine call')
  return {
    designTool,
    designChecks: unexpected,
    createTask: unexpected,
    reviewTask: async () => ({ status: 'accept', reason: 'checked' }),
    session: async ({ signal }) =>
      new Promise<void>((_, reject) => {
        if (signal.aborted) return reject(signal.reason)
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
    grade: async ({ outputs, check }) =>
      outputs.map((output) => ({ status: output === check.expected ? 'pass' : 'fail', reason: 'exact' })),
    actors: {
      codex: {
        answer: async ({ prompt, skills }) => ({
          output: skills?.length ? prompt + ' OK' : 'OLD',
          skillRead: Boolean(skills?.length),
        }),
        verify: Object.assign(async () => {}, { verifyRemoved: async () => {} }),
      },
    },
    ...overrides,
  }
}

export function tempDir(t: TestContext, prefix = 'hg-flow-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function passingDeliveryReport(sha: string): DeliveryReport {
  const pass = { status: 'pass' as const, detail: 'ok' }
  return {
    archiveSha256: sha,
    format: 'lightweight',
    target: { harness: 'codex', version: '1.0.0', platform: 'linux', arch: 'x64' },
    formats: [],
    entries: [],
    build: pass,
    install: pass,
    terminal: pass,
    permissions: pass,
    tools: pass,
    task: pass,
    remove: pass,
  }
}
