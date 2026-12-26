import type { Harness, RunSummary, Status } from '../../../../../customization/contract';
import { actorWire, actorWires, type ActorWire, HARNESSES, harnessName, isHarness } from '../../../../../customization/src/harness.ts';
export { actorWire, actorWires, type ActorWire, harnessName, isHarness };

// Runs saved before the target selector was introduced used Codex.
export const legacyHarness: Harness = 'codex';

export function wireLabel(wire: ActorWire) {
  return wire === 'openai-responses' ? 'Responses' : 'Chat Completions';
}

export function wireOptions(wires: readonly ActorWire[]) {
  return wires.map(value => ({ value, label: wireLabel(value) }));
}

// The service puts the configured default first. Older servers only list versions.
export function availableWires(options: Status['harnesses'], harness: Harness) {
  const wires = options?.find(row => row.id === harness)?.wireApis;
  return wires?.length ? wires : actorWires(harness);
}

export function runHarnessLabel(run: Pick<RunSummary, 'harness' | 'harnessVersion' | 'actorWireApi'>) {
  if (!run.harness && !run.harnessVersion) return;
  const id = run.harness ?? legacyHarness;
  const label = [isHarness(id) ? harnessName(id) : id, run.harnessVersion].filter(Boolean).join(' ');
  return isHarness(id) && actorWires(id).length > 1 && run.actorWireApi
    ? label + ' · ' + wireLabel(run.actorWireApi) : label;
}

export function defaultHarness(options: Status['harnesses']) {
  return options.find(row => row.versions.length)?.id ?? legacyHarness;
}

// A model test only checks the request protocol. The run selector separately
// uses the versions that the service has actually found on this machine.
export const actorTests = HARNESSES.map(value => ({
  value,
  label: harnessName(value) + (actorWires(value).length === 1 ? ' (' + wireLabel(actorWire(value)) + ')' : ''),
}));
