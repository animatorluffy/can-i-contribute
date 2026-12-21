// Works out whether an issue is free to work on: is it closed, is someone
// assigned, is there an open pull request for it, or did someone say they
// would fix it?

import { stripComments } from './markdown.js';

const WHO = String.raw`(?:i'?d|i would|i'?ll|i will|i want to|i wanna|i can|let me|i'?m going to|i am going to|i'?m gonna|happy to|glad to|i'?m happy to|i am happy to)`;
const HOW = String.raw`(?:like to |love to |be happy to |be glad to |try to )?`;
const DO = String.raw`(?:work on|pick (?:this|it) up|pick up (?:this|it)|take (?:this|it)(?! (?:a|into))|take (?:this|it) on|tackle|fix (?:this|it)|handle (?:this|it)|grab (?:this|it)|(?:open|send|submit|raise|make|create|put up) (?:a |the )?(?:pr|pull request|fix|patch))`;

const CLAIM = new RegExp(
  [
    String.raw`\b${WHO}\s+${HOW}${DO}\b`,
    String.raw`\b(?:can|could|may) i (?:please )?(?:work on|take|pick|tackle|fix|handle|grab|get assigned|be assigned)\b`,
    String.raw`\b(?:please )?assign (?:this |it )?(?:issue )?(?:to )?me\b`,
    String.raw`^\/assign\b`,
    String.raw`\b(?:i'?m|i am) (?:currently |already |now )?(?:working on (?:this|it|a fix|a pr|a patch)|on it)\b`,
    String.raw`\b(?:i'?ve|i have) (?:already )?(?:started|begun|been) (?:to |on |working on )?(?:organi[sz]e |prepare |preparing |write |writing |work on |put together )?(?:a |the )?(?:fix|pr|pull request|patch)\b`,
    String.raw`^\[x\].*\b(?:willing|submit|open a|send a|work on|fix|implement|contribute)\b`,
    // "I'm interested in working on this", "I would like to contribute to this issue"
    String.raw`\b(?:i'?m|i am) (?:very |really |also )?interested in (?:working on|taking|fixing|tackling|contributing to|picking up|this issue|this one|it)\b`,
    String.raw`\b${WHO}\s+${HOW}(?:contribute to (?:this|it)|give (?:this|it) a (?:try|shot|go)|try to fix|take a (?:crack|stab|shot) at)\b`,
    String.raw`\b(?:can|could|may) i (?:please )?get (?:this|it) assigned\b|\bmind if i (?:take|work on|pick|tackle|grab|try)\b`,
    // Short ones that only mean a claim when they are the whole sentence.
    String.raw`^(?:(?:i'?m |i am )?(?:working on (?:this|it)|on it|taking (?:this|it)(?: one)?|claiming (?:this|it)(?: issue)?)|dibs|[\/.]?take)[.!]*$`,
    String.raw`^(?:a |my )?pr (?:is )?(?:incoming|coming(?: soon| up)?|on (?:the|its) way)\b`,
    String.raw`\b(?:i'?ve|i have) (?:a |the )?(?:fix|patch|pr|pull request) (?:almost |nearly )?(?:ready|in progress|locally)\b`,
    String.raw`\bi (?:started|began|have started|'ve started) (?:working on|on|to work on) (?:this|it|a fix)\b`,
  ].join('|'),
  'i',
);

const RELEASE =
  /\b(?:no longer|not (?:going to|able to) (?:work|fix|finish)|can'?t (?:work on|finish|continue)|cannot (?:work on|finish|continue)|won'?t be able to|feel free to (?:take|pick|grab|work)|someone else can|anyone (?:else )?can (?:take|pick)|go ahead and take|unassign me|unassign(?:ing)? myself|dropping this|giving up on|not working on (?:this|it) any ?more)\b/i;

const DAY = 24 * 60 * 60 * 1000;

