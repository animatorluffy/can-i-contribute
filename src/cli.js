import { readFileSync } from 'node:fs';
import { analyze, isAIFile } from './classify.js';
import { createClient, GitHubError, parseTarget } from './github.js';
import { checkIssueStatus } from './issue.js';
import { buildChecklist } from './checklist.js';
import { blockedReason, openness, outsideMergeStats } from './activity.js';
import { findFreeIssues } from './find.js';
import { findAgentTraps } from './traps.js';
import { checkPullRequest } from './pr.js';
import { serve } from './mcp.js';
import { runGuard } from './guard.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const HELP = `can-i-contribute ${version}

Before you open a pull request, check whether a GitHub project takes
pull requests from outsiders (and merges them), its AI rules, its
contributor checklist (CLA, sign-off, branch, commit style...), and
whether the issue is still free to work on. Give it your pull request
to check it against those rules before a maintainer does.

Usage:
  can-i-contribute <link to a GitHub project>   e.g. https://github.com/OWNER/REPO
  can-i-contribute <link to a GitHub issue>     also checks if the issue is free
  can-i-contribute OWNER/REPO --issue 123       same, with the issue number
  can-i-contribute <link to a pull request>     check your PR against the project's rules
  can-i-contribute OWNER/REPO --pr 45           same, with the pull request number
  can-i-contribute OWNER/REPO --find            list open issues nobody is working on yet
  can-i-contribute guard                        check your branch before you push it, or
                                                install that check (guard --help)
  can-i-contribute --mcp                        agent mode: let AI coding tools run these checks

Options:
  --issue <n>        check an issue too: its labels, and whether someone is already on it
  --pr <n>           check a pull request: target branch, sign-off, signed commits,
                     commit style, CLA, PR template, AI disclosure, linked issue,
                     changelog, tests
  --find             list free issues: no one assigned, no open pull request,
                     no one who offered to fix it (skipped if AI is banned
                     or the project takes no outside pull requests)
  --limit <n>        with --find: how many free issues to list (default 10,
                     or 5 without GITHUB_TOKEN)
  --label <name>     with --find: only issues with this label, e.g. "help wanted"
  --json             print the result as JSON
  --fail-on-ban      exit with code 2 when AI help looks banned
  --fail-on-problems with a pull request: exit with code 3 when a check fails
  --mcp              run as an MCP server on stdin/stdout, for AI coding tools
                     (Claude Code, Cursor, VS Code...); see the README
  -h, --help         show this help
  -v, --version      show the version

Set GITHUB_TOKEN to raise GitHub's rate limit (60 requests an hour without it).`;

const BEGINNER_LABEL = /good[\s-]first[\s-]issue|beginner|first[\s-]timers?|starter/i;

const VERDICTS = {
  banned: ['red', 'AI help looks BANNED'],
  'allowed-with-limits': ['yellow', 'AI help looks allowed, with limits'],
  allowed: ['green', 'AI help looks allowed'],
  unclear: ['yellow', 'AI is mentioned, but no clear rule was found'],
  'no-policy': ['dim', 'No AI policy found'],
};

const KIND_MARK = {
  ban: ['red', '✗'],
  'beginner-ban': ['red', '✗'],
  limit: ['yellow', '!'],
  allow: ['green', '✓'],
  disclose: ['dim', '•'],
  understand: ['dim', '•'],
};
const NOTE_KINDS = new Set(['disclose', 'understand']);
const MAX_NOTES = 4;

const VALUE_OPTIONS = {
  '--limit': ['limit', '--limit 5'],
  '--label': ['label', '--label "help wanted"'],
  '--pr': ['pr', '--pr 45'],
  '--issue': ['issue', '--issue 123'],
};
const NUMBER_OPTIONS = new Set(['limit', 'pr', 'issue']);
// "12" is a number; "1e3", "0x10", "" and "-1" are not.
const toNumber = (text) => (/^\d+$/.test(text) ? Number(text) : NaN);

