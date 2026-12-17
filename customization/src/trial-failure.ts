// Only a public execution failure can cross the tool boundary. Failures
// in persistence, review, authorization and private tasks remain host errors.
export class TrialFailure extends Error {
  receipt: string
  constructor(message: string, receipt: string) {
    super(message)
    this.receipt = receipt
  }
}

// A rejected account or an unusable runtime cannot be fixed by choosing
// another plugin. Keep the original cause for private file recovery.
export class ActorUnavailable extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause })
  }
}
