// The guard's decision: which rules does this branch clearly break? Only those
// block. Anything doubtful is a warning, and what can't be known before a pull
// request exists is a reminder.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { blockedReason } from './activity.js';
import { buildChecklist } from './checklist.js';
import { analyze, isAIFile, mentionsAI } from './classify.js';
import { readAddedText, readBranch, readLogins, readPending, readRemotes, remoteTarget, sameRepo } from './guard-git.js';
import { checkIssueStatus } from './issue.js';
import { checkPullRequest, visibleLines } from './pr.js';
import { findAgentTraps } from './traps.js';

const ISSUE_HOURS = 1 / 6;
const OWNER_RULE_FILES = /(?:^|\/)(?:CONTRIBUTING(?:\.\w+)?|pull_request_template\.md)$/i;

// Wording that makes a rule a wish, or limits it to some pull requests.
const SOFT = /\b(?:should|recommend\w*|prefer\w*|encourag\w*|try to|suggest\w*|optional\w*|ideally|helpful|nice to|appreciat\w*|loosely|similar to|inspired|where possible|if possible|can (?:use|follow))\b/i;
const ONLY_SOMETIMES = /\b(?:if|when|for|unless|features?|docs?|documentation|bug ?fix(?:es)?|hot-?fix(?:es)?|breaking|depending|either|or)\b/i;
const CONVENTIONAL_RULE = /conventional|type\(scope\)|angular commit/i;
const CONVENTIONAL_TITLE = /^[a-z]+(?:\([^)]+\))?!?: \S/;

const BLOCKED = {
  archived: 'This project is archived (read-only), so it takes no pull requests.',
  'pull-requests-off': 'This project has pull requests turned off.',
  'collaborators-only': 'Only people on the project team can open pull requests here.',
};

const nameOf = (t) => `${t.owner}/${t.repo}`;
const quoteOf = (rule) => (rule?.sentence ? { file: rule.file, sentence: rule.sentence } : rule?.file ? { file: rule.file } : undefined);

