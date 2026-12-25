import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { closedIssues } from '../src/guard-check.js';
import { remoteTarget } from '../src/guard-git.js';
import { run } from '../src/cli.js';
import { root, makeRepo, github, guard, check, ids, hook, DCO, TRAP } from './guard-helpers.js';

test('a linked issue that is closed or taken by someone else', async () => {
  const pull = (author, body) => ({ event: 'cross-referenced', source: { issue: { number: 50, title: 'PR', body, user: { login: author }, state: 'open', pull_request: {}, repository: { full_name: 'them/app' } } } });
  const cases = [
    [{ state: 'closed' }, 'blocks'],
    [{ assignees: [{ login: 'ann' }] }, 'blocks'],
    [{ assignees: [{ login: 'Sam' }] }, null],
    [{ timeline: [pull('ann', 'Fixes #7')] }, 'blocks'],
    [{ timeline: [pull('ann', 'Related to #7')] }, 'warnings'],
    [{ timeline: [pull('sam', 'Fixes #7')] }, null], // your own open pull request
    [{}, null],
  ];
  const repo = await makeRepo();
  await repo.commit('fix: a\n\nFixes #7');
  for (const [issue, where] of cases) {
    const result = await check(repo, github({ issues: { 7: issue } }));
    assert.deepEqual([ids(result).includes('issue'), ids(result, 'warnings').includes('issue')], [where === 'blocks', where === 'warnings'], JSON.stringify(issue));
  }
  const target = { owner: 'them', repo: 'app' };
  assert.deepEqual(closedIssues('Fixes #1, closes them/app#2, resolves https://github.com/them/app/issues/3, see #4, fixes other/x#5', target), [1, 2, 3]);
});

test('a commit made by the same command is checked before it exists', async () => {
  const gh = github({ files: DCO });
  const repo = await makeRepo();
  repo.write('app.js', 'changed\n');
  assert.match((await hook(repo, gh, 'git add -A && git commit -m "fix: a" && git push -u origin fix')).deny, /Commit with `git commit -s`/);
  assert.equal((await hook(repo, gh, 'git add -A && git commit -s -m "fix: a" && git push -u origin fix')).deny, null);
  assert.equal((await hook(repo, gh, 'git commit -am "$MSG" && git push')).deny, null, 'unknown message: warn only');
  await repo.commit('fix: a');
  assert.equal((await hook(repo, gh, 'git commit --amend --no-edit -s && git push')).deny, null);
  assert.equal((await hook(repo, gh, 'git rebase --signoff upstream/main && git push -f')).deny, null);

  const trap = await makeRepo();
  trap.write('i-didnt-check.md', 'x');
  assert.match((await hook(trap, github({ files: TRAP }), 'git add . && git commit -m "fix: a" && git push')).deny, /i-didnt-check\.md/);
  assert.equal((await hook(trap, github({ files: TRAP }), 'git add app.js && git commit -m "fix: a" && git push')).deny, null, 'file not added');
});

test('false alarms: other people\'s commits, merges, other branches, unrelated commands', async () => {
  const gh = github({ files: DCO });
  const repo = await makeRepo();
  await repo.git('commit', '-q', '--allow-empty', '-m', 'theirs', '--author=Ann <ann@example.com>');
  assert.deepEqual(ids(await check(repo, gh)), [], 'someone else\'s commit');
  await repo.commit('fix: mine', undefined, '-s');
  await repo.git('checkout', '-qb', 'other');
  await repo.commit('unsigned');
  assert.equal((await hook(repo, gh, 'git push origin fix')).deny, null, 'pushes the clean branch');
  assert.notEqual((await hook(repo, gh, 'git push origin other')).deny, null);
  const quiet = github({ files: DCO });
  assert.deepEqual(await hook(repo, quiet, 'echo "git push" && git stash push && npm run push'), { deny: null, note: null, message: null });
  assert.equal(quiet.calls.length, 0, 'GitHub is not asked');
});

