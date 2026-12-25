import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readCommand, toNativePath } from '../src/guard-shell.js';

const linux = { cwd: '/work/app', platform: 'linux', home: '/home/sam' };
const windows = { cwd: 'D:\\work\\app', platform: 'win32', home: 'C:\\Users\\Sam' };
const steps = (text, options = linux) => readCommand(text, options).steps;
const types = (text, options) => steps(text, options).map((s) => s.type);
const last = (text, options) => steps(text, options).at(-1);

test('finds a push, and the folder it runs in', () => {
  assert.equal(last('git push').dir, '/work/app');
  assert.equal(last('cd sub && git push').dir, '/work/app/sub');
  assert.equal(last('git -C ../other push -u origin fix').dir, '/work/other');
  assert.equal(last('cd "my dir" && git -C "in ner" push').dir, '/work/app/my dir/in ner');
  assert.equal(last('(cd ../other && ls) && git push').dir, '/work/app');
  assert.equal(last('cd ~/x; git push').dir, '/home/sam/x');
  assert.equal(last('cd "$SOMEWHERE" && git push').dir, null);
  assert.equal(last('git -c user.name=x --no-pager push').type, 'push');
});

test('reads Windows paths in Bash and PowerShell', () => {
  assert.equal(last('cd "D:\\Claude Code Project\\app" && git push', windows).dir, 'D:\\Claude Code Project\\app');
  assert.equal(last("git -C 'D:/Claude Code Project/app' push", windows).dir, 'D:\\Claude Code Project\\app');
  assert.equal(last('cd /d/projects/app && git push', windows).dir.toLowerCase(), 'd:\\projects\\app');
  const ps = { ...windows, powershell: true };
  assert.equal(last('Set-Location D:\\code\\app; git push', ps).dir, 'D:\\code\\app');
  assert.equal(last('Set-Location -LiteralPath "D:\\my code"; git push', ps).dir, 'D:\\my code');
  assert.equal(last('& "C:\\Program Files\\Git\\cmd\\git.exe" push origin fix', ps).remote, 'origin');
  assert.equal(toNativePath('/d/x', { platform: 'linux' }), '/d/x');
  assert.equal(toNativePath('/c', { platform: 'win32' }), 'c:/');
});

test('text that only talks about pushing is not a push', () => {
  for (const command of [
    'echo "git push"',
    "echo 'cd x && git push'",
    'grep -r "gh pr create" docs',
    'git commit -m "then git push" --dry-run',
    'cat > notes.md <<EOF\ngit push\ngh pr create --title x\nEOF',
    '# git push\nls',
    'git stash push -m wip',
    'git log --grep push',
    'gh pr view 12',
    'gh pr list --search "create"',
    'npm run push',
    'git push --dry-run',
    'git push -n origin x',
    'git push origin --delete old',
    'git push origin :old',
    'git push --tags',
    'gh pr create --help',
    'git help push',
  ]) assert.deepEqual(types(command), [], command);
});

test('finds a push inside other shell forms', () => {
  for (const command of [
    'npm test && git push',
    'npm test; git push | tail -5',
    'git push 2>&1 | cat',
    'if npm test; then git push; fi',
    'GIT_SSH_COMMAND="ssh -v" git push',
    'env A=1 git push',
    'bash -lc "cd x && git push"',
    "sh -c 'git push'",
    'out=$(git push 2>&1)',
    'echo `git push`',
    'npm test \\\n  && git push',
    '! git push',
  ]) assert.deepEqual(types(command), ['push'], command);
  assert.deepEqual(types('powershell -Command "cd x; git push"', windows), ['push']);
});

test('reads what a push sends', () => {
  assert.equal(last('git push origin fix').source, 'fix');
  assert.equal(last('git push origin +fix:other').source, 'fix');
  assert.equal(last('git push -u origin HEAD').source, 'HEAD');
  assert.equal(last('git push').source, 'HEAD');
  assert.equal(last('git push --force-with-lease=x origin').remote, 'origin');
  assert.equal(last('git push origin "$(git branch --show-current)"').source, null);
});

