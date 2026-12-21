// Builds a "before you open a PR" checklist from a project's contributing
// files: CLA, sign-off, target branch, commit style, and similar rules.

import { isAIFile, mentionsAI, splitSentences } from './classify.js';

const PR_WORDS = /\b(?:PRs?|pull requests?|merge requests?)\b/i;

const RULES = [
  {
    id: 'cla',
    label: () => 'Sign the CLA (Contributor License Agreement). Usually a bot posts the link on your PR.',
    match: (s) => /\bCLAs?\b/.test(s) || /\bcontributor license agreement\b/i.test(s),
  },
  {
    id: 'sign-off',
    label: () => 'Sign off every commit: use `git commit -s`, which adds a "Signed-off-by" line.',
    match: (s) =>
      // "A Signed-off-by line is not enough" points to signed commits, not to sign-off.
      !/\b(?:not|isn'?t) (?:enough|sufficient)\b|\bdoes(?: not|n'?t) (?:satisfy|count)\b/i.test(s) &&
      /\bsigned[- ]off[- ]by\b|\bsign[- ]off (?:on )?(?:your|all|each|every)\b|\bdeveloper certificate of origin\b|\bDCO\b|\bgit commit -s\b|--signoff\b/i.test(
        s,
      ),
  },
  {
    id: 'signed-commits',
    label: () =>
      'Sign your commits with a GPG, SSH or S/MIME key (`git commit -S`), so GitHub marks them Verified. A "Signed-off-by" line is not the same thing.',
    match: (s) =>
      /\b(?:verified|cryptographic(?:ally)?|gpg|ssh|s\/mime) (?:commit )?signatures?\b|\bcommit signatures?\b|\bsign (?:your|all|each|every) commits? with\b|\bgpg[- ]sign\w*|\bsigned with (?:a |your )?(?:gpg|ssh|s\/mime)\b/i.test(s) ||
      /\bgit commit -S\b/.test(s),
  },
  {
    id: 'target-branch',
    label: ({ branch, defaultBranch }) =>
      `Open your PR against the \`${branch}\` branch${defaultBranch ? `, not \`${defaultBranch}\`` : ''}.`,
    match: (s, { defaultBranch }) => {
      // "Backport PRs go against the 1.2.x branch" and "cherry-pick the fix into a
      // patch PR against the maintenance branch" are maintainers' release steps.
      if (!PR_WORDS.test(s) || /\bback-?port|\bcherry-?pick/i.test(s)) return null;
      const m = s.match(/\b(?:against|into|targets?|targeting|based on)\s+(?:the\s+)?([\w./-]+)\s+branch\b/i);
      if (!m) return null;
      const branch = m[1];
      if (defaultBranch && branch.toLowerCase() === defaultBranch.toLowerCase()) return null;
      if (/^(?:default|main|master|same|correct|right|your|a|an|feature|new|own|that|this|which|its|their|appropriate|relevant|release|base|target|upstream|pr|pull|my|topic|local|fork|forked|working|current|existing|other|another|separate|personal|contributor|contributors|maintenance|patch|hotfix|lts)$/i.test(branch)) return null;
      return { branch, defaultBranch };
    },
  },
  {
    id: 'commit-style',
    label: () => 'Use the commit message style the project asks for, usually like `fix: short description`.',
    match: (s) =>
      // "SHOULD NOT use Conventional Commits" is a rule too, but the opposite one.
      !/\b(?:not|never|don'?t|avoid)\b[^.]{0,40}\bconventional[- ]commits?\b/i.test(s) &&
      /\bconventional[- ]commits?\b|\bconventionalcommits\.org\b|\bangular commit\b|\bcommit message (?:format|convention|style|guidelines?)\b|\btype\(scope\): ?\w/i.test(
        s,
      ),
  },
  {
    id: 'discuss-first',
    label: () => 'Discuss first: get a maintainer\'s OK in an issue before you start a big change.',
    match: (s) =>
      /\bopen an issue first\b|\bdiscuss(?:ed)? (?:\w+ ){0,4}(?:first|before)\b|\bwait for (?:a |the )?maintainers?\b|\b(?:before|prior to) (?:you )?(?:start|starting|open|opening|submit|submitting|send|sending|work|working)\b.{0,60}\b(?:issue|discuss\w*)\b|\bnot discussed first\b|\bwithout (?:an? |any )?(?:\w+ )?(?:issues?|tickets?)\b[^.!]{0,40}\b(?:closed|rejected|declined|ignored)\b|\bbefore (?:you )?(?:work(?:ing)? on|start(?:ing)?(?: work on)?|mak(?:e|ing)|submit(?:ting)?|open(?:ing)?) (?:a |any )?(?:significant|big|large|major|non-trivial|substantial)\b/i.test(
        s,
      ),
  },
  {
    id: 'own-words',
    label: () => 'Write your issue comments and PR description in your own words.',
    match: (s) => /\bown words\b/i.test(s),
  },
  {
    id: 'link-issue',
    label: () => 'Link the issue in your PR description, for example `Fixes #123`.',
    match: (s) =>
      /\b(?:fixes|closes|resolves) #(?:\d+|N|XXX|<?(?:issue|number)>?)\b/i.test(s) ||
      (PR_WORDS.test(s) && /\b(?:link|reference|mention) (?:to )?(?:the |an |any )?(?:related |relevant )?issues?\b/i.test(s)),
  },
  {
    id: 'changelog',
    label: () => 'Add a changelog entry for user-facing changes.',
    match: (s) =>
      /\b(?:add|update|include)\b[^.]{0,50}\b(?:changelog|changesets?|release notes?)\b|\bchangelog (?:entry|entries|fragments?)\b/i.test(s),
  },
  {
    id: 'tests',
    label: () => 'Test your change: add or update tests, and say in the PR how you tested it.',
    match: (s) =>
      /\b(?:add|include|write|update|provide)\b[^.]{0,30}\b(?:unit |integration )?tests?\b|\btest your (?:changes?|code)\b|\bhow (?:the change was|you|it was) tested\b/i.test(s),
  },
];

