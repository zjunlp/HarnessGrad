import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';

const config = {
  plugins: [{
    name: 'tryout-ssr',
    enforce: 'pre' as const,
    resolveId(id: string) {
      if (id.endsWith('.css')) return '\0test-css';
    },
    load(id: string) {
      if (id === '\0test-css') return 'export {};';
      if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
      if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ language: "en", t: en => en });';
    },
  }],
};
const { module: { TryoutEditor } } = await runnerImport<typeof import('./TryoutEditor')>(
  fileURLToPath(new URL('./TryoutEditor.tsx', import.meta.url)), config);
const { module: { TryoutHistory } } = await runnerImport<typeof import('./DeliveryTryout')>(
  fileURLToPath(new URL('./DeliveryTryout.tsx', import.meta.url)), config);

test('new simulations begin with a blank operation and explain file retention and the answer model', () => {
  const render = (canStart: boolean) => renderToStaticMarkup(createElement(TryoutEditor,
    { canStart, starting: false, model: 'current', start() {} }));
  const html = render(true);
  for (const suffix of ['prompt', 'upload', 'outputs', 'service-initial', 'service-browser', 'service-0-method',
    'service-0-path', 'service-0-response', 'service-0-from', 'service-0-to', 'service-add', 'json', 'apply', 'start'])
    assert.ok(html.includes('id="tryout-' + suffix + '"'), suffix);
  assert.match(html, /id="tryout-service-0-path"[^>]*value=""/);
  assert.doesNotMatch(html, /-expect|-remove|Remove operation|grading|\/items|draft|role="alert"/);
  assert.match(html, /Leave blank to collect newly created files[^]*?keep only those files[^]*?current answer model[^]*?current[^]*?incur charges/);
  assert.match(render(false), /id="tryout-start"[^>]*disabled/);
});

test('simulation history shows safe text, explicit download targets, missing files and operation results', () => {
  const summary = { id: 'test&1', prompt: '<b>request</b>', state: 'completed' as const, startedAt: 10 };
  const html = renderToStaticMarkup(createElement(TryoutHistory, {
    path: '/api/customization/runs/run/tryout', busy: false, select() {},
    data: {
      state: 'unavailable', archiveSha256: 'a'.repeat(64), browserAvailable: false, attempts: [summary],
      selected: {
        ...summary, browser: true, output: '<img src=x>', files: [{ path: 'data/a&b+.txt', size: 3 }],
        finalState: 'unconfirmed', observations: 0,
        missing: ['missing.txt'], extraFiles: 1, operations: [{ method: 'POST', path: '/change', label: '<click>', status: 409 }],
      },
    },
  }));
  assert.match(html, /data-state="completed"[^]*?Finished[^]*?not graded/);
  assert.match(html, /&lt;b&gt;request&lt;\/b&gt;[^]*?&lt;img src=x&gt;/);
  assert.match(html, /download="" href="\/api\/customization\/runs\/run\/tryout\/download\?attempt=test%261&amp;path=data%2Fa%26b%2B.txt"/);
  assert.match(html, /Missing file missing.txt[^]*?Items not collected 1[^]*?&lt;click&gt;[^]*?POST \/change[^]*?409/);
  assert.match(html, /Final state unconfirmed[^]*?Page views 0/);
  assert.doesNotMatch(html, /<img |<click>|<b>request/);
});

test('empty open tryout and absent collection report have distinct messages', () => {
  const summary = { id: 'trial', prompt: 'Test', state: 'completed' as const, startedAt: 1 };
  const render = (collectionUnavailable?: true) => renderToStaticMarkup(createElement(TryoutHistory, {
    path: '/tryout', busy: false, select() {},
    data: {
      state: 'unavailable', archiveSha256: 'a'.repeat(64), browserAvailable: false, attempts: [summary],
      selected: { ...summary, open: true, browser: false, files: [], collectionUnavailable },
    },
  }));
  assert.match(render(), /No files collected/);
  assert.match(render(true), /File collection unavailable/);
  assert.doesNotMatch(render(true), /No files collected/);
});

