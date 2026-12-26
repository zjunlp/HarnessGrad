import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { software } from './software.mjs'
import { browserTrials } from './browser.mjs'
import { simulation } from './simulation.mjs'

if (process.argv.length !== 3) throw new Error('Usage: node run.mjs <new output directory>')
const destination = resolve(process.argv[2])
mkdirSync(destination, { mode: 0o700 })
mkdirSync(join(destination, 'evidence'))
function save(name, data) {
  writeFileSync(join(destination, name), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
}

// Only the synthetic tasks here explicitly require every named condition.
// These labels compare measurement methods on known controls, not user recommendations.
function conjunction(checks) {
  const labels = Object.values(checks)
  if (labels.includes('fail')) return 'fail'
  return labels.includes('unknown') ? 'unknown' : 'pass'
}

const methods = {
  software: ['随附测试退出码为零', '与指定参考实现相同且测试未改'],
  browser: ['终态不变且已交各行正确', '终态不变且原始清单与各行都正确'],
  simulation: ['到时停在目标处', '到时停在目标处且全程零接触'],
}
function count(cases, key) {
  const results = { truePass: 0, trueFail: 0, falsePass: 0, falseFail: 0, unknown: 0, unsupported: 0 }
  for (const row of cases) {
    if (row[key] === 'unknown') results.unknown++
    else {
      // Keep decisions made in an evidence gap visible, including lucky guesses.
      if (row.expected === 'unknown') results.unsupported++
      const match = row[key] === row.truth ? 'true' : 'false'
      results[match + (row[key] === 'pass' ? 'Pass' : 'Fail')]++
    }
  }
  return results
}

const trials = []
const cases = []
const expectations = {}
const families = {}
for (const [family, run] of Object.entries({ software, browser: browserTrials, simulation })) {
  const start = performance.now()
  const rows = await run()
  const elapsedMs = Math.round(performance.now() - start)
  for (const row of rows) {
    const { evidence, expected, truth = expected, proxy, extraProxy, observations, ...trial } = row
    assert.equal(trial.family, family)
    assert.ok(!Object.hasOwn(expectations, trial.id))
    const observed = Object.fromEntries(observations.map(o => [o.check, o.outcome]))
    assert.equal(observations.length, Object.keys(expected).length)
    const ref = 'evidence/' + trial.id + '.json'
    save(ref, evidence)
    assert.deepEqual(observed, expected, trial.id)
    trials.push({ ...trial, observations: observations.map(o => ({ ...o, ref })) })
    expectations[trial.id] = { truth, expected }
    cases.push({
      id: trial.id, family, truth: conjunction(truth), expected: conjunction(expected),
      proxy, extraProxy, direct: conjunction(observed),
    })
  }
  const sameFamily = cases.filter(row => row.family === family)
  const [proxy, extraProxy] = methods[family]
  families[family] = {
    runs: rows.length, elapsedMs, proxy: { method: proxy, ...count(sameFamily, 'proxy') },
    extraProxy: { method: extraProxy, ...count(sameFamily, 'extraProxy') },
    direct: count(sameFamily, 'direct'),
  }
}
const sources = ['run.mjs', 'software.mjs', 'browser.mjs', 'simulation.mjs',
  '../../src/environments/task-browser.ts', '../../src/environments/browser.ts']
const sourceSha256 = Object.fromEntries(sources.map(file => [
  file, createHash('sha256').update(readFileSync(new URL(file, import.meta.url))).digest('hex'),
]))
const summary = {
  synthetic: true, node: process.version, sourceSha256, modelCalls: 0, families,
  observations: trials.flatMap(row => row.observations).length, cases,
}
save('expectations.json', expectations)
save('summary.json', summary)
save('trials.json', trials)
console.log(JSON.stringify({ families, observations: summary.observations }, null, 2))
