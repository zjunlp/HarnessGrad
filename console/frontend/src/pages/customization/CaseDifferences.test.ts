import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport, type Plugin } from 'vite';
import type { Answer, Comparison, FileTask, Run } from '../../../../../customization/contract';
import { diffRows, previewImage } from './caseDiff.ts';

const plugins: Plugin[] = [{
  name: 'case-diff-ssr',
  enforce: 'pre',
  resolveId(id) {
    if (id.endsWith('.css')) return '\0test-css';
  },
  load(id) {
    if (id === '\0test-css') return 'export {};';
    if (id.endsWith('/primitives/Toast.tsx')) return 'export const useToast = () => () => {};';
    if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
    if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ language: "en", t: en => en });';
  },
}];
const { module: { DifferenceView } } = await runnerImport<typeof import('./CaseDifferences')>(
  fileURLToPath(new URL('./CaseDifferences.tsx', import.meta.url)), { plugins },
);
const { module: { default: Cases, DeliveryChecks, Pair } } = await runnerImport<typeof import('./CustomizationCases')>(
  fileURLToPath(new URL('./CustomizationCases.tsx', import.meta.url)), { plugins },
);
const run: Run = {
  id: 'fixture', stage: 'ready', title: 'Example', goal: 'Example', createdAt: 1, updatedAt: 2, activities: [],
  mode: 'offline', harnessVersion: 'test', planner: 'test', actor: 'test',
};
const answer: Answer = { output: 'public', skillRead: true, durationMs: 10 };
const row: Comparison = {
  kind: 'development', source: 'user',
  check: { label: 'Public example', purpose: 'Check', prompt: 'Input', expected: 'expected', match: 'exact' },
  original: answer, candidate: { ...answer, output: 'expected' },
};

test('line comparisons preserve exact endings and align both answers around insertions and deletions', () => {
  const values = ['a\nb\nc\n', 'a\nextra\nb\nc\n', 'a\nc\n'];
  const result = diffRows(values);
  assert.deepEqual(result.rows.map(row => row.cells.map(c => c?.line)),
    [[1, 1, 1], [undefined, 2, undefined], [2, 3, undefined], [3, 4, 2]]);
  for (const [index, source] of values.entries()) {
    assert.equal(result.rows.map(row => row.cells[index]?.value).join(''), source);
  }
  const html = renderToStaticMarkup(createElement(DifferenceView, {
    expected: 'a\r\n', sources: [{ label: 'Original', answer: { ...answer, output: 'a \n' } }],
  }));
  assert.match(html, /CRLF/);
  assert.match(html, /a·/);
  assert.match(html, /data-different="true"/);
  assert.equal(diffRows(['', 'b\n'.repeat(1001)]).clipped, true);
  assert.equal(diffRows(['1', 'x'.repeat(140000)]).clipped, true);
});

test('exact answers show EOF against LF, including empty and JSON replies', () => {
  for (const output of ['', 'text', '{"ok":true}']) {
    const html = renderToStaticMarkup(createElement(DifferenceView, {
      expected: output + '\n', sources: [{ label: 'Candidate', answer: { ...answer, output } }],
    }));
    assert.match(html, /Lines with differences 1/);
    assert.match(html, />LF<.*data-different="true".*>EOF</);
    assert.doesNotMatch(html, /Fields with differences|Missing file/);
  }
  const sources = ['{"a":1,"b":2}', '{"b":2,"a":1}'].map((output, i) =>
    ({ label: String(i), answer: { ...answer, output } }));
  const exact = renderToStaticMarkup(createElement(DifferenceView, { sources, expected: sources[0].answer.output }));
  assert.match(exact, /Lines with differences 1/);
  const preview = renderToStaticMarkup(createElement(DifferenceView, { sources }));
  assert.match(preview, /Fields with differences 0/);
});

test('a clipped preview never invents an EOF or splits CRLF into a CR marker', () => {
  for (const tail of ['xy', '\r\n']) {
    const output = 'a'.repeat(128 * 1024 - 1) + tail;
    const html = renderToStaticMarkup(createElement(DifferenceView, {
      expected: 'a\n', sources: [{ label: 'Candidate', answer: { ...answer, output } }],
    }));
    assert.match(html, /Preview only/);
    assert.doesNotMatch(html, />EOF<|>CR</);
  }
});

test('structured previews align declared keys without changing the score for tolerated differences', () => {
  const files: FileTask = {
    inputs: {}, outputs: { 'r.csv': 'id,x\n01,1.1\n02,2' },
    evaluators: { 'r.csv': { kind: 'csv', key: 'id', absoluteTolerance: 0.1 } },
  };
  const sources = [
    { label: 'Original', answer: { ...answer, artifacts: { 'r.csv': 'id,x\n02,2\n01,1.12' } } },
    { label: 'Candidate', answer: { ...answer, artifacts: files.outputs } },
  ];
  const html = renderToStaticMarkup(createElement(DifferenceView, { files, sources }));
  assert.match(html, /Fields with differences 1/);
  assert.match(html, /1\.12/);
  assert.doesNotMatch(html, /02|Pass|Fail/);
  assert.match(html, /service verdict/);
  const fieldRows = diffRows(['{"a":1}', '{"b":2}'], 'json');
  assert.deepEqual(fieldRows.rows.map(row => row.cells.map(c => c?.value)), [['1', undefined], [undefined, '2']]);
  assert.equal(diffRows(['{"a":1}', 'invalid'], 'json').fields, false);
});

