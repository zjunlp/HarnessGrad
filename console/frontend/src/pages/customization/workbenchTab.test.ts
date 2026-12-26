import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reserveWorkbenchTab } from './workbenchTab.ts';

test('only a reserved tab receives the exact loopback launch URL, without opener or referrer', t => {
  const clicked: string[] = [];
  const document = {
    body: { style: {} },
    createElement(tag: string) {
      assert.equal(tag, 'a');
      return { href: '', rel: '', click() {
        assert.equal(this.rel, 'noopener noreferrer');
        clicked.push(this.href);
      } };
    },
  };
  const tab = { document, closed: false, opener: {}, close() { this.closed = true; } };
  let blocked = true;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    open(url: string, target: string) {
      assert.equal(url, 'about:blank');
      assert.equal(target, '_blank');
      return blocked ? null : tab;
    },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  assert.equal(reserveWorkbenchTab('Opening…'), undefined);
  blocked = false;
  const reserved = reserveWorkbenchTab('Opening…')!;
  assert.equal(tab.opener, null);
  const url = 'http://127.0.0.1:49000/' + 'a'.repeat(41) + '-_/';
  for (const invalid of [
    null, [url], 'javascript:void(0)', url + '?other', url + '#other', url + 'file', url.slice(0, -2) + '/',
    url.replace('127.0.0.1', 'example.org'), url.replace('127.0.0.1', 'user@127.0.0.1'),
    url.replace('49000', '65536'), url.replace('49000', '80'), url.replace('49000/', '49000/../'),
  ]) assert.equal(reserved.navigate(invalid), false);
  assert.deepEqual(clicked, []);
  assert.equal(reserved.navigate(url), true);
  assert.deepEqual(clicked, [url]);
  tab.document = { ...document };
  assert.equal(reserved.navigate(url), false);
  reserved.close();
  assert.equal(tab.closed, false);
  reserveWorkbenchTab('Opening…')!.close();
  assert.equal(tab.closed, true);
});
