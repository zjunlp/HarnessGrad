import type { Answer } from '../contract.ts'

// A safe, declared file can outlive the response stream. It belongs to
// the interrupted execution receipt, never to a completed answer.
export class UnconfirmedArtifacts extends Error {
  files: Pick<Answer, 'artifacts' | 'artifactEncodings' | 'extraArtifactCount' | 'artifactOmissions'>

  constructor(message: string, files: UnconfirmedArtifacts['files']) {
    super(message)
    this.name = 'UnconfirmedArtifacts'
    this.files = files
  }
}
