import { publicRef } from './public-trial-fixture.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { componentDigest } from '../src/components.ts'
import { digest } from '../src/execution.ts'
import { Records } from '../src/records.ts'
import { exchangeText, shareableReply, publicReviewData, page } from '../src/cooperation-review.ts'
import type { Run } from '../contract.ts'
import { collaborate } from '../src/cooperation.ts'

test('public review identifies the tested baseline, excludes metadata and rejects a stale snapshot', () => {
  const baseline = [{ name: 'route', markdown: 'initial rules', summary: 'private note',
    files: { 'scripts/select.py': 'print(1)' }, origin: { id: 'private source', version: '1' } }]
  const run = {
    baselineId: 'installed', attempts: [{ skills: [{ name: 'route', markdown: 'candidate rules' }] }],
    executionHistory: [{ id: 'original', side: 'original', revision: 1, scope: 'development',
      status: 'completed', components: digest(baseline.map(componentDigest)) }],
  } as unknown as Run
  const original = JSON.parse(publicReviewData(run, 0, undefined, baseline))
  const both = JSON.parse(publicReviewData(run, 1, undefined, baseline))
  assert.equal(original.components[0].files['scripts/select.py'], 'print(1)')
  assert.deepEqual(both.baselineComponents, original.components)
  assert.equal(both.components[0].markdown, 'candidate rules')
  assert.doesNotMatch(JSON.stringify(both), /private/)
  baseline[0].markdown = 'drifted'
  assert.equal(JSON.parse(publicReviewData(run, 0, undefined, baseline)).baselineUnavailable, true)
  assert.doesNotMatch(publicReviewData(run, 1, undefined, baseline), /drifted/)
  assert.equal(JSON.parse(publicReviewData(run, 0)).baselineUnavailable, true)
})

