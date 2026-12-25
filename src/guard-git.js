// Reads what a branch adds, from local git only. Nothing here changes the repository.

import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseTarget } from './github.js';

const MAX_COMMITS = 250;
const splitNames = (text) => (text ?? '').split('\0').filter(Boolean);

export function createGit(cwd, { signal, env = process.env } = {}) {
  // Returns the output, or null when git fails (not a repository, no such branch...).
  // Starting git takes about 0.1 second on Windows, so no question is asked twice.
  const asked = new Map();
  const git = (...args) => {
    const key = args.join('\0');
    if (!asked.has(key)) {
      asked.set(
        key,
        new Promise((resolve) => {
          execFile('git', ['--no-pager', ...args], { cwd, signal, env, timeout: 8000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) =>
            resolve(error ? null : stdout),
          );
        }),
      );
    }
    return asked.get(key);
  };
  const line = async (...args) => (await git(...args))?.trim() || null;
  // One setting. git writes section and key in lower case; the last value wins.
  const config = async (name) => {
    const wanted = name.replace(/^[^.]+|[^.]+$/g, (part) => part.toLowerCase());
    let value = null;
    for (const entry of splitNames(await git('config', '--list', '-z'))) {
      const at = entry.indexOf('\n');
      if ((at === -1 ? entry : entry.slice(0, at)) === wanted) value = at === -1 ? 'true' : entry.slice(at + 1).trim();
    }
    return value || null;
  };
  const branch = () => line('symbolic-ref', '--short', '--quiet', 'HEAD');
  return { git, line, config, branch, cwd };
}

