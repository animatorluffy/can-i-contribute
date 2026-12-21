// Checks a pull request against the rules the checklist found: target branch,
// sign-off, commit style, CLA, the PR template, AI disclosure, a linked issue,
// changelog and tests. Pure: the caller fetches everything from GitHub.

import { mentionsAI } from './classify.js';
import { stripComments } from './markdown.js';

const firstLine = (message) => String(message ?? '').split('\n')[0].trim();
const short = (sha) => String(sha ?? '').slice(0, 7);
const cut = (text, max = 70) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// "fix: x", "feat(api)!: y", "chore(deps): z"
const CONVENTIONAL = /^[a-z]+(?:\([^)]+\))?!?: \S/;
const SIGNED_OFF = /^\s*Signed-off-by:\s*.+?<([^>]+)>\s*$/gim;
// Trailers some tools add to say AI helped.
const AI_TRAILER = /^\s*(?:Assisted-by|Generated-by|AI-assisted):|^\s*Co-authored-by:.*\b(?:copilot|claude|chatgpt|gemini|cursor|codex|devin|aider)\b/im;
const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:[\w.-]+\/[\w.-]+)?#\d+\b|\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+/i;
const MENTION = /(?:^|[\s(])(?:[\w.-]+\/[\w.-]+)?#\d+\b|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+/;
const CLA_CHECK = /(?:^|[^a-z])cla(?:[^a-z]|$)|contributor license|easycla|license\/cla/i;
const DCO_CHECK = /(?:^|[^a-z])dco(?:[^a-z]|$)/i;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|specs?|e2e)\/|[._-](?:test|spec)\.[a-z]+$|(?:^|\/)test_[^/]+$|_test\.(?:go|py|rb|exs?)$/i;
const CHANGELOG_FILE = /(?:^|\/)(?:CHANGELOG|CHANGES|HISTORY|NEWS|RELEASE[-_]NOTES)(?:\.\w+)?$|(?:^|\/)\.changeset\/|(?:^|\/)(?:changelog\.d|changes|newsfragments|changelogs?\/unreleased)\//i;

