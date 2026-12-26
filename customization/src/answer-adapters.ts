import { runDeepSeekActor } from './deepseek-actor.ts'
import { verifyDeepSeekInstall } from './deepseek-verify.ts'
import { runActor } from './actor.ts'
import { verifyInstall } from './verify-install.ts'
import { runPiActor, verifyPiInstall } from './pi-actor.ts'
import { runOpenCodeActor } from './opencode-actor.ts'
import { verifyOpenCodeInstall } from './opencode-verify.ts'
import type { Reinstall } from './delivery.ts'
import type { Harness } from './harness.ts'

export type AnswerAdapter = { answer: typeof runActor; verify: Reinstall }

// A trial and its clean-room installation check must use the same CLI.
export const answerAdapters = {
  'deepseek-harness': { answer: runDeepSeekActor, verify: verifyDeepSeekInstall },
  codex: { answer: runActor, verify: verifyInstall },
  pi: { answer: runPiActor, verify: verifyPiInstall },
  opencode: { answer: runOpenCodeActor, verify: verifyOpenCodeInstall },
} satisfies Record<Harness, AnswerAdapter>