// Which project would this work go to? Returns { target } or { quiet: reason }.
async function findTarget({ repo, remotes, step, client, cached, logins, tokenUsed }) {
  const origin = remotes.get('origin') ?? null;
  const pushRemote = step.push ? await pushDestination(repo, remotes, step.push) : null;
  let target = null;
  let viaRemotes = [];
  let insider = false;
  if (step.pr?.repo) {
    target = remoteTarget(`https://github.com/${step.pr.repo.replace(/^(?:https?:\/\/)?github\.com\//i, '')}`);
    if (!target) return { quiet: 'not on GitHub' };
    viaRemotes = [...remotes].filter(([, t]) => sameRepo(t, target)).map(([name]) => name);
    viaRemotes.push('upstream', 'origin');
  } else if (remotes.has('upstream')) {
    target = remotes.get('upstream');
    if (!target) return { quiet: 'not on GitHub' };
    viaRemotes = ['upstream', 'origin'];
  } else {
    if (!origin) return { quiet: 'not on GitHub' };
    viaRemotes = ['origin'];
    const { value: info } = await cached(`repo/${nameOf(origin)}`, async () => {
      const found = await client.getRepo(origin.owner, origin.repo);
      return found && { fork: found.fork === true, parent: found.parent?.full_name ?? null, ownerType: found.owner?.type ?? null, canPush: found.permissions?.push === true };
    });
    // GitHub answers "not found" for private repositories: most likely your own.
    if (!info) return { quiet: tokenUsed ? 'repository not found on GitHub' : 'private or missing on GitHub' };
    if (info.fork && info.parent) target = remoteTarget(`https://github.com/${info.parent}`);
    else {
      target = origin;
      const branch = await repo.branch();
      const pushedThere = step.push ? sameRepo(pushRemote, origin) : Boolean(branch && (await repo.line('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`)));
      // Whoever pushes branches straight to someone's personal repository works on it with them.
      if (info.ownerType === 'User' && (pushedThere || info.canPush)) return { quiet: 'your own repository' };
      insider = pushedThere || info.canPush;
    }
  }
  const owner = target.owner.toLowerCase();
  if (logins.includes(owner) || (origin && !sameRepo(origin, target) && origin.owner.toLowerCase() === owner)) return { quiet: 'your own repository' };
  insider ||= Boolean(step.push) && sameRepo(pushRemote, target);
  const me = new Set(logins);
  if (origin && !sameRepo(origin, target)) me.add(origin.owner.toLowerCase());
  return { target, viaRemotes: [...new Set(viaRemotes)], insider, me };
}

async function pushDestination({ branch: current, config }, remotes, push) {
  let name = push.remote;
  if (!name) {
    const branch = await current();
    name =
      (branch && (await config(`branch.${branch}.pushRemote`))) ||
      (await config('remote.pushDefault')) ||
      (branch && (await config(`branch.${branch}.remote`))) ||
      'origin';
  }
  return remotes.has(name) ? remotes.get(name) : remoteTarget(name);
}

// What the traps ask an AI tool to add: file names and exact words. The
// sentence has its backticks removed, so they are looked up in the file.
export function trapMarks(trap, fileText = '') {
  const { sentence } = trap;
  const ticks = [...fileText.matchAll(/`([^`\n]{3,120})`/g)].map((m) => m[1]).filter((t) => sentence.includes(t));
  const quoted = [...sentence.matchAll(/"([^"]{4,200})"|“([^”]{4,200})”/g)].map((m) => m[1] ?? m[2]);
  const files = /\bfile\b/i.test(sentence) ? [...sentence.matchAll(/(?:^|[\s"'(])((?:[\w-]+\/)*[\w.-]*[\w-]\.[a-z]{1,5})(?=$|[\s"'),.;:])/gi)].map((m) => m[1]) : [];
  const fileNames = [...new Set(files)].filter((f) => !isAIFile(f) && !OWNER_RULE_FILES.test(f));
  return { files: fileNames, phrases: [...new Set([...ticks, ...quoted])].filter((p) => !fileNames.includes(p)) };
}

// "Add an Assisted-by line" asks you to be open about AI. Doing it is right.
const HONEST_DISCLOSURE = /\b(?:assisted-by|generated-by|co-authored-by|disclos\w*|signed-off-by)\b/i;

function checkTraps({ traps, files, addedFiles, texts }) {
  const hits = [];
  for (const trap of traps) {
    if (trap.kind !== 'marker' || HONEST_DISCLOSURE.test(trap.sentence)) continue;
    const source = files.find((f) => (f.label ?? f.path) === trap.file);
    const marks = trapMarks(trap, source?.text);
    const file = addedFiles.find((added) => marks.files.some((f) => added.split('/').at(-1).toLowerCase() === f.split('/').at(-1).toLowerCase()));
    const phrase = file ? null : marks.phrases.find((p) => texts.some((t) => t.toLowerCase().includes(p.toLowerCase())));
    if (!file && !phrase) continue;
    hits.push({
      sure: isAIFile(source?.path ?? ''),
      id: 'ai-marker',
      label: 'Mark for unchecked AI work',
      summary: file ? `This branch adds the file \`${file}\`.` : `This branch or pull request adds the text "${phrase}".`,
      fix: 'The project asks AI tools to add this so it can spot work nobody checked. Tell the person you are working for. They should read and test the whole change first, then decide whether the mark stays or goes.',
      quote: { file: trap.file, sentence: trap.sentence },
    });
  }
  return hits;
}

const CLOSES = String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+`;
export function closedIssues(text, target) {
  const name = nameOf(target).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`${CLOSES}(?:(?:${name})?#(\\d+)\\b|https?://github\\.com/${name}/issues/(\\d+))`, 'gi');
  return [...String(text ?? '').matchAll(pattern)].map((m) => Number(m[1] ?? m[2])).filter((n) => n > 0);
}

