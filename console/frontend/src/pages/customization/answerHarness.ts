import type { Harness, RunSummary, Status } from '../../../../../customization/contract';
import { actorWire, HARNESSES, harnessName, isHarness } from '../../../../../customization/src/harness.ts';
export { actorWire, harnessName, isHarness };

// Runs saved before the target selector was introduced used Codex.
export const legacyHarness: Harness = 'codex';

export function runHarnessLabel(run: Pick<RunSummary, 'harness' | 'harnessVersion'>) {
  if (!run.harness && !run.harnessVersion) return;
  const id = run.harness ?? legacyHarness;
  return [isHarness(id) ? harnessName(id) : id, run.harnessVersion].filter(Boolean).join(' ');
}

export function defaultHarness(options: Status['harnesses']) {
  return options.find(row => row.versions.length)?.id ?? legacyHarness;
}

// A model test only checks the request protocol. The run selector separately
// uses the versions that the service has actually found on this machine.
export const actorTests = HARNESSES.map(value => ({
  value,
  label: harnessName(value) + (actorWire(value) === 'openai-responses' ? ' (Responses)' : ' (Chat Completions)'),
}));