test('daily answers keep newly named files and compare same-named content with its own encoding', () => {
  const files: FileTask = {
    actorView: 'daily', inputs: {}, outputs: { 'ref.bin': 'AP8=', 'ref.csv': 'a,b' }, encodings: { 'ref.bin': 'base64' },
  };
  const actual: Answer = {
    ...answer, artifacts: { 'ref.bin': 'AP8=', '自选名字.txt': 'observed', 'file.dat': 'AAE=' },
    artifactEncodings: { 'file.dat': 'base64' }, extraArtifactCount: 2, artifactOmissions: { size: 2 },
  };
  const html = renderToStaticMarkup(createElement(Pair, { run, row: {
    ...row, check: { ...row.check, fileTask: files }, original: actual, candidate: undefined,
  } }));
  assert.match(html, /1 unmatched reference paths, 2 not collected, 1 with different content, 2 without a reference file/);
  assert.match(html, /data-download="自选名字.txt"/);
  assert.match(html, /data-download="file.dat"/);
  assert.match(html, /Items not collected 2 Size limit 2/);
  assert.doesNotMatch(html, /AAE=|1 missing/);
  const diff = renderToStaticMarkup(createElement(DifferenceView, { files, sources: [{ label: 'Observed', answer: actual }] }));
  assert.match(diff, /自选名字.txt/);
  assert.match(diff, /Different bytes/);
});

test('missing and extra files stay distinct from empty files, legacy binary data stays opaque', () => {
  const files: FileTask = { inputs: {}, outputs: { 'empty.txt': '', 'doc.bin': 'AP8=' }, encodings: { 'doc.bin': 'base64' } };
  const old = { ...answer, extraArtifactCount: 2, artifacts: { 'doc.bin': 'AP8=', 'secret-path': 'secret-data' } };
  const comparison = { ...row, check: { ...row.check, fileTask: files }, original: old, candidate: undefined };
  const html = renderToStaticMarkup(createElement(Pair, { run, row: comparison }));
  assert.match(html, /1 missing, 3 extra/);
  assert.doesNotMatch(html, /AP8=|secret|different content/);
  assert.equal(old.artifacts['secret-path'], 'secret-data');
  const fields = renderToStaticMarkup(createElement(DifferenceView, { files, sources: [{ label: 'Old', answer: old }] }));
  assert.match(fields, /Missing file/);
  const unavailable = renderToStaticMarkup(createElement(Pair, { run,
    row: { ...comparison, original: { ...answer, artifacts: undefined } },
  }));
  assert.match(unavailable, /File collection unavailable/);
  assert.doesNotMatch(unavailable, /2 missing/);
  const details = renderToStaticMarkup(createElement(DifferenceView, { files, sources: [{ label: 'Old', answer }] }));
  assert.match(details, /File collection unavailable/);
  assert.doesNotMatch(details, /Missing file|Different|Lines with differences/);
});

test('declared deliverables with no reference stay visible, and a file description is never an exact reply', () => {
  const files: FileTask = { inputs: {}, outputs: {}, deliverables: ['report.txt'], reply: 'optional' };
  const candidate = { ...answer, artifacts: { 'report.txt': 'reported text', 'unrequested': 'hidden text' } };
  const comparison = { ...row, check: { ...row.check, fileTask: files, expected: 'delivery description' },
    original: undefined, candidate };
  const html = renderToStaticMarkup(createElement(Pair, { run, row: comparison }));
  assert.match(html, /reported text/);
  assert.match(html, /1 extra, 1 without a reference file/);
  assert.doesNotMatch(html, /delivery description|unrequested|hidden text|Same file contents|Expected output \(exact match\)/);
  const preview = renderToStaticMarkup(createElement(DifferenceView, { files, sources: [{ label: 'New', answer: candidate }] }));
  assert.match(preview, /No reference file for comparison/);
  assert.doesNotMatch(preview, /Missing file/);
  const withReply: Comparison = {
    ...comparison, check: { ...comparison.check, expected: 'exact answer' },
    grading: { status: 'validated', version: '1', methods: [{ id: 'Q1', requirement: 'Reply', kind: 'text' }], checks: [] },
  };
  assert.match(renderToStaticMarkup(createElement(Pair, { run, row: withReply })), /Expected output \(exact match\)[^]*?exact answer/);
});