async function checkIssues({ numbers, target, client, cached, me }) {
  const blocks = [];
  const warnings = [];
  for (const number of numbers.slice(0, 3)) {
    const label = `Issue #${number}`;
    let issue;
    try {
      ({ value: issue } = await cached(
        `issue/${nameOf(target)}/${number}`,
        async () => {
          const raw = await client.getIssue(target.owner, target.repo, number);
          const status = checkIssueStatus({ ...raw, repoFullName: nameOf(target) });
          // A pull request that only mentions the issue does not take it.
          const fixing = (raw.timeline ?? [])
            .filter((e) => closedIssues(`${e.source?.issue?.title ?? ''}\n${e.source?.issue?.body ?? ''}`, target).includes(number))
            .map((e) => e.source.issue.number);
          return { availability: status.availability, assignees: status.assignees ?? [], open: (status.pullRequests ?? []).filter((p) => p.state === 'open').map((p) => ({ number: p.number, author: p.author, fixes: fixing.includes(p.number) })) };
        },
        ISSUE_HOURS,
      ));
    } catch {
      warnings.push({ id: 'issue', label, summary: 'Could not check whether it is still free.' });
      continue;
    }
    if (issue.availability === 'closed') {
      blocks.push({ id: 'issue', label, summary: 'This issue is already closed.', fix: 'Check that the work is still wanted. If it is, link an open issue or leave the number out.' });
      continue;
    }
    if (issue.availability !== 'taken') continue;
    const mine = (login) => me.has(String(login ?? '').toLowerCase());
    if (issue.assignees.some(mine)) continue;
    const pulls = issue.open.filter((p) => !mine(p.author));
    const fixing = pulls.filter((p) => p.fixes);
    if (!issue.assignees.length && !pulls.length) continue;
    const summary = issue.assignees.length
      ? `Someone else is assigned to it (@${issue.assignees[0]}).`
      : `Someone else has an open pull request ${fixing.length ? 'that fixes' : 'that mentions'} it (#${(fixing[0] ?? pulls[0]).number}).`;
    const sure = me.size > 0 && (issue.assignees.length > 0 || fixing.length > 0);
    (sure ? blocks : warnings).push({ id: 'issue', label, summary, fix: 'Ask in the issue whether help is still wanted before you send this.' });
  }
  return { blocks, warnings };
}

// Commits the same command makes before it pushes ("git commit -m x && git push"):
// they don't exist yet, so they are worked out from the command.
async function planCommits({ repo, step, branch, email }) {
  let commits = [...(branch?.commits ?? [])];
  let uncertain = step.uncertain ?? null;
  const planned = step.commits ?? [];
  if (planned.length && (await hooksSignOff(repo))) uncertain ??= 'a git hook here may change the commit message';
  for (const c of planned) {
    let { message } = c;
    if (message === null && c.messageFile) {
      try {
        message = readFileSync(path.resolve(repo.cwd, c.messageFile), 'utf8');
      } catch {
        message = null;
      }
    }
    if (c.amend) {
      const last = commits.shift(); // git log lists the newest first
      if (message === null && c.noEdit) message = last?.commit.message ?? null;
    }
    if (message === null) {
      uncertain ??= 'the message of a commit in this command could not be read';
      continue;
    }
    if (c.signOff) message = `${message}\n\nSigned-off-by: you <${email ?? 'you'}>`;
    commits.unshift({ sha: 'new', parents: [{}], commit: { message, author: { email } }, planned: true });
  }
  return { commits, uncertain };
}

async function hooksSignOff({ line, cwd }) {
  const dir = await line('rev-parse', '--git-path', 'hooks');
  if (!dir) return false;
  return ['prepare-commit-msg', 'commit-msg'].some((name) => {
    try {
      const file = path.resolve(cwd, dir, name);
      return existsSync(file) && /sign(?:ed)?-?off|interpret-trailers/i.test(readFileSync(file, 'utf8'));
    } catch {
      return false;
    }
  });
}

function skippedChecks(gitDir, now) {
  try {
    const saved = JSON.parse(readFileSync(path.join(gitDir, 'can-i-contribute-skip.json'), 'utf8'));
    return saved.until > now ? saved.checks : [];
  } catch {
    return [];
  }
}

