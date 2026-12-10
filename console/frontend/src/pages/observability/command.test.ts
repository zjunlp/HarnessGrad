import assert from 'node:assert/strict';
import { test } from 'node:test';

const { commandView } = await import(new URL('./command.ts', import.meta.url).href) as typeof import('./command');

test('decodes quoted code while retaining the original and remaining arguments', () => {
  const original = "./run --code 'print('\"'\"'hello'\"'\"')\nprint(2)' --show";
  assert.deepEqual(commandView(original), {
    raw: original,
    parsed: true,
    prefix: ['./run', '--code'],
    code: "print('hello')\nprint(2)",
    suffix: ['--show'],
  });
});

test('keeps shell expansions, incomplete quotes, and extra commands as raw text', () => {
  for (const original of [
    'echo $(printf example)', 'run --code "\${example}"', "run --code 'unclosed",
    'printf test | cat', 'run --code note\nprintf next', 'run # --code ignored',
  ]) {
    assert.deepEqual(commandView(original), { raw: original, parsed: false });
  }
});

test('only decodes a present code argument', () => {
  assert.deepEqual(commandView('run --code'), { raw: 'run --code', parsed: false });
  assert.deepEqual(commandView("run --code ''"), {
    raw: "run --code ''", parsed: true, prefix: ['run', '--code'], code: '', suffix: [],
  });
});