test('unfinished, interrupted and failed simulations keep their own status and diagnostics', () => {
  for (const [state, label] of [['running', 'Running'], ['failed', 'Failed'], ['interrupted', 'Interrupted']] as const) {
    const summary = { id: state, prompt: 'Pending task', state, startedAt: 1 };
    const running = state === 'running';
    const html = renderToStaticMarkup(createElement(TryoutHistory, {
      path: '/api/customization/runs/run/tryout', busy: false, select() {},
      data: {
        state: 'ready', archiveSha256: 'a'.repeat(64), browserAvailable: true,
        attempts: [summary, { ...summary, id: 'previous', state: 'completed', prompt: 'Previous task' }],
        selected: {
          ...summary, browser: false, files: [], operations: [], observations: 0,
          ...(running ? { activity: 'Reading <data>' } : { message: 'Ended <early>' }),
        },
      },
    }));
    assert.ok(html.includes('data-state="' + state + '"'));
    assert.ok(html.includes(label));
    assert.match(html, /Previous task/);
    assert.match(html, running ? /tryout-activity[^]*?Reading &lt;data&gt;/ : /Ended &lt;early&gt;/);
    assert.doesNotMatch(html, /tryout-files|tryout-output|download=|not graded|Final state|Page views/);
  }
});

type Evidence = import('./TryoutAudit').TryoutEvidence;
function history(evidence: Evidence, state: 'completed' | 'interrupted' | 'failed' | 'running' = 'completed') {
  const summary = { id: 'task', prompt: 'Simulation', state, startedAt: 10 };
  return renderToStaticMarkup(createElement(TryoutHistory, {
    path: '/api/customization/runs/run/tryout', busy: false, select() {},
    data: {
      state: 'ready', archiveSha256: 'a'.repeat(64), browserAvailable: true, attempts: [summary],
      selected: { ...summary, browser: true, files: [{ path: 'result', size: 1 }], ...evidence },
    },
  }));
}