test('raster previews require matching signatures and never render remote or active content', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const svg = btoa('<svg onload="alert(1)"></svg>');
  for (const value of [svg, 'https://example.com/file.png', 'iVBORw0KGgo!', 'A'.repeat(4200000)]) {
    assert.equal(previewImage('x.png', value), undefined);
  }
  assert.equal(previewImage('x.svg', png), undefined);
  const files: FileTask = { inputs: {}, outputs: { 'image.png': png }, encodings: { 'image.png': 'base64' } };
  const html = renderToStaticMarkup(createElement(DifferenceView, {
    files, sources: [
      { label: 'Original', answer: { ...answer, artifacts: { 'image.png': svg } } },
      { label: 'Candidate', answer: { ...answer, artifacts: files.outputs } },
    ],
  }));
  assert.equal(html.match(/<img /g)?.length, 2);
  assert.ok(!html.includes(svg));
  assert.match(html, /Different bytes/);
  assert.match(html, /Same bytes/);
});

test('a reused answer points to its original run and its own execution record only', () => {
  const execution = {
    id: 'answer-execution', scope: 'development' as const, revision: 2, version: 'f'.repeat(64),
    input: 'input', components: 'set', environment: 'base', task: 'Input', at: 1,
    status: 'reused' as const, side: 'original' as const, reusedFrom: { runId: 'previous', id: 'saved' },
  };
  const comparison = { ...row, executionIds: { original: execution.id, candidate: 'other' } };
  const html = renderToStaticMarkup(createElement(Pair, {
    run: { ...run, executionHistory: [execution] }, row: comparison,
  }));
  assert.match(html, /Reused answer · Version[^]*?answer-execution[^]*?run=previous[^]*?saved/);
  assert.equal(html.match(/answer-execution/g)?.length, 1);
  const hidden = renderToStaticMarkup(createElement(Pair, {
    run: { ...run, stage: 'paused', executionHistory: [{ ...execution, scope: 'validation' }] }, row: comparison,
  }));
  assert.doesNotMatch(hidden, /answer-execution|Reused answer|run=previous/);
});

test('delivery checks show the matching project path and native MCP receipts for each harness', () => {
  const service = { name: 'local', kind: 'mcp' as const, entry: 'scripts/server.py', markdown: '', summary: '' };
  const trial: Comparison = { ...row, original: undefined, candidate: {
    ...answer, skillReads: [service.name], executions: [
      { kind: 'mcp', component: service.name, entry: 'lookup', status: 'succeeded' },
      { kind: 'mcp', component: service.name, entry: 'retry', status: 'failed' },
      { kind: 'mcp', component: service.name, entry: 'cancel', status: 'unknown' },
    ],
  } };
  for (const [harness, archive, project] of [
    ['codex', 'codex-mcp.toml', '.codex/config.toml'],
    ['pi', 'pi-mcp.json', '.pi/mcp.json'],
    ['opencode', 'opencode-mcp.json', 'opencode.jsonc'],
    ['deepseek-harness', 'deepseek-mcp.yml', '.dsh/harnessgrad-mcp.yml'],
  ] as const) {
    const delivery: Run = { ...run, harness, skills: [service], downloadUrl: '/download', delivery: { trials: [trial] } };
    const html = renderToStaticMarkup(createElement(DeliveryChecks, { run: delivery }));
    assert.ok(html.includes(`<code>${archive}</code> → <code>${project}</code>`));
    assert.match(html, /MCP instructions read/);
    assert.match(html, /data-execution="mcp" data-status="succeeded"[^]*?local\/lookup/);
    assert.match(html, /data-execution="mcp" data-status="failed"[^]*?local\/retry/);
    assert.match(html, /data-execution="mcp" data-status="unknown"[^]*?local\/cancel/);
    const unavailable = renderToStaticMarkup(createElement(DeliveryChecks, { run: { ...delivery, downloadUrl: undefined } }));
    assert.ok(!unavailable.includes(archive) && !unavailable.includes(project));
  }
});

test('rubrics are never compared to an answer and private cases remain hidden until release', () => {
  const single = { ...row, original: undefined };
  const rubric = { ...single, check: { ...single.check, match: 'rubric' as const } };
  assert.doesNotMatch(renderToStaticMarkup(createElement(Pair, { run, row: rubric })), /Compare answers/);
  assert.match(renderToStaticMarkup(createElement(Pair, { run, row: single })), /Compare answers/);
  const comparisons: Comparison[] = [
    { ...row, kind: 'validation', check: { ...row.check, label: 'Private label', expected: 'Private answer' } }, row,
  ];
  const hidden: Run = {
    ...run, stage: 'paused', comparisons, delivery: { trials: comparisons },
  };
  const html = renderToStaticMarkup(createElement(Cases, { run: hidden }));
  assert.doesNotMatch(html, /Private|id="customization-case-1"/);
  assert.match(html, /id="customization-case-2"/);
  const panel = renderToStaticMarkup(createElement(DeliveryChecks, { run: hidden, standalone: true }));
  assert.match(panel, /^<details [^>]+ open=""/);
  assert.doesNotMatch(panel, /Private/);
  const published = renderToStaticMarkup(createElement(Cases, { run: { ...hidden, stage: 'ready' } }));
  assert.match(published, /id="customization-case-1"/);
  assert.match(published, /Private answer/);
});
