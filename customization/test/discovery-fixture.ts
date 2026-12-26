import { readFileSync } from 'node:fs'
import type { DiscoveryTransport } from '../src/discovery-http.ts'

// Only synthetic component files. The license text comes from this repository.
export function fixtureOrigin() {
  const license = readFileSync(new URL('../../LICENSE', import.meta.url), 'utf8')
  const files = new Map<string, string>([
    ['LICENSE', license],
    [
      'skills/sample-table/SKILL.md',
      '---\nname: sample-table\ndescription: Lookup table.\n---\nUse the supplied table.',
    ],
    ['skills/sample-table/references/table.csv', 'key,value\ncase,A'],
    ['skills/other/SKILL.md', '---\nname: other\ndescription: Other\n---\nNot requested.'],
  ])
  const source: { rev: string; files: Map<string, string>; calls: string[]; io: DiscoveryTransport } = {
    rev: 'a'.repeat(40),
    files,
    calls: [] as string[],
    io: {
      read: async (url: URL) => {
        source.calls.push(url.href)
        if (url.host === 'skills.sh')
          return { skills: [{ source: 'team/rules', id: 'team/rules/sample-table', name: 'sample-table' }] }
        if (url.host === 'skillsmp.com')
          return {
            success: true,
            data: {
              skills: [
                {
                  name: 'sample-table',
                  id: 'example',
                  author: 'team',
                  githubUrl: 'https://github.com/team/rules/tree/main/skills/sample-table',
                  skillUrl: 'https://skillsmp.com/skills/example',
                },
              ],
            },
          }
        throw new Error('private system failure')
      },
      bytes: async () => {
        throw new Error('unexpected ZIP')
      },
      git: async (path: string) => {
        source.calls.push(path)
        if (path.includes('/commits/')) return { sha: source.rev }
        const tree = [...files.keys()].map((path, i) => ({
          path,
          sha: String(i + 1).padStart(40, '0'),
          mode: '100644',
          type: 'blob',
        }))
        if (path.includes('/git/trees/')) return { tree }
        const row = tree.find((r) => path.endsWith('/' + r.sha))
        if (!row) throw new Error('unexpected file')
        return { encoding: 'base64', content: Buffer.from(files.get(row.path)!).toString('base64') }
      },
    } satisfies DiscoveryTransport,
  }
  return source
}