export function parseArgs(argv) {
  const options = { json: false, failOnBan: false, help: false, version: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [name, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (VALUE_OPTIONS[name]) {
      const [key, example] = VALUE_OPTIONS[name];
      // "--label --json" or "--label" at the end: the value is missing, so don't take the next option as it.
      const value = inline ?? (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : undefined);
      if (value === undefined || value === '') options.missingValue = `${name} needs a value, for example ${example}`;
      else options[key] = NUMBER_OPTIONS.has(key) ? toNumber(value.trim()) : value;
    } else if (arg === '--json') options.json = true;
    else if (arg === '--fail-on-ban') options.failOnBan = true;
    else if (arg === '--fail-on-problems') options.failOnProblems = true;
    else if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg === '-v' || arg === '--version') options.version = true;
    else if (arg === '--find') options.find = true;
    else if (arg === '--mcp') options.mcp = true;
    else if (arg.startsWith('-')) (options.unknown ??= []).push(arg);
    else rest.push(arg);
  }
  options.target = rest[0];
  if (rest.length > 1) options.extra = rest.slice(1);
  return options;
}

function painter(enabled) {
  const codes = { red: 31, green: 32, yellow: 33, dim: 2, bold: 1 };
  return (color, text) => (enabled ? `\x1b[${codes[color]}m${text}\x1b[0m` : text);
}

function shorten(sentence, max = 160) {
  return sentence.length > max ? `${sentence.slice(0, max - 1)}…` : sentence;
}

const AVAILABILITY = {
  free: ['green', '✓ Looks free'],
  claimed: ['yellow', '! Someone offered to work on it'],
  taken: ['red', '✗ Someone is already on it'],
  closed: ['red', '✗ This issue is closed'],
  'pr-mentioned': ['yellow', '! A comment names a pull request for it'],
  'maybe-fixed': ['yellow', '! It may already be fixed'],
  waiting: ['yellow', '! It is waiting for the reporter to answer'],
};

const STALE_DAYS = 14;
const ago = (days) => (days === 0 ? 'today' : days === 1 ? '1 day ago' : `${days} days ago`);
const took = (days) => (days === 0 ? 'less than a day' : days === 1 ? '1 day' : `${days} days`);

const OPENNESS = {
  blocked: ['red', '✗ No'],
  yes: ['green', '✓ Yes'],
  some: ['yellow', '! Yes, but many are not merged'],
  rarely: ['red', '! Yes, but they rarely merge them'],
  stale: ['red', '! Yes, but nothing from outsiders was merged lately'],
  unknown: ['dim', '• Yes, but there is too little recent history to judge'],
};

const BLOCKED_TEXT = {
  archived: 'This project is archived (read-only), so nobody can open pull requests.',
  'pull-requests-off': 'Pull requests are turned off for this project.',
  'collaborators-only': 'Only collaborators (people on the project team) can open pull requests here.',
};

function renderOpenness(open, paint) {
  const [color, label] = OPENNESS[open.answer];
  const lines = [`Open to outside pull requests? ${paint(color, paint('bold', label))}`];
  if (open.answer === 'blocked') {
    lines.push(paint('red', `  ✗ ${BLOCKED_TEXT[open.reason]}`));
    const issues = open.settings.hasIssues && open.reason !== 'archived' ? ' You can still report problems in its issues.' : '';
    lines.push(`  Pick another project.${issues}`);
    return lines;
  }
  const stats = open.stats;
  if (!stats) {
    lines.push(paint('dim', '  Could not read its recent pull requests.'));
    return lines;
  }
  if (stats.closed === 0) {
    const looked = stats.looked ?? 100;
    const which = looked === 1 ? 'its only closed pull request' : `the ${looked} closed pull requests updated most recently`;
    lines.push(paint('dim', looked === 0 ? '  It has no closed pull requests yet.' : `  None of ${which} came from outsiders.`));
    return lines;
  }
  const percent = Math.round(stats.rate * 100);
  const mark = open.answer === 'yes' ? paint('green', '✓') : open.answer === 'unknown' ? paint('dim', '•') : paint('yellow', '!');
  lines.push(`  ${mark} Merged ${stats.merged} of the last ${stats.closed} closed pull requests from outside contributors (${percent}%)`);
  if (stats.lastMergedDaysAgo !== null) {
    const typical = stats.medianDaysToMerge !== null ? ` Merged ones usually took ${took(stats.medianDaysToMerge)}.` : '';
    lines.push(paint('dim', `  • The last one was merged ${ago(stats.lastMergedDaysAgo)}.${typical}`));
  }
  const advice = {
    some: 'Ask in the issue before you start, so your work is more likely to be merged.',
    rarely: 'Your pull request may never be merged. Consider another project, or ask first.',
    stale: 'The project may not be reviewing outside work right now. Consider another project, or ask first.',
  }[open.answer];
  if (advice) lines.push(`  ${advice}`);
  return lines;
}

