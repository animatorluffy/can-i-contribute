import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildChecklist } from '../src/checklist.js';
import { analyze } from '../src/classify.js';
import { checkPullRequest, visibleLines } from '../src/pr.js';
import { run } from '../src/cli.js';

const file = (path, text) => ({ path, label: path, text });
const commit = (sha, message, email = 'sam@example.com', parents = 1) => ({
  sha,
  commit: { message, author: { email } },
  parents: Array.from({ length: parents }, () => ({})),
});
const byId = (result) => Object.fromEntries(result.checks.map((c) => [c.id, c]));

const RULES = file(
  'CONTRIBUTING.md',
  `# Contributing

Please sign off your commits with git commit -s.

Please open pull requests against the \`dev\` branch.

Commit messages must follow Conventional Commits.

All contributors must sign the CLA.

Link the issue in your PR description with Fixes #123.

Add a changelog entry for user-facing changes.

Include tests for behavior changes.

## AI

AI tools are welcome. Please disclose AI use in your pull request.`,
);
const TEMPLATE = file(
  '.github/pull_request_template.md',
  `## What does this change?

<!-- Describe your change. -->

## How was it tested?

## Checklist

- [ ] I added tests
- [ ] I updated the changelog`,
);

function setup(pr, extra = {}) {
  const files = [RULES, TEMPLATE];
  const checklist = buildChecklist(files, { defaultBranch: 'main' });
  return checkPullRequest({
    pr: { number: 9, title: 'fix: keep images in PDF export', state: 'open', base: { ref: 'dev' }, user: { login: 'sam' }, ...pr },
    checklist,
    policy: analyze(files),
    templateText: TEMPLATE.text,
    ...extra,
  });
}

const GOOD_BODY = `## What does this change?

Images were dropped when exporting. Fixes #42.

## How was it tested?

Exported three notes with images. Claude Code helped write the test.

## Checklist

- [x] I added tests
- [x] I updated the changelog`;

test('a pull request that follows every rule passes', () => {
  const result = setup(
    { body: GOOD_BODY },
    {
      commits: [commit('aaaaaaa1', 'fix: keep images\n\nSigned-off-by: Sam <sam@example.com>')],
      changedFiles: ['src/export.js', 'test/export.test.js', 'CHANGELOG.md'],
      statuses: [{ context: 'license/cla', state: 'success' }],
    },
  );
  const checks = byId(result);
  for (const id of ['target-branch', 'sign-off', 'commit-style', 'cla', 'pr-template', 'ai-disclosure', 'link-issue', 'changelog', 'tests']) {
    assert.equal(checks[id].status, 'pass', `${id}: ${checks[id].summary}`);
  }
  assert.equal(result.summary.fail, 0);
});

test('finds the usual mistakes', () => {
  const result = setup(
    { title: 'Keep images', base: { ref: 'main' }, body: TEMPLATE.text },
    {
      commits: [commit('bbbbbbb2', 'Keep images'), commit('ccccccc3', "Merge branch 'main' into fix", 'x@y', 2)],
      changedFiles: ['src/export.js'],
      checkRuns: [{ name: 'cla/google', status: 'completed', conclusion: 'failure' }],
    },
  );
  const checks = byId(result);
  assert.equal(checks['target-branch'].status, 'fail');
  assert.match(checks['target-branch'].summary, /wants `dev`/);
  assert.equal(checks['sign-off'].status, 'fail');
  assert.match(checks['sign-off'].summary, /1 of 1 commit has no "Signed-off-by"/, 'the merge commit is not counted');
  assert.deepEqual(checks['sign-off'].details, ['bbbbbbb Keep images']);
  assert.equal(checks['commit-style'].status, 'fail');
  assert.equal(checks.cla.status, 'fail');
  assert.equal(checks['pr-template'].status, 'fail');
  assert.match(checks['pr-template'].summary, /still the template/);
  assert.equal(checks['ai-disclosure'].status, 'fail');
  assert.equal(checks['link-issue'].status, 'fail');
  assert.equal(checks.changelog.status, 'warn');
  assert.equal(checks.tests.status, 'warn');
  assert.equal(checks['target-branch'].rule.file, 'CONTRIBUTING.md');
});

