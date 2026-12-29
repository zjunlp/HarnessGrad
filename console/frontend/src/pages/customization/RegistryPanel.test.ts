import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { Harness } from '../../../../../customization/contract';
import type { ComponentFields } from '../../../../../customization/src/component-contract';

const { module: { ComponentDownload, releaseLicenseName } } = await runnerImport<typeof import('./RegistryPanel')>(
  fileURLToPath(new URL('./RegistryPanel.tsx', import.meta.url)), {
    plugins: [{
      name: 'registry-download-ssr',
      enforce: 'pre',
      resolveId(id) {
        if (id.endsWith('.css')) return '\0test-css';
      },
      load(id) {
        if (id === '\0test-css') return 'export {};';
        if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
        if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ t: en => en });';
      },
    }],
  },
);

const path = '/api/customization/library/fixture/download';
const scope = '?runId=run%2B1&projectId=project%262';

test('public release requires a real license name and preserves known declarations', () => {
  for (const license of [undefined, 'CONFLICT', ' conflict ']) assert.equal(releaseLicenseName(license), '');
  for (const license of ['MIT', 'Apache-2.0', 'Custom terms']) assert.equal(releaseLicenseName(license), license);
});

function render(component: ComponentFields, harness?: Harness, query = '') {
  const html = renderToStaticMarkup(createElement(ComponentDownload, { component, harness, href: path + query }));
  const href = html.match(/href="([^"]+)" download=""/)?.[1].replaceAll('&amp;', '&');
  return { html, href };
}

test('portable MCP downloads default to the selected run and preserve its project scope', () => {
  for (const harness of ['codex', 'pi', 'opencode', 'deepseek-harness'] as const) {
    const { html, href } = render({ kind: 'mcp' }, harness, scope);
    assert.equal(href, path + scope + '&harness=' + harness);
    assert.ok(html.includes(`value="${harness}" selected=""`));
    assert.match(html, /Codex \(codex-mcp\.toml\).*Pi \(pi-mcp\.json\).*OpenCode \(opencode-mcp\.json\)/);
    assert.match(html, /DeepSeek Harness \(deepseek-mcp\.yml\)/);
  }
  const { html, href } = render({ kind: 'mcp' });
  assert.match(html, /value="codex" selected=""/);
  assert.equal(href, path + '?harness=codex');
});

test('pinned services, other component types and legacy skills keep the original download link', () => {
  const components: ComponentFields[] = [
    { kind: 'mcp', runtime: { harness: 'pi' } }, { kind: 'tool' }, { kind: 'skill' }, {},
  ];
  for (const component of components) {
    const { html, href } = render(component, 'opencode', scope);
    assert.doesNotMatch(html, /<select/);
    assert.equal(href, path + scope);
  }
});