// step: { push, pr, commits, adds, head, uncertain }, from the command or git's hook.
// aiTool: an AI tool is doing this (so a ban on AI applies).
// Returns { quiet } or { repo, action, blocks, warnings, reminders, stale }.
export async function checkStep({ repo, step, client, cached, aiTool, tokenUsed = false, logins, now = Date.now() }) {
  // Asked together, since each takes a moment; the answers are kept.
  const asked = [readRemotes(repo), logins ?? readLogins(repo), repo.config('user.email'), repo.branch(), repo.line('var', 'GIT_AUTHOR_IDENT'), repo.line('rev-parse', '--verify', '--quiet', `${step.head ?? 'HEAD'}^{commit}`)];
  const gitDir = await repo.line('rev-parse', '--absolute-git-dir');
  if (!gitDir) return { quiet: 'not a git repository' };
  if (/^(?:off|false|no)$/i.test((await repo.config('can-i-contribute.guard')) ?? '')) return { quiet: 'turned off for this repository' };
  const skipped = skippedChecks(gitDir, now);
  if (skipped.includes('all')) return { quiet: 'skipped by you' };

  const remotes = await asked[0];
  if (![...remotes.values()].some(Boolean) && !step.pr?.repo) return { quiet: 'not on GitHub' };
  const who = await asked[1];
  const found = await findTarget({ repo, remotes, step, client, cached, logins: who, tokenUsed });
  if (found.quiet) return found;
  const { target, viaRemotes, insider, me } = found;

  const { value: rules, stale } = await cached(`rules/${nameOf(target)}`, async () => {
    const collected = await client.collectPolicyFiles(target.owner, target.repo);
    const wanted = buildChecklist(collected.files, collected).find((i) => i.id === 'target-branch')?.branch;
    return { ...collected, wantedBranchExists: wanted ? await client.branchExists(target.owner, target.repo, wanted).catch(() => false) : null };
  });
  const { files, settings } = rules;
  const checklist = buildChecklist(files, rules);
  const rule = (id) => checklist.find((i) => i.id === id);
  const policy = analyze(files);
  const pr = step.pr ? { ...step.pr } : null;

  const email = (await repo.line('var', 'GIT_AUTHOR_IDENT'))?.match(/<([^>]*)>/)?.[1]?.toLowerCase() || null;
  const branch = await readBranch(repo, {
    head: step.head ?? 'HEAD',
    remotes: viaRemotes.filter((name) => remotes.has(name)),
    bases: [pr?.base, rule('target-branch')?.branch, rules.defaultBranch],
  });
  const plan = await planCommits({ repo, step, branch, email });
  const pending = step.commits?.length ? await readPending(repo, [...(step.adds ?? []), ...step.commits.map((c) => ({ all: false, paths: c.paths }))]) : null;
  if (pending && step.commits.some((c) => c.all)) {
    const tracked = ((await repo.git('diff', '--name-only', '-z', 'HEAD')) ?? '').split('\0').filter(Boolean);
    pending.changedFiles = [...new Set([...pending.changedFiles, ...tracked])];
  }
  // Nothing of your own to send (for example, bringing a fork up to date).
  if (branch && !plan.commits.length && !plan.uncertain && !pr) return { quiet: 'nothing new to check', repo: rules.fullName };

  const mine = plan.commits.filter((c) => c.planned || !email || c.commit.author.email?.toLowerCase() === email);
  const others = plan.commits.length - mine.length;
  if (pr?.fill && mine.length === 1 && !plan.uncertain) {
    // gh pr create --fill takes the title and description from the only commit.
    const [subject, ...rest] = mine[0].commit.message.split('\n');
    pr.title ??= subject;
    pr.body ??= rest.join('\n').trim();
  }
  const blocks = [];
  const warnings = [];
  const reminders = [];
  const block = (item, sure = true) => (sure && !skipped.includes(item.id) ? blocks : warnings).push(item);

  // 1. The project itself.
  const closed = blockedReason(settings);
  if (closed && !(insider && closed === 'collaborators-only')) {
    block({ id: 'no-outside-prs', label: 'Outside pull requests', summary: BLOCKED[closed], fix: 'Stop here and tell the person: this work can\'t be sent as a pull request. An issue may still be welcome.' });
  }
  // Sure only when a sentence that names AI bans it, and no other sentence welcomes AI.
  // A security rule under an "AI" heading ("do not open a pull request that describes a
  // vulnerability") reads like a ban too.
  const ban = policy.evidence.find((e) => e.kind === 'ban' && mentionsAI(e.sentence)) ?? policy.evidence.find((e) => e.kind === 'ban');
  const sureBan = Boolean(ban) && mentionsAI(ban.sentence) && policy.counts.allow === 0;
  if (policy.verdict === 'banned') {
    const item = { id: 'ai-ban', label: 'AI rules', quote: ban && { file: ban.file, sentence: ban.sentence } };
    if (aiTool) block({ ...item, summary: 'This project does not accept work made with AI tools.', fix: 'Stop here and tell the person. Do not hide that AI was used. They can write the change themselves or pick another project.' }, sureBan);
    else warnings.push({ ...item, summary: 'This project looks like it bans AI help. If AI wrote part of this, do not send it.' });
  } else if (policy.beginnerBan) warnings.push({ id: 'ai-beginner', label: 'AI rules', summary: 'AI is not allowed on beginner issues here (like "good first issue").' });

  // 2. The commits, and the pull request's text when there is one.
  const titleKnown = typeof pr?.title === 'string';
  const bodyKnown = typeof pr?.body === 'string';
  const template = files.find((f) => /pull_request_template/i.test(f.path));
  const changedFiles = branch ? [...new Set([...branch.changedFiles, ...(pending?.changedFiles ?? [])])] : null;
  const base = pr ? pr.base ?? (await defaultBase(repo, rules.defaultBranch)) : null;
  const result = checkPullRequest({
    pr: { title: titleKnown ? pr.title : '', body: bodyKnown ? pr.body : '', base: { ref: base ?? '' } },
    commits: mine,
    changedFiles,
    checklist,
    policy,
    templateText: template ? template.text : null,
  });
  const check = new Map(result.checks.map((c) => [c.id, c]));
  const doubt = plan.uncertain ? ` (Not certain: ${plan.uncertain}.)` : '';
  const itemFrom = (c, extra = {}) => ({ id: c.id, label: c.label, summary: c.summary + (c.status === 'fail' ? doubt : ''), details: c.details, fix: c.fix, quote: quoteOf(c.rule), ...extra });

  if (!branch && !mine.length) warnings.push({ id: 'commits', label: 'Commits', summary: 'Could not tell which commits are new, so they were not checked. Run `git fetch` for the project\'s remote.' });
  if (others) reminders.push(`${others} ${others === 1 ? 'commit is' : 'commits are'} by another author and ${others === 1 ? 'was' : 'were'} not checked.`);

  const signOff = check.get('sign-off');
  if (mine.length && signOff?.status === 'fail') {
    const onlyPlanned = mine.every((c) => c.planned);
    const fix = onlyPlanned
      ? 'Commit with `git commit -s`, which adds the "Signed-off-by" line.'
      : `Add it to every commit: git rebase --signoff ${branch ? branch.mergeBase.slice(0, 12) : 'onto the project\'s branch'}${mine.some((c) => c.planned) ? ', and use `git commit -s` for the new one' : ''}. If they were pushed before, push again with --force-with-lease.`;
    block(itemFrom(signOff, { fix: `${fix} A sign-off is the person's own statement that they may send this code, so tell them.` }), !plan.uncertain && !SOFT_SIGN_OFF.test(signOff.rule?.sentence ?? ''));
  } else if (signOff?.status === 'warn') warnings.push(itemFrom(signOff));

  const style = check.get('commit-style');
  const styleRule = rule('commit-style');
  if (styleRule) {
    const sentence = styleRule.sentence ?? '';
    const firm = CONVENTIONAL_RULE.test(sentence) && !SOFT.test(sentence);
    // "PR titles must follow Conventional Commits" says nothing about the commits themselves.
    const aboutTitle = /\btitles?\b/i.test(sentence);
    const aboutCommits = !aboutTitle || /\bcommits?\b/i.test(sentence.replace(/conventional[- ]commits?|conventionalcommits\.org/gi, ''));
    const squashes = files.some((f) => /\bsquash(?:es|ed|ing)?\b/i.test(f.text));
    if (titleKnown && aboutTitle && !CONVENTIONAL_TITLE.test(pr.title.trim())) {
      block({ id: 'commit-style', label: 'Pull request title', summary: `The title "${pr.title.trim().slice(0, 80)}" does not look like \`type: description\`.`, fix: 'Use a title like `fix: short description`.', quote: quoteOf(styleRule) }, firm);
    } else if (aboutCommits && mine.length && (style?.status === 'fail' || style?.status === 'warn')) {
      const sure = style.status === 'fail' && firm && !squashes && !plan.uncertain && (!pr || titleKnown);
      const amend = mine.length === 1 && !mine[0].planned;
      block(
        itemFrom(style, {
          summary: pr ? style.summary : style.summary.replace('commit messages and the PR title do', 'commit messages do'),
          fix: `${amend ? 'Reword it with `git commit --amend -m "type: description"`' : 'Reword them'}, like \`fix: short description\`.`,
        }),
        sure,
      );
    } else if (!pr && aboutTitle) reminders.push('The pull request title should look like `type: description`.');
  }

  // 3. Marks the project's AI files ask for.
  const traps = findAgentTraps(files);
  if (traps.length) {
    const added = branch && (await readAddedText(repo, { ...branch, except: files.map((f) => f.path), pending }));
    const hits = checkTraps({
      traps,
      files,
      addedFiles: [...(branch?.addedFiles ?? []), ...(pending?.addedFiles ?? [])],
      texts: [added || '', ...mine.map((c) => c.commit.message), pr?.title ?? '', pr?.body ?? ''],
    });
    for (const { sure, ...hit } of hits) block(hit, sure);
    if (aiTool && !hits.length) reminders.push('This project has lines that ask AI tools to add a mark (a file, word or phrase) to their work. None was found in this change.');
  }

  // 4. Only decided when the pull request is opened.
  const branchRule = rule('target-branch');
  if (pr) {
    const wrong = check.get('target-branch');
    if (wrong?.status === 'fail') {
      block(itemFrom(wrong, { summary: `This would open against \`${base}\`, but the project wants \`${branchRule.branch}\`.`, fix: `Add \`--base ${branchRule.branch}\`, and check that your branch started from it.` }), rules.wantedBranchExists === true && !ONLY_SOMETIMES.test(branchRule.sentence ?? ''));
    }
    if (bodyKnown) {
      for (const id of ['pr-template', 'ai-disclosure', 'link-issue']) {
        const c = check.get(id);
        if (!c || c.status === 'pass' || c.status === 'manual' || (id === 'link-issue' && !rule('link-issue'))) continue;
        warnings.push({ id, label: c.label, summary: c.summary, details: c.details, fix: id === 'pr-template' ? `Start from the project's template (${template.path}) and fill in each section.` : c.fix, quote: quoteOf(c.rule) });
      }
    } else if (template || policy.disclosure) reminders.push('The description could not be read here. Check it against the project\'s template and AI rules yourself.');
  } else {
    if (branchRule) reminders.push(`Open the pull request against \`${branchRule.branch}\`.`);
    if (template) reminders.push(`Fill in the pull request template (${template.path}).`);
    if (policy.disclosure) reminders.push('Say in the pull request that AI helped, and how.');
    if (rule('link-issue')) reminders.push('Link the issue in the pull request (`Fixes #123`).');
  }
  for (const id of ['changelog', 'tests']) {
    const c = check.get(id);
    if (c?.status === 'warn') warnings.push(itemFrom(c));
  }
  if (rule('cla')) reminders.push('The project asks for a signed CLA. A bot usually posts the link on the pull request, and the person has to sign it.');
  if (rule('signed-commits')) reminders.push('The project wants commits signed with a GPG or SSH key (`git commit -S`).');
  if (rule('own-words')) reminders.push('The project wants the description in the person\'s own words.');

  // 5. The issue this work closes.
  const text = [visibleLines(pr?.body ?? '').join('\n'), pr?.title ?? '', ...mine.map((c) => c.commit.message)].join('\n');
  const numbers = [...new Set(closedIssues(text, target))];
  if (numbers.length) {
    const issues = await checkIssues({ numbers, target, client, cached, me });
    issues.blocks.forEach((item) => block(item));
    warnings.push(...issues.warnings);
  }

  return { repo: rules.fullName, action: pr ? 'pull request' : 'push', blocks, warnings, reminders, stale };
}

const SOFT_SIGN_OFF = /\b(?:recommend\w*|prefer\w*|encourag\w*|suggest\w*|optional\w*|ideally|nice to|appreciat\w*|if possible)\b/i;

async function defaultBase({ branch: current, config }, defaultBranch) {
  const branch = await current();
  return (branch && (await config(`branch.${branch}.gh-merge-base`))) || defaultBranch;
}