// The description as the author wrote it: no HTML comments, no code blocks.
export function visibleLines(markdown) {
  const lines = [];
  let fence = false;
  for (const raw of stripComments(String(markdown ?? '').replace(/\r\n?/g, '\n')).split('\n')) {
    if (/^\s{0,3}(?:```|~~~)/.test(raw)) {
      fence = !fence;
      continue;
    }
    if (!fence && raw.trim()) lines.push(raw.trim());
  }
  return lines;
}

const norm = (line) => line.toLowerCase().replace(/^[-*+]\s+/, '').replace(/\[[x ]\]\s*/i, '').replace(/[^a-z0-9#]+/g, ' ').trim();
const heading = (line) => line.match(/^#{1,6}\s+(.+?)\s*#*$/)?.[1];
const unticked = (line) => line.match(/^(?:[-*+]|\d+\.)\s+\[ \]\s+(.+)/)?.[1];
const ticked = (line) => line.match(/^(?:[-*+]|\d+\.)\s+\[[xX]\]\s+(.+)/)?.[1];

// Lines the author added, compared with the template.
function ownLines(bodyLines, templateLines) {
  const fromTemplate = new Set(templateLines.map(norm));
  return bodyLines.filter((line) => !fromTemplate.has(norm(line)) || ticked(line));
}

// Unticked boxes, leaving out "pick one" lists like "Type of change: Bug fix /
// New feature / Docs" (a heading with "type" or "kind") once one of them is ticked.
function openBoxes(bodyLines) {
  const groups = [];
  let title = '';
  let group = null;
  for (const line of bodyLines) {
    const h = heading(line);
    if (h) title = h;
    const text = unticked(line) ?? ticked(line);
    if (text === undefined) {
      group = null;
      continue;
    }
    if (!group) groups.push((group = { title, items: [] }));
    group.items.push({ text, done: ticked(line) !== undefined });
  }
  const open = [];
  for (const g of groups) {
    const pickOne = /\b(?:type|kind)\b/i.test(g.title);
    if (pickOne && g.items.some((i) => i.done)) continue;
    open.push(...g.items.filter((i) => !i.done).map((i) => i.text));
  }
  return open;
}

function checkTemplate(bodyLines, templateText) {
  const templateLines = visibleLines(templateText);
  const own = ownLines(bodyLines, templateLines).filter((l) => !unticked(l));
  if (!bodyLines.length) return { status: 'fail', summary: 'The description is empty.' };
  if (!own.length) return { status: 'fail', summary: 'The description is still the template: nothing was filled in.' };

  const details = [];
  const templateHeadings = templateLines.map(heading).filter(Boolean);
  const bodyHeadings = new Map(bodyLines.map((l, i) => [heading(l), i]).filter(([h]) => h).map(([h, i]) => [norm(h), i]));
  const missing = templateHeadings.filter((h) => !bodyHeadings.has(norm(h)));
  const fromTemplate = new Set(templateLines.map(norm));
  const empty = templateHeadings.filter((h) => {
    const start = bodyHeadings.get(norm(h));
    if (start === undefined) return false;
    for (let i = start + 1; i < bodyLines.length && !heading(bodyLines[i]); i++) {
      if (ticked(bodyLines[i]) || (!unticked(bodyLines[i]) && !fromTemplate.has(norm(bodyLines[i])))) return false;
    }
    return true;
  });
  const boxes = openBoxes(bodyLines);
  if (empty.length) details.push(`Empty sections: ${empty.map((h) => `"${cut(h, 40)}"`).join(', ')}`);
  if (missing.length) details.push(`Sections removed from the template: ${missing.map((h) => `"${cut(h, 40)}"`).join(', ')}`);
  if (boxes.length) {
    const list = boxes.slice(0, 3).map((b) => `"${cut(b, 50)}"`).join(', ');
    details.push(`${boxes.length} ${boxes.length === 1 ? 'box is' : 'boxes are'} not ticked: ${list}${boxes.length > 3 ? ', ...' : ''}`);
  }
  if (!details.length) return { status: 'pass', summary: 'The template is filled in.' };
  return { status: 'warn', summary: 'The template is only partly filled in.', details };
}

function checkSignOff(commits, { hasMerges = false } = {}) {
  const missing = [];
  const mismatch = [];
  for (const c of commits) {
    const message = c.commit?.message ?? '';
    const emails = [...message.matchAll(SIGNED_OFF)].map((m) => m[1].toLowerCase());
    if (!emails.length) missing.push(c);
    else {
      const author = c.commit?.author?.email?.toLowerCase();
      if (author && !emails.includes(author)) mismatch.push(c);
    }
  }
  const list = (cs) => cs.slice(0, 5).map((c) => `${short(c.sha)} ${cut(firstLine(c.commit?.message))}`);
  if (missing.length) {
    return {
      status: 'fail',
      summary: `${missing.length} of ${commits.length} ${commits.length === 1 ? 'commit has' : 'commits have'} no "Signed-off-by" line.`,
      details: list(missing),
      // With merge commits in the branch, HEAD~N does not reach back to the first commit.
      fix: hasMerges
        ? 'Add it to every commit: git rebase --signoff onto the project\'s branch (for example git rebase --signoff upstream/main), then git push --force-with-lease.'
        : `Add it to every commit: git rebase --signoff HEAD~${commits.length}, then git push --force-with-lease.`,
    };
  }
  if (mismatch.length) {
    return {
      status: 'warn',
      summary: 'Every commit is signed off, but in some the sign-off email is not the commit\'s author email. DCO checks often fail on that.',
      details: list(mismatch),
    };
  }
  return { status: 'pass', summary: `All ${commits.length} ${commits.length === 1 ? 'commit is' : 'commits are'} signed off.` };
}

// GitHub's verdict on each commit's GPG, SSH or S/MIME signature.
function checkSignatures(commits) {
  const known = commits.filter((c) => c.commit?.verification);
  if (!known.length) return { status: 'manual', summary: 'GitHub did not say whether the commits are signed. Look for "Verified" next to each commit on the PR page.' };
  const unsigned = known.filter((c) => !c.commit.verification.verified);
  if (!unsigned.length) return { status: 'pass', summary: `All ${known.length} ${known.length === 1 ? 'commit is' : 'commits are'} signed and verified.` };
  return {
    status: 'fail',
    summary: `${unsigned.length} of ${known.length} ${known.length === 1 ? 'commit is' : 'commits are'} not signed with a verified key.`,
    details: unsigned.slice(0, 5).map((c) => `${short(c.sha)} ${cut(firstLine(c.commit?.message))}`),
    fix: 'Set up commit signing (git config commit.gpgsign true, with your key added to GitHub), then re-sign: git rebase --exec "git commit --amend --no-edit -S" onto the project\'s branch (for example upstream/main), and git push --force-with-lease.',
  };
}

function checkCommitStyle(commits, title, strict) {
  const bad = commits.filter((c) => !CONVENTIONAL.test(firstLine(c.commit?.message)));
  const titleOk = CONVENTIONAL.test(title.trim());
  if (!bad.length) return { status: 'pass', summary: 'Every commit message looks like `type: description`.' };
  const details = bad.slice(0, 5).map((c) => `${short(c.sha)} ${cut(firstLine(c.commit?.message))}`);
  if (titleOk) {
    return {
      status: 'warn',
      summary: `The PR title has the style, but ${bad.length} ${bad.length === 1 ? 'commit does' : 'commits do'} not. Fine if the project squashes commits into the title; otherwise reword them.`,
      details,
    };
  }
  return {
    status: strict ? 'fail' : 'warn',
    summary: `${bad.length} of ${commits.length} commit messages and the PR title do not look like \`type: description\`.`,
    details,
    fix: 'Rename the PR title on GitHub, and reword the commits with git rebase -i if the project keeps them.',
  };
}

const RUN_STATE = (run) => {
  if (run.status && run.status !== 'completed') return 'pending';
  if (run.conclusion === 'success' || run.conclusion === 'neutral' || run.conclusion === 'skipped') return 'success';
  return 'failure';
};
const STATUS_STATE = (s) => (s.state === 'success' ? 'success' : s.state === 'pending' ? 'pending' : 'failure');

function botChecks(pattern, statuses, checkRuns) {
  return [
    ...statuses.filter((s) => pattern.test(s.context ?? '')).map((s) => ({ name: s.context, state: STATUS_STATE(s) })),
    ...checkRuns.filter((r) => pattern.test(r.name ?? '') || pattern.test(r.app?.slug ?? '')).map((r) => ({ name: r.name, state: RUN_STATE(r) })),
  ];
}

function fromBots(found, what) {
  const failed = found.filter((c) => c.state === 'failure');
  const pending = found.filter((c) => c.state === 'pending');
  const names = (cs) => cs.map((c) => `"${c.name}"`).join(', ');
  if (failed.length) return { status: 'fail', summary: `The ${what} check ${names(failed)} failed.` };
  if (pending.length) return { status: 'warn', summary: `The ${what} check ${names(pending)} has not finished yet.` };
  return { status: 'pass', summary: `The ${what} check ${names(found)} passed.` };
}

// pr: GitHub's pull request object. commits, statuses, checkRuns: GitHub's lists.
// changedFiles: file paths, or null if unknown. checklist: buildChecklist's items.
// policy: analyze()'s result. templateText: the PR template, if the project has one.
export function checkPullRequest({ pr, commits = [], commitsRead = true, changedFiles = null, statuses = [], checkRuns = [], checklist = [], policy = {}, templateText = null }) {
  const rule = new Map(checklist.map((item) => [item.id, item]));
  const body = pr.body ?? '';
  const bodyLines = visibleLines(body);
  const title = pr.title ?? '';
  const own = templateText ? ownLines(bodyLines, visibleLines(templateText)) : bodyLines;
  const ownText = own.filter((l) => !unticked(l)).join('\n');
  // Merge commits ("Merge branch 'main' into fix") follow no style and need no sign-off.
  const authored = commits.filter((c) => (c.parents?.length ?? 1) < 2);
  const checks = [];
  const add = (id, label, result) => {
    const item = rule.get(id);
    checks.push({ id, label, ...result, ...(item ? { rule: { file: item.file, sentence: item.sentence } } : {}) });
  };

  const branchRule = rule.get('target-branch');
  if (branchRule?.branch) {
    const base = pr.base?.ref ?? '';
    const ok = base.toLowerCase() === branchRule.branch.toLowerCase();
    add('target-branch', 'Target branch', ok
      ? { status: 'pass', summary: `Opened against \`${base}\`, as the project asks.` }
      : {
          status: 'fail',
          summary: `Opened against \`${base}\`, but the project wants \`${branchRule.branch}\`.`,
          fix: `On the PR page, click Edit next to the title and change the base branch to \`${branchRule.branch}\`.`,
        });
  }

  if (rule.has('sign-off')) {
    const dco = botChecks(DCO_CHECK, statuses, checkRuns);
    // GitHub lists at most 250 commits, so HEAD~N would not reach the first one of a longer PR.
    const partial = authored.length < commits.length || (pr.commits ?? 0) > commits.length;
    const result = authored.length ? checkSignOff(authored, { hasMerges: partial }) : { status: 'manual', summary: 'Could not read the commits.' };
    if (result.status === 'pass' && dco.some((c) => c.state === 'failure')) Object.assign(result, fromBots(dco, 'DCO'));
    add('sign-off', 'Signed-off commits', result);
  }

  if (rule.has('signed-commits')) {
    add('signed-commits', 'Signed commits', authored.length ? checkSignatures(authored) : { status: 'manual', summary: 'Could not read the commits.' });
  }

  if (rule.has('commit-style')) {
    const strict = /conventional|type\(scope\)/i.test(rule.get('commit-style').sentence ?? '');
    add('commit-style', 'Commit message style', authored.length
      ? checkCommitStyle(authored, title, strict)
      : { status: 'manual', summary: 'Could not read the commits.' });
  }

  if (rule.has('cla')) {
    const found = botChecks(CLA_CHECK, statuses, checkRuns);
    add('cla', 'CLA signed', found.length
      ? { ...fromBots(found, 'CLA'), fix: 'Open the CLA bot\'s comment on the PR and follow its link to sign.' }
      : { status: 'manual', summary: 'No CLA check found on the last commit. Look for a comment from a CLA bot on the PR page.' });
  }

  if (templateText !== null) {
    const result = checkTemplate(bodyLines, templateText);
    if (result.status !== 'pass') result.fix = 'Edit the PR description and fill in each section.';
    add('pr-template', 'PR template filled in', result);
  }

  if (policy.disclosure) {
    const inText = mentionsAI(ownText) || bodyLines.some((l) => ticked(l) && mentionsAI(l));
    const inCommits = commits.some((c) => AI_TRAILER.test(c.commit?.message ?? ''));
    add('ai-disclosure', 'AI help disclosed', inText || inCommits
      ? { status: 'pass', summary: inText ? 'The description mentions AI.' : 'A commit trailer says AI helped.' }
      : !commitsRead
        ? {
            status: 'warn',
            summary: 'The description does not mention AI, and the commits could not be read to look for an "Assisted-by" line.',
            fix: 'If AI helped, add a line to the PR description saying which tool and what it did.',
          }
        : {
            status: 'fail',
            summary: 'The project asks you to say when AI helped, and the description does not mention AI.',
            fix: 'If AI helped, add a line to the PR description saying which tool and what it did.',
          });
  }

  const linked = CLOSING.test(ownText);
  const mentioned = !linked && MENTION.test(ownText);
  const required = rule.has('link-issue');
  add('link-issue', 'Linked issue', linked
    ? { status: 'pass', summary: 'The description links an issue with a closing word (Fixes, Closes, Resolves).' }
    : mentioned
      ? {
          status: required ? 'warn' : 'pass',
          summary: 'The description mentions an issue, but without "Fixes" or "Closes", so GitHub will not close it on merge.',
          ...(required ? { fix: 'Write it as `Fixes #123`.' } : {}),
        }
      : {
          status: required ? 'fail' : 'warn',
          summary: required ? 'No issue is linked in the description.' : 'No issue is linked. Fine for a small fix nobody reported.',
          fix: 'If it fixes an issue, add `Fixes #123` to the description.',
        });

  if (rule.has('changelog')) {
    const hit = changedFiles?.find((f) => CHANGELOG_FILE.test(f));
    add('changelog', 'Changelog entry', changedFiles === null
      ? { status: 'manual', summary: 'Could not read the changed files.' }
      : hit
        ? { status: 'pass', summary: `Changes \`${hit}\`.` }
        : { status: 'warn', summary: 'No changelog file is changed. Add an entry if users will notice the change.' });
  }

  if (rule.has('tests')) {
    const hits = changedFiles?.filter((f) => TEST_FILE.test(f)) ?? [];
    add('tests', 'Tests', changedFiles === null
      ? { status: 'manual', summary: 'Could not read the changed files.' }
      : hits.length
        ? { status: 'pass', summary: `Changes ${hits.length} test ${hits.length === 1 ? 'file' : 'files'}.` }
        : { status: 'warn', summary: 'No test files are changed. Add a test, or say in the description how you tested it.' });
  }

  if (rule.has('discuss-first')) {
    add('discuss-first', 'Discussed first', { status: 'manual', summary: 'For a big change, make sure a maintainer agreed in the issue before you opened this.' });
  }
  if (rule.has('own-words')) {
    add('own-words', 'Own words', { status: 'manual', summary: 'Make sure the description is written in your own words.' });
  }

  const state = pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : pr.draft ? 'draft' : 'open';
  const count = (s) => checks.filter((c) => c.status === s).length;
  return {
    number: pr.number,
    title,
    url: pr.html_url,
    author: pr.user?.login ?? null,
    base: pr.base?.ref ?? null,
    state,
    commits: commits.length,
    checks,
    summary: { fail: count('fail'), warn: count('warn'), manual: count('manual'), pass: count('pass') },
  };
}