test('a partly filled template lists empty sections and unticked boxes', () => {
  const body = `## What does this change?

Images were dropped. Fixes #42.

## How was it tested?

## Checklist

- [ ] I added tests
- [x] I updated the changelog`;
  const check = byId(setup({ body }))['pr-template'];
  assert.equal(check.status, 'warn');
  assert.deepEqual(check.details, ['Empty sections: "How was it tested?"', '1 box is not ticked: "I added tests"']);
});

test('unticked boxes in a "pick one" list are fine once one is ticked', () => {
  const template = '## Type of change\n\n- [ ] Bug fix\n- [ ] New feature\n\n## Checklist\n\n- [ ] I have added tests for my changes\n- [ ] I updated the docs';
  const body = '## Type of change\n\n- [x] Bug fix\n- [ ] New feature\n\n## Checklist\n\n- [x] I have added tests for my changes\n- [ ] I updated the docs\n\nFixes #3';
  const result = checkPullRequest({ pr: { body }, checklist: buildChecklist([file('.github/pull_request_template.md', template)]), templateText: template });
  assert.deepEqual(byId(result)['pr-template'].details, ['1 box is not ticked: "I updated the docs"']);
});

test('an empty description fails the template check', () => {
  assert.equal(byId(setup({ body: null }))['pr-template'].status, 'fail');
  assert.match(byId(setup({ body: '<!-- only a comment -->' }))['pr-template'].summary, /empty/);
});

test('a sign-off with another email than the author is a warning', () => {
  const check = byId(setup({ body: GOOD_BODY }, { commits: [commit('d1', 'fix: a\n\nSigned-off-by: Sam <other@example.com>')] }))['sign-off'];
  assert.equal(check.status, 'warn');
});

test('a failed DCO bot fails the sign-off check even when every commit looks signed', () => {
  const check = byId(
    setup(
      { body: GOOD_BODY },
      {
        commits: [commit('d1', 'fix: a\n\nSigned-off-by: Sam <sam@example.com>')],
        checkRuns: [{ name: 'DCO', status: 'completed', conclusion: 'action_required' }],
      },
    ),
  )['sign-off'];
  assert.equal(check.status, 'fail');
  assert.match(check.summary, /DCO check "DCO" failed/);
});

test('commit style: a good PR title with plain commits is only a warning', () => {
  const check = byId(setup({ body: GOOD_BODY }, { commits: [commit('e1', 'wip')] }))['commit-style'];
  assert.equal(check.status, 'warn');
  assert.match(check.summary, /squashes/);
});

test('a CLA rule with no CLA check on the commit asks you to look yourself', () => {
  assert.equal(byId(setup({ body: GOOD_BODY }, { commits: [] })).cla.status, 'manual');
  const pending = byId(setup({ body: GOOD_BODY }, { checkRuns: [{ name: 'EasyCLA', status: 'in_progress' }] })).cla;
  assert.equal(pending.status, 'warn');
});

test('AI disclosure counts a commit trailer, but not an unticked box or a template comment', () => {
  const trailer = [commit('f1', 'fix: a\n\nAssisted-by: Claude Code\nSigned-off-by: Sam <sam@example.com>')];
  assert.equal(byId(setup({ body: 'Fixes #1' }, { commits: trailer }))['ai-disclosure'].status, 'pass');
  const untickedBox = 'Fixes #1\n\n- [ ] I used AI tools';
  assert.equal(byId(setup({ body: untickedBox }))['ai-disclosure'].status, 'fail');
  const tickedBox = 'Fixes #1\n\n- [x] I used AI tools';
  assert.equal(byId(setup({ body: tickedBox }))['ai-disclosure'].status, 'pass');
  assert.equal(byId(setup({ body: 'Fixes #1 <!-- Say if AI helped -->' }))['ai-disclosure'].status, 'fail');
});

