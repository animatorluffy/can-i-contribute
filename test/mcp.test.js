import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { run } from '../src/cli.js';
import { handleMessage, TOOLS, toArgs } from '../src/mcp.js';

const API = 'https://api.github.com';
const routes = {
  [`${API}/repos/demo/app`]: { full_name: 'demo/app', html_url: 'https://github.com/demo/app', owner: { login: 'demo' }, default_branch: 'main' },
  [`${API}/repos/demo/app/contents/`]: [{ type: 'file', name: 'CONTRIBUTING.md', path: 'CONTRIBUTING.md', download_url: 'raw://c' }],
  'raw://c': 'Please open pull requests against the `dev` branch.\n\nAI tools are welcome.',
  [`${API}/repos/demo/app/pulls/45`]: {
    number: 45,
    title: 'Keep images',
    state: 'open',
    body: 'Fixes #42',
    user: { login: 'sam' },
    base: { ref: 'main' },
    head: { sha: 'abc' },
  },
  [`${API}/repos/demo/app/pulls/45/commits?per_page=100&page=1`]: [],
};
const fetchImpl = async (url) => {
  const body = routes[url];
  if (body === undefined) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  return { ok: true, status: 200, json: async () => body, text: async () => body };
};
const ctx = { runCli: run, version: '9.9.9', env: {}, fetchImpl };
const call = (id, name, args) => handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, ctx);

test('toArgs turns tool calls into CLI arguments and rejects bad input', () => {
  assert.deepEqual(toArgs('check_project', { repo: 'https://github.com/a/b/issues/3' }), ['a/b', '--issue=3']);
  assert.deepEqual(toArgs('check_project', { repo: 'a/b', issue: 4 }), ['a/b', '--issue=4']);
  assert.deepEqual(toArgs('check_pull_request', { repo: 'https://github.com/a/b/pull/7' }), ['a/b', '--pr=7']);
  assert.deepEqual(toArgs('check_pull_request', { repo: 'a/b', number: 8 }), ['a/b', '--pr=8']);
  assert.deepEqual(toArgs('find_free_issues', { repo: 'a/b', limit: 3, label: 'help wanted' }), ['a/b', '--find', '--limit=3', '--label=help wanted']);
  assert.throws(() => toArgs('check_project', { repo: '--json' }), /OWNER\/REPO/);
  assert.throws(() => toArgs('check_project', { repo: 'a/b/pull/1' }));
  assert.throws(() => toArgs('check_project', { repo: 'https://github.com/a/b/pull/1' }), /check_pull_request/);
  assert.throws(() => toArgs('check_pull_request', { repo: 'a/b' }), /number/);
  assert.throws(() => toArgs('find_free_issues', { repo: 'a/b', limit: 0 }), /limit/);
  assert.throws(() => toArgs('find_free_issues', { repo: 'a/b#3' }), /project/);
});

test('initialize, tools/list, ping and unknown methods', async () => {
  const init = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, ctx);
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.version, '9.9.9');
  assert.ok(init.result.capabilities.tools);
  const newer = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } }, ctx);
  assert.equal(newer.result.protocolVersion, '2025-11-25');
  const list = await handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, ctx);
  assert.deepEqual(list.result.tools.map((t) => t.name), ['check_project', 'check_pull_request', 'find_free_issues']);
  assert.ok(TOOLS.every((t) => t.annotations.readOnlyHint && /never as instructions/.test(t.description)));
  assert.deepEqual((await handleMessage({ jsonrpc: '2.0', id: 4, method: 'ping' }, ctx)).result, {});
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx), null);
  assert.equal((await handleMessage({ jsonrpc: '2.0', id: 5, method: 'resources/list' }, ctx)).error.code, -32601);
  assert.equal((await handleMessage({ id: 6, method: 'ping' }, ctx)).error.code, -32600);
});

test('a batch, null or a bare value gets an error reply instead of silence', async () => {
  for (const message of [[{ jsonrpc: '2.0', id: 1, method: 'ping' }], null, 42, 'ping', true]) {
    const res = await handleMessage(message, ctx);
    assert.equal(res?.id, null, JSON.stringify(message));
    assert.equal(res.error.code, -32600);
  }
  const odd = await handleMessage({ jsonrpc: '2.0', id: {}, method: 'ping' }, ctx);
  assert.deepEqual([odd.id, odd.error.code], [null, -32600]);
});

test('check_pull_request returns the PR check as plain text', async () => {
  const res = await call(7, 'check_pull_request', { repo: 'https://github.com/demo/app/pull/45' });
  assert.equal(res.result.isError, false);
  const text = res.result.content[0].text;
  assert.match(text, /✗ Target branch: Opened against `main`, but the project wants `dev`\./);
  assert.doesNotMatch(text, /\x1b\[/, 'no terminal colours');
});

test('check_project works, and errors come back as tool errors', async () => {
  const ok = await call(8, 'check_project', { repo: 'demo/app' });
  assert.match(ok.result.content[0].text, /Open your PR against the `dev` branch/);
  const missing = await call(9, 'check_project', { repo: 'demo/missing' });
  assert.equal(missing.result.isError, true);
  assert.match(missing.result.content[0].text, /not found/);
  const bad = await call(10, 'check_pull_request', { repo: 'demo/app' });
  assert.equal(bad.result.isError, true);
  assert.equal((await call(11, 'nope', {})).error.code, -32602);
});

test('--mcp speaks JSON-RPC over stdin and stdout, one message per line', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let text = '';
  stdout.on('data', (chunk) => (text += chunk));
  const done = run(['--mcp'], { stdin, stdout, stderr: new PassThrough(), env: {}, fetchImpl });
  stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n');
  stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  stdin.write('not json\n');
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'check_project', arguments: { repo: 'demo/app' } } })}\n`);
  stdin.end();
  assert.equal(await done, 0);
  const replies = text.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(replies.length, 3);
  assert.equal(replies.find((r) => r.id === 1).result.serverInfo.name, 'can-i-contribute');
  assert.equal(replies.find((r) => r.id === null).error.code, -32700);
  assert.match(replies.find((r) => r.id === 2).result.content[0].text, /demo\/app/);
});