for (const wireApi of ['openai-completions', 'openai-responses'] as const)
  for (const mode of ['normal', 'pause', 'redeliver', 'withdraw', 'overlap', 'long reply', 'long reply early finish',
    'long reply resume', 'long reply resume restricted'])
    test(
      wireApi + ' public review and delivery ' + mode,
      { skip: !process.env.HG_CUSTOMIZATION_PI_BIN, timeout: 30000 },
      async t => {
        const search = mode === 'normal' && wireApi === 'openai-responses'
        if (search) {
          const previous = ['HG_CUSTOMIZATION_SEARCH_PROVIDER', 'HG_CUSTOMIZATION_RESEARCH'] as const
          for (const key of previous) {
            const before = process.env[key]
            t.after(() => {
              if (before === undefined) delete process.env[key]
              else process.env[key] = before
            })
          }
          process.env.HG_CUSTOMIZATION_SEARCH_PROVIDER = 'native'
          delete process.env.HG_CUSTOMIZATION_RESEARCH
        }
        const directory = await mkdtemp(join(tmpdir(), 'hg-review-'))
        let done = false,
          paused = false,
          main = 0,
          peer = 0,
          improved = false
        const controller = new AbortController()
        const records = new Records(':memory:')
        const resumePeer = mode.startsWith('long reply resume')
        const restricted = mode.endsWith('restricted')
        const receipt =
          'first reply' +
          (mode === 'redeliver'
            ? ' report.json'
            : mode.startsWith('long reply')
              ? 'x'.repeat(5988) + '💡last-page-marker'
              : '')
        const events: string[] = []
        const run = {
          id: 'fixture',
          goal: 'fixture', goalAllowOutboundSearch: true,
          validation: { prompt: 'sealed-private-keyword' },
          comparisons: [],
          attempts: [],
          activities: [],
          collaboration: { exchanges: [] },
        } as unknown as Run
        if (mode === 'normal') run.baselineId = 'installed'
        if (mode === 'withdraw') run.comparisons = [{ kind: 'development', publicCase: publicRef(), source: 'user',
          check: { prompt: 'withdrawn-marker', label: 'sample', purpose: 'read', expected: 'ok', match: 'exact' } }]
        if (mode === 'redeliver') Object.assign(run, layout())
        if (mode === 'overlap') {
          run.goal = 'Check the last file and confirm it is consistent.'
          run.validation!.expected = 'consistent'
        }
        let notify: ((notice: import('../src/planner-checkpoint.ts').PlannerNotice) => void) | undefined
        const server = createServer(async (req, res) => {
          const body = (await json(req)) as {
            model: string
            tools: { function?: { name: string }; name: string; type: string }[]
            messages?: unknown[]
            input?: unknown[]
          }
          const names = body.tools.map((t) => t.function?.name ?? t.name)
          const isPeer = names.includes('read_review_material')
          if (search && body.tools.some(t => t.type.startsWith('web_search')))
            events.push(names.includes('finish') && !isPeer ? 'author search' : 'leak')
          const transcript = JSON.stringify(body.messages ?? body.input)
          if (transcript.includes('sealed-private-keyword') || (isPeer && names.includes('finish'))) events.push('leak')
          if (isPeer && transcript.includes('different-thread')) events.push('leak')
          if (mode === 'withdraw') {
            if (transcript.includes('withdrawn-marker')) events.push(paused ? 'leak' : 'initial-material')
            if (!paused && !isPeer && main === 2) {
              paused = true
              controller.abort()
              return
            }
          }
          if (mode === 'redeliver' && !paused && !isPeer && main === 1 && transcript.includes('first reply report.json')) {
            paused = true
            controller.abort()
            return
          }
          if (!paused && isPeer && (mode === 'pause' || (resumePeer && peer === 2))) {
            paused = true
            controller.abort()
            return
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          const chat = (delta: unknown, finish_reason: string | null = null) =>
            res.write(
              'data: ' +
                JSON.stringify({
                  id: 'synthetic',
                  object: 'chat.completion.chunk',
                  model: body.model,
                  choices: [{ index: 0, delta, finish_reason }],
                }) +
                '\n\n',
            )
          let ix = 0
          const emit = (type: string, fields: object) =>
            res.write(
              'event: ' + type + '\ndata: ' + JSON.stringify({ type, sequence_number: ix++, ...fields }) + '\n\n',
            )
          const rid = 'req' + main + '_' + peer
          const start = {
            id: 'resp_' + rid,
            object: 'response',
            model: body.model,
            output: [],
            status: 'in_progress',
            created_at: 1760000000,
          }
          function push(
            delta: {
              role?: string
              content?: string
              tool_calls?: { id: string; function: object; index: number; type: string }[]
            },
            reason?: string,
          ) {
            if (wireApi === 'openai-completions') return chat(delta, reason)
            if (delta.role) return emit('response.created', { response: start })
            if (reason) return
            const tool = delta.tool_calls?.[0]
            const item = tool
              ? { id: 'fc_' + rid, call_id: tool.id, type: 'function_call', ...tool.function, status: 'completed' }
              : {
                  id: 'msg_' + rid,
                  role: 'assistant',
                  type: 'message',
                  content: [{ type: 'output_text', text: delta.content, annotations: [] }],
                  status: 'completed',
                }
            emit('response.output_item.added', {
              output_index: 0,
              item: { ...item, arguments: '', content: [], status: 'in_progress' },
            })
            if (delta.content) {
              emit('response.content_part.added', {
                output_index: 0,
                content_index: 0,
                part: { type: 'output_text', text: '', annotations: [] },
              })
              emit('response.output_text.delta', { output_index: 0, content_index: 0, delta: delta.content })
            }
            emit('response.output_item.done', { output_index: 0, item })
            emit('response.completed', {
              response: {
                ...start,
                status: 'completed',
                output: [item],
                usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
              },
            })
          }
          push({ role: 'assistant' })
          const call = (name: string, args = {}) => {
            push({
              tool_calls: [
                {
                  id: 'call_' + main + '_' + peer,
                  index: 0,
                  type: 'function',
                  function: { name, arguments: JSON.stringify(args) },
                },
              ],
            })
            push({}, 'tool_calls')
          }
          if (isPeer) {
            ++peer
            if (peer === 1) call('read_review_material')
            else if (resumePeer && peer === 3) {
              if (paused && transcript.includes('first reply') && transcript.includes('second question') &&
                  !transcript.includes('last-page-marker')) events.push('continuity')
              if (names.some(n => ['finish', 'propose_candidate', 'prepare_trial'].includes(n))) events.push('leak')
              call('read_review_material', { listReviews: true })
            } else if (resumePeer && peer === 4) {
              const list = JSON.stringify((body.messages ?? body.input)!.at(-1))
              if (list.includes('first question') && !list.includes('second question')) events.push('listed')
              // A later reservation may repeat public vocabulary. A withdrawn
              // grant, in contrast, must prevent the next page from opening.
              run.additionalValidations = [{ prompt: 'another input', expected: 'last-page-marker' }]
              if (restricted) run.collaboration!.exchanges[0].grants = ['withdrawn']
              call('read_review_material', { reviewId: run.collaboration!.exchanges[0].id, offset: 5999 })
            } else {
              if (resumePeer && peer === 5) {
                if (transcript.includes('💡last-page-marker')) events.push('recovered-tail')
                if (transcript.includes('没有该回复')) events.push('restricted')
              }
              if (peer === 2 && transcript.includes('verified initial implementation')) events.push('baseline')
              if (peer === 3 && transcript.includes('second question') && transcript.includes('first reply'))
                events.push('continuity')
              push({
                content:
                  peer === 2
                    ? mode === 'overlap'
                      ? 'first reply consistent, check the last file'
                      : receipt
                    : 'second reply',
              })
              push({}, 'stop')
            }
          } else {
            if (
              mode === 'redeliver' &&
              main === 1 &&
              !transcript.includes('first reply') &&
              !events.includes('pending')
            ) {
              // A turn that was already running at shutdown can finish before
              // Pi places the restored input. It cannot seal over the reply.
              events.push('pending')
              call('finish')
              res.end('data: [DONE]\n\n')
              return
            }
            if (
              mode.startsWith('long reply') &&
              main === 1 &&
              transcript.includes('first reply') &&
              !transcript.includes('last-page-marker')
            ) {
              if (!events.includes('paging')) {
                events.push('paging')
                if (mode.endsWith('early finish')) call('finish')
                else call('read_review', { reviewId: run.collaboration!.exchanges[0]?.id, offset: 5999 })
                res.end('data: [DONE]\n\n')
                return
              }
            }
            ++main
            if (main === 1) call('request_review', { candidate: 0,
              question: mode === 'overlap' ? 'Is the last file consistent?' : 'first question' })
            else if (main === 2 && transcript.includes('first reply')) {
              if (
                mode !== 'overlap' ||
                (transcript.includes('first reply consistent, check the last file') &&
                  transcript.includes('Is the last file consistent?'))
              )
                call('save_note')
              else push({ content: 'missing context' })
            } else if (main === 3) {
              if (transcript.includes('job-one completed') && transcript.includes('job-two completed'))
                events.push('context')
              call('request_review', { candidate: 0, question: 'second question' })
            } else if (main === 4 && transcript.includes('second reply')) call('finish')
            else {
              push({ content: 'missing reply' })
              push({}, 'stop')
            }
          }
          res.end('data: [DONE]\n\n')
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        const address = server.address()
        assert.ok(address && typeof address !== 'string')
        const exec = (signal: AbortSignal) =>
          collaborate(
            {
              directory,
              run,
              baseline: [{ name: 'route', markdown: 'verified initial implementation', summary: 'test' }],
              records: (mode === 'redeliver' && paused) || mode === 'overlap' || mode === 'withdraw' || restricted ? records : undefined,
              log: (_, text) => events.push(text),
            },
            {
              model: {
                baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
                model: search ? 'gpt-6-luna' : 'glm-demo',
                apiKey: 'offline-test-credential',
                wireApi,
              },
              hostedSearch: search,
              context: { task: 'public' },
              subscribeNotices(send) {
                notify = send
                return () => {
                  notify = undefined
                }
              },
              instructions: 'Test public collaboration.',
              finish: 'finish',
              isDone: () => done,
              signal,
              tools: ['save_note', 'finish'].map((name) => ({
                name,
                description: name,
                parameters: { type: 'object', properties: {}, additionalProperties: false },
                async execute() {
                  if (name === 'save_note') {
                    improved = true
                    for (const id of ['job-one', 'job-two']) notify?.({ id, mode: 'followUp', text: id + ' completed' })
                  } else done = true
                  return { ok: true }
                },
              })),
            },
          )
        try {
          if (mode === 'pause' || mode === 'redeliver' || mode === 'withdraw' || resumePeer) {
            await assert.rejects(exec(controller.signal))
            assert.ok(paused)
            if (mode === 'withdraw') run.comparisons![0].error = 'withdrawn'
            if (resumePeer) run.collaboration!.exchanges.push({
              ...run.collaboration!.exchanges[0], id: '1/8/different-thread',
              question: 'different-thread-question', reply: 'different-thread-reply',
            })
          }
          await exec(AbortSignal.timeout(18000))
          if (mode.endsWith('early finish')) {
            // finishing without forced char-by-char paging of a long reply is allowed.
            assert.ok(done)
            assert.ok(events.includes('paging'))
            assert.equal(run.collaboration!.exchanges[0]?.reply, receipt)
            return
          }
          assert.ok(improved && done)
          assert.ok(run.collaboration!.exchanges.every((x) => x.reply))
          if (mode === 'withdraw') assert.ok(events.includes('initial-material'))
          else assert.ok(events.includes('context'))
          if (search) assert.ok(events.includes('author search'))
          assert.equal(main, 4)
          assert.equal(peer, resumePeer ? 5 : 3)
          if (resumePeer) {
            assert.ok(events.includes('listed'))
            assert.equal(events.includes('recovered-tail'), !restricted)
            assert.equal(events.includes('restricted'), restricted)
          }
          assert.equal(events.includes('baseline'), mode === 'normal')
          assert.ok(events.includes('continuity'))
          assert.ok(!events.includes('leak'))
          assert.ok(!events.includes('premature'))
          if (mode.startsWith('long reply')) assert.ok(events.includes('paging'))
          assert.deepEqual(
            run.collaboration!.exchanges.filter(x => x.id !== '1/8/different-thread').map((x) => x.reply),
            [mode === 'overlap' ? 'first reply consistent, check the last file' : receipt, 'second reply'],
          )
        } catch (error) {
          console.error({ events, main, peer })
          throw error
        } finally {
          records.close()
          server.closeAllConnections()
          server.close()
          await rm(directory, { force: true, recursive: true })
        }
      },
    )

function layout() {
  const deliverables = ['report.json']
  return {
    validation: {
      prompt: 'sealed-private-keyword',
      fileTask: { inputs: { 'orders.txt': 'reserved-1234' }, outputs: {}, deliverables },
    },
    comparisons: [
      {
        kind: 'development', publicCase: publicRef(),
        source: 'user',
        check: {
          prompt: 'public request',
          fileTask: { inputs: { 'orders.txt': 'public-4321' }, outputs: {}, deliverables },
        },
      },
    ],
  }
}

test('a shared filename is public, sealed files and hidden answer bodies stay private', () => {
  const run = { ...layout(), id: 'fixture', goal: 'fixture' } as unknown as Run
  const records = new Records(':memory:')
  const host = { run, records, directory: '', log: () => {} }
  try {
    assert.equal(exchangeText(host, 'offline', 'read report.json'), 'read report.json')
    const body = publicReviewData(run, 0)
    assert.match(body, /public-4321/)
    assert.doesNotMatch(body, /reserved-1234|sealed-private-keyword/)
    run.goal = 'Deliver the report'
    run.comparisons!.push({
      kind: 'validation',
      source: 'user',
      check: { label: 'sealed', purpose: 'sealed', match: 'exact', expected: 'hidden', ...run.validation! },
    })
    assert.equal(exchangeText(host, 'offline', 'read report.json'), 'read report.json')
    // Credentials are still rejected by exchangeText even without word-similarity redaction.
    assert.equal(exchangeText(host, 'secret-key-token', 'contains secret-key-token'), undefined)
    run.comparisons![0].error = 'withdrawn'
    assert.doesNotMatch(publicReviewData(run, 0), /public-4321|reserved-1234|sealed-private-keyword/)
    assert.equal(page('test', 5).isError, true)
  } finally {
    records.close()
  }
})

test('cooperation prose preserves authorized wording without word-similarity redaction while rejecting credentials and host paths', () => {
  const run = {
    ...layout(),
    id: 'fixture',
    goal: 'fixture',
    additionalValidations: [{ prompt: '1234-aux' }],
  } as unknown as Run
  const records = new Records(':memory:')
  const host = { run, records, directory: '', log: () => {} }
  try {
    const raw = 'input reserved-1234-aux, output reserved-1234. Recheck edge cases.'
    assert.equal(shareableReply(host, 'test-credential', raw), raw)
    assert.equal(exchangeText(host, 'test-credential', raw), raw)
    for (const text of [
      raw + ' test-credential',
      raw + ' /home/a',
      raw + ' Bearer abcdefghijk',
    ]) {
      assert.equal(shareableReply(host, 'test-credential', text), undefined)
      assert.equal(exchangeText(host, 'test-credential', text), undefined)
    }
    assert.equal(shareableReply(host, 'test-credential', 'safe response'), 'safe response')
  } finally {
    records.close()
  }
})
