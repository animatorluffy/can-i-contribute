import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { runInstall } from '../src/guard-install.js';
import { env, gitIn, makeRepo, root } from './guard-helpers.js';

const where = { cli: 'D:\\My Tools\\can-i-contribute\\bin\\cli.js', node: 'C:\\Program Files\\nodejs\\node.exe' };
let n = 0;
const newHome = () => {
  const home = path.join(root, `home ${++n}`);
  mkdirSync(home);
  return home;
};
async function install(action, options, { home = newHome(), cwd = root, ...more } = {}) {
  let out = '';
  let err = '';
  const code = await runInstall(action, options, { stdout: { write: (t) => (out += t) }, stderr: { write: (t) => (err += t) }, env: { ...env, CLAUDE_CONFIG_DIR: '', CODEX_HOME: '' }, cwd, home, ...where, ...more });
  return { code, out, err };
}
const put = (file, text) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));

test('installs into new settings, in each tool\'s own format', async () => {
  const home = newHome();
  const { code, out } = await install('install', { claude: true, codex: true, gemini: true }, { home });
  assert.equal(code, 0);
  assert.match(out, /run \/hooks in Codex/);
  assert.deepEqual(json(path.join(home, '.claude/settings.json')), {
    hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: where.node, args: [where.cli, 'guard', '--hook', 'claude'], timeout: 30 }] }] },
  });
  const [codex] = json(path.join(home, '.codex/hooks.json')).hooks.PreToolUse;
  assert.equal(codex.hooks[0].command, 'node "D:/My Tools/can-i-contribute/bin/cli.js" guard --hook codex');
  assert.equal(codex.hooks[0].timeout, 30);
  const [gemini] = json(path.join(home, '.gemini/settings.json')).hooks.BeforeTool;
  assert.deepEqual([gemini.matcher, gemini.hooks[0].timeout], ['run_shell_command', 30000]);
});

test('keeps everything else, makes a copy, and is safe to run twice', async () => {
  const home = newHome();
  const file = path.join(home, '.claude/settings.json');
  const before = `${JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'beep' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'mine.sh' }] }] } }, null, '\t')}\r\n`.replace(/\r?\n/g, '\r\n');
  put(file, before);
  await install('install', { claude: true }, { home });
  const after = json(file);
  assert.equal(after.model, 'opus');
  assert.deepEqual(after.permissions, { allow: ['Bash(ls)'] });
  assert.deepEqual(after.hooks.Stop, JSON.parse(before).hooks.Stop);
  assert.deepEqual(after.hooks.PreToolUse[0], JSON.parse(before).hooks.PreToolUse[0]);
  assert.equal(after.hooks.PreToolUse.length, 2);
  const text = readFileSync(file, 'utf8');
  assert.ok(text.includes('\r\n\t"model"') && !/[^\r]\n/.test(text), 'same indentation and line endings');
  const copies = () => readdirSync(path.dirname(file)).filter((f) => f.includes('.backup-'));
  assert.equal(readFileSync(path.join(path.dirname(file), copies()[0]), 'utf8'), before);

  assert.match((await install('install', { claude: true }, { home })).out, /already installed.*Nothing changed/);
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.equal(copies().length, 1);

  // Moved to another folder: replaced, not doubled.
  await install('install', { claude: true }, { home, cli: 'D:\\new\\cli.js' });
  assert.equal(json(file).hooks.PreToolUse.length, 2);

  await install('uninstall', { claude: true }, { home });
  assert.equal(readFileSync(file, 'utf8'), before, 'back to exactly how it was');
  assert.match((await install('uninstall', { claude: true }, { home })).out, /not installed/);
});

test('leaves settings it does not understand alone', async () => {
  for (const text of ['{ "a": 1, // note\n}', '[]', '"x"', '{"hooks":[]}', '{"hooks":{"PreToolUse":{}}}']) {
    const home = newHome();
    const file = path.join(home, '.claude/settings.json');
    put(file, text);
    const { code, err } = await install('install', { claude: true }, { home });
    assert.equal(code, 1, text);
    assert.match(err, /left alone/);
    assert.equal(readFileSync(file, 'utf8'), text);
    assert.equal(readdirSync(path.dirname(file)).length, 1);
  }
});

