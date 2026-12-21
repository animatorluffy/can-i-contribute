import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asciiStream, escapeNonAscii, needsAscii, toAscii } from '../src/plain.js';

test('toAscii keeps the report readable where Windows would garble UTF-8', () => {
  assert.equal(toAscii('✓ Yes • ✗ No ! ★ #1 💡 Export … “café” — [█░]'), '+ Yes - x No ! * #1 Export ... "cafe" - [#.]');
  assert.equal(toAscii('plain text stays'), 'plain text stays');
  assert.match(toAscii('日本'), /^\?\?$/);
});

test('escapeNonAscii keeps JSON valid and every character intact', () => {
  const json = JSON.stringify({ text: '✓ “q” 💡 é', n: 1 });
  const escaped = escapeNonAscii(json);
  assert.match(escaped, /^[\x00-\x7f]+$/);
  assert.deepEqual(JSON.parse(escaped), JSON.parse(json));
});

test('ASCII only for Windows output that is redirected outside Git Bash', () => {
  const piped = { isTTY: false };
  assert.equal(needsAscii(piped, { platform: 'win32', env: {} }), true);
  assert.equal(needsAscii(piped, { platform: 'win32', env: { TERM: 'xterm-256color' } }), false);
  assert.equal(needsAscii({ isTTY: true }, { platform: 'win32', env: {} }), false);
  assert.equal(needsAscii(piped, { platform: 'linux', env: {} }), false);
  let written = '';
  const stream = asciiStream({ isTTY: false, write: (text) => (written += text) });
  stream.write('✓ done\n');
  assert.equal(written, '+ done\n');
});
