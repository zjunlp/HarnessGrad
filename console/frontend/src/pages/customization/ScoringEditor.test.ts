import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import { initialInput, type Draft } from './customizationInput.ts';
import { scoringTemplates } from './scoringInput.ts';
import { browserExample } from './taskService.fixture.ts';
import type { TaskEnvironmentInfo } from '../../../../../customization/contract';

const config = {
  plugins: [{
    name: 'scoring-editor-ssr',
    enforce: 'pre' as const,
    resolveId(id: string) {
      if (id.endsWith('.css')) return '\0test-css';
    },
    load(id: string) {
      if (id === '\0test-css') return 'export {};';
      if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
      if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ t: en => en });';
    },
  }],
};
const { module: { CaseFields } } = await runnerImport<typeof import('./CustomizationFields')>(
  fileURLToPath(new URL('./CustomizationFields.tsx', import.meta.url)), config);

function fields(draft: Draft, validationIndex?: number, environments?: TaskEnvironmentInfo[]) {
  return renderToStaticMarkup(createElement(CaseFields, {
    draft, validationIndex, environments, update() {}, busy: false, onReading() {},
  }));
}

test('file reply controls never render implementation fragments', () => {
  const draft = initialInput({});
  const files = { inputs: [], outputs: [] };
  draft.files = files;
  draft.checks = [{ key: 0, prompt: 'Read it', expected: '', exact: false, scoring: '', reuseScoring: false, files }];
  for (const html of [fields(draft), fields(draft, 0)]) {
    assert.match(html, /Written reply/);
    assert.doesNotMatch(html, />\s*(?:return|;)\s*</);
  }
});

test('the default reply and inventory choice are visible alongside the submitted criterion', () => {
  const draft = initialInput({});
  draft.files = { inputs: [], outputs: [{ name: 'log', content: '', noReference: true, presenceOnly: true }] };
  draft.scoring = JSON.stringify(scoringTemplates.python);
  assert.match(fields(draft), /No separate content check[^]*?Optional by default/);
  draft.scoring = JSON.stringify(scoringTemplates.text);
  assert.match(fields(draft), /Required by default/);
  assert.doesNotMatch(fields(draft), /File contents lacking criteria/);
  draft.files.outputs[0].presenceOnly = false;
  assert.match(fields(draft), /File contents lacking criteria <code>log</);
  draft.expected = 'Keep this';
  draft.exact = true;
  assert.match(fields(draft), /id="customization-exact" checked=""[^]*?Keep this/);
});

test('specified checks require a basis for a supplied trial even when other cases have their own', () => {
  const draft = initialInput({});
  draft.policy = 'specified';
  draft.checks = [{ key: 1, prompt: 'Test', expected: 'OK', files: undefined, exact: true, scoring: '', reuseScoring: false }];
  assert.doesNotMatch(fields(draft), /id="customization-expected"[^>]*required/);
  draft.trial = 'Question';
  assert.match(fields(draft), /id="customization-expected"[^>]*required/);
  assert.match(fields(draft, 0), /lead and acceptance agents can review these cases/);
  draft.checks[0].expected = '';
  draft.checks[0].exact = false;
  assert.match(fields(draft, 0), /id="customization-validation-expected"[^>]*required/);
  draft.policy = 'repair';
  assert.match(fields(draft, 0), /For reference by default/);
  assert.doesNotMatch(fields(draft, 0), /agent will design checks/);
  draft.checks[0].mandatory = true;
  for (const html of [fields(draft), fields(draft, 0)]) {
    assert.match(html, /agent will design checks[^]*?Expected result \(optional\)/);
    assert.doesNotMatch(html, /id="customization-(validation-)?expected"[^>]*required/);
  }
});