test('asks where, and wants a copy that stays', async () => {
  assert.match((await install('install', {})).err, /Say where/);
  const npx = await install('install', { claude: true }, { cli: 'C:\\npm-cache\\_npx\\ab12\\node_modules\\can-i-contribute\\bin\\cli.js' });
  assert.equal(npx.code, 1);
  assert.match(npx.err, /npm install -g can-i-contribute/);
});

test('--project stays out of the project\'s commits', async () => {
  const repo = await makeRepo();
  await install('install', { claude: true, project: true }, { cwd: repo.dir });
  assert.ok(existsSync(path.join(repo.dir, '.claude/settings.local.json')));
  assert.equal(await repo.git('status', '--porcelain', '--untracked-files=all'), '');
  await repo.commit('chore: settings', { '.gemini/settings.json': '{}' });
  const { code, err } = await install('install', { gemini: true, project: true }, { cwd: repo.dir });
  assert.equal(code, 1);
  assert.match(err, /belongs to the project/);
  assert.equal(readFileSync(path.join(repo.dir, '.gemini/settings.json'), 'utf8'), '{}');
});

test('git: adds its own pre-push hook, never over another one', async () => {
  const repo = await makeRepo();
  const file = path.join(repo.dir, '.git/hooks/pre-push');
  await install('install', { git: true }, { cwd: repo.dir });
  assert.match(readFileSync(file, 'utf8'), /^#!\/bin\/sh\n# can-i-contribute guard/);
  assert.match((await install('install', { git: true }, { cwd: repo.dir })).out, /Nothing changed/);
  await install('uninstall', { git: true }, { cwd: repo.dir });
  assert.equal(existsSync(file), false);

  put(file, '#!/bin/sh\necho mine\n');
  const { code, err } = await install('install', { git: true }, { cwd: repo.dir });
  assert.equal(code, 1);
  assert.match(err, /left alone[\s\S]*guard --hook git/);
  await install('uninstall', { git: true }, { cwd: repo.dir });
  assert.equal(readFileSync(file, 'utf8'), '#!/bin/sh\necho mine\n');

  const shared = await makeRepo();
  await shared.git('config', 'core.hooksPath', '.husky');
  assert.match((await install('install', { git: true }, { cwd: shared.dir })).err, /core\.hooksPath = \.husky/);
  assert.equal(existsSync(path.join(shared.dir, '.husky')), false);
  assert.match((await install('install', { git: true })).err, /inside your copy of the project/);
});

test('git runs the installed hook on a real push, and it stops a bad one', async () => {
  const repo = await makeRepo();
  const bare = path.join(root, `bare ${++n}.git`);
  await gitIn(root, ['init', '-q', '--bare', bare]);
  await repo.git('config', 'remote.origin.pushurl', bare);
  await install('install', { git: true }, { cwd: repo.dir, cli: path.resolve('bin/cli.js'), node: process.execPath });
  await repo.commit('no sign-off');
  // The rules are already on disk, so nothing is asked of GitHub.
  const cache = path.join(root, `cache real ${n}`);
  const value = { fullName: 'them/app', defaultBranch: 'main', rootNames: ['DCO'], workflowNames: [], settings: {}, files: [], wantedBranchExists: null };
  put(path.join(cache, 'rules__them__app.json'), JSON.stringify({ version: 1, key: 'rules/them/app', savedAt: Date.now(), value }));
  const push = (...args) => new Promise((resolve) => execFile('git', ['push', ...args, 'origin', 'fix'], { cwd: repo.dir, env: { ...env, CAN_I_CONTRIBUTE_CACHE: cache } }, (error, _, stderr) => resolve({ ok: !error, stderr })));
  const refs = () => gitIn(bare, ['for-each-ref']);

  const stopped = await push();
  assert.equal(stopped.ok, false);
  assert.match(stopped.stderr, /no "Signed-off-by" line/);
  assert.equal(await refs(), '');
  await repo.git('commit', '-q', '--amend', '--no-edit', '-s');
  const sent = await push();
  assert.equal(sent.ok, true, sent.stderr);
  assert.match(await refs(), /refs\/heads\/fix/);

  // The program was moved: the push goes through, with one line.
  const file = path.join(repo.dir, '.git/hooks/pre-push');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^cli=.*$/m, "cli='/gone/cli.js'"));
  await repo.commit('again no sign-off');
  const gone = await push();
  assert.equal(gone.ok, true);
  assert.match(gone.stderr, /the check did not run/);
});