test('linked issue: a bare mention is a warning, a closing word passes, code blocks do not count', () => {
  assert.equal(byId(setup({ body: 'See #12' }))['link-issue'].status, 'warn');
  assert.equal(byId(setup({ body: 'Closes https://github.com/demo/app/issues/12' }))['link-issue'].status, 'pass');
  assert.equal(byId(setup({ body: 'Resolves other/repo#12' }))['link-issue'].status, 'pass');
  assert.equal(byId(setup({ body: '```\nFixes #12\n```' }))['link-issue'].status, 'fail');
});

test('with no rules, only the linked issue is checked, and not linking one is just a note', () => {
  const result = checkPullRequest({ pr: { number: 1, title: 'x', body: 'Small typo fix.', base: { ref: 'main' } } });
  assert.deepEqual(result.checks.map((c) => c.id), ['link-issue']);
  assert.equal(result.checks[0].status, 'warn');
});

test('state reads merged, closed and draft', () => {
  assert.equal(checkPullRequest({ pr: { merged_at: '2026-01-01', state: 'closed' } }).state, 'merged');
  assert.equal(checkPullRequest({ pr: { state: 'closed' } }).state, 'closed');
  assert.equal(checkPullRequest({ pr: { state: 'open', draft: true } }).state, 'draft');
});

test('visibleLines drops comments and code blocks', () => {
  assert.deepEqual(visibleLines('a\n<!-- b\nc -->\n```\nd\n```\n\ne'), ['a', 'e']);
});

// ---- the command ---------------------------------------------------------------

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

const repo = {
  [`${API}/repos/demo/app`]: { full_name: 'demo/app', html_url: 'https://github.com/demo/app', owner: { login: 'demo' }, default_branch: 'main' },
  [`${API}/repos/demo/app/contents/`]: [{ type: 'file', name: 'CONTRIBUTING.md', path: 'CONTRIBUTING.md', download_url: 'raw://c' }],
  'raw://c': 'Please sign off your commits with git commit -s.\n\nPlease open pull requests against the `dev` branch.',
  [`${API}/repos/demo/app/pulls/45`]: {
    number: 45,
    title: 'Keep images',
    state: 'open',
    body: 'Fixes #42',
    html_url: 'https://github.com/demo/app/pull/45',
    user: { login: 'sam' },
    base: { ref: 'main' },
    head: { sha: 'abc' },
  },
  [`${API}/repos/demo/app/pulls/45/commits?per_page=100&page=1`]: [commit('1234567', 'Keep images')],
  [`${API}/repos/demo/app/commits/abc/status`]: { statuses: [] },
  [`${API}/repos/demo/app/commits/abc/check-runs?per_page=100&page=1`]: { check_runs: [] },
  [`${API}/repos/demo/app/issues/45`]: { number: 45, title: 'Keep images', pull_request: {} },
};

