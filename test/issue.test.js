import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkIssueStatus, findClaim } from '../src/issue.js';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const user = (login, type = 'User') => ({ login, type });
const issue = (extra = {}) => ({
  number: 7,
  title: 'Something is broken',
  html_url: 'https://github.com/demo/app/issues/7',
  state: 'open',
  labels: [],
  assignees: [],
  user: user('reporter'),
  created_at: '2026-12-01T12:00:00Z',
  body: 'Steps to reproduce: click the button.',
  ...extra,
});
const comment = (login, body, created_at = '2026-12-03T12:00:00Z', type = 'User') => ({
  user: user(login, type),
  body,
  created_at,
});
const prEvent = (number, { state = 'open', merged = false, repo = 'demo/app' } = {}) => ({
  event: 'cross-referenced',
  source: {
    issue: {
      number,
      title: `Fix #7 (${number})`,
      state,
      html_url: `https://github.com/${repo}/pull/${number}`,
      user: user('helper'),
      repository: { full_name: repo },
      pull_request: { merged_at: merged ? '2026-12-04T00:00:00Z' : null },
    },
  },
});

test('findClaim spots the usual ways people offer to fix an issue', () => {
  for (const text of [
    "I'd like to work on this.",
    'I would like to work on this issue',
    "## I'd like to pick this up",
    'Happy to open a PR.',
    'If you want, I can send a PR that fixes it.',
    'Can I work on this?',
    'Could I take this one?',
    'Please assign this to me.',
    '/assign',
    "I'm working on a fix.",
    'I will submit a pull request later today.',
    '- [x] Yes I am willing to submit a PR!',
    "I've started to organise a fix but will need to set up a test environment first.",
    'I have already begun a PR for this.',
  ]) {
    assert.ok(findClaim(text), `should be a claim: ${text}`);
  }
});

test('findClaim ignores look-alikes, unchecked boxes, quotes and code', () => {
  for (const text of [
    "I'd like to see this fixed.",
    'Is anyone working on this?',
    'We should take this into account.',
    "Let me take a look and I'll get back to you.",
    '- [ ] Yes I am willing to submit a PR!',
    "> I'd like to work on this.\n\nThanks, go for it!",
    "```\nI'd like to work on this\n```",
  ]) {
    assert.equal(findClaim(text), null, `should not be a claim: ${text}`);
  }
});

test('findClaim returns the sentence with the offer, without link markup', () => {
  assert.equal(
    findClaim('Thanks for the report. I can work on a fix, see [this function](https://example.com/x).'),
    'I can work on a fix, see this function.',
  );
});

test('an issue with no claims, assignees or pull requests is free', () => {
  const status = checkIssueStatus({ issue: issue(), comments: [comment('someone', 'Same here!')], now: NOW });
  assert.equal(status.availability, 'free');
  assert.deepEqual(status.claims, []);
});

test('an offer in the issue text itself counts, with how long ago it was', () => {
  const status = checkIssueStatus({ issue: issue({ body: "Bug details.\n\n## I'd like to pick this up" }), now: NOW });
  assert.equal(status.availability, 'claimed');
  assert.equal(status.claims[0].user, 'reporter');
  assert.equal(status.claims[0].daysAgo, 6);
});

test('an offer in a comment counts, and stepping back later frees the issue', () => {
  const comments = [
    comment('helper', "I'd like to work on this.", '2026-12-02T00:00:00Z'),
    comment('helper', "Sorry, I'm no longer able to work on this, feel free to take it.", '2026-12-05T00:00:00Z'),
  ];
  const status = checkIssueStatus({ issue: issue(), comments, now: NOW });
  assert.equal(status.availability, 'free');
  assert.equal(status.claims[0].released, true);
});

test('bots are ignored', () => {
  const comments = [comment('triage-bot[bot]', 'Can I work on this? Reply /assign to claim it.', undefined, 'Bot')];
  assert.equal(checkIssueStatus({ issue: issue(), comments, now: NOW }).availability, 'free');
});

test('an assignee or an open pull request in the same repository means taken', () => {
  assert.equal(checkIssueStatus({ issue: issue({ assignees: [user('maintainer')] }), now: NOW }).availability, 'taken');

  const status = checkIssueStatus({ issue: issue(), timeline: [prEvent(12)], repoFullName: 'demo/app', now: NOW });
  assert.equal(status.availability, 'taken');
  assert.equal(status.pullRequests[0].number, 12);
});

