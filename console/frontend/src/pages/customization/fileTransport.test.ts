import { editCases } from './commission.fixture.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FileTask, Run } from '../../../../../customization/contract';

const { readUpload, changeFileMode, byteCount, comparisonMode, fileBlob } =
  await import(new URL('./fileTransport.ts', import.meta.url).href) as typeof import('./fileTransport');
const { initialInput, startRequest, checkIssue } =
  await import(new URL('./customizationInput.ts', import.meta.url).href) as typeof import('./customizationInput');

test('binary uploads download as the exact same bytes across multiple encoding chunks', async () => {
  for (const size of [0, 1, 2, 3, 98305]) {
    const bytes = Uint8Array.from({ length: size }, (_, i) => i % 256);
    const row = await readUpload(new File([bytes], 'image.png'));
    assert.equal(comparisonMode(row), 'bytes');
    assert.equal(byteCount(row.content), size);
    assert.equal(row.content, Buffer.from(bytes).toString('base64'));
    const download = fileBlob(row.content, true);
    assert.equal(download.type, 'application/octet-stream');
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
  }
  const opaque = await readUpload(new File([new Uint8Array([255, 0, 1])], 'opaque'));
  assert.equal(opaque.encoding, 'base64');
  assert.throws(() => changeFileMode(opaque, 'text', false));
});

test('a path-only delivery survives a binary mode change without synthesizing an empty reference', () => {
  const row = { name: 'output.bin', noReference: true as const, content: '' };
  const binary = changeFileMode(row, 'bytes', false);
  assert.equal(binary.noReference, true);
  assert.equal(binary.encoding, 'base64');
  assert.equal(binary.evaluator, undefined);
  const restored = changeFileMode(binary, 'text', false);
  assert.equal(restored.noReference, true);
  assert.equal(restored.content, '');
  assert.equal(restored.encoding, undefined);
});

test('changing file modes preserves BOM, CRLF and multibyte content', async () => {
  const content = '\uFEFF名称,地点\r\n乌梅,台北\r\n';
  const row = await readUpload(new File([content], 'output.CSV'));
  assert.equal(comparisonMode(row), 'csv');
  const bytes = changeFileMode(row, 'bytes', false);
  assert.equal(bytes.content, Buffer.from(content).toString('base64'));
  const restored = changeFileMode(bytes, 'text', false);
  assert.equal(restored.content, content);
  assert.equal(comparisonMode(restored), 'text');
  assert.equal(changeFileMode(row, 'bytes', true).evaluator, undefined);
});

test('a copied file task retains rules and reference bytes per row', () => {
  const task: FileTask = {
    inputs: { 'raw.bin': 'AP8=' }, outputs: { 'report.csv': 'id,score\n001,1' },
    encodings: { 'raw.bin': 'base64' },
    evaluators: { 'report.csv': { kind: 'csv', key: 'id', absoluteTolerance: 0.125, relativeTolerance: 0.01 } },
  };
  const hidden: FileTask = {
    inputs: {}, outputs: { 'secret.png': 'PAQ=' }, encodings: { 'secret.png': 'base64' },
    evaluators: { 'secret.png': { kind: 'bytes' } },
  };
  const parent: Run = {
    id: 'fixture', title: 'Test', goal: 'Generate reports', stage: 'waiting', mode: 'offline',
    createdAt: 1, updatedAt: 1, harnessVersion: '1', planner: 'fake', actor: 'fake', activities: [],
    trial: 'Sort by id.', trialId: 'trial', fileTask: task,
  };
  const edit = editCases(parent, [{ prompt: 'Another input', expected: '', fileTask: hidden }]);
  const draft = initialInput(edit);
  assert.equal(checkIssue(draft), undefined);
  draft.checks[0].resubmit = true;
  const { materialGroups, ...rest } = startRequest(draft, edit, '1');
  assert.deepEqual(startRequest(draft, {}, '1').fileTask, task);
  assert.deepEqual(materialGroups?.[0].cases?.[0].fileTask, hidden);
  assert.doesNotMatch(JSON.stringify(rest), /secret\.png|PAQ=/);
  draft.files!.outputs[0].name = 'renamed.csv';
  assert.deepEqual(startRequest(draft, {}, '1').fileTask?.evaluators,
    { 'renamed.csv': task.evaluators!['report.csv'] });
  for (const evaluator of [
    { kind: 'csv', key: ' ' }, { kind: 'json', absoluteTolerance: -1 }, { kind: 'json', relativeTolerance: NaN },
    { kind: 'bytes' },
  ] as const) {
    draft.files!.outputs[0].evaluator = evaluator;
    assert.equal(checkIssue(draft), 'evaluator');
  }
});