test('a pull request link prints the PR check', async () => {
  const out = capture();
  const seen = [];
  const code = await run(['https://github.com/demo/app/pull/45'], { stdout: out.stream, stderr: out.stream, env: {}, fetchImpl: fakeGitHub(repo, seen) });
  const text = out.read();
  assert.equal(code, 0);
  assert.match(text, /Pull request #45: Keep images\n {2}by @sam, into `main`, 1 commit, open/);
  assert.match(text, /✗ Target branch: Opened against `main`, but the project wants `dev`\./);
  assert.match(text, /✗ Signed-off commits: 1 of 1 commit has no "Signed-off-by" line\./);
  assert.match(text, /CONTRIBUTING\.md: "Please sign off your commits/);
  assert.match(text, /✓ Linked issue/);
  assert.match(text, /Result: 2 to fix, 1 OK\./);
  assert.ok(!seen.some((u) => u.includes('/files')), 'no changelog or test rule, so the changed files are not read');
  assert.ok(!seen.some((u) => u.includes('/pulls?state=closed')), 'merge stats are not needed for a PR check');
});

test('owner/repo#45 and --pr 45 also check the pull request; --fail-on-problems exits 3', async () => {
  for (const args of [['demo/app#45'], ['demo/app', '--pr', '45']]) {
    const out = capture();
    await run([...args, '--json'], { stdout: out.stream, stderr: out.stream, env: {}, fetchImpl: fakeGitHub(repo) });
    assert.equal(JSON.parse(out.read()).pullRequest.summary.fail, 2, args.join(' '));
  }
  const out = capture();
  const code = await run(['demo/app', '--pr', '45', '--fail-on-problems'], { stdout: out.stream, stderr: out.stream, env: {}, fetchImpl: fakeGitHub(repo) });
  assert.equal(code, 3);
});

test('a missing pull request and bad flags give clear errors', async () => {
  const out = capture();
  assert.equal(await run(['demo/app', '--pr', '99'], { stdout: out.stream, stderr: out.stream, env: {}, fetchImpl: fakeGitHub(repo) }), 1);
  assert.match(out.read(), /Pull request #99 not found/);
  const both = capture();
  assert.equal(await run(['demo/app', '--pr', '1', '--issue', '2'], { stdout: both.stream, stderr: both.stream }), 1);
  assert.match(both.read(), /not both/);
  const find = capture();
  assert.equal(await run(['https://github.com/demo/app/pull/1', '--find'], { stdout: find.stream, stderr: find.stream }), 1);
});

test('a refused extra request does not stop the PR check, and offline gets a plain message', async () => {
  const fake = fakeGitHub(repo);
  const refusing = async (url) =>
    url.includes('/check-runs') || url.includes('/status')
      ? { ok: false, status: 403, headers: new Headers({ 'x-ratelimit-remaining': '4000' }), json: async () => ({ message: 'Resource not accessible by personal access token' }) }
      : fake(url);
  const out = capture();
  assert.equal(await run(['demo/app#45', '--json'], { stdout: out.stream, stderr: out.stream, env: { GITHUB_TOKEN: 't' }, fetchImpl: refusing }), 0);
  assert.equal(JSON.parse(out.read()).pullRequest.summary.fail, 2);

  const offline = capture();
  const fetchImpl = async () => {
    throw new TypeError('fetch failed');
  };
  assert.equal(await run(['demo/app'], { stdout: offline.stream, stderr: offline.stream, env: {}, fetchImpl }), 1);
  assert.match(offline.read(), /Could not reach GitHub/);

  // A connection lost after the PR itself loaded still stops with that message.
  const dropping = async (url) => {
    if (url.includes('/commits') || url.includes('/status') || url.includes('/check-runs')) throw new TypeError('fetch failed');
    return fake(url);
  };
  const midway = capture();
  assert.equal(await run(['demo/app#45'], { stdout: midway.stream, stderr: midway.stream, env: {}, fetchImpl: dropping }), 1);
  assert.match(midway.read(), /Could not reach GitHub/);
});

test('the sign-off fix does not count back past merge commits', () => {
  const checklist = [{ id: 'sign-off', label: '', file: 'CONTRIBUTING.md', sentence: 'Sign off.' }];
  const pr = { number: 1, title: 'x', body: '', base: { ref: 'main' }, head: { sha: 'a' } };
  const plain = checkPullRequest({ pr, commits: [commit('1', 'a'), commit('2', 'b')], checklist });
  assert.match(plain.checks.find((c) => c.id === 'sign-off').fix, /HEAD~2/);
  const merged = checkPullRequest({ pr, commits: [commit('1', 'a'), commit('2', 'Merge main', 'sam@example.com', 2), commit('3', 'b')], checklist });
  assert.match(merged.checks.find((c) => c.id === 'sign-off').fix, /upstream\/main/);
});

test('changed files are read past the first 100', async () => {
  const routes = { ...repo };
  routes['raw://c'] = 'Please add tests for your change.';
  routes[`${API}/repos/demo/app/pulls/45/files?per_page=100&page=1`] = Array.from({ length: 100 }, (_, i) => ({ filename: `src/f${i}.js` }));
  routes[`${API}/repos/demo/app/pulls/45/files?per_page=100&page=2`] = [{ filename: 'test/f.test.js' }];
  const out = capture();
  await run(['demo/app#45', '--json'], { stdout: out.stream, stderr: out.stream, env: {}, fetchImpl: fakeGitHub(routes) });
  assert.equal(JSON.parse(out.read()).pullRequest.checks.find((c) => c.id === 'tests').status, 'pass');
});

test('signed commits: a project that wants verified signatures gets its own item, not sign-off', () => {
  const text = [
    'This repository requires verified commit signatures on protected branches.',
    'A `Signed-off-by` line in the commit message is not enough to satisfy this requirement.',
  ].join('\n\n');
  const checklist = buildChecklist([file('contributing.md', text)]);
  assert.deepEqual(checklist.map((c) => c.id), ['signed-commits']);
  const pr = { number: 1, title: 'x', body: '', base: { ref: 'main' }, head: { sha: 'a' } };
  const signed = (sha, verified) => ({ ...commit(sha, `change ${sha}`), commit: { message: `change ${sha}`, verification: { verified } } });
  const check = (commits) => checkPullRequest({ pr, commits, checklist }).checks.find((c) => c.id === 'signed-commits');
  assert.equal(check([signed('1', true), signed('2', true)]).status, 'pass');
  const bad = check([signed('1', true), signed('2', false)]);
  assert.equal(bad.status, 'fail');
  assert.match(bad.summary, /1 of 2 commits are not signed/);
  assert.match(bad.fix, /-S/);
  assert.equal(check([commit('1', 'a')]).status, 'manual');
  assert.equal(check([]).status, 'manual');
});

test('"optional" steps are not checklist items', () => {
  const text = "Adding a changelog entry is optional, a maintainer will write one if you're not sure how to.";
  assert.deepEqual(buildChecklist([file('CONTRIBUTING.md', text)]), []);
});

test('the sign-off fix does not count back past the 250 commits GitHub lists', () => {
  const checklist = [{ id: 'sign-off', label: '', file: 'CONTRIBUTING.md', sentence: 'Sign off.' }];
  const pr = { number: 1, title: 'x', body: '', base: { ref: 'main' }, head: { sha: 'a' }, commits: 300 };
  const commits = Array.from({ length: 250 }, (_, i) => commit(String(i), `c${i}`));
  const result = checkPullRequest({ pr, commits, checklist }).checks.find((c) => c.id === 'sign-off');
  assert.doesNotMatch(result.fix, /HEAD~250/);
  assert.match(result.fix, /upstream\/main/);
});

test('AI disclosure is only a warning when the commits could not be read', () => {
  const policy = { disclosure: true };
  const pr = { number: 1, title: 'x', body: 'Fixes a bug.', base: { ref: 'main' }, head: { sha: 'a' } };
  const read = checkPullRequest({ pr, commits: [commit('1', 'a')], policy }).checks.find((c) => c.id === 'ai-disclosure');
  assert.equal(read.status, 'fail');
  const unread = checkPullRequest({ pr, commits: [], commitsRead: false, policy }).checks.find((c) => c.id === 'ai-disclosure');
  assert.equal(unread.status, 'warn');
});

test('check runs are read past the first 100, so a CLA bot further down is found', async () => {
  const routes = { ...repo };
  routes['raw://c'] = 'All contributors must sign the CLA.';
  routes[`${API}/repos/demo/app/commits/abc/check-runs?per_page=100&page=1`] = {
    check_runs: Array.from({ length: 100 }, (_, i) => ({ name: `build ${i}`, status: 'completed', conclusion: 'success' })),
  };
  routes[`${API}/repos/demo/app/commits/abc/check-runs?per_page=100&page=2`] = {
    check_runs: [{ name: 'license/cla', status: 'completed', conclusion: 'success' }],
  };
  const out = capture();
  await run(['demo/app#45', '--json'], { stdout: out.stream, stderr: out.stream, env: {}, fetchImpl: fakeGitHub(routes) });
  assert.equal(JSON.parse(out.read()).pullRequest.checks.find((c) => c.id === 'cla').status, 'pass');
});