// "Cannot reproduce", "no longer happens on main", "already fixed": the issue may need no fix.
const NOT_REPRODUCIBLE = new RegExp(
  [
    String.raw`\b(?:can(?:no|')?t|could(?:n'?t| not)|unable to|not able to|failed to)\s+(?:reproduce|repro)\b`,
    String.raw`\bno longer (?:reproduc|happen|occur)`,
    String.raw`\b(?:does(?:n'?t| not)|did(?:n'?t| not)) (?:reproduce|happen|occur) (?:any ?more|on (?:main|master|the latest|latest))`,
    String.raw`\b(?:already|has been|have been|was|seems(?: to be)?|appears(?: to be)?|looks) (?:fixed|resolved)\b`,
    String.raw`\bno (?:patch|fix|change|code change)s? (?:is |are )?(?:needed|required)\b`,
    String.raw`\bworks (?:fine |correctly |as expected )?(?:for me )?(?:on|in|with) (?:main|master|(?:the )?latest|v?\d)`,
  ].join('|'),
  'i',
);
// A later "still happens" from someone cancels a "cannot reproduce".
const STILL_BROKEN = /\b(?:still (?:happen|occur|reproduc|see|get|broken|an issue|a problem|fail)|i can reproduce|can confirm (?:this|the (?:bug|issue|problem))|i'?m (?:also )?seeing)/i;
// A question back to the reporter: the issue waits for their answer.
const ASKS_FOR_INFO =
  /\b(?:could|can|would) you (?:please )?(?:share|provide|post|send|attach|give|confirm|check|try|paste|add|clarify|say|tell|show|describe|explain|include)\b|\bplease (?:share|provide|post|send|attach|confirm|clarify|say|tell|show|describe|explain|include)\b|\b(?:what|which) version\b|\bminimal (?:reproduc|example)/i;
const PR_WORDS = String.raw`(?:pr|pull request|draft(?: pr)?)`;


export const isBot = (user) => !user || user.type === 'Bot' || /\[bot\]$/i.test(user.login ?? '');

// The lines someone wrote themselves: no code blocks, no quoted replies.
function ownLines(markdown) {
  const lines = [];
  let fence = false;
  for (const raw of stripComments(String(markdown ?? '').replace(/\r\n?/g, '\n')).split('\n')) {
    if (/^\s{0,3}(?:```|~~~)/.test(raw)) {
      fence = !fence;
      continue;
    }
    if (fence || /^\s*>/.test(raw)) continue;
    const line = raw
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^\s*[-*+]\s+(?=\[[xX ]\])/, '')
      .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
      .replace(/!?\[([^\]\n]{0,500})\]\([^)\n]{0,1000}\)/g, '$1')
      .replace(/\*\*|__|`/g, '')
      .trim();
    if (line) lines.push(line);
  }
  return lines;
}

function shorten(text, max = 100) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Returns the sentence in which someone offers to work on the issue, or null.
export function findClaim(markdown) {
  for (const line of ownLines(markdown)) {
    if (/^\[ \]/.test(line)) continue;
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      if (CLAIM.test(sentence)) return shorten(sentence.replace(/^\[[xX]\]\s*/, ''));
    }
  }
  return null;
}

export const findRelease = (markdown) => ownLines(markdown).some((line) => RELEASE.test(line));

// The first sentence matching `pattern` in someone's own words, or null.
export function findSentence(markdown, pattern) {
  for (const line of ownLines(markdown)) {
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      if (pattern.test(sentence)) return shorten(sentence);
    }
  }
  return null;
}

// Pull request numbers in this repository that a comment names: a link, or "PR #12".
export function mentionedPullRequests(markdown, repoFullName) {
  const text = String(markdown ?? '');
  const numbers = new Set();
  if (repoFullName) {
    const escaped = repoFullName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const m of text.matchAll(new RegExp(String.raw`github\.com/${escaped}/pull/(\d+)`, 'gi'))) numbers.add(Number(m[1]));
  }
  for (const m of text.matchAll(new RegExp(String.raw`\b${PR_WORDS}\s*#(\d+)\b`, 'gi'))) numbers.add(Number(m[1]));
  return [...numbers];
}

