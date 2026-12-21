import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildChecklist } from '../src/checklist.js';

const file = (path, text) => ({ path, label: path, text });
const ids = (list) => list.map((item) => item.id);

test('finds the usual contributor rules in CONTRIBUTING.md', () => {
  const list = buildChecklist(
    [
      file(
        'CONTRIBUTING.md',
        `# Contributing

All contributors must sign the Contributor License Agreement (CLA) before changes can be merged.

Please sign off your commits (git commit -s), as we use the DCO.

Please open pull requests only against the \`dev\` branch.

Commit messages must follow Conventional Commits.

Open an issue first and wait for a maintainer before sending a PR.

Link the issue in your PR description with Fixes #123.

Add a changelog entry for user-facing changes.

Include tests for behavior changes.`,
      ),
    ],
    { defaultBranch: 'main' },
  );
  assert.deepEqual(ids(list), [
    'cla',
    'sign-off',
    'target-branch',
    'commit-style',
    'discuss-first',
    'link-issue',
    'changelog',
    'tests',
  ]);
  assert.equal(list.find((i) => i.id === 'target-branch').label, 'Open your PR against the `dev` branch, not `main`.');
  assert.match(list[0].sentence, /Contributor License Agreement/);
  assert.equal(list[0].file, 'CONTRIBUTING.md');
});

test('the target branch is skipped when it is already the default branch', () => {
  const list = buildChecklist([file('CONTRIBUTING.md', 'Please open pull requests only against the `dev` branch.')], {
    defaultBranch: 'dev',
  });
  assert.deepEqual(list, []);
});

test('AGENTS.md and CLAUDE.md are not used, because they hold maintainer steps', () => {
  const list = buildChecklist([
    file('AGENTS.md', 'Add a changelog entry. Use conventional commits. Sign off every commit with git commit -s.'),
    file('CLAUDE.md', 'Include tests for every change.'),
  ]);
  assert.deepEqual(list, []);
});

test('sentences about AI do not create checklist items, except "own words"', () => {
  const list = buildChecklist([
    file(
      'AI_POLICY.md',
      'Go ahead and use AI to write the function or test you need.\n\nWrite your PR description in your own words, not with an LLM.',
    ),
  ]);
  assert.deepEqual(ids(list), ['own-words']);
});

test('look-alike sentences are not rules', () => {
  const list = buildChecklist([
    file(
      'CONTRIBUTING.md',
      'For example, the link to the issue for 0.6.0 is here.\n\nThe CHANGELOG.md file lists past releases.\n\nWe merge into the main branch every week.',
    ),
  ]);
  assert.deepEqual(list, []);
});

test('bots and files outside the docs count too: CLA and DCO workflows, .changeset, PR template', () => {
  const list = buildChecklist([file('.github/PULL_REQUEST_TEMPLATE.md', '## Description\n\nWhat does this change?')], {
    rootNames: ['src', '.changeset', 'package.json'],
    workflowNames: ['ci.yml', 'cla.yml', 'dco-check.yml', 'clang-format.yml'],
  });
  assert.deepEqual(ids(list), ['cla', 'sign-off', 'changelog', 'pr-template']);
  assert.equal(list[0].file, '.github/workflows/cla.yml');
  assert.equal(list[0].sentence, null);
});

test('markdown table characters are removed from quotes', () => {
  const list = buildChecklist([file('.github/PULL_REQUEST_TEMPLATE.md', '| Q | A |\n| --- | --- |\n| Fixed Issues? | Fixes #1, Fixes #2 |')]);
  const link = list.find((i) => i.id === 'link-issue');
  assert.ok(link && !link.sentence.includes('|') && !link.sentence.includes('---'), link?.sentence);
});

test('"against that branch" and "do not use Conventional Commits" are not rules to follow', () => {
  const list = buildChecklist(
    [
      file(
        'CONTRIBUTING.md',
        'Base fixes for v2.50.0 on maintenance/2.50 and open patch PRs against that branch.\n\nPull requests SHOULD NOT use "Conventional Commits" for titles or commit messages.',
      ),
    ],
    { defaultBranch: 'main' },
  );
  assert.deepEqual(ids(list), []);
});

test('release steps and commit examples are not read as the branch to target', () => {
  const text = [
    'Example history: Merge origin/main into PR branch.',
    'This will create a backport PR against the 1.2.x branch.',
    'Land fixes on main first, then cherry-pick them into a patch PR against the maintenance branch.',
    'Open your pull request against the maintenance branch for patch releases.',
  ].join('\n\n');
  assert.deepEqual(ids(buildChecklist([file('CONTRIBUTING.md', text)], { defaultBranch: 'main' })), []);
  const real = buildChecklist([file('CONTRIBUTING.md', 'Please open pull requests against the develop branch.')], { defaultBranch: 'main' });
  assert.equal(real[0].label, 'Open your PR against the `develop` branch, not `main`.');
});

test('"pull requests without a ticket will be closed" means discuss first', () => {
  const text = 'Non-trivial pull requests without Trac tickets will be closed!';
  assert.deepEqual(ids(buildChecklist([file('CONTRIBUTING.rst', text)])), ['discuss-first']);
});
