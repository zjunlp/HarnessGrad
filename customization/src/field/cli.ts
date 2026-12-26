// Offline lab. Read only explicit, trusted files; never follow a reference
// from a trial, modify an archive, start a harness or call a remote model.
import { readFileSync } from 'node:fs'
import { brief, review, type Advice } from './brief.ts'
import { study, type Entry, type Scope, type Trial } from './study.ts'

const read = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8'))
function main() {
  const [mode, trials, request, ...extra] = process.argv.slice(2)
  const advice = mode === 'review' ? extra.shift() : undefined
  if (!['brief', 'inspect', 'review'].includes(mode) || !trials || !request || (mode === 'review' && !advice))
    throw new Error('Usage: node src/field/cli.ts brief|inspect|review trials.json scope.json [advice.json for review] [events.json ...]')
  const events: Entry[] = read<Trial[]>(trials).map(trial => ({ type: 'trial', trial }))
  for (const file of extra) events.push(...read<Entry[]>(file))
  const report = study(events)(read<Scope>(request))
  const data = advice ? review(report, read<Advice>(advice)) : mode === 'brief' ? brief(report) : report
  console.log(JSON.stringify(data, null, 2))
}

try {
  main()
} catch (e) {
  console.error((e as Error).message)
  process.exitCode = 1
}
