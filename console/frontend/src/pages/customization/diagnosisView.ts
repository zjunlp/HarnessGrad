import type { Run } from '../../../../../customization/contract';
import type { Execution } from '../../../../../customization/src/project-contract';
import { reviewComplete } from './caseLinks.ts';
import { busy, processItems, type ProcessItem } from './processView.ts';

export function visibleEntries(run: Run) {
  const released = reviewComplete(run.stage, run.acceptance);
  return run.executionHistory?.filter(entry => released || entry.scope !== 'validation') ?? [];
}

export type IssueState = 'open' | 'retrying' | 'waiting' | 'blocked' | 'recovered';
export type Issue = { state: IssueState; attempts: Execution[]; item?: ProcessItem; failedRequests?: number; message?: string };

const problem = (item: ProcessItem) => ['rejected', 'error', 'interrupted', 'waiting'].includes(item.state);

// Never infer a retry from the same prompt, component or case number. A
// planned repeat on a different version is a separate measurement.
export function diagnosis(run: Run, items = processItems(run)) {
  const byId = new Map(items.map(item => [item.id, item]));
  const chains = new Map<string, Execution[]>();
  const groups: Execution[][] = [];
  const failedRequests = new Map<string, number>();
  for (const item of items) {
    if (item.parent && item.events[0]?.trace?.request != null && item.state === 'error') {
      failedRequests.set(item.parent, (failedRequests.get(item.parent) ?? 0) + 1);
    }
  }
  for (const entry of visibleEntries(run)) {
    const parent = entry.retryOf ?? (entry.reusedFrom?.runId === run.id ? entry.reusedFrom.id : undefined);
    let chain = parent ? chains.get(parent) : undefined;
    const last = chain?.at(-1);
    if (!chain || !last || last.id !== parent || !['failed', 'interrupted'].includes(last.status) ||
      last.side !== entry.side || last.scope !== entry.scope || last.version !== entry.version ||
      last.revision !== entry.revision || last.input !== entry.input || last.environment !== entry.environment) {
      chain = [];
      groups.push(chain);
    }
    chain.push(entry);
    chains.set(entry.id, chain);
  }
  const issues: Issue[] = [];
  const covered = new Set<string>();
  for (const attempts of groups) {
    const last = attempts.at(-1)!;
    const failed = last.status === 'failed' || last.status === 'interrupted';
    const tools = last.scope === 'development' && last.trace?.calls.some(call => call.status === 'failed');
    const incomplete = last.receipt && (!last.receipt.complete || last.receipt.cleanupPending);
    const requests = attempts.reduce((count, attempt) =>
      count + (attempt.operationId ? failedRequests.get(attempt.operationId) ?? 0 : 0), 0);
    if (attempts.length === 1 && !failed && !tools && !incomplete && !requests) continue;
    for (const { operationId } of attempts) {
      if (!operationId) continue;
      covered.add(operationId);
      // The enclosing planner step can propagate the same failure.
      const parent = byId.get(operationId)?.parent;
      if (parent && byId.get(parent)?.step) covered.add(parent);
    }
    const state = last.status === 'running' && busy(run) ? 'retrying'
      : failed || incomplete || tools || last.status === 'running' ? 'open' : 'recovered';
    issues.push({ state, attempts, failedRequests: requests, item: last.operationId ? byId.get(last.operationId) : undefined });
  }
  for (const item of items) {
    if (!problem(item) || covered.has(item.id)) continue;
    const parent = item.parent && byId.get(item.parent);
    if (parent && (covered.has(parent.id) || problem(parent))) continue;
    const state = item.state === 'waiting' && run.stage === 'waiting' ? 'waiting'
      : run.stage === 'failed' && item.events.some(event => event.trace?.stage === 'failed') ? 'blocked' : 'open';
    issues.push({ state, item, attempts: [] });
  }
  // A run-level stop need not be tied to an answer attempt. Earlier failures
  // alone are insufficient to attribute the stop to a particular operation.
  if (run.stage === 'failed' && run.error && !issues.some(issue => issue.state === 'blocked'))
    issues.push({ state: 'blocked', message: run.error, attempts: [] });
  if (run.stage === 'waiting' && run.question && !issues.some(issue => issue.state === 'waiting'))
    issues.push({ state: 'waiting', message: run.question, attempts: [] });
  return issues;
}
