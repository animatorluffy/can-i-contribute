import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze, classifySentence, splitSentences } from '../src/classify.js';

const file = (path, text) => ({ path, text });

test('a project that bans LLM pull requests is banned', () => {
  const result = analyze([
    file(
      'CONTRIBUTING.md',
      `## Use of generative AI

Please do not open pull requests generated with an LLM. We want to hear from you in your own words.
Comments written by an LLM are not acceptable.
If you use an LLM to translate your description, that is fine.

LLMs must not be used to fix issues labelled good first issue.`,
    ),
  ]);
  assert.equal(result.verdict, 'banned');
  assert.equal(result.beginnerBan, true);
});

test('a project that welcomes AI help is allowed', () => {
  const result = analyze([
    file('CONTRIBUTING.md', '## AI-Generated Contributions\n\nUsing AI tools while contributing is acceptable.\n'),
  ]);
  assert.equal(result.verdict, 'allowed');
});

test('limits on some kinds of AI use make it "allowed with limits", not banned', () => {
  const result = analyze([
    file(
      '.github/AI_POLICY.md',
      `# AI Policy

This project welcomes contributions made with AI assistance.
We do not accept PRs from automated contribution farms used to mass-submit changes.
Submitting large AI code blobs without meaningful review is prohibited.
Mention significant AI assistance in the PR description.`,
    ),
  ]);
  assert.equal(result.verdict, 'allowed-with-limits');
  assert.equal(result.limits, true);
  assert.equal(result.disclosure, true);
});

test('orders to an AI agent in AGENTS.md are not read as a ban on contributors', () => {
  const result = analyze([
    file('AGENTS.md', "Don't open issues or submit pull requests on your own initiative.\nDo not use `any` in TypeScript."),
    file('CONTRIBUTING.md', 'This project allows contributions made with the help of AI tools.'),
  ]);
  assert.equal(result.verdict, 'allowed');
});

test('sentences in an AI section count even without the word AI', () => {
  const result = analyze([
    file(
      'CONTRIBUTING.md',
      '## AI assistance\n\nAI help is welcome.\n\nYou must be able to explain what your change does.\n\n## Testing\n\nYou must be able to explain the test plan to reviewers.',
    ),
  ]);
  assert.equal(result.mustUnderstand, true);
  assert.equal(result.evidence.filter((e) => e.kind === 'understand').length, 1);
});

test('no AI words means no policy', () => {
  const result = analyze([file('CONTRIBUTING.md', '# Contributing\n\nPlease run the tests before you open a pull request.')]);
  assert.equal(result.verdict, 'no-policy');
});

test('the same sentence in AGENTS.md and CLAUDE.md is only counted once', () => {
  const text = 'No PRs of LLM-generated code are accepted here.';
  const result = analyze([file('AGENTS.md', text), file('CLAUDE.md', text)]);
  assert.equal(result.counts.ban, 1);
});

test('inline backticks do not hide the rest of the file', () => {
  const sentences = splitSentences(
    'Reply with a fenced code block (`` ``` ``) and the output.\n\n## AI assistance\n\nAI assistance is welcome here.',
  );
  assert.ok(sentences.some((s) => s.text === 'AI assistance is welcome here.' && s.aiSection));
});

test('real code blocks are skipped', () => {
  const sentences = splitSentences('Intro text here.\n\n```md\nAI is not allowed in this example.\n```\n\nOutro text here.');
  assert.deepEqual(
    sentences.map((s) => s.text),
    ['Intro text here.', 'Outro text here.'],
  );
});

test('classifySentence ignores sentences that are not about AI or contributions', () => {
  assert.equal(classifySentence('Never mutate state in reducers.', { aiFile: true }), null);
  assert.equal(classifySentence('Do not open issues for security problems.'), null);
});

test('"No AI-generated media is allowed" is a limit, not an allow', () => {
  assert.equal(classifySentence('No AI-generated media is allowed (art, images, videos, audio, etc.).'), 'limit');
  assert.equal(classifySentence('No LLM-written code is accepted.'), 'ban');
});

test('"if you cannot explain it, do not contribute" asks you to understand, it is not a ban', () => {
  assert.equal(
    classifySentence(
      "If you can't explain what your changes do without the aid of AI tools, do not contribute to this project.",
    ),
    'understand',
  );
});

test('a policy that welcomes AI but bans AI media is allowed with limits', () => {
  const result = analyze([
    file(
      'AI_POLICY.md',
      `# AI Policy

As a project, we welcome AI as a tool!
All AI usage in any form must be disclosed.
If you can't explain what your changes do without the aid of AI tools, do not contribute to this project.
No AI-generated media is allowed (art, images, videos, audio, etc.).`,
    ),
  ]);
  assert.equal(result.verdict, 'allowed-with-limits');
  assert.equal(result.counts.ban, 0);
  assert.equal(result.mustUnderstand, true);
});

test('rules saying AI is not banned are not bans', () => {
  for (const text of [
    'AI is not banned here.',
    'Contributions made with the help of AI are not prohibited.',
    'There is no rule against using AI tools for contributions.',
    'We do not ban AI tools, but please review everything.',
  ]) {
    assert.equal(analyze([{ path: 'CONTRIBUTING.md', text }]).verdict, 'allowed', text);
  }
  // ...unless the same sentence also bans something.
  assert.equal(analyze([{ path: 'CONTRIBUTING.md', text: 'AI is not allowed, and this will not be banned from discussion.' }]).verdict, 'banned');
});