// A remote's address as { owner, repo }, or null when it is not on GitHub.
export function remoteTarget(url) {
  const text = String(url ?? '')
    .trim()
    // https://user:token@github.com/..., ssh://git@ssh.github.com:443/..., git@github.com-work:...
    .replace(/^(https?:\/\/)[^@/]*@/i, '$1')
    .replace(/^(?:ssh:\/\/)?(?:[\w.-]+@)(?:ssh\.)?github\.com(?:-[\w.-]+)?(?::\d+(?=\/))?[:/]\/?/i, 'https://github.com/')
    .replace(/^git:\/\//i, 'https://');
  if (!/^https?:\/\/(?:www\.)?github\.com\//i.test(text)) return null;
  const target = parseTarget(text);
  return target ? { owner: target.owner, repo: target.repo } : null;
}

export const sameRepo = (a, b) => Boolean(a && b) && `${a.owner}/${a.repo}`.toLowerCase() === `${b.owner}/${b.repo}`.toLowerCase();

export async function readRemotes({ git }) {
  const remotes = new Map();
  for (const m of ((await git('remote', '-v')) ?? '').matchAll(/^(\S+)\t(.*?) \(fetch\)/gm)) remotes.set(m[1], remoteTarget(m[2]));
  return remotes;
}

// The GitHub user names this person is known by here. Reads local settings only.
export async function readLogins({ config }, { signal, env = process.env, runGh = true } = {}) {
  const [user, email] = await Promise.all([config('github.user'), config('user.email')]);
  const gh = runGh
    ? await new Promise((resolve) => {
        execFile('gh', ['config', 'get', '-h', 'github.com', 'user'], { signal, env, timeout: 3000, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout.trim()));
      })
    : null;
  const noreply = email?.match(/^(?:\d+\+)?([\w-]+)@users\.noreply\.github\.com$/i)?.[1];
  return [user, gh, noreply].filter(Boolean).map((l) => l.toLowerCase());
}


// What `head` adds on top of the project: its commits and changed files.
// bases: branch names to compare with; the closest one wins, so a branch cut
// from `dev` is not compared with `main`.
export async function readBranch(repo, { head = 'HEAD', remotes, bases }) {
  const { git, line } = repo;
  const headAsked = line('rev-parse', '--verify', '--quiet', `${head}^{commit}`);
  let best = null;
  for (const remote of remotes) {
    const names = [...new Set(bases.filter(Boolean))];
    const found = await Promise.all(
      names.map(async (base) => {
        const mergeBase = await line('merge-base', `refs/remotes/${remote}/${base}`, head);
        return mergeBase && { ref: `${remote}/${base}`, mergeBase, ahead: names.length < 2 ? 0 : Number(await line('rev-list', '--count', `${mergeBase}..${head}`)) };
      }),
    );
    best = found.filter(Boolean).sort((a, b) => a.ahead - b.ahead)[0] ?? null;
    if (best) break;
  }
  const headSha = await headAsked;
  if (!best || !headSha) return null;
  const range = `${best.mergeBase}..${headSha}`;
  const [log, names, added] = await Promise.all([
    git('log', `--max-count=${MAX_COMMITS}`, '--format=%H%x1f%P%x1f%ae%x1f%B%x1e', range),
    git('diff', '--name-only', '-z', '--no-ext-diff', best.mergeBase, headSha),
    git('diff', '--name-only', '-z', '--no-ext-diff', '--diff-filter=A', best.mergeBase, headSha),
  ]);
  if (log === null || names === null) return null;
  return {
    ...best,
    head: headSha,
    commits: log.split('\x1e').map((r) => r.replace(/^\n/, '')).filter(Boolean).map((record) => {
      const [sha, parents, email, message = ''] = record.split('\x1f');
      return { sha, parents: parents.split(' ').filter(Boolean).map((p) => ({ sha: p })), commit: { message: message.trimEnd(), author: { email } } };
    }),
    changedFiles: splitNames(names),
    addedFiles: splitNames(added),
  };
}

// Files that `git add` / `git commit -a` in the same command will put in the
// next commit. Files staged before are included too.
export async function readPending({ git, cwd, line }, adds) {
  const top = await line('rev-parse', '--show-toplevel');
  const status = splitNames(await git('status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'));
  const everything = adds.some((a) => a.all || a.paths.some((p) => p === null || /[*?[]/.test(p)));
  const roots = adds.flatMap((a) => a.paths ?? []).filter(Boolean).map((p) => path.resolve(cwd, p));
  const inside = (file) => roots.some((root) => file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  const changedFiles = [];
  const addedFiles = [];
  for (const entry of status) {
    const [index, tree] = entry;
    const name = entry.slice(3);
    const staged = index !== ' ' && index !== '?';
    if (!staged && !everything && !inside(path.resolve(top ?? cwd, name))) continue;
    if (tree === 'D' || (index === 'D' && tree === ' ')) continue;
    changedFiles.push(name);
    if (index === 'A' || index === '?') addedFiles.push(name);
  }
  return { top: top ?? cwd, changedFiles, addedFiles };
}

const plusLines = (diff) => (diff ?? '').split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)).join('\n');

// The lines a branch adds, leaving out `except` (the project's own rule files,
// which quote the very phrases this looks for).
export async function readAddedText({ git }, { mergeBase, head, except = [], pending }) {
  const spec = ['--', ':/', ...except.map((f) => `:(top,exclude,literal)${f}`)];
  const parts = [plusLines(await git('diff', '-U0', '--no-color', '--no-ext-diff', mergeBase, head, ...spec))];
  if (pending?.changedFiles.length) {
    const files = pending.changedFiles.filter((f) => !except.includes(f)).slice(0, 200);
    if (files.length) parts.push(plusLines(await git('diff', '-U0', '--no-color', '--no-ext-diff', 'HEAD', '--', ...files.map((f) => `:(top,literal)${f}`))));
    for (const file of pending.addedFiles.filter((f) => !except.includes(f)).slice(0, 50)) {
      try {
        const full = path.join(pending.top, file);
        if (statSync(full).size < 200_000) parts.push(readFileSync(full, 'utf8'));
      } catch {
        // Gone or unreadable: nothing to look at.
      }
    }
  }
  return parts.join('\n');
}
