// Answers "Is this project open to pull requests from outsiders, and does it
// actually merge them?" from the repository settings and its recently
// closed pull requests.

const DAY = 24 * 60 * 60 * 1000;

// GitHub's author_association values for people who are not on the
// project's team (not OWNER, MEMBER or COLLABORATOR).
const OUTSIDER = new Set(['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE']);

export const MIN_SAMPLE = 5;
export const STALE_DAYS = 90;
export const GOOD_RATE = 0.5;
export const LOW_RATE = 0.2;

const isBot = (user) => !user || user.type === 'Bot' || /\[bot\]$/i.test(user.login ?? '');
const daysBetween = (from, to) => Math.max(0, Math.floor((to - from) / DAY));

function median(numbers) {
  if (!numbers.length) return null;
  const sorted = [...numbers].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

// Returns null when outsiders can open pull requests, or a short reason
// when they cannot.
export function blockedReason({ archived, hasPullRequests, pullRequestPolicy } = {}) {
  if (archived) return 'archived';
  if (hasPullRequests === false) return 'pull-requests-off';
  if (pullRequestPolicy === 'collaborators_only') return 'collaborators-only';
  return null;
}

export function outsideMergeStats(pulls, now = Date.now()) {
  if (!Array.isArray(pulls)) return null;
  const outside = pulls.filter((pr) => OUTSIDER.has(pr.author_association) && !isBot(pr.user));
  const merged = outside.filter((pr) => pr.merged_at);
  const lastMergedAt = merged.map((pr) => pr.merged_at).sort().at(-1) ?? null;
  return {
    looked: pulls.length,
    closed: outside.length,
    merged: merged.length,
    rate: outside.length ? merged.length / outside.length : null,
    lastMergedAt,
    lastMergedDaysAgo: lastMergedAt ? daysBetween(Date.parse(lastMergedAt), now) : null,
    medianDaysToMerge: median(merged.map((pr) => daysBetween(Date.parse(pr.created_at), Date.parse(pr.merged_at)))),
  };
}

// The overall answer: 'blocked', 'yes', 'some', 'rarely', 'stale' or 'unknown'.
export function openness({ settings, stats }) {
  const reason = blockedReason(settings);
  if (reason) return { answer: 'blocked', reason };
  if (!stats || stats.closed < MIN_SAMPLE) return { answer: 'unknown' };
  if (stats.merged === 0 || stats.lastMergedDaysAgo > STALE_DAYS) return { answer: 'stale' };
  // Compare the same rounded percentage that is shown, so "20%" never
  // comes with a "rarely" label.
  const percent = Math.round(stats.rate * 100);
  if (percent < LOW_RATE * 100) return { answer: 'rarely' };
  if (percent < GOOD_RATE * 100) return { answer: 'some' };
  return { answer: 'yes' };
}
