import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport, type Plugin } from 'vite';
import type { EvaluationProtocol, Run } from '../../../../../customization/contract';

const plugins: Plugin[] = [{
  name: 'requirement-source-ssr',
  load(id) {
    if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
    if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ t: (_, zh) => zh });';
  },
}];
const { module: { CustomizationCoverage } } = await runnerImport<typeof import('./CustomizationCoverage')>(
  fileURLToPath(new URL('./CustomizationCoverage.tsx', import.meta.url)), { plugins },
);
const { module: { ProtocolDetails } } = await runnerImport<typeof import('./EvaluationDetails')>(
  fileURLToPath(new URL('./EvaluationDetails.tsx', import.meta.url)), { plugins },
);

const reference = {
  source: 'reference' as const, requirementId: '1'.repeat(64), requirementVersion: '2'.repeat(64),
  authorityQuote: '请按附表 <A>\n  处理重复项。',
};
const requirement = '保留重复项';
function render(fields: Partial<Run>) {
  const run: Run = {
    id: 'run', stage: 'ready', title: 'Fixture', goal: reference.authorityQuote, createdAt: 1, updatedAt: 2,
    activities: [], mode: 'offline', harnessVersion: 'test', planner: 'fake', actor: 'fake', ...fields,
  };
  if (run.acceptance) {
    run.fieldReview = true;
    run.acceptance = { ...run.acceptance, field: { report: {
      version: 2, revision: 'fixture', findings: [], limitations: [],
      coverage: { cases: 0, inputs: 0, repeats: 0, pairs: 0, exceptions: [] },
    } } };
  }
  return renderToStaticMarkup(createElement(CustomizationCoverage, { run }));
}

function assertSource(html: string) {
  for (const text of ['用户指定资料', '需求编号', '修订', reference.requirementId, reference.requirementVersion,
    '用户授权原文', '请按附表 &lt;A&gt;\n  处理重复项。']) assert.ok(html.includes(text), text);
}

test('the protocol preserves local numbers and distinguishes cited authorization from a trial reference', () => {
  const protocol: EvaluationProtocol = {
    scenario: 'given', basis: 'inferred', information: '随题给出附表',
    requirements: [
      { ...reference, id: 'R1', quote: requirement, comparison: '核对数量' },
      { id: 'R2', source: 'reference', authorityQuote: ' ', quote: '排序', comparison: '核对顺序' },
      { id: 'R3', source: 'goal', quote: '去除空格', comparison: '核对文本' },
    ],
  };
  const html = renderToStaticMarkup(createElement(ProtocolDetails, { protocol }));
  assertSource(html);
  assert.match(html, /R1 用户指定资料/);
  assert.match(html, /R2 参考，未核实授权/);
  assert.match(html, /R3 需求/);
  assert.equal(html.match(/用户授权原文/g)?.length, 1);
  assert.match(html, /核对顺序/);
});

test('an interpreted supplement retains its message source, version and uncertainty', () => {
  const protocol: EvaluationProtocol = {
    interpretationVersion: 3, scenario: 'unknown', basis: 'inferred', information: '来源待核对',
    requirements: [{ id: 'R1', source: 'goal', messageId: 'm-1', quote: '核对退款', comparison: '大写分组' }],
  };
  const html = renderToStaticMarkup(createElement(ProtocolDetails, { protocol }));
  assert.match(html, /来信 m-1/);
  assert.match(html, /委托解释.*3/);
  assert.match(html, /规则来源未定/);
  assert.doesNotMatch(html, /规则由组件保留/);
});

test('coverage leaves legacy authorization unverified and withholds the sources until release', () => {
  const coverage: Run['coverage'] = [
    { ...reference, requirement, status: 'passed', checks: [], independent: [] },
    { source: 'reference', requirement: '排序', status: 'missing', checks: [], independent: [] },
  ];
  const html = render({ coverage });
  assertSource(html);
  assert.match(html, /参考，未核实授权/);
  assert.match(html, /未测/);
  assert.equal(render({ stage: 'paused', coverage }), '');
});