function pullRequestsFromTimeline(timeline, repoFullName) {
  const byNumber = new Map();
  for (const event of timeline ?? []) {
    const source = event.source?.issue;
    if (event.event !== 'cross-referenced' || !source?.pull_request) continue;
    if (repoFullName && source.repository?.full_name?.toLowerCase() !== repoFullName.toLowerCase()) continue;
    byNumber.set(source.number, {
      number: source.number,
      title: source.title,
      author: source.user?.login,
      url: source.html_url,
      state: source.pull_request.merged_at ? 'merged' : source.state,
    });
  }
  return [...byNumber.values()];
}

export function checkIssueStatus({ issue, comments = [], timeline = [], repoFullName, now = Date.now() }) {
  const base = {
    number: issue.number,
    title: issue.title,
    url: issue.html_url,
    labels: (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)),
  };
  if (issue.pull_request) return { ...base, availability: 'pull-request' };

  const assignees = (issue.assignees ?? (issue.assignee ? [issue.assignee] : [])).map((a) => a.login);
  const pullRequests = pullRequestsFromTimeline(timeline, repoFullName);
  const openPullRequests = pullRequests.filter((pr) => pr.state === 'open');

  const posts = [{ user: issue.user, created_at: issue.created_at, body: issue.body }, ...comments]
    .filter((post) => !isBot(post.user))
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));

  const claims = [];
  for (const [index, post] of posts.entries()) {
    const quote = findClaim(post.body);
    if (!quote) continue;
    const user = post.user.login;
    if (claims.some((c) => c.user === user)) continue;
    const released = posts.slice(index + 1).some((later) => later.user.login === user && findRelease(later.body));
    claims.push({
      user,
      date: post.created_at,
      daysAgo: Math.max(0, Math.floor((now - Date.parse(post.created_at)) / DAY)),
      quote,
      released,
    });
  }
  const activeClaims = claims.filter((c) => !c.released);
  const daysAgo = (post) => Math.max(0, Math.floor((now - Date.parse(post.created_at)) / DAY));
  const replies = posts.slice(1); // comments, not the issue text itself
  const reporter = issue.user?.login;

  // Pull requests named in comments that the timeline did not link to the issue.
  const known = new Set(pullRequests.map((pr) => pr.number));
  const mentionedPrs = [];
  for (const post of replies) {
    for (const number of mentionedPullRequests(post.body, repoFullName)) {
      if (known.has(number) || number === issue.number) continue;
      known.add(number);
      mentionedPrs.push({ number, user: post.user.login, daysAgo: daysAgo(post) });
    }
  }

  // Someone says it no longer happens, and nobody said it still does after that.
  let notReproducible = null;
  for (const [index, post] of replies.entries()) {
    const quote = findSentence(post.body, NOT_REPRODUCIBLE);
    if (!quote) continue;
    const contradicted = replies.slice(index + 1).some((later) => findSentence(later.body, STILL_BROKEN));
    notReproducible = contradicted ? null : { user: post.user.login, quote, daysAgo: daysAgo(post) };
  }

  // The last comment asks the reporter for details, and they have not answered.
  let waitingOnReporter = null;
  const last = replies.at(-1);
  if (last && reporter && last.user.login !== reporter) {
    const quote = findSentence(last.body, ASKS_FOR_INFO);
    if (quote) waitingOnReporter = { user: last.user.login, reporter, quote, daysAgo: daysAgo(last) };
  }

  let availability = 'free';
  if (issue.state === 'closed') availability = 'closed';
  else if (assignees.length || openPullRequests.length) availability = 'taken';
  else if (activeClaims.length) availability = 'claimed';
  else if (mentionedPrs.length) availability = 'pr-mentioned';
  else if (notReproducible) availability = 'maybe-fixed';
  else if (waitingOnReporter) availability = 'waiting';

  return {
    ...base,
    state: issue.state,
    availability,
    assignees,
    pullRequests,
    claims,
    mentionedPullRequests: mentionedPrs,
    notReproducible,
    waitingOnReporter,
  };
}
