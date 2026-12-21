import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findFreeIssues, preFilter } from '../src/find.js';
import { run } from '../src/cli.js';

const NOW = Date.parse('2026-12-08T12:00:00Z');
const user = (login) => ({ login, type: 'User' });
const issue = (number, extra = {}) => ({
  number,
  title: `Issue ${number}`,
  html_url: `https://github.com/demo/app/issues/${number}`,
  state: 'open',
  labels: [],
  assignees: [],
  comments: 0,
  user: user('reporter'),
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-05T00:00:00Z',
  body: 'Something is broken.',
  ...extra,
});

test('preFilter drops pull requests, assigned issues and dead labels, and puts help-wanted first', () => {
  const { candidates, skipped } = preFilter([
    issue(1),
    issue(2, { pull_request: {} }),
    issue(3, { assignees: [user('dev')] }),
    issue(4, { labels: [{ name: 'wontfix' }] }),
    issue(5, { labels: [{ name: 'question' }] }),
    issue(6, { labels: [{ name: 'help wanted' }] }),
    issue(7, { labels: ['good first issue'] }),
  ]);
  assert.deepEqual(candidates.map((i) => i.number), [6, 7, 1]);
  assert.deepEqual(skipped, { assigned: 1, label: 2, beginner: 0 });
});

test('preFilter leaves out beginner issues when the project bans AI on them', () => {
  const { candidates, skipped } = preFilter([issue(1), issue(2, { labels: [{ name: 'good first issue' }] })], { skipBeginner: true });
  assert.deepEqual(candidates.map((i) => i.number), [1]);
  assert.equal(skipped.beginner, 1);
});

function fakeClient(issues, details = {}) {
  const calls = [];
  return {
    calls,
    searchUnclaimedIssues: async () => null,
    listOpenIssues: async () => issues,
    getIssueDetails: async (_o, _r, found) => {
      calls.push(found.number);
      return { issue: found, comments: [], timeline: [], ...details[found.number] };
    },
  };
}

test('findFreeIssues keeps only issues nobody is on', async () => {
  const openPr = {
    timeline: [
      {
        event: 'cross-referenced',
        source: { issue: { number: 90, title: 'Fix', state: 'open', user: user('x'), pull_request: {}, repository: { full_name: 'demo/app' } } },
      },
    ],
  };
  const claimed = { comments: [{ user: user('helper'), created_at: '2026-12-06T00:00:00Z', body: "I'd like to work on this." }] };
  const client = fakeClient([issue(1), issue(2), issue(3, { comments: 1 })], { 2: openPr, 3: claimed });
  const result = await findFreeIssues(client, 'demo', 'app', { repoFullName: 'demo/app', now: NOW });
  assert.deepEqual(result.free.map((i) => i.number), [1]);
  assert.equal(result.free[0].updatedDaysAgo, 3);
  assert.deepEqual(result.skipped, { assigned: 0, label: 0, beginner: 0, taken: 1, claimed: 1, 'pr-mentioned': 0, 'maybe-fixed': 0, waiting: 0 });
  assert.equal(result.checked, 3);
});

test('findFreeIssues stops at the limit, so it saves GitHub requests', async () => {
  const client = fakeClient(Array.from({ length: 20 }, (_, i) => issue(i + 1)));
  const result = await findFreeIssues(client, 'demo', 'app', { limit: 3, now: NOW });
  assert.equal(result.free.length, 3);
  assert.deepEqual(client.calls, [1, 2, 3]);
  assert.equal(result.unchecked, 17);
});

// ---- CLI ---------------------------------------------------------------------------