test('a limit next to an allow is "allowed with limits", not banned', () => {
  for (const text of [
    'AI tools are allowed. Do not submit AI-generated code you have not reviewed.',
    'You may use AI tools. Do not open pull requests written entirely by AI.',
    'Using Copilot for autocomplete is fine. Pull requests generated by AI agents will be closed automatically.',
    'We welcome AI-assisted contributions, but do not submit unreviewed AI output.',
    'Do not use AI to write your PR description.',
    '# AI policy\n\nWe do not accept pull requests that were not reviewed by a human.',
  ]) {
    assert.equal(analyze([{ path: 'CONTRIBUTING.md', text }]).verdict, 'allowed-with-limits', text);
  }
});

test('full bans stay bans', () => {
  for (const text of [
    'Do not submit pull requests generated by AI agents or LLMs.',
    'AI-generated issues, comments and pull requests will be closed without review.',
    'Contributions generated by AI are not welcome here.',
    'Pull requests written entirely or partly by AI are not accepted.',
    "We don't accept AI-generated pull requests.",
  ]) {
    assert.equal(analyze([{ path: 'CONTRIBUTING.md', text }]).verdict, 'banned', text);
  }
});

test('rules that only limit some AI use are limits, not bans', () => {
  for (const sentence of [
    'We do not allow autonomous agents to open pull requests here.',
    'Autonomous contributions are not accepted: a person must review every change.',
    'AI should not be used to write comments when talking to maintainers.',
    'Do not use AI to generate answers to questions from reviewers.',
    "Don't use AI to respond to review comments.",
    'Low-quality AI content will be closed immediately.',
    'Do not send AI "one-shot" PRs.',
    'Pull requests that are mostly generated by LLMs with little human input will be closed.',
    'PRs will be rejected if we suspect undisclosed AI usage.',
    'Purely agentic contributions are not accepted.',
  ]) {
    assert.equal(classifySentence(sentence, { aiSection: true }), 'limit', sentence);
  }
  // Still bans: the whole contribution, not one kind of AI use.
  assert.equal(classifySentence('We do not accept pull requests written with AI.'), 'ban');
  assert.equal(classifySentence('AI must not be used to write code or comments.'), 'ban');
});

test('enforcement lines and "we support using AI" are read the right way', () => {
  assert.equal(classifySentence('If your contribution does not follow the policy, it will be closed.', { aiSection: true }), null);
  assert.equal(classifySentence('Pull requests that do not follow this policy will be closed.', { aiSection: true }), null);
  assert.equal(classifySentence('Read the AI guide before sending a PR, otherwise your PR will be closed.', { aiSection: true }), null);
  assert.equal(classifySentence('We support using AI (LLMs) as tools for coding.'), 'allow');
  assert.equal(classifySentence('We do not allow AI to be used for any contribution.'), 'ban');
  const policy = [
    'We support using AI as tools for coding.',
    'AI should not be used to write comments to maintainers.',
    'We do not allow autonomous agents to be used for contributing.',
    'If your contribution does not follow this policy, it will be closed.',
  ].join('\n\n');
  assert.equal(analyze([file('AI_POLICY.md', policy)]).verdict, 'allowed-with-limits');
});

test('quoted lines, underlined headings and "**bold**" paragraphs are read cleanly', () => {
  const quoted = '> If you use AI tools to help write your contribution,\n> you must disclose this in your PR description.';
  assert.deepEqual(splitSentences(quoted).map((s) => s.text), [
    'If you use AI tools to help write your contribution, you must disclose this in your PR description.',
  ]);
  assert.equal(splitSentences('**Bold rules matter.** Every line counts.')[0].text, 'Bold rules matter.');
  for (const underline of ['=========', '---------', '~~~~~~~~~']) {
    const rst = `AI policy\n${underline}\n\nPlease do not open pull requests made with these tools.\n\nTesting\n${underline}\n\nDo not open pull requests that fail the tests.`;
    const sentences = splitSentences(rst);
    assert.deepEqual(sentences.map((s) => s.aiSection), [true, false], underline);
    assert.equal(analyze([file('CONTRIBUTING.rst', rst)]).verdict, 'banned', underline);
  }
  // A list item followed by a rule line is not a heading.
  assert.equal(splitSentences('- AI notes here\n---\n\nPlease do not open pull requests.').some((s) => s.aiSection), false);
});

test('"note ... commit" in an agent file is not a disclosure rule unless it is about AI', () => {
  const agents = 'Note that git log prints one line for every commit.';
  assert.equal(analyze([file('AGENTS.md', agents)]).disclosure, false);
  assert.equal(classifySentence('Mention in the PR description which AI tool you used.', { aiFile: true }), 'disclose');
});

test('in an agent file, only a heading about rules makes its sentences AI rules', () => {
  const agents = '# Copilot instructions\n\nPrefer one assert over many, they are easier to understand and to update.\n\n## AI policy\n\nYou must understand every change you submit.';
  const kinds = analyze([file('.github/copilot-instructions.md', agents)]).evidence.map((e) => e.sentence);
  assert.deepEqual(kinds, ['You must understand every change you submit.']);
  // In CONTRIBUTING.md any heading about AI still counts.
  const contributing = '## Copilot\n\nYou must understand every change you submit.';
  assert.equal(analyze([file('CONTRIBUTING.md', contributing)]).evidence.length, 1);
});
