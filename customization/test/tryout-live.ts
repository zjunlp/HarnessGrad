import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { answerAdapters } from '../src/answer-adapters.ts'
import { api } from '../src/api.ts'
import { Records } from '../src/records.ts'
import { runDatabase } from '../src/state-paths.ts'
import { Workflow } from '../src/workflow.ts'
import { nativeWorkbench } from './workbench-live.ts'

// A real, isolated Console API. The answer model is a loopback fixture
// and invoking a planner or grader during a tryout is always a test error.
export async function tryoutApp(t: TestContext, respond: (res: ServerResponse, index: number) => void) {
  const { runtime, run, archive, digest, requests } = await nativeWorkbench(t, 'pi', respond)
  const env = process.env
  const home = mkdtempSync(join(tmpdir(), 'hg-tryout-'))
  process.env = { ...env, HG_CUSTOMIZATION_DIR: home }
  const records = new Records(join(home, runDatabase))
  const id = run.id = randomUUID()
  const path = '/api/customization/runs/' + id
  run.downloadUrl = path + '/download'
  run.validation = { prompt: 'private-validation-case' }
  run.fileTask = { inputs: { 'old.txt': 'old-attachment' }, outputs: {},
    service: { routes: [{ method: 'POST', path: '/old', response: 'old-service' }] } }
  records.put(run, archive)
  const unexpected = (): never => { throw new Error('Unexpected planning or evaluation request') }
  const flow = new Workflow(runtime, records, {
    designChecks: unexpected, grade: unexpected, designTool: unexpected, session: unexpected, createTask: unexpected,
    reviewTask: unexpected, actors: answerAdapters,
  })
  let app = api(flow)
  t.after(async () => {
    await app.close()
    await flow.close()
    records.close()
    process.env = env
    rmSync(home, { recursive: true, force: true })
  })
  return {
    get app() { return app },
    async restart() { await app.close(); app = api(flow) },
    home, requests, id, path: path + '/tryout', digest, records, runtime,
  }
}
