import type { Activity, AgentStep, ResearchJob, Run, TrialJob, Work } from '../../../../../customization/contract';
import { finished } from './customizationState.ts';

export type ProcessTab = 'overview' | 'process' | 'versions' | 'experiments' | 'diagnosis' | 'acceptance' | 'delivery';
export type ProcessItem = {
  id: string;
  at: number;
  end?: number;
  state: 'done' | 'live' | 'error' | 'waiting' | 'interrupted' | 'rejected' | 'recorded';
  role: Activity['role'];
  work?: Work;
  tool?: string;
  candidate?: number;
  round?: number;
  caseNo?: number;
  step?: AgentStep;
  job?: ResearchJob;
  trial?: TrialJob;
  events: Activity[];
  parent?: string;
  lowLevel?: boolean;
};

export function busy(run: Run) {
  return !finished(run.stage) && run.stage !== 'queued' && run.stage !== 'pausing';
}

// A late end record must be attached to its own operation, even when the
// baseline, a candidate and an independent session are working concurrently.
export function processItems(run: Run) {
  const items: ProcessItem[] = [];
  const ids = new Map<string, ProcessItem>();
  const active = busy(run);
  const live = (at: number) => active && at >= (run.resumedAt ?? run.createdAt);
  function add(item: ProcessItem) {
    items.push(item);
    ids.set(item.id, item);
    return item;
  }
  const jobs = new Map(run.researchJobs?.map(job => [job.id, job]));
  const trials = new Map(run.trialJobs?.map(job => [job.id, job]));
  const started = new Map(run.trialJobs?.map(job => [job.stepId, job]));
  const initiators = new Map<string, string>();
  for (const [i, step] of (run.steps ?? []).entries()) {
    const id = step.id ?? 'step-' + i;
    if (step.jobId && !initiators.has(step.jobId)) initiators.set(step.jobId, id);
    add({ id, role: 'planner', work: 'planner', step, at: step.startedAt,
      end: step.endedAt, tool: step.tool, candidate: step.candidate, caseNo: step.caseNo, events: [],
      job: step.jobId ? jobs.get(step.jobId) : undefined,
      trial: step.trialJobId ? trials.get(step.trialJobId) : started.get(id),
      state: step.outcome ?? (step.endedAt == null && live(step.startedAt) ? 'live' : 'interrupted') });
  }
  for (const job of jobs.values()) add({
    id: 'job-' + job.id, at: job.startedAt, end: job.endedAt, tool: job.tool, job,
    role: 'planner', events: [], parent: initiators.get(job.id),
    state: job.status === 'running' ? live(job.startedAt) ? 'live' : 'interrupted'
      : job.status === 'cancelled' ? 'interrupted' : job.status,
  });
  let pending: ProcessItem | undefined;
  let last: ProcessItem | undefined;
  for (const [index, event] of run.activities.entries()) {
    const { at, role, model, trace } = event;
    const key = 'event-' + index;
    const owner = trace?.stepId ? ids.get(trace.stepId) : undefined;
    if (owner) owner.round ??= trace?.round;
    if (role === 'service' && pending && (!trace || trace.work === 'recovery' || trace.stage === 'failed')) {
      pending.state = 'interrupted';
      pending = undefined;
    }
    if (model && role === 'planner') {
      if (model.phase === 'started' && pending) pending.state = 'interrupted';
      const item = model.phase !== 'started' && pending ? pending :
        add({ id: key, at, role, work: 'planner', tool: 'model', lowLevel: true, events: [],
          state: live(at) ? 'live' : 'interrupted', round: trace?.round });
      item.events.push(event);
      if (model.phase === 'started') pending = item;
      else {
        item.state = model.phase === 'completed' ? 'done' : 'error';
        item.at = at - model.durationMs;
        item.end = at;
        pending = undefined;
      }
      last = undefined;
      continue;
    }
    const base = { at, role, work: trace?.work, tool: trace?.tool, round: trace?.round,
      candidate: trace?.candidate ?? owner?.candidate, caseNo: trace?.caseNo };
    if (trace?.operationId) {
      const item = ids.get(trace.operationId) ?? add({
        ...base, id: trace.operationId, parent: trace.parentId ?? trace.stepId, events: [],
        lowLevel: trace.request !== undefined || trace.tool === 'model',
        state: live(at) ? 'live' : 'interrupted',
      });
      item.events.push(event);
      if (trace.state === 'completed' || trace.state === 'failed' || trace.state === 'rejected') {
        item.state = trace.state === 'completed' ? 'done' : trace.state === 'failed' ? 'error' : 'rejected';
        item.end = at;
      }
      last = undefined;
    } else if (owner && role === 'planner') {
      owner.events.push(event);
      last = undefined;
    } else {
      // Older activities have no operation identity. Group adjacent messages
      // by speaker only. Never assign a case or a success from message text.
      if (!trace && last?.role === role && role !== 'service' && !last.events[0]?.trace) {
        last.events.push(event);
      } else last = add({ ...base, id: key, parent: trace?.stepId, events: [event],
        state: role === 'service' && trace?.stage === 'failed' ? 'error' : 'recorded' });
    }
  }
  return items.sort((a, b) => a.at - b.at);
}

export function executionTotals(items: ProcessItem[]) {
  const totals = new Map<Work, { ms: number; count: number; until: number }>();
  for (const item of items) {
    if (!item.work || item.end == null || item.end < item.at) continue;
    const total = totals.get(item.work) ?? { ms: 0, count: 0, until: 0 };
    total.count++;
    total.ms += Math.max(0, item.end - Math.max(item.at, total.until));
    total.until = Math.max(total.until, item.end);
    totals.set(item.work, total);
  }
  return totals;
}

export function processText(item: ProcessItem) {
  const { step } = item;
  return [item.tool, step?.summary, step?.query, step?.result, step?.detail, step?.understanding, step?.next,
    step?.catalogRead?.path, step?.catalogRead?.id, ...step?.items?.flatMap(s => [s.title, s.summary, s.url, s.id]) ?? [],
    item.job?.tool, item.trial?.id, item.trial?.summary, step?.trialExecution,
    ...item.events.map(e => e.text)].filter(Boolean).join(' ').toLocaleLowerCase();
}
