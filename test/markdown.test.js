import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze } from '../src/classify.js';
import { commentBodies, stripComments } from '../src/markdown.js';
import { findAgentTraps } from '../src/traps.js';

test('comments are stripped and read like before, and an unclosed one stays as text', () => {
  assert.equal(stripComments('a<!-- x -->b<!--y-->c', '|'), 'a|b|c');
  assert.deepEqual(commentBodies('a<!-- x -->b<!--y-->c'), [' x ', 'y']);
  assert.equal(stripComments('a <!-- never closed'), 'a <!-- never closed');
});

test('a file full of unclosed comments, brackets or "<" is still checked quickly', () => {
  for (const text of ['<!--'.repeat(50000), '['.repeat(50000) + ']('.repeat(50000), '<'.repeat(100000)]) {
    const files = [{ path: 'AGENTS.md', text: `${text}\n\nAI help is welcome.` }];
    const start = Date.now();
    analyze(files);
    findAgentTraps(files);
    assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
  }
});
