import type { ServiceEvidence } from '../../contract.ts'

// A service check sees attempts as well as completed transitions. Browser
// observations, display labels and driver metadata do not change the outcome.
export function serviceFacts(evidence: ServiceEvidence) {
  const { calls, state, events, browser } = evidence
  return {
    calls: calls.map(c => [c.method, c.path, c.status]),
    state,
    events: events?.map(e => [e.sequence, e.event, e.method, e.path]),
    ...(browser && {
      clicks: browser.actions.filter(a => a.action === 'click').map(a => [a.call, a.button]),
      attempts: browser.attemptedButtons && [...new Set(browser.attemptedButtons)].sort((a, b) => a - b),
    }),
  }
}