test('completed simulations distinguish recorded outcomes and hide request details by default', () => {
  const html = history({
    audit: { coverage: 'complete', requests: [
      { request: 1, tool: 'observe', outcome: 'observed', status: 200 },
      { request: 2, tool: 'click', button: 0, label: '<submit>', method: 'POST', path: '/send',
        outcome: 'written', status: 200, fromState: 0, toState: 0 },
      { request: 3, tool: 'click', outcome: 'rejected', status: 409, reason: 'state_conflict' },
      { request: 4, tool: 'direct', outcome: 'rejected', reason: 'unknown_route' },
      { request: 5, tool: 'direct', outcome: 'possible', reason: 'interrupted' },
      { request: 6, tool: 'direct', outcome: 'accepted', status: 200 },
      { tool: 'unknown', outcome: 'unknown', reason: 'private_reason' },
    ] },
    operations: [{ method: 'GET', path: '/duplicate', status: 200 }], finalState: 'unchanged', observations: 1,
  });
  const [summary, details] = html.split('<details id="tryout-audit-details"');
  assert.ok(details);
  assert.match(summary, /tryout-audit-summary/);
  for (const count of ['Confirmed write 1', 'Possible write 1', 'Rejected 2', 'Accepted 1', 'Viewed only 1', 'Result unknown 1'])
    assert.ok(summary.includes(count), count);
  assert.doesNotMatch(summary, /<details|\/send|recorded no business operations|Coverage is limited/);
  assert.doesNotMatch(details, /^[^>]*\bopen=|<submit>|private_reason|\/duplicate/);
  assert.match(details, /tryout-operations[^]*?#2[^]*?Button #0[^]*?&lt;submit&gt;[^]*?POST \/send[^]*?Recorded status 200[^]*?State IDs 0 → 0/);
  assert.match(details, /Blocked in the current state[^]*?Unknown path[^]*?Recording interrupted/);
  assert.match(details, /<\/details>[^]*?Final state unchanged[^]*?Page views 1/);
});

test('only complete, finished logs without business requests report no recorded business operations', () => {
  for (const requests of [[], [{ tool: 'status' as const, outcome: 'observed' as const },
    { tool: 'observe' as const, outcome: 'observed' as const }]]) {
    const html = history({ audit: { coverage: 'complete', requests } });
    assert.match(html, /entry point recorded no business operations[^]*?Other attempts are invisible/);
    for (const coverage of ['partial', 'legacy', 'unavailable'] as const) {
      const limited = history({ audit: { coverage, requests } });
      assert.doesNotMatch(limited, /recorded no business operations/);
      assert.match(limited, /Coverage is limited[^]*?writes cannot be ruled out/);
    }
  }
  for (const tool of ['unknown', 'click', 'direct'] as const) {
    const html = history({ audit: { coverage: 'complete', requests: [{ tool, outcome: 'rejected' }] } });
    assert.doesNotMatch(html, /recorded no business operations/);
    assert.match(html, /Rejected 1/);
  }
});

test('legacy HTTP results and accepted requests never imply a write', () => {
  const operations = [{ method: 'POST', path: '/submit', label: 'Approve', status: 200 }];
  for (const evidence of [{ operations }, { operations, audit: { coverage: 'legacy' as const, requests: [] } }]) {
    const html = history(evidence);
    assert.match(html, /Result unknown 1[^]*?Older record[^]*?Coverage is limited[^]*?Approve[^]*?POST \/submit[^]*?Recorded status 200/);
    assert.doesNotMatch(html, /Confirmed write|Possible write|recorded no business operations/);
  }
  const html = history({
    audit: { coverage: 'legacy', requests: [{ tool: 'direct', outcome: 'accepted', status: 200 }] },
  });
  assert.match(html, /Accepted 1[^]*?Acceptance alone does not confirm a write/);
  assert.doesNotMatch(html, /Confirmed write|Possible write/);
});

test('interrupted or failed tasks keep evidence, limit conclusions and suppress downloads', () => {
  for (const state of ['interrupted', 'failed'] as const) {
    const html = history({ audit: { coverage: 'partial', requests: [
      { tool: 'click', outcome: 'written' }, { tool: 'direct', outcome: 'possible' },
      { tool: 'click', outcome: 'rejected', reason: 'control_unavailable' },
      { tool: 'direct', outcome: 'rejected', reason: 'busy' },
      { tool: 'direct', outcome: 'rejected', reason: 'unavailable' },
    ] } }, state);
    assert.match(html, /Confirmed write 1[^]*?Possible write 1[^]*?Rejected 3/);
    assert.match(html, /Coverage is limited[^]*?only this isolated simulation[^]*?No files are available/);
    assert.match(html, /Button unavailable[^]*?Another operation is in progress[^]*?Entry point closed/);
    assert.doesNotMatch(html, /download=|tryout-files|recorded no business operations/);
    const empty = history({ audit: { coverage: 'complete', requests: [] } }, state);
    assert.match(empty, /Coverage is limited/);
    assert.doesNotMatch(empty, /recorded no business operations|tryout-audit-details/);
  }
  assert.doesNotMatch(history({}, 'running'), /tryout-audit/);
});

test('model routing disclosures distinguish local forwarding, remote endpoints and an older service', () => {
  const render = (modelEndpoint?: 'loopback' | 'remote') => renderToStaticMarkup(createElement(TryoutEditor,
    { canStart: true, starting: false, model: 'current', modelEndpoint, start() {} }));
  for (const endpoint of ['loopback', 'remote', undefined] as const) {
    const html = render(endpoint);
    assert.match(html, /separate from workbench chats[^]*?Omit the host and URL/);
    assert.match(html, /related data will be sent to the current answer model[^]*?incur charges/);
    assert.equal(html.includes('may forward requests'), endpoint === 'loopback');
    assert.equal(html.includes('Data may leave this machine'), endpoint === 'remote');
  }
});

test('the comparison is opt-in, tied to model revision and discloses additional cost', () => {
  const render = (modelRevision?: string) => renderToStaticMarkup(createElement(TryoutEditor,
    { canStart: true, starting: false, modelRevision, start() {} }));
  const html = render('revision');
  assert.match(html, /id="tryout-compare"[^>]*aria-describedby="tryout-compare-note"/);
  assert.doesNotMatch(html, /id="tryout-compare"[^>]*checked|Start both runs/);
  assert.match(html, /same task without the plugin[^]*?more model calls and may cost more[^]*?Start simulation/);
  assert.doesNotMatch(render(), /id="tryout-compare"/);
});

type Status = import('./TryoutHistory').TryoutStatus;
type Selected = NonNullable<Status['selected']>;
const common = {
  prompt: 'Same <task>', startedAt: 10, files: [{ path: 'orders.csv', size: 12 }], browser: false,
  state: 'completed', model: 'saved-model', harnessVersion: '1.2.3',
} as const;
const delivered: Selected = {
  ...common, id: 'p&1', pair: { side: 'delivered', other: 'b+2' }, elapsedMs: 3250,
  files: [...common.files], output: 'Package <reply>',
  audit: { coverage: 'complete', requests: [{ tool: 'direct', outcome: 'written' }] },
};
const bare: Selected = {
  ...common, id: 'b+2', pair: { side: 'bare', other: 'p&1' }, elapsedMs: 0,
  files: [...common.files], output: 'Base <reply>',
  audit: { coverage: 'complete', requests: [{ tool: 'click', outcome: 'rejected' }] },
};

function compare(selected: Selected, peer?: Selected) {
  const attempts = [bare, delivered, { ...delivered, pair: undefined, id: 'older' }];
  return renderToStaticMarkup(createElement(TryoutHistory, {
    path: '/tryout', busy: false, select() {},
    data: { state: 'ready', attempts, archiveSha256: 'archive', browserAvailable: false, selected, peer,
      model: 'changed-since-then' },
  }));
}

test('a comparison groups reciprocal IDs, orders the package first, and binds every file and operation to its own run', () => {
  const html = compare(bare, delivered);
  assert.equal(html, compare(delivered, bare));
  assert.equal(html.match(/<option /g)?.length, 2);
  assert.match(html, /<option value="p&amp;1" selected="">Comparison/);
  assert.match(html, /<option value="older"/);
  assert.match(html, /No automatic ranking/);
  assert.doesNotMatch(html, /<task>|<reply>|changed-since-then/);
  const ids = Array.from(html.matchAll(/ id="([^"]+)"/g), match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  const [first, second] = html.split('id="tryout-bare"');
  assert.match(first, /saved-model[^]*?1.2.3[^]*?id="tryout-delivered"[^]*?Elapsed 3.3 s/);
  assert.equal(html.match(/saved-model/g)?.length, 1);
  const changed = compare(delivered, { ...bare, model: 'other-model' });
  assert.match(changed, /id="tryout-delivered"[^]*?saved-model[^]*?id="tryout-bare"[^]*?other-model/);
  assert.match(first, /download="" href="\/tryout\/download\?attempt=p%261&amp;path=orders.csv"[^]*?Confirmed write 1[^]*?Package &lt;reply&gt;/);
  assert.match(second, /Elapsed 0 ms[^]*?download="" href="\/tryout\/download\?attempt=b%2B2&amp;path=orders.csv"[^]*?Rejected 1[^]*?Base &lt;reply&gt;/);
  assert.doesNotMatch(second, /Confirmed write|Package &lt;reply&gt;/);
});

test('paired results keep waiting and running distinct and retain the completed side through failure or interruption', () => {
  const running = { ...delivered, state: 'running' as const, executing: true, activity: 'Preparing' };
  const waiting = { ...bare, state: 'running' as const };
  const html = compare(running, waiting);
  assert.match(html, /id="tryout-delivered"[^]*?Running[^]*?Preparing[^]*?id="tryout-bare"[^]*?Waiting/);
  assert.doesNotMatch(html, /download=""|Operation log/);
  assert.match(compare(delivered, { ...waiting, executing: true }), /id="tryout-result" data-state="running"/);
  for (const state of ['failed', 'interrupted'] as const) {
    const [first, second] = compare(delivered, { ...bare, state, message: 'Ended <early>' }).split('id="tryout-bare"');
    assert.match(first, /download=""[^]*?Package &lt;reply&gt;/);
    assert.match(second, /Ended &lt;early&gt;[^]*?Coverage is limited/);
    assert.doesNotMatch(second, /download=""|tryout-bare-files/);
  }
  const standalone = compare({ ...bare, standalone: true }, { ...delivered, standalone: true });
  assert.match(standalone, /Standalone task/);
  assert.doesNotMatch(standalone, /Operation log/);
});

test('a missing or unrelated peer cannot supply a reply or download under the wrong heading', () => {
  for (const peer of [undefined, { ...bare, id: 'other' }, { ...bare, pair: { ...bare.pair!, other: 'other' } }]) {
    const html = compare(delivered, peer);
    assert.match(html, /other result is unavailable/);
    assert.doesNotMatch(html, /Base &lt;reply&gt;|attempt=b%2B2/);
  }
});

test('a cancelled comparison shows when the second run never started, without speculating about requests', () => {
  const [first, second] = compare({ ...delivered, state: 'interrupted' }, {
    ...bare, state: 'interrupted', notStarted: true, message: 'Cancelled before launch',
    audit: { coverage: 'unavailable', requests: [] },
  }).split('id="tryout-bare"');
  assert.match(first, /Interrupted[^]*?Coverage is limited/);
  assert.match(second, /Not started[^]*?Cancelled before launch/);
  assert.doesNotMatch(second, /Operation log|Coverage is limited|writes cannot be ruled out|Elapsed|download=|tryout-bare-output/);
});