test('pull requests from other repositories, merged ones and closed ones do not make it taken', () => {
  const timeline = [
    prEvent(1, { repo: 'someone/fork' }),
    prEvent(2, { state: 'closed', merged: true }),
    prEvent(3, { state: 'closed' }),
  ];
  const status = checkIssueStatus({ issue: issue(), timeline, repoFullName: 'demo/app', now: NOW });
  assert.equal(status.availability, 'free');
  assert.deepEqual(
    status.pullRequests.map((pr) => [pr.number, pr.state]),
    [
      [2, 'merged'],
      [3, 'closed'],
    ],
  );
});

test('closed issues and pull request links are reported as such', () => {
  assert.equal(checkIssueStatus({ issue: issue({ state: 'closed' }), now: NOW }).availability, 'closed');
  assert.equal(checkIssueStatus({ issue: issue({ pull_request: {} }), now: NOW }).availability, 'pull-request');
});

// ---- issues that look free but are not ------------------------------------------

const status = (comments) => checkIssueStatus({ issue: issue(), comments, repoFullName: 'demo/app', now: NOW });

test('a comment saying it no longer reproduces marks the issue as maybe fixed', () => {
  const result = status([comment('tester', 'I tried this on the latest main and it no longer reproduces. So no patch is needed here.')]);
  assert.equal(result.availability, 'maybe-fixed');
  assert.equal(result.notReproducible.user, 'tester');
  assert.match(result.notReproducible.quote, /no longer reproduces/);
  assert.equal(status([comment('dev', "I can't reproduce this with version 4.6.")]).availability, 'maybe-fixed');
});

test('a later "still happens" cancels a "cannot reproduce"', () => {
  const result = status([
    comment('dev', 'Could not reproduce on my machine.', '2026-12-03T12:00:00Z'),
    comment('reporter', 'I still get this error on 4.6.0 with the steps above.', '2026-12-04T12:00:00Z'),
  ]);
  assert.equal(result.availability, 'free');
  assert.equal(result.notReproducible, null);
});

test('a question to the reporter without an answer means it is waiting on them', () => {
  const asked = status([comment('maintainer', 'Thanks! Could you share your config file and the exact version?')]);
  assert.equal(asked.availability, 'waiting');
  assert.equal(asked.waitingOnReporter.reporter, 'reporter');

  // Real wording from sqlfluff #7193: "say" and "paste" asked of the reporter.
  const say = status([comment('helper', '@reporter could you say which side the editor runs on, and paste what it printed?')]);
  assert.equal(say.availability, 'waiting');

  const answered = status([
    comment('maintainer', 'Could you share your config file?', '2026-12-03T12:00:00Z'),
    comment('reporter', 'Here it is: dialect = ansi', '2026-12-04T12:00:00Z'),
  ]);
  assert.equal(answered.availability, 'free');
});

test('a pull request named only in a comment is caught', () => {
  const draft = status([comment('helper', 'I have a draft fix in PR #812, feedback welcome.')]);
  assert.equal(draft.availability, 'pr-mentioned');
  assert.deepEqual(draft.mentionedPullRequests, [{ number: 812, user: 'helper', daysAgo: 4 }]);

  const link = status([comment('helper', 'Started here: https://github.com/demo/app/pull/90')]);
  assert.deepEqual(link.mentionedPullRequests.map((pr) => pr.number), [90]);

  const elsewhere = status([comment('helper', 'Similar to https://github.com/other/lib/pull/5 and issue #3.')]);
  assert.equal(elsewhere.availability, 'free');
});

test('ordinary discussion keeps an issue free', () => {
  const result = status([
    comment('dev', 'Good catch, this looks like a bug in the parser.'),
    comment('reporter', 'Thanks for looking. It happens every time.'),
  ]);
  assert.equal(result.availability, 'free');
});

test('common ways to claim an issue are seen, and look-alikes are not', async () => {
  const { findClaim, findRelease } = await import('../src/issue.js');
  for (const text of [
    "I'm interested in working on this",
    'Hi, I would like to contribute to this issue',
    "Is this still open? I'd like to give it a try",
    'Hey, can I get this assigned?',
    'Working on it',
    'Mind if I take a crack at this?',
    'PR incoming',
    'I have a fix ready, will open a PR',
    'I started working on this',
    'take',
  ]) {
    assert.ok(findClaim(text), text);
  }
  for (const text of [
    "Thanks, I'll try it out",
    "I'm interested in this feature",
    'Is someone working on it?',
    'We are working on it internally',
    'The PR incoming from the bot failed',
    'I started to see this error after upgrading',
    'Take a look at #12',
    "I'll take a look",
  ]) {
    assert.equal(findClaim(text), null, text);
  }
  assert.ok(findRelease('Unassigning myself, sorry'));
  assert.ok(findRelease("I'm not working on this anymore"));
});
