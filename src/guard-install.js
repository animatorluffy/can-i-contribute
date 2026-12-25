// Adds the guard to an AI tool's settings, or to one repository's git hooks,
// and takes it out again. Existing settings are kept, and copied first.

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGit } from './guard-git.js';

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));
const OURS = /\bguard --hook (?:claude|codex|gemini)\b/;
const GIT_MARK = '# can-i-contribute guard';
const forward = (p) => p.replace(/\\/g, '/');

const TOOLS = {
  claude: {
    name: 'Claude Code',
    event: 'PreToolUse',
    matcher: 'Bash|PowerShell',
    user: (home, env) => path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json'),
    project: (cwd) => path.join(cwd, '.claude', 'settings.local.json'),
    // With "args" no shell is involved, so spaces in the paths are safe.
    hook: ({ cli, node }) => ({ type: 'command', command: node, args: [cli, 'guard', '--hook', 'claude'], timeout: 30 }),
  },
  codex: {
    name: 'Codex',
    event: 'PreToolUse',
    matcher: '^Bash$',
    user: (home, env) => path.join(env.CODEX_HOME || path.join(home, '.codex'), 'hooks.json'),
    project: (cwd) => path.join(cwd, '.codex', 'hooks.json'),
    hook: ({ cli }) => ({ type: 'command', command: `node "${forward(cli)}" guard --hook codex`, timeout: 30, statusMessage: 'Checking the project\'s contribution rules' }),
    after: 'Codex asks you to trust new hooks: run /hooks in Codex once, or it will not use this one.',
  },
  gemini: {
    name: 'Gemini CLI',
    event: 'BeforeTool',
    matcher: 'run_shell_command',
    user: (home) => path.join(home, '.gemini', 'settings.json'),
    project: (cwd) => path.join(cwd, '.gemini', 'settings.json'),
    // `node "path"` works in PowerShell, cmd and sh alike. Gemini counts in milliseconds.
    hook: ({ cli }) => ({ name: 'can-i-contribute-guard', type: 'command', command: `node "${forward(cli)}" guard --hook gemini`, timeout: 30_000 }),
  },
};

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isOurs = (hook) => isObject(hook) && OURS.test([hook.command, ...(Array.isArray(hook.args) ? hook.args : [])].join(' '));

class Refused extends Error {}

function readSettings(file) {
  if (!existsSync(file)) return { settings: {}, text: null };
  const text = readFileSync(file, 'utf8');
  if (!text.trim()) return { settings: {}, text };
  let settings;
  try {
    settings = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Refused(`${file} is not valid JSON (${error.message}), so it was left alone. Fix it first, then run this again.`);
  }
  if (!isObject(settings)) throw new Refused(`${file} does not hold a settings object, so it was left alone.`);
  return { settings, text };
}

function groupsOf(settings, event, file) {
  if (settings.hooks !== undefined && !isObject(settings.hooks)) throw new Refused(`"hooks" in ${file} has an unexpected form, so the file was left alone.`);
  const groups = settings.hooks?.[event];
  if (groups !== undefined && !Array.isArray(groups)) throw new Refused(`"hooks.${event}" in ${file} has an unexpected form, so the file was left alone.`);
  return groups ?? [];
}

// Every group without our hook. A group that only held ours goes away.
const withoutOurs = (groups) =>
  groups.flatMap((g) => {
    if (!isObject(g) || !Array.isArray(g.hooks) || !g.hooks.some(isOurs)) return [g];
    const hooks = g.hooks.filter((h) => !isOurs(h));
    return hooks.length ? [{ ...g, hooks }] : [];
  });