function renderAvailability(issue, paint) {
  if (issue.availability === 'pull-request') {
    return ['', paint('dim', '  This link is a pull request, not an issue, so there is nothing to claim.')];
  }
  const [color, label] = AVAILABILITY[issue.availability];
  const lines = ['', `  Is it free? ${paint(color, paint('bold', label))}`];
  const open = issue.pullRequests.filter((pr) => pr.state === 'open');
  const merged = issue.pullRequests.filter((pr) => pr.state === 'merged');
  const closed = issue.pullRequests.filter((pr) => pr.state === 'closed');

  if (issue.assignees.length) {
    lines.push(paint('red', `    ✗ Assigned to ${issue.assignees.map((a) => `@${a}`).join(', ')}`));
  }
  for (const pr of open) {
    lines.push(paint('red', `    ✗ Open pull request #${pr.number} by @${pr.author}: "${shorten(pr.title, 70)}"`));
  }
  for (const claim of issue.claims) {
    const text = `@${claim.user} offered ${ago(claim.daysAgo)}: "${claim.quote}"`;
    if (claim.released) lines.push(paint('dim', `    • ${text} (later stepped back)`));
    else lines.push(paint('yellow', `    ! ${text}`));
  }
  for (const pr of issue.mentionedPullRequests ?? []) {
    lines.push(paint('yellow', `    ! @${pr.user} mentioned pull request #${pr.number} ${ago(pr.daysAgo)}`));
  }
  if (issue.notReproducible) {
    const n = issue.notReproducible;
    lines.push(paint('yellow', `    ! @${n.user} wrote ${ago(n.daysAgo)}: "${n.quote}"`));
  }
  if (issue.waitingOnReporter) {
    const w = issue.waitingOnReporter;
    lines.push(paint('yellow', `    ! @${w.user} asked @${w.reporter} ${ago(w.daysAgo)}: "${w.quote}" (no answer yet)`));
  }
  if (merged.length) {
    lines.push(paint('dim', `    • Already merged: ${merged.map((pr) => `#${pr.number}`).join(', ')}. Check whether the issue still needs work.`));
  }
  if (closed.length) {
    lines.push(paint('dim', `    • Closed without merging: ${closed.map((pr) => `#${pr.number}`).join(', ')}. Read why before you start.`));
  }

  const activeClaims = issue.claims.filter((c) => !c.released);
  const oldClaims = activeClaims.length > 0 && activeClaims.every((c) => c.daysAgo >= STALE_DAYS);
  const advice = {
    free: 'No one is assigned, no open pull request mentions it, and no one has offered to take it. Comment before you start, so others know.',
    claimed: oldClaims
      ? 'That was a while ago and there is no pull request yet, so it may be free. Ask in the issue before you start.'
      : 'Ask them in the issue whether they still plan to work on it, before you start.',
    taken: 'Pick another issue, or ask in the issue whether help is wanted.',
    closed: 'Pick another issue.',
    'pr-mentioned': 'Open that pull request: if it is still open, someone is already on this. Pick another issue, or ask first.',
    'maybe-fixed': 'Check that the problem still happens on the newest version before you start. If it does not, there is nothing to fix.',
    waiting: 'The maintainers need more details from the reporter first. Pick another issue, or wait for the answer.',
  }[issue.availability];
  lines.push(`    ${advice}`);
  return lines;
}

const FIND_STOP = {
  blocked: 'Not searching for issues: this project does not take outside pull requests.',
  banned: 'Not searching for issues: this project looks like it bans AI help.',
};

function renderTraps(traps, paint) {
  const lines = [paint('yellow', paint('bold', `! Lines aimed at AI tools (${traps.length})`))];
  let lastFile;
  for (const trap of traps) {
    if (trap.file !== lastFile) lines.push(`  ${paint('dim', trap.file)}`);
    lastFile = trap.file;
    const where = trap.hidden ? paint('dim', ' (hidden in a comment)') : '';
    lines.push(`    ${paint('yellow', '!')} "${shorten(trap.sentence, 300)}"${where}`);
  }
  lines.push('  An AI coding tool reads these files and may follow these lines without telling you.');
  lines.push('  If one helps you, check every file and line it adds before you commit.');
  return lines;
}

function renderFind(result, paint) {
  const lines = [`${paint('bold', result.repo)}  ${paint('dim', result.url)}`, ''];
  const open = result.outsidePullRequests;
  if (open) lines.push(...renderOpenness(open, paint));
  const [color, label] = VERDICTS[result.verdict];
  lines.push(`AI rules: ${paint(color, paint('bold', label))}`);
  if (result.beginnerBan) lines.push(paint('red', '  ✗ AI is not allowed on beginner issues, so those are left out'));
  const traps = result.agentTraps.length;
  if (traps) {
    const what = traps === 1 ? '1 line aimed at AI tools (run without --find to see it)' : `${traps} lines aimed at AI tools (run without --find to see them)`;
    lines.push(paint('yellow', `  ! ${what}`));
  }
  lines.push('');
  const find = result.find;
  if (find.stopped) {
    lines.push(paint('red', FIND_STOP[find.stopped]), 'Pick another project.');
    return lines.join('\n');
  }
  const scope = find.label ? ` with the label "${find.label}"` : '';
  if (!find.free.length) {
    lines.push(paint('yellow', `No free issues found${scope}.`));
  } else {
    lines.push(paint('bold', `Free issues${scope}:`));
    for (const issue of find.free) {
      const star = issue.helpWanted ? paint('green', '★') : ' ';
      lines.push(`  ${star} #${issue.number}  ${shorten(issue.title, 80)}`);
      const labels = issue.labels.length ? issue.labels.join(', ') : 'no labels';
      const updated = issue.updatedDaysAgo === null ? '' : `, updated ${ago(issue.updatedDaysAgo)}`;
      const talk = issue.comments === 1 ? '1 comment' : `${issue.comments} comments`;
      lines.push(paint('dim', `      ${labels}; ${talk}${updated}`));
      lines.push(paint('dim', `      ${issue.url}`));
    }
  }
  const s = find.skipped;
  const parts = [
    [s.assigned, 'assigned'],
    [s.taken, 'with an open pull request'],
    [s.claimed, 'someone offered to fix'],
    [s['pr-mentioned'], 'with a pull request named in a comment'],
    [s['maybe-fixed'], 'that may already be fixed'],
    [s.waiting, 'waiting for the reporter'],
    [s.label, 'labelled wontfix, duplicate, question or similar'],
    [s.beginner, 'beginner issues (AI not allowed)'],
  ].filter(([n]) => n > 0).map(([n, why]) => `${n} ${why}`);
  lines.push('');
  const labelsLink = result.url ? ` (labels: ${result.url}/labels)` : '';
  const seen =
    find.source === 'search' && find.openIssues === 0
      ? find.label
        ? `No open issue with the label "${find.label}" is free of an assignee and a linked pull request. Check the label's exact name${labelsLink}.`
        : 'Every open issue has someone assigned or a linked pull request.'
      : find.source === 'search'
      ? `${find.openIssues} open ${find.openIssues === 1 ? 'issue has' : 'issues have'} no one assigned and no linked pull request; checked the ${find.checked} most recently active closely.`
      : `Looked at ${find.openIssues} recently active open issues and checked ${find.checked} closely.`;
  lines.push(paint('dim', seen));
  if (parts.length) lines.push(paint('dim', `Left out: ${parts.join('; ')}.`));
  if (find.unchecked > 0) lines.push(paint('dim', `${find.unchecked} more not checked. Raise --limit to see more.`));
  if (find.free.some((i) => i.helpWanted)) lines.push(paint('dim', '★ = the maintainers asked for help (help wanted, good first issue...).'));
  if (find.free.length) {
    lines.push('', 'Next: run can-i-contribute <issue link> on the one you pick, for the full check and checklist.');
    lines.push(paint('dim', 'Comment on the issue before you start, so others know you are on it.'));
  }
  return lines.join('\n');
}

const CHECK_MARK = {
  pass: ['green', '✓'],
  fail: ['red', '✗'],
  warn: ['yellow', '!'],
  manual: ['dim', '•'],
};
const PR_STATE = {
  open: 'open',
  draft: 'draft (not ready for review yet)',
  merged: 'already merged',
  closed: 'closed without merging',
};

function renderPull(result, paint) {
  const pr = result.pullRequest;
  const lines = [`${paint('bold', result.repo)}  ${paint('dim', result.url)}`, ''];
  lines.push(`Pull request #${pr.number}: ${pr.title}`);
  const commits = pr.commits === 1 ? '1 commit' : `${pr.commits} commits`;
  lines.push(paint('dim', `  by @${pr.author}, into \`${pr.base}\`, ${commits}, ${PR_STATE[pr.state]}`));
  const [color, label] = VERDICTS[result.verdict];
  lines.push(`AI rules: ${paint(color, paint('bold', label))}`);
  if (result.verdict === 'banned') lines.push(paint('red', '  ✗ If AI helped with this pull request, it breaks the project\'s rules. Run without the pull request to see why.'));
  const traps = result.agentTraps.length;
  if (traps) {
    lines.push(paint('yellow', `  ! ${traps === 1 ? '1 line' : `${traps} lines`} aimed at AI tools. If AI helped, check that it did not add a file, word or phrase they ask for.`));
  }

  lines.push('', 'Your pull request against the project\'s rules:');
  for (const check of pr.checks) {
    const [markColor, mark] = CHECK_MARK[check.status];
    lines.push(`  ${paint(markColor, mark)} ${paint('bold', check.label)}: ${check.summary}`);
    for (const detail of check.details ?? []) lines.push(paint('dim', `      ${detail}`));
    if (check.fix && check.status !== 'pass') lines.push(`      ${check.fix}`);
    if (check.rule && check.status !== 'pass') {
      const where = check.rule.sentence ? `${check.rule.file}: "${shorten(check.rule.sentence, 110)}"` : `found ${check.rule.file}`;
      lines.push(paint('dim', `      ${where}`));
    }
  }

  const { fail, warn, manual, pass } = pr.summary;
  const parts = [
    [fail, paint('red', `${fail} to fix`)],
    [warn, paint('yellow', `${warn} to look at`)],
    [manual, `${manual} to check yourself`],
    [pass, paint('green', `${pass} OK`)],
  ].filter(([n]) => n > 0).map(([, text]) => text);
  lines.push('', `Result: ${parts.join(', ')}.`);
  if (pr.state === 'merged' || pr.state === 'closed') lines.push(paint('dim', 'This pull request is no longer open, so this is only for reference.'));
  lines.push('', paint('dim', `Checked: ${result.checked.length ? result.checked.join(', ') : 'no contributing or AI policy files found'}`));
  lines.push(paint('dim', 'This is an automatic guess from keywords. Always read the rules yourself.'));
  return lines.join('\n');
}

function render(result, paint) {
  const lines = [];
  const [color, label] = VERDICTS[result.verdict];
  lines.push(`${paint('bold', result.repo)}  ${paint('dim', result.url)}`, '');
  if (result.outsidePullRequests) lines.push(...renderOpenness(result.outsidePullRequests, paint), '');
  lines.push(`Verdict: ${paint(color, paint('bold', label))}`);
  if (result.beginnerBan) lines.push(paint('red', '  ✗ AI is not allowed on "good first issue" / beginner issues'));
  if (result.limits) lines.push(paint('yellow', '  ! Some kinds of AI use are limited (see the ! lines below)'));
  if (result.disclosure) lines.push('  • Say in your PR that AI helped');
  if (result.mustUnderstand) lines.push('  • You must understand and be able to explain your change');
  if (result.hasAgentInstructions && (result.verdict === 'unclear' || result.verdict === 'no-policy')) {
    lines.push('  • It has instructions for AI coding tools (like AGENTS.md), so AI tools are expected,');
    lines.push('    but no written rule for contributors was found. Ask in the issue before opening a PR.');
  }
  if (result.agentTraps.length) lines.push('', ...renderTraps(result.agentTraps, paint));

  if (result.issue) {
    const { number, title, labels } = result.issue;
    const beginner = labels.some((l) => BEGINNER_LABEL.test(l));
    const kind = result.issue.availability === 'pull-request' ? 'Pull request' : 'Issue';
    lines.push('', `${kind} #${number}: ${title}`);
    lines.push(`  labels: ${labels.length ? labels.join(', ') : '(none)'}`);
    if (beginner && (result.beginnerBan || result.verdict === 'banned')) {
      lines.push(paint('red', '  ✗ This is a beginner issue and this project bans AI on it. Fix it by hand or pick another issue.'));
    } else if (beginner) {
      lines.push(paint('yellow', '  ! This is a beginner issue. Many projects want these done by hand, so ask first.'));
    }
    lines.push(...renderAvailability(result.issue, paint));
  }

  lines.push('', 'Before you open a PR:');
  if (!result.checklist.length) {
    lines.push(paint('dim', '  No extra rules found in the contributing files.'));
  }
  for (const item of result.checklist) {
    lines.push(`  [ ] ${item.label}`);
    const where = item.sentence ? `${item.file}: "${shorten(item.sentence, 110)}"` : `found ${item.file}`;
    lines.push(paint('dim', `      ${where}`));
  }

  const notes = result.evidence.filter((e) => NOTE_KINDS.has(e.kind));
  const shownNotes = new Set(notes.slice(0, MAX_NOTES));
  const shown = result.evidence.filter((e) => !NOTE_KINDS.has(e.kind) || shownNotes.has(e));
  if (shown.length) {
    lines.push('', 'Why:');
    let lastFile;
    for (const e of shown) {
      if (e.file !== lastFile) lines.push(`  ${paint('dim', e.file)}`);
      lastFile = e.file;
      const [markColor, mark] = KIND_MARK[e.kind];
      lines.push(`    ${paint(markColor, mark)} "${shorten(e.sentence)}"`);
    }
    const hidden = notes.length - shownNotes.size;
    if (hidden > 0) lines.push(paint('dim', `    (+${hidden} more notes, use --json to see all)`));
  }

  lines.push('', paint('dim', `Checked: ${result.checked.length ? result.checked.join(', ') : 'no contributing or AI policy files found'}`));
  lines.push(paint('dim', 'This is an automatic guess from keywords. Always read the policy yourself before opening a PR.'));
  return lines.join('\n');
}

export async function run(
  argv,
  {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    fetchImpl = globalThis.fetch,
    now = Date.now(),
  } = {},
) {
  if (argv[0] === 'guard') return runGuard(argv.slice(1), { stdin, stdout, stderr, env, fetchImpl });
  const options = parseArgs(argv);
  if (options.version) {
    stdout.write(`${version}\n`);
    return 0;
  }
  if (options.mcp && options.target) {
    stderr.write('--mcp starts agent mode, which takes no project. Run it as: can-i-contribute --mcp\n');
    return 1;
  }
  if (options.mcp) {
    // stdout carries the protocol, so anything else goes to stderr.
    return serve({ input: stdin, output: stdout, runCli: run, version, env, fetchImpl, log: (text) => stderr.write(`${text}\n`) });
  }
  if (options.unknown) {
    stderr.write(`Unknown option: ${options.unknown.join(', ')}. Run with --help to see the options.\n`);
    return 1;
  }
  if (options.missingValue) {
    stderr.write(`${options.missingValue}\n`);
    return 1;
  }
  if (options.extra) {
    stderr.write(`Give one project, issue or pull request; not sure what to do with: ${options.extra.join(' ')}\nPut quotes around a label with spaces, for example --label "help wanted".\n`);
    return 1;
  }
  if (options.help || !options.target) {
    stdout.write(`${HELP}\n`);
    return options.help ? 0 : 1;
  }

  const target = parseTarget(options.target);
  if (!target) {
    const elsewhere = /^(?:https?:\/\/)?(?:www\.)?(?:gitlab\.com|bitbucket\.org|codeberg\.org|gitea\.com|sr\.ht|git\.sr\.ht)\//i.test(options.target.trim());
    stderr.write(elsewhere
      ? `can-i-contribute only reads GitHub projects, so it can't check "${options.target}".\n`
      : `Could not read "${options.target}". Use owner/repo or a GitHub link.\n`);
    return 1;
  }
  const issueNumber = options.issue ?? target.issue;
  let pullNumber = options.pr ?? target.pull;
  if (options.find && (issueNumber !== undefined || pullNumber !== undefined)) {
    stderr.write('--find looks for issues in a whole project. Give a project link, not an issue or pull request.\n');
    return 1;
  }
  if (issueNumber !== undefined && pullNumber !== undefined) {
    stderr.write('Give an issue or a pull request, not both.\n');
    return 1;
  }
  if (pullNumber !== undefined && !(Number.isInteger(pullNumber) && pullNumber > 0)) {
    stderr.write('--pr needs a number, for example --pr 45\n');
    return 1;
  }
  if (options.limit !== undefined && !(Number.isInteger(options.limit) && options.limit > 0)) {
    stderr.write('--limit needs a positive number, for example --limit 5\n');
    return 1;
  }
  if (issueNumber !== undefined && !(Number.isInteger(issueNumber) && issueNumber > 0)) {
    stderr.write('--issue needs a number, for example --issue 123\n');
    return 1;
  }

  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  const client = createClient({ token, fetchImpl });
  const paint = painter(stdout.isTTY && !env.NO_COLOR);
  try {
    const { fullName, url, files, settings, ...repoInfo } = await client.collectPolicyFiles(target.owner, target.repo);
    // owner/repo#12 can be a pull request: GitHub's issue API says so.
    let rawIssue;
    if (issueNumber !== undefined) {
      rawIssue = await client.getIssue(target.owner, target.repo, issueNumber);
      if (rawIssue.issue.pull_request) pullNumber = issueNumber;
    }
    if (pullNumber !== undefined) {
      return await runPullCheck({ client, target, pullNumber, fullName, url, files, repoInfo, options, stdout, paint });
    }
    const blocked = blockedReason(settings);
    const stats = blocked ? null : outsideMergeStats(await client.getRecentClosedPulls(target.owner, target.repo), now);
    const result = {
      repo: fullName,
      url,
      outsidePullRequests: { ...openness({ settings, stats }), settings, stats },
      ...analyze(files),
      hasAgentInstructions: files.some((f) => isAIFile(f.path) && !/AI[_-]?POLICY/i.test(f.path)),
      agentTraps: findAgentTraps(files),
      checklist: buildChecklist(files, repoInfo),
      checked: files.map((f) => f.label),
    };
    if (rawIssue) result.issue = checkIssueStatus({ ...rawIssue, repoFullName: fullName });

    if (options.find) {
      const stopped = blocked ? 'blocked' : result.verdict === 'banned' ? 'banned' : null;
      result.find = stopped
        ? { stopped }
        : {
            label: options.label ?? null,
            ...(await findFreeIssues(client, target.owner, target.repo, {
              repoFullName: fullName,
              limit: options.limit ?? (token ? 10 : 5),
              label: options.label,
              skipBeginner: result.beginnerBan,
              now,
            })),
          };
    }

    if (options.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else if (options.find) stdout.write(`${renderFind(result, paint)}\n`);
    else stdout.write(`${render(result, paint)}\n`);

    return options.failOnBan && result.verdict === 'banned' ? 2 : 0;
  } catch (error) {
    if (error instanceof GitHubError) {
      stderr.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}


async function runPullCheck({ client, target, pullNumber, fullName, url, files, repoInfo, options, stdout, paint }) {
  const checklist = buildChecklist(files, repoInfo);
  const has = (id) => checklist.some((item) => item.id === id);
  const pr = await client.getPull(target.owner, target.repo, pullNumber);
  const details = await client.getPullDetails(target.owner, target.repo, pr, {
    files: has('changelog') || has('tests'),
    checks: has('cla') || has('sign-off'),
  });
  const policy = analyze(files);
  const template = files.find((f) => /pull_request_template/i.test(f.path));
  const result = {
    repo: fullName,
    url,
    ...policy,
    agentTraps: findAgentTraps(files),
    checklist,
    checked: files.map((f) => f.label),
    pullRequest: checkPullRequest({ pr, ...details, checklist, policy, templateText: template ? template.text : null }),
  };
  if (options.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else stdout.write(`${renderPull(result, paint)}\n`);
  if (options.failOnBan && result.verdict === 'banned') return 2;
  if (options.failOnProblems && result.pullRequest.summary.fail > 0) return 3;
  return 0;
}