test('advanced plans are collapsed by default with an editable JSON template and a file picker', () => {
  const html = fields(initialInput({}));
  assert.match(html, /Custom scoring/);
  assert.doesNotMatch(html, /<details[^>]*\bopen=/);
  assert.match(html, /Import JSON/);
  const link = html.match(/data:application\/json;charset=utf-8,([^"]+)/)?.[1];
  assert.ok(link);
  assert.deepEqual(JSON.parse(decodeURIComponent(link)), scoringTemplates.text);
});

test('a case chooses one configured environment and shows its components without an empty file editor', () => {
  const draft = initialInput({});
  const environments = [{
    id: 'repo', title: 'Code review', description: 'Check <source> files',
    components: [{ id: 'tree', type: 'repository' }, { id: 'check', type: 'verifier' }],
  }];
  assert.doesNotMatch(fields(draft), /customization-trial-environment/);
  draft.checks.push({
    key: 0, prompt: 'Private trial', expected: '', exact: false, scoring: '', reuseScoring: false,
    files: { environment: 'repo', inputs: [], outputs: [] },
  });
  const trial = fields(draft, undefined, environments);
  assert.match(trial, /customization-trial-environment/);
  assert.doesNotMatch(trial, /Check &lt;source&gt;|verifier/);
  const html = fields(draft, 0, environments);
  assert.match(html, /customization-validation-prompt-environment[^]*?value="repo" selected/);
  assert.match(html, /Check &lt;source&gt; files[^]*?tree[^]*?repository[^]*?check[^]*?verifier/);
  assert.doesNotMatch(html, /data-files="inputs"|id="customization-validation-expected"[^>]*required/);
  assert.match(fields(draft, 0, []), /value="repo"[^]*?no longer available/);
});

test('the service editor starts collapsed and scopes named operation fields to their own case', () => {
  const draft = initialInput({});
  draft.checks.push({
    key: 0, prompt: 'Private trial', expected: '', exact: false, scoring: '', reuseScoring: false,
    files: { inputs: [], outputs: [], service: { initial: 'draft', routes: [
      { method: 'PATCH', path: '/doc', response: 'private <response>', from: 'draft', to: 'ready', expect: 'required' },
    ] } },
  });
  const trial = fields(draft);
  assert.match(trial, /Local service/);
  assert.match(trial, /customization-trial-service-add/);
  assert.doesNotMatch(trial, /customization-trial-service-example/);
  assert.doesNotMatch(trial, /private &lt;response|\/doc|customization-trial-service-0-path|<details[^>]*\bopen=/);
  const html = fields(draft, 0);
  const id = 'customization-validation-prompt-service';
  assert.match(html, /id="customization-validation-prompt-service"[^>]*open=/);
  for (const suffix of ['initial', '0-method', '0-path', '0-response', '0-from', '0-to', '0-expect', 'add', 'remove'])
    assert.ok(html.includes('id="' + id + '-' + suffix + '"'), suffix);
  assert.match(html, /PATCH[^]*?value="\/doc"[^]*?private &lt;response&gt;[^]*?value="draft"[^]*?value="ready"/);
  assert.doesNotMatch(html, /id="customization-validation-expected"[^>]*required|data-files="inputs"/);
  draft.checks[0].files!.service!.routes[0].path = '/bad?query';
  assert.match(fields(draft, 0), /role="alert"[^]*?Use a path/);
});

test('browser page fields render only in the selected case and preserve the public service editor', () => {
  const draft = initialInput({});
  const { trial, files } = browserExample(en => en);
  draft.checks.push({ key: 0, prompt: trial, files, expected: '', exact: false, scoring: '', reuseScoring: false });
  const trialHtml = fields(draft);
  assert.match(trialHtml, /customization-trial-service-browser/);
  assert.doesNotMatch(trialHtml, /Try a draft review example/);
  assert.doesNotMatch(trialHtml, /Supplier quotes|View offer|quote\.csv/);
  const html = fields(draft, 0);
  const id = 'customization-validation-prompt-service';
  for (const suffix of ['browser', 'title', 'intro', '0-label', '1-label', '2-label']) {
    assert.ok(html.includes('id="' + id + '-' + suffix + '"'), suffix);
  }
  assert.match(html, /Browser page[^]*?Supplier quotes[^]*?Choose a supplier[^]*?View offer A[^]*?Place order/);
  const preview = () => fields(draft, 0).split('id="' + id + '-preview"')[1].split('</details>')[0];
  assert.match(preview(), /View offer A[^]*?View offer B[^]*?Place order/);
  files.service.initial = 'ordered';
  assert.doesNotMatch(preview(), /Place order/);
  assert.doesNotMatch(html, /model sees methods and paths|id="customization-validation-expected"[^>]*required/);
});

test('a custom plan replaces exact matching and standalone expectations only for the selected case', () => {
  const draft = initialInput({});
  draft.checks.push({
    key: 0, prompt: 'Private trial', expected: '', files: undefined, exact: false,
    scoring: JSON.stringify(scoringTemplates.python), reuseScoring: false,
  });
  const html = fields(draft, 0);
  assert.match(html, /id="customization-validation-prompt-scoring"/);
  assert.match(html, /id="customization-validation-exact" disabled/);
  assert.match(html, /check\.py/);
  assert.doesNotMatch(html, /id="customization-validation-expected"[^>]*required/);
  assert.doesNotMatch(fields(draft), /check\.py|Private trial/);
  draft.checks[0].scoring = '{';
  assert.match(fields(draft, 0), /Enter valid JSON/);
  draft.checks[0].scoring = '';
  draft.checks[0].reuseScoring = true;
  assert.match(fields(draft, 0), /Using the previous scoring plan[^]*?Stop reusing/);
});

test('public tasks expose the selected versions, repeats and independent scope overrides', () => {
  const draft = initialInput({});
  draft.trial = 'Observe one version';
  draft.trialMode = 'observe';
  draft.trialSide = 'original';
  draft.trialRepeats = 2;
  const main = fields(draft);
  assert.match(main, /value="observe" selected="">Observe only/);
  assert.match(main, /value="original" selected="">Starting version/);
  assert.match(main, /Extra answers per version[^]*?value="2"/);
  assert.doesNotMatch(main, /agent will design checks/);
  draft.checks = [{ key: 1, groupId: 'group', id: 'case', mandatory: false, caseMandatory: true, side: 'both',
    prompt: 'Verify both', expected: '', files: undefined, exact: false, scoring: '', reuseScoring: false }];
  assert.match(fields(draft, 0), /Group default[^]*?This case[^]*?value="both" selected="">Both versions/);
  draft.repairTargetCaseId = 'case';
  assert.match(fields(draft, 0), /Reported failure · Grade both versions/);
  assert.doesNotMatch(fields(draft, 0), /Observe only/);
});

test('choosing an explicit baseline for a fixed package compares both by default without overriding a chosen side', () => {
  const draft = initialInput({});
  const view = () => renderToStaticMarkup(createElement(CaseFields, {
    draft, compareByDefault: true, update() {}, busy: false, onReading() {},
  }));
  assert.match(view(), /value="both" selected="">Both versions/);
  draft.trialSide = 'candidate';
  assert.match(view(), /value="candidate" selected="">Candidate/);
});