function save(file, settings, before) {
  let backup = null;
  if (before !== null) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    for (let n = 0; !backup; n++) {
      const name = `${file}.backup-${stamp}${n ? `-${n}` : ''}`;
      if (!existsSync(name)) backup = name;
    }
    copyFileSync(file, backup);
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const indent = before?.match(/^[ \t]+(?=")/m)?.[0] ?? '  ';
  let text = JSON.stringify(settings, null, indent);
  if (!before?.trim() || /\n\s*$/.test(before)) text += '\n';
  if (before?.includes('\r\n')) text = text.replace(/\n/g, '\r\n');
  if (before?.startsWith('\uFEFF')) text = `\uFEFF${text}`;
  // Follow a link (dotfiles kept elsewhere) instead of replacing it.
  writeFileSync(existsSync(file) ? realpathSync(file) : file, text);
  return backup;
}

function changeTool(action, id, { file, where }) {
  const tool = TOOLS[id];
  const { settings, text } = readSettings(file);
  const groups = groupsOf(settings, tool.event, file);
  const wanted = { matcher: tool.matcher, hooks: [tool.hook(where)] };
  const present = groups.filter((g) => isObject(g) && Array.isArray(g.hooks) && g.hooks.some(isOurs));

  if (action === 'install') {
    if (present.length === 1 && JSON.stringify(present[0]) === JSON.stringify(wanted)) return [`${tool.name}: already installed in ${file}. Nothing changed.`];
    const next = { ...settings, hooks: { ...settings.hooks, [tool.event]: [...withoutOurs(groups), wanted] } };
    const backup = save(file, next, text);
    return [
      `${tool.name}: ${present.length ? 'updated' : 'added'} one ${tool.event} hook in ${file}`,
      `  It runs: ${[wanted.hooks[0].command, ...(wanted.hooks[0].args ?? [])].join(' ')}`,
      backup ? `  Copy of the file as it was: ${backup}` : '  The file is new.',
      ...(tool.after ? [`  ${tool.after}`] : []),
    ];
  }
  if (!present.length) return [`${tool.name}: not installed in ${file}. Nothing changed.`];
  const hooks = { ...settings.hooks, [tool.event]: withoutOurs(groups) };
  if (!hooks[tool.event].length) delete hooks[tool.event];
  const next = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  const backup = save(file, next, text);
  return [`${tool.name}: removed the hook from ${file}`, `  Copy of the file as it was: ${backup}`];
}

const quoteSh = (text) => `'${text.replace(/'/g, `'\\''`)}'`;

const gitScript = ({ node, cli }) => `#!/bin/sh
${GIT_MARK} (take it out with: can-i-contribute guard uninstall --git)
# To push without it once: git push --no-verify
node=${quoteSh(forward(node))}
cli=${quoteSh(forward(cli))}
if [ -x "$node" ] && [ -f "$cli" ]; then
  exec "$node" "$cli" guard --hook git "$@"
fi
echo "can-i-contribute guard: the check did not run (the program was moved or removed). Nothing was blocked." >&2
exit 0
`;

async function changeGit(action, { cwd, env, where }) {
  const git = createGit(cwd, { env });
  const folder = await git.line('rev-parse', '--git-path', 'hooks');
  if (!folder) throw new Refused('Run --git inside your copy of the project (a git repository).');
  const shared = await git.config('core.hooksPath');
  const file = path.resolve(cwd, folder, 'pre-push');
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const ours = existing?.includes(GIT_MARK);
  if (action === 'uninstall') {
    if (!ours) return [`git: the guard is not in ${file}. Nothing changed.`];
    rmSync(file);
    return [`git: removed ${file}`];
  }
  const byHand = `Add this line to it yourself if you want the guard there:\n  ${quoteSh(forward(where.node))} ${quoteSh(forward(where.cli))} guard --hook git "$@" || exit 1`;
  if (existing !== null && !ours) throw new Refused(`git: ${file} already exists and was left alone. ${byHand}`);
  if (shared && !ours) throw new Refused(`git: this repository keeps its hooks in another folder (core.hooksPath = ${shared}), which other repositories or people may share, so nothing was added. Hook file: ${file}\n${byHand}`);
  const script = gitScript(where);
  if (existing === script) return [`git: already installed in ${file}. Nothing changed.`];
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return [`git: ${ours ? 'updated' : 'added'} the pre-push hook ${file}`, '  It checks every git push from this repository, whoever runs it.'];
}

// A settings file inside someone else's project must not end up in a commit.
async function keepOutOfCommits(cwd, file, env) {
  const { line, git } = createGit(cwd, { env });
  const top = await line('rev-parse', '--show-toplevel');
  if (!top) return [];
  if (await line('ls-files', '--', file)) throw new Refused(`${file} belongs to the project (git tracks it), so it was left alone. Install without --project instead.`);
  if ((await git('check-ignore', '-q', '--', file)) !== null) return [];
  const exclude = path.resolve(cwd, await line('rev-parse', '--git-path', 'info/exclude'));
  const name = `/${forward(path.relative(realpathSync(top), path.join(realpathSync(cwd), path.relative(cwd, file))))}`;
  const before = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  mkdirSync(path.dirname(exclude), { recursive: true });
  // The backup copies next to it are left out too.
  writeFileSync(exclude, `${before}${before && !before.endsWith('\n') ? '\n' : ''}${name}\n${name}.backup-*\n`);
  return [`  Added ${name} to ${exclude}, so it does not end up in a commit.`];
}

export async function runInstall(action, options, { stdout, stderr, env, cwd, home, cli = CLI, node = process.execPath }) {
  const chosen = Object.keys(TOOLS).filter((id) => options[id]);
  if (!chosen.length && !options.git) {
    stderr.write(`Say where: can-i-contribute guard ${action} --claude, --codex, --gemini or --git (more than one is fine).\n`);
    return 1;
  }
  if (action === 'install' && /[\\/]_npx[\\/]/.test(cli)) {
    // npx keeps programs in a folder it may empty, and starting it takes about a second on every command.
    stderr.write('The guard needs a copy that stays on this computer. First run: npm install -g can-i-contribute\nThen run: can-i-contribute guard install (with the same options)\n');
    return 1;
  }
  const where = { cli, node };
  let code = 0;
  const attempt = async (job) => {
    try {
      stdout.write(`${(await job()).join('\n')}\n`);
    } catch (error) {
      if (!(error instanceof Refused) && !error.code) throw error;
      stderr.write(`${error.message}\n`);
      code = 1;
    }
  };
  for (const id of chosen) {
    await attempt(async () => {
      const file = options.project ? TOOLS[id].project(cwd) : TOOLS[id].user(home, env);
      const kept = options.project && action === 'install' ? await keepOutOfCommits(cwd, file, env) : [];
      return [...changeTool(action, id, { file, where }), ...kept];
    });
  }
  if (options.git) await attempt(() => changeGit(action, { cwd, env, where }));
  return code;
}