test('finds the project: upstream, the fork\'s parent, or origin', async () => {
  const gh = (extra) => github({ files: DCO, ...extra });
  const only = async (url) => {
    const repo = await makeRepo({ remotes: { origin: url } });
    await repo.commit('fix: a');
    return repo;
  };
  const fork = await check(await only('git@github.com:sam/app.git'), gh({ repos: { 'sam/app': { fork: true, parent: { full_name: 'them/app' }, owner: { type: 'User' } } } }));
  assert.equal(fork.results[0].repo, 'them/app');
  assert.deepEqual(ids(fork), ['sign-off']);
  assert.deepEqual(ids(await check(await only('https://github.com/them/app'), gh())), ['sign-off'], 'cloned without a fork');

  const own = { 'sam/app': { fork: false, owner: { login: 'sam', type: 'User' } } };
  assert.equal((await check(await only('https://github.com/sam/app'), gh({ repos: own }), [], { logins: ['sam'] })).skippedBecause, 'your own repository');
  assert.equal((await hook(await only('https://github.com/sam/app'), gh({ repos: own }), 'git push')).deny, null);
  assert.equal((await check(await only('https://github.com/sam/secret'), gh())).skippedBecause, 'private or missing on GitHub');

  const elsewhere = gh();
  assert.equal((await check(await only('https://gitlab.com/them/app.git'), elsewhere)).skippedBecause, 'not on GitHub');
  assert.equal(elsewhere.calls.length, 0);
});

test('remote addresses', () => {
  const app = { owner: 'them', repo: 'app' };
  for (const url of ['https://github.com/them/app.git', 'git@github.com:them/app.git', 'ssh://git@github.com/them/app', 'ssh://git@ssh.github.com:443/them/app.git', 'git@github.com-work:them/app.git', 'https://user:secret@github.com/them/app.git']) {
    assert.deepEqual(remoteTarget(url), app, url);
  }
  for (const url of ['../them/app', 'them/app', 'D:\\repos\\app', 'https://gitlab.com/them/app', 'https://github.com.evil.test/them/app', '', null]) assert.equal(remoteTarget(url), null, String(url));
});

test('fails open: offline, rate limit, slow GitHub, bad input', async () => {
  const repo = await makeRepo();
  await repo.commit('no sign-off');
  const offline = github({ fail: () => Promise.reject(new TypeError('fetch failed')) });
  const limited = github({ fail: async () => new Response('{"message":"API rate limit exceeded"}', { status: 403 }) });
  const slow = github({ fail: (_, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))) });
  for (const [gh, why, options] of [[offline, /Could not reach GitHub/], [limited, /rate limit/], [slow, /took too long/, { timeLimit: 1500 }]]) {
    const { deny, message } = await hook(repo, gh, 'git push', options);
    assert.equal(deny, null);
    assert.match(message, /the check did not run/);
    assert.match(message, why);
    assert.equal(message.split('\n').length, 1);
  }
  const plain = await guard(repo, offline);
  assert.equal(plain.code, 0);
  assert.match(plain.err, /did not run/);
  for (const input of ['', 'not json', '[]', 'null', '{"tool_input":5}']) {
    const { code, out } = await guard(repo, github(), ['--hook', 'claude'], { input });
    assert.equal(code, 0);
    assert.ok(!out.includes('deny'));
  }
  assert.equal((await guard(repo, github(), ['--hook', 'nonsense'], { input: '{}' })).out.includes('deny'), false);
});

test('the rules are kept for some hours, and an older copy is used offline', async () => {
  const repo = await makeRepo();
  await repo.commit('no sign-off');
  const cache = path.join(root, 'shared cache');
  const gh = github({ files: DCO });
  await check(repo, gh, [], { cache });
  const first = gh.calls.length;
  assert.deepEqual(ids(await check(repo, gh, [], { cache })), ['sign-off']);
  assert.equal(gh.calls.length, first, 'no new requests');
  const later = () => Date.now() + 10 * 3_600_000;
  const offline = github({ fail: () => Promise.reject(new TypeError('fetch failed')) });
  assert.deepEqual(ids(await check(repo, offline, [], { cache, now: later })), ['sign-off']);
  await check(repo, gh, [], { cache, now: later });
  assert.ok(gh.calls.length > first, 'read again after some hours');
});