// Sentences about AI belong to the AI part of the report, so the checklist
// skips them (they caused false matches like "use AI to write a test").
// Only the "own words" rule reads them.
const READS_AI_SENTENCES = new Set(['own-words']);
const OPTIONAL = /\b(?:is|are) (?:entirely |completely )?optional\b|\bnot (?:required|necessary|needed|mandatory)\b|\bno need to\b|\byou (?:don'?t|do not) (?:need|have) to\b/i;

const WORKFLOW_CLA = /(?:^|[-_.])(?:cla|clabot|cla-?assistant)(?:[-_.]|$)/i;
const WORKFLOW_DCO = /(?:^|[-_.])dco(?:[-_.]|$)/i;

// files: [{ path, label, text }]; rootNames: names in the repository root;
// workflowNames: file names in .github/workflows.
export function buildChecklist(files, { defaultBranch, rootNames = [], workflowNames = [] } = {}) {
  const found = new Map();
  // Markdown table rows ("| --- | Fixed Issues? | Fixes #1 |") read badly as quotes.
  const tidy = (sentence) =>
    sentence && sentence.replace(/\|?\s*:?-{3,}:?\s*/g, ' ').replace(/\s*\|\s*/g, ' ').replace(/\s+/g, ' ').trim();
  const add = (rule, sentence, file, data = {}) => {
    if (!found.has(rule.id)) {
      const item = { id: rule.id, label: rule.label({ ...data, defaultBranch }), sentence: tidy(sentence), file };
      if (data.branch) item.branch = data.branch;
      found.set(rule.id, item);
    }
  };

  for (const file of files) {
    // AGENTS.md, CLAUDE.md and similar are written for AI tools and often
    // hold maintainer-only steps, so they are left out of the checklist.
    if (isAIFile(file.path) && !/AI[_-]?POLICY/i.test(file.path)) continue;
    for (const { text } of splitSentences(file.text)) {
      const aboutAI = mentionsAI(text);
      // "Adding a changelog entry is optional" is not a step you must do.
      if (OPTIONAL.test(text)) continue;
      for (const rule of RULES) {
        if (found.has(rule.id)) continue;
        if (aboutAI && !READS_AI_SENTENCES.has(rule.id)) continue;
        const result = rule.match(text, { defaultBranch });
        if (result) add(rule, text, file.label ?? file.path, typeof result === 'object' ? result : {});
      }
    }
  }

  const cla = RULES.find((r) => r.id === 'cla');
  const signOff = RULES.find((r) => r.id === 'sign-off');
  for (const name of rootNames) {
    if (/^(?:CLA(?:\.md|\.txt)?|\.clabot|cla\.json)$/i.test(name)) add(cla, null, name);
    if (/^DCO(?:\.md|\.txt)?$/i.test(name)) add(signOff, null, name);
  }
  for (const name of workflowNames) {
    if (WORKFLOW_CLA.test(name)) add(cla, null, `.github/workflows/${name}`);
    if (WORKFLOW_DCO.test(name)) add(signOff, null, `.github/workflows/${name}`);
  }
  if (rootNames.includes('.changeset')) {
    add(RULES.find((r) => r.id === 'changelog'), null, '.changeset/');
  }
  if (files.some((f) => /pull_request_template/i.test(f.path))) {
    found.set('pr-template', {
      id: 'pr-template',
      label: 'Fill in the pull request template. GitHub puts it in the PR description for you.',
      sentence: null,
      file: files.find((f) => /pull_request_template/i.test(f.path)).label,
    });
  }

  const order = [...RULES.map((r) => r.id), 'pr-template'];
  return [...found.values()].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
}
