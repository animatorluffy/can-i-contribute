import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockedReason, openness, outsideMergeStats } from '../src/activity.js';

const NOW = Date.parse('2026-12-08T12:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 24 * 60 * 60 * 1000).toISOString();
const pr = ({ who = 'NONE', merged = true, openedDaysAgo = 10, mergedDaysAgo = 5, bot = false } = {}) => ({
  author_association: who,
  user: bot ? { login: 'dependabot[bot]', type: 'Bot' } : { login: 'someone', type: 'User' },
  created_at: daysAgo(openedDaysAgo),
  merged_at: merged ? daysAgo(mergedDaysAgo) : null,
});
const open = { archived: false, hasPullRequests: true, pullRequestPolicy: 'all' };

test('blockedReason spots archived projects, turned-off pull requests and collaborators-only', () => {
  assert.equal(blockedReason(open), null);
  assert.equal(blockedReason({ ...open, pullRequestPolicy: null }), null);
  assert.equal(blockedReason({ ...open, archived: true }), 'archived');
  assert.equal(blockedReason({ ...open, hasPullRequests: false }), 'pull-requests-off');
  assert.equal(blockedReason({ ...open, pullRequestPolicy: 'collaborators_only' }), 'collaborators-only');
});

test('only pull requests from outsiders count, and bots are left out', () => {
  const stats = outsideMergeStats(
    [
      pr({ who: 'NONE' }),
      pr({ who: 'FIRST_TIME_CONTRIBUTOR', merged: false }),
      pr({ who: 'CONTRIBUTOR', openedDaysAgo: 4, mergedDaysAgo: 1 }),
      pr({ who: 'MEMBER' }),
      pr({ who: 'OWNER' }),
      pr({ who: 'COLLABORATOR' }),
      pr({ who: 'NONE', bot: true }),
    ],
    NOW,
  );
  assert.equal(stats.closed, 3);
  assert.equal(stats.merged, 2);
  assert.equal(stats.lastMergedDaysAgo, 1);
  assert.equal(stats.medianDaysToMerge, 4);
});

test('no data gives null, and no outsiders gives zero counts', () => {
  assert.equal(outsideMergeStats(null, NOW), null);
  const stats = outsideMergeStats([pr({ who: 'MEMBER' })], NOW);
  assert.deepEqual([stats.closed, stats.merged, stats.rate, stats.lastMergedAt], [0, 0, null, null]);
});

const many = (merged, total, mergedDaysAgo = 5) =>
  Array.from({ length: total }, (_, i) => pr({ merged: i < merged, mergedDaysAgo }));

test('openness: yes, some, rarely, stale and unknown', () => {
  const answer = (pulls) => openness({ settings: open, stats: outsideMergeStats(pulls, NOW) }).answer;
  assert.equal(answer(many(8, 10)), 'yes');
  assert.equal(answer(many(3, 10)), 'some');
  assert.equal(answer(many(1, 10)), 'rarely');
  assert.equal(answer(many(0, 10)), 'stale');
  assert.equal(answer(many(8, 10, 120)), 'stale');
  assert.equal(answer(many(3, 4)), 'unknown');
  // 16 of 81 is 19.75%, shown as "20%", so it must not say "rarely".
  assert.equal(answer(many(16, 81)), 'some');
  assert.equal(answer(many(15, 81)), 'rarely');
  assert.equal(openness({ settings: open, stats: null }).answer, 'unknown');
});

test('a blocked project is "blocked" whatever its history says', () => {
  const result = openness({ settings: { ...open, pullRequestPolicy: 'collaborators_only' }, stats: outsideMergeStats(many(9, 10), NOW) });
  assert.deepEqual(result, { answer: 'blocked', reason: 'collaborators-only' });
});

test('the stats say how many closed pull requests were looked at', () => {
  assert.equal(outsideMergeStats([]).looked, 0);
  assert.equal(outsideMergeStats([{ author_association: 'MEMBER', user: { login: 'a' } }]).looked, 1);
});
