import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { json } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import type { Skill } from '../contract.ts'
import { responsesUrl } from './actor.ts'
import type { Model } from './config.ts'
import { skillPackageMounts } from './dependency-runtime.ts'
import { answerSystemCommands } from './answer-commands.ts'
import { codexMcpConfig } from './mcp.ts'
import { projectInstructions } from './project-instructions.ts'
import { stageComponents } from './stage-components.ts'
import { withThinking } from './thinking.ts'

// Bind a single model and a single operation to a private socket. The Web UI,
// app-server, tools and stored session never receive the provider credential.
function gateway(model: Model, signal: AbortSignal, beforeSend?: () => void) {
  const endpoint = responsesUrl(model.baseUrl)
  return createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end()
    const aborted = new AbortController()
    res.once('close', () => aborted.abort())
    try {
      const body = await json(req) as { model: string; input: unknown; stream: boolean }
      if (body.model !== model.model || body.stream !== true || !Array.isArray(body.input))
        return res.writeHead(400).end()
      if (beforeSend) {
        try {
          beforeSend()
        } catch {
          return res.writeHead(403).end()
        }
      }
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, aborted.signal]),
        headers: { Authorization: 'Bearer ' + model.apiKey, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(withThinking(body, model, 'openai-responses', 'codex')),
      })
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        return res.writeHead(502).end()
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      await pipeline(response.body, res)
    } catch {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    }
  })
}

type Session = {
  root: string
  project: string
  legacyPaths: boolean
  codexHome: string
  bin: string
  launcher: string
  model: Model
  skills: Skill[]
  dependencySha256?: string
  signal: AbortSignal
  beforeSend?: () => void
}

// Only the parent service can create this wrapper. No argument from the
// browser, model or project is evaluated as shell input.
function quote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

export async function prepareWorkbenchSandbox(opts: Session) {
  const { root, project, codexHome, bin, launcher, model, skills, signal } = opts
  signal.throwIfAborted()
  const vendor = dirname(dirname(bin))
  const executable = join(root, 'codex')
  const config = join(root, 'config.toml')
  const empty = join(root, 'empty')
  const socket = join(root, 'model.sock')
  await mkdir(empty)
  await writeFile(config, [
    'model = ' + JSON.stringify(model.model),
    'model_provider = "customization"',
    'approval_policy = "never"',
    'sandbox_mode = "workspace-write"',
    'web_search = "disabled"',
    'check_for_update_on_startup = false',
    'analytics.enabled = false',
    'feedback.enabled = false',
    '[features]', 'omit_skill_descriptions = false', 'apps = false', 'plugins = false',
    '[projects."/work"]', 'trust_level = "trusted"',
    '[model_providers.customization]', 'name = "customization"',
    'base_url = "http://127.0.0.1:7240/v1"', 'wire_api = "responses"',
    'request_max_retries = 0', 'stream_max_retries = 0', '',
  ].join('\n'), { mode: 0o400, flag: 'wx' })
  // The portable ZIP intentionally delegates approvals to its recipient.
  // Inside the managed sandbox generate the same read-only, networkless
  // component servers as in Codex trials. Never authorize user-supplied
  // TOML, change the ZIP or relax command approvals for the project.
  const managed = codexMcpConfig(skills, '/work')
  const projectConfig = join(root, 'codex-project')
  await mkdir(projectConfig, { mode: 0o700 })
  if (managed) await writeFile(join(projectConfig, 'config.toml'), managed, { mode: 0o400, flag: 'wx' })
  const instructions = projectInstructions(skills)
  await stageComponents(root, skills, instructions)
  const args = [
    '--unshare-user', '--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    '--cap-drop', 'ALL', '--new-session', '--die-with-parent', '--clearenv',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind', '/usr/lib64', '/usr/lib64',
    ...(await skillPackageMounts(root, skills, opts.dependencySha256, '/work')),
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', '../bin', '/usr/bin',
    ...[...answerSystemCommands,
      'cp', 'mv', 'diff', 'find', 'sort', 'cut', 'tr', 'pwd', 'date', 'rm', 'touch', 'awk', 'printf']
      .flatMap(name => ['--ro-bind', '/usr/bin/' + name, '/bin/' + name]),
    '--ro-bind', process.execPath, '/bin/node',
    '--ro-bind', bin, '/bin/codex',
    '--ro-bind', join(vendor, 'bin/codex-code-mode-host'), '/bin/codex-code-mode-host',
    '--ro-bind', join(vendor, 'codex-path/rg'), '/bin/rg',
    '--ro-bind', join(vendor, 'codex-resources/bwrap'), '/codex-resources/bwrap',
    '--symlink', '/codex-resources/bwrap', '/bin/bwrap',
    '--ro-bind', fileURLToPath(new URL('./actor-bridge.ts', import.meta.url)), '/run/bridge.ts',
    '--ro-bind', socket, '/run/model.sock',
    '--dir', '/home',
    '--bind', codexHome, '/codex-home',
    // Older app-server databases store absolute rollout paths. Resolve
    // only their session directories in this same private home.
    ...(opts.legacyPaths ? [
      '--symlink', '/codex-home/sessions', join(codexHome, 'sessions'),
      '--symlink', '/codex-home/archived_sessions', join(codexHome, 'archived_sessions'),
    ] : []),
    '--ro-bind', config, '/codex-home/config.toml',
    '--ro-bind', empty, '/codex-home/skills',
    // The Web UI retains attachment originals and manifests on the host.
    // Tools operate on project copies, never on the private UI storage.
    '--ro-bind', empty, '/codex-home/web-ui',
    '--bind', project, '/work',
    '--ro-bind', join(root, 'agents'), '/work/.agents',
    '--ro-bind', projectConfig, '/work/.codex',
    ...(instructions ? ['--ro-bind', join(root, 'AGENTS.md'), '/work/AGENTS.md'] : []),
    '--remount-ro', '/', '--chdir', '/work',
    '--setenv', 'PATH', '/bin', '--setenv', 'SHELL', '/bin/bash',
    '--setenv', 'HOME', '/home', '--setenv', 'CODEX_HOME', '/codex-home',
    '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'PYTHONDONTWRITEBYTECODE', '1',
    '--setenv', 'PYTHONNOUSERSITE', '1',
    '--', '/bin/node', '/run/bridge.ts', '--workbench',
  ]
  await writeFile(executable, '#!/bin/sh\nexec ' + [launcher, ...args].map(quote).join(' ') + '\n',
    { mode: 0o700, flag: 'wx' })
  signal.throwIfAborted()
  const server = gateway(model, signal, opts.beforeSend)
  server.listen(socket)
  await once(server, 'listening')
  return { executable, close: () => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  }) }
}