test('a reference without an ID cannot inherit authorization from an identical quotation', () => {
  const condition = { requirement, source: 'reference' as const, description: '对照附表', method: '核对数量', status: 'unverified' as const };
  const html = render({ acceptance: {
    id: 'review', candidate: 1, startedAt: 1, updatedAt: 2, status: 'completed', cases: [], notes: [], proofs: [],
    conditions: [{ ...condition, id: 'C1', authorityQuote: reference.authorityQuote }, { ...condition, id: 'C2' }],
  } });
  assert.match(html, /用户指定资料/);
  assert.match(html, /参考，未核实授权/);
  assert.doesNotMatch(html, /需求编号|修订/);
  assert.equal(html.match(/用户授权原文/g)?.length, 1);
});

test('one unresolved group and one unresolved condition have distinct denominators', () => {
  const condition = { requirement, method: '对照附表', status: 'passed' as const };
  const acceptance: Run['acceptance'] = {
    id: 'review', candidate: 1, startedAt: 1, updatedAt: 2, status: 'completed', cases: [], notes: [], proofs: [],
    conditions: [
      { ...condition, id: 'C1', description: '保留所有记录' },
      { ...condition, ...reference, id: 'C2', description: '允许重复行' },
      { ...condition, ...reference, id: 'C3', description: '保留重复字段', status: 'unverified', reason: '待核对原始表头' },
    ],
  };
  const coverage: Run['coverage'] = [
    { source: 'goal', requirement, status: 'passed', checks: [], independent: [] },
    { ...reference, requirement, status: 'unverified', checks: [], independent: [] },
  ];
  const html = render({ acceptance, coverage });
  assert.match(html, /要求组通过 1\/2[^]*?已通过条件 2\/3/);
  assert.match(html, /本组通过[^]*?保留所有记录[^]*?本组待核实[^]*?保留重复字段[^]*?待核对原始表头/);
  assert.doesNotMatch(render({ stage: 'paused', acceptance, coverage }), /要求组通过|已通过条件|本组待核实|待核对原始表头/);
});

test('matching text from different sources or revisions cannot share independent evidence', () => {
  const condition = { requirement, method: '核对数量', status: 'passed' as const };
  const acceptance: Run['acceptance'] = {
    id: 'review', candidate: 1, startedAt: 1, updatedAt: 2, status: 'completed', cases: [], notes: [],
    conditions: [
      { ...condition, id: 'C1', description: '旧版需求' },
      { ...condition, ...reference, id: 'C2', description: '重复行' },
      { ...condition, ...reference, id: 'C3', description: '重复字段' },
      { ...condition, ...reference, requirementVersion: '3'.repeat(64), id: 'C4', description: '其他修订' },
    ],
    proofs: [{ id: 'P1', kind: 'comparison', at: 2, status: 'pass', summary: '结果正确',
      conditionIds: ['C1', 'C2', 'C4'], comparison: 1 }],
  };
  const html = render({
    acceptance,
    coverage: [{ ...reference, requirement, status: 'passed', checks: [1], independent: [1] }],
    comparisons: [{ kind: 'validation', source: 'user',
      check: { label: 'Count', purpose: 'Check', prompt: 'A,A', expected: '2', match: 'exact' } }],
  });
  assertSource(html);
  assert.match(html, /要求 3/);
  assert.match(html, />需求</);
  assert.equal(html.match(/独立用例 1/g)?.length, 1);
  assert.equal(html.match(/>用例 1/g)?.length, 2);
  for (const hidden of [render({ stage: 'paused', acceptance }), render({ acceptance: { ...acceptance, status: 'running' } })]) {
    assert.doesNotMatch(hidden, /请按附表|保留重复项|用户指定资料|需求编号|修订/);
    assert.ok(!hidden.includes(reference.requirementId));
  }
});