const API = 'https://api.github.com';
function fakeGitHub(routes, seen = []) {
  return async (url) => {
    seen.push(url);
    const body = routes[url];
    if (body === undefined) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    return { ok: true, status: 200, json: async () => body, text: async () => body };
  };
}
function capture() {
  let text = '';
  return { stream: { write: (chunk) => (text += chunk), isTTY: false }, read: () => text };
}
const repo = (policy) => ({
  [`${API}/repos/demo/app`]: { full_name: 'demo/app', html_url: 'https://github.com/demo/app', owner: { login: 'demo' } },
  [`${API}/repos/demo/app/contents/`]: [{ type: 'file', name: 'CONTRIBUTING.md', path: 'CONTRIBUTING.md', download_url: 'raw://c' }],
  'raw://c': policy,
});

test('--find lists free issues with a star for help wanted', async () => {
  const routes = {
    ...repo('You may use AI tools, but you must understand your change.'),
    [`${API}/repos/demo/app/issues?state=open&sort=updated&direction=desc&per_page=100`]: [
      issue(1),
      issue(2, { labels: [{ name: 'help wanted' }] }),
      issue(3, { assignees: [user('dev')] }),
    ],
  };
  const out = capture();
  const code = await run(['demo/app', '--find'], { stdout: out.stream, stderr: out.stream, env: {}, fetchImpl: fakeGitHub(routes), now: NOW });
  const text = out.read();
  assert.equal(code, 0);
  assert.match(text, /Free issues:\n {2}★ #2 {2}Issue 2\n.*help wanted; 0 comments, updated 3 days ago/);
  assert.match(text, / {4}#1 {2}Issue 1/);
  assert.match(text, /Left out: 1 assigned\./);
  assert.doesNotMatch(text, /Before you open a PR/);
});

test('--find does not search a project that bans AI', async () => {
  const seen = [];
  const routes = repo('Please do not open pull requests generated with an LLM.');
  const out = capture();
  await run(['demo/app', '--find', '--json'], { stdout: out.stream, stderr: out.stream, env: {}, fetchImpl: fakeGitHub(routes, seen), now: NOW });
  assert.deepEqual(JSON.parse(out.read()).find, { stopped: 'banned' });
  assert.ok(!seen.some((url) => url.includes('/issues?')), 'no issue search for a banned project');
});

test('--find with an issue link or a bad --limit is an error', async () => {
  const out = capture();
  assert.equal(await run(['demo/app#3', '--find'], { stdout: out.stream, stderr: out.stream, env: {}, fetchImpl: fakeGitHub({}) }), 1);
  assert.match(out.read(), /Give a project link, not an issue/);
  assert.equal(await run(['demo/app', '--find', '--limit', '0'], { stdout: out.stream, stderr: out.stream, env: {}, fetchImpl: fakeGitHub({}) }), 1);
  assert.match(out.read(), /--limit needs a positive number/);
});

test('findFreeIssues uses search results first and falls back to the plain list', async () => {
  const listed = [];
  const client = {
    searchUnclaimedIssues: async () => ({ total: 42, items: [issue(5)] }),
    listOpenIssues: async () => listed.push('list') && [],
    getIssueDetails: async (_o, _r, found) => ({ issue: found, comments: [], timeline: [] }),
  };
  const result = await findFreeIssues(client, 'demo', 'app', { now: NOW });
  assert.equal(result.source, 'search');
  assert.equal(result.openIssues, 42);
  assert.equal(result.unchecked, 41, 'counts issues search found but did not return');
  assert.deepEqual(result.free.map((i) => i.number), [5]);
  assert.deepEqual(listed, []);

  client.searchUnclaimedIssues = async () => {
    throw new Error('search rate limit');
  };
  client.listOpenIssues = async () => [issue(6), issue(7, { pull_request: {} })];
  const fallback = await findFreeIssues(client, 'demo', 'app', { now: NOW });
  assert.equal(fallback.source, 'list');
  assert.equal(fallback.openIssues, 1);
  assert.deepEqual(fallback.free.map((i) => i.number), [6]);
});

test('--find asks search for unassigned issues without a linked pull request', async () => {
  const seen = [];
  const q = encodeURIComponent('repo:demo/app is:issue is:open no:assignee -linked:pr label:"help wanted"');
  const routes = {
    ...repo('You may use AI tools.'),
    [`${API}/search/issues?q=${q}&sort=updated&order=desc&per_page=100`]: { total_count: 1, items: [issue(9)] },
  };
  const out = capture();
  await run(['demo/app', '--find', '--label', 'help wanted'], { stdout: out.stream, stderr: out.stream, env: {}, fetchImpl: fakeGitHub(routes, seen), now: NOW });
  assert.match(out.read(), /#9 {2}Issue 9/);
  assert.match(out.read(), /1 open issue has no one assigned and no linked pull request; checked the 1 most recently active closely\./);
  assert.ok(!seen.some((url) => url.includes('/issues?state=open')), 'no plain issue list when search works');
});

test('a rate limit error says when the limit resets', async () => {
  const reset = Math.floor(NOW / 1000) + 1800;
  const fetchImpl = async () => ({ ok: false, status: 403, headers: new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }), json: async () => ({}) });
  const out = capture();
  assert.equal(await run(['demo/app'], { stdout: out.stream, stderr: out.stream, env: {}, fetchImpl }), 1);
  const time = new Date(reset * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  assert.match(out.read(), new RegExp(`60 requests an hour from your internet connection\\. It resets at ${time}\\.\\nTo get 5,000 an hour, set a GITHUB_TOKEN`));

  const slowDown = async () => ({ ok: false, status: 403, headers: new Headers({ 'x-ratelimit-remaining': '12' }), json: async () => ({}) });
  const out2 = capture();
  assert.equal(await run(['demo/app'], { stdout: out2.stream, stderr: out2.stream, env: {}, fetchImpl: slowDown }), 1);
  assert.match(out2.read(), /GitHub asked to slow down/);
});

test('a bad token and a refused request get their own messages, not "rate limit"', async () => {
  const reply = (status, headers = {}, body = {}) => async () => ({ ok: false, status, headers: new Headers(headers), json: async () => body });
  const cases = [
    [reply(401), { GITHUB_TOKEN: 'old' }, /did not accept your GITHUB_TOKEN/],
    [reply(403, { 'x-ratelimit-remaining': '4000', 'x-github-sso': 'required; url=https://github.com/orgs/x/sso' }), { GITHUB_TOKEN: 't' }, /approved for SSO/],
    [reply(403, { 'x-ratelimit-remaining': '4000' }, { message: 'Resource not accessible by personal access token' }), { GITHUB_TOKEN: 't' }, /GitHub refused the request: Resource not accessible/],
    [reply(403, { 'x-ratelimit-remaining': '4000' }, { message: 'You have exceeded a secondary rate limit.' }), { GITHUB_TOKEN: 't' }, /GitHub asked to slow down/],
  ];
  for (const [fetchImpl, env, expected] of cases) {
    const out = capture();
    assert.equal(await run(['demo/app'], { stdout: out.stream, stderr: out.stream, env, fetchImpl }), 1);
    assert.match(out.read(), expected);
  }
});

test('--find with a label nothing matches says to check the label name', async () => {
  const q = encodeURIComponent('repo:demo/app is:issue is:open no:assignee -linked:pr label:"bugg"');
  const routes = {
    ...repo('You may use AI tools.'),
    [`${API}/search/issues?q=${q}&sort=updated&order=desc&per_page=100`]: { total_count: 0, items: [] },
  };
  const out = capture();
  await run(['demo/app', '--find', '--label', 'bugg'], { stdout: out.stream, stderr: out.stream, env: {}, fetchImpl: fakeGitHub(routes), now: NOW });
  assert.match(out.read(), /No open issue with the label "bugg" is free of an assignee and a linked pull request\. Check the label's exact name \(labels: https:\/\/github\.com\/demo\/app\/labels\)\./);
  assert.doesNotMatch(out.read(), /checked the 0/);
});