test('reads gh pr create, with every way to give its text', () => {
  const pr = last('gh pr create -R o/r -Bdev --title "fix: x" --body "Fixes #3"');
  assert.deepEqual([pr.repo, pr.base, pr.title, pr.body], ['o/r', 'dev', 'fix: x', 'Fixes #3']);
  assert.equal(last('gh pr create --base=dev').base, 'dev');
  assert.equal(last('gh -R o/r pr create').repo, 'o/r');
  const doc = last('gh pr create --title "a" --body "$(cat <<\'EOF\'\n## Why\nIt\'s "broken" (see `x`)\n\nFixes #7\nEOF\n)" --draft');
  assert.equal(doc.body, '## Why\nIt\'s "broken" (see `x`)\n\nFixes #7');
  assert.equal(last('gh pr create -t a -F - <<EOF\nhello\nEOF').body, 'hello');
  assert.equal(last('gh pr create -t a --body-file body.md').bodyFile, 'body.md');
  assert.equal(last('cat > body.md <<\'EOF\'\nhello\nEOF\ngh pr create -t a -F body.md').body, 'hello');
  assert.equal(last('TITLE="fix: y"\ngh pr create --title "$TITLE" --body "$UNKNOWN"').title, 'fix: y');
  assert.equal(last('gh pr create --body "$UNKNOWN"').body, null);
  assert.equal(last('gh pr create').title, undefined);
  assert.equal(last('gh pr create --fill').fill, true);
  const ps = last('$b = @\'\nIt\'s here\nFixes #9\n\'@\ngh pr create --title "a `"b`"" --body $b', { ...windows, powershell: true });
  assert.deepEqual([ps.title, ps.body], ['a "b"', "It's here\nFixes #9"]);
});

test('reads a commit made by the same command', () => {
  const [add, commit, push] = steps('git add -A && git commit -s -m "fix: x" -m "more" && git push');
  assert.equal(add.all, true);
  assert.deepEqual([commit.message, commit.signOff], ['fix: x\n\nmore', true]);
  assert.equal(push.type, 'push');
  assert.equal(steps('git commit -am "fix: x" && git push')[0].all, true);
  assert.equal(steps('git commit -m "$MSG" && git push')[0].message, null);
  assert.equal(steps('git commit -F - <<\'EOF\'\nfix: z\nEOF\ngit push')[0].message, 'fix: z');
  assert.deepEqual(steps('git commit --amend --no-edit -s && git push')[0], { type: 'commit', message: null, signOff: true, amend: true, noEdit: true, all: false, paths: [], dir: '/work/app' });
  const ps = readCommand("git commit -m @'\nfix: a\n\nWhy: b\n'@; git push", { ...windows, powershell: true }).steps;
  assert.equal(ps[0].message, 'fix: a\n\nWhy: b');
  assert.equal(steps('git commit -m "a" --trailer "Signed-off-by=Sam <s@x>" && git push')[0].message, 'a\n\nSigned-off-by: Sam <s@x>');
});

test('notices branches being switched or rewritten first', () => {
  assert.deepEqual(types('git checkout -b fix upstream/dev && git push'), ['branch', 'push']);
  assert.deepEqual(types('git rebase --signoff main && git push -f'), ['rewrite', 'push']);
  assert.deepEqual(types('git checkout -- file.js && git push'), ['push']);
});

test('spots an AI tool trying to skip the guard', () => {
  assert.equal(readCommand('npx can-i-contribute guard skip && git push', linux).skipRequested, true);
  assert.equal(readCommand('node /x/bin/cli.js guard skip', linux).skipRequested, true);
  assert.equal(readCommand('echo "can-i-contribute guard skip"', linux).skipRequested, false);
});

test('odd or broken input never throws', () => {
  for (const command of ['', '"', "'", '$(', '`', '<<EOF', 'git push "', '((', '))', 'cat <<EOF\nx', '$((1+2)) && git push', '${x:-y}', 'a\\', '@\'\nx', 'git push & wait', 'gh pr create --title']) {
    for (const powershell of [false, true]) assert.doesNotThrow(() => readCommand(command, { ...linux, powershell }), command);
  }
  // Thousands of levels: refused with a plain message, which lets the push through.
  assert.throws(() => readCommand(`${'"$(echo '.repeat(3000)}git push`, linux), /too complicated/);
});
