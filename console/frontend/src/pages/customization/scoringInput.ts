import type { ScoringPlan } from '../../../../../customization/src/evaluation/types.ts';

export const scoringTemplates: Record<'text' | 'python', ScoringPlan> = {
  text: {
    criteria: [{ id: 'code', kind: 'text', requirement: 'Return only the uppercase code.', expected: 'OK' }],
    tests: [
      { name: 'Uppercase', output: 'OK', expected: { code: 'pass' } },
      { name: 'Lowercase', output: 'ok', expected: { code: 'fail' } },
    ],
  },
  python: {
    criteria: [{
      id: 'length', kind: 'python', requirement: 'Use 1 to 20 characters.',
      script: 'check.py', params: { limit: 20 },
      metric: { name: 'Length', unit: 'characters', direction: 'lower' },
    }],
    scripts: {
      'check.py': [
        'def grade(task, answer, params):',
        '    size = len(answer["output"])',
        '    ok = 0 < size <= params["limit"]',
        '    return {"length": {"status": "pass" if ok else "fail",',
        '                       "reason": "Within limit" if ok else "Outside limit",',
        '                       "evidence": str(size) + " characters", "value": size}}',
      ].join('\n'),
    },
    tests: [
      { name: 'Short', output: 'OK', expected: { length: 'pass' }, values: { length: 2 } },
      { name: 'Too long', output: '123456789012345678901', expected: { length: 'fail' }, values: { length: 21 } },
    ],
  },
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

// Catch common editing mistakes before submission. The service checks the
// full schema and executes controls. No user code runs in the browser.
export function scoringInput(source: string, outputs: string[] = []) {
  if (!source.trim()) return { issue: 'json' } as const;
  let value: unknown;
  try {
    value = JSON.parse(source, (_, v) => {
      if (typeof v === 'number' && !Number.isFinite(v)) throw new Error();
      return v;
    });
  } catch {
    return { issue: 'json' } as const;
  }
  if (!record(value) || !Array.isArray(value.criteria) || !value.criteria.length) return { issue: 'criteria' } as const;
  const ids = new Set<string>();
  const tests = value.tests ?? [];
  if (!Array.isArray(tests) || tests.some(item => !record(item) || !text(item.name) || !record(item.expected)))
    return { issue: 'tests' } as const;
  for (const item of value.criteria) {
    if (!record(item) || !text(item.id) || ids.has(item.id) || !text(item.requirement) ||
        !text(item.kind) || !['text', 'bytes', 'csv', 'json', 'model', 'python'].includes(item.kind))
      return { issue: 'criteria' } as const;
    ids.add(item.id);
    if (item.path !== undefined && (!text(item.path) || !outputs.includes(item.path)))
      return { issue: 'path' } as const;
    if (item.kind === 'python') {
      if (!text(item.script) || !record(value.scripts) || !text(value.scripts[item.script]))
        return { issue: 'script' } as const;
      const { id } = item;
      if (!['pass', 'fail'].every(status => tests.some(test => test.expected[id] === status)))
        return { issue: 'controls' } as const;
    } else if (typeof item.expected !== 'string' || (item.kind === 'model' && !item.expected.trim()))
      return { issue: 'expected' } as const;
  }
  return { plan: value as unknown as ScoringPlan } as const;
}

export function scoringFields(source: string, reuse: boolean, outputs?: string[]) {
  if (reuse && !source.trim()) return { reuseScoring: true };
  if (!source.trim()) return {};
  const { plan } = scoringInput(source, outputs);
  if (!plan) throw new Error('Invalid scoring plan');
  return { scoring: plan };
}
