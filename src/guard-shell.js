// Reads a shell command an AI tool is about to run, without running it, and
// finds the `git push` and `gh pr create` in it. Handles what these tools
// really write: `cd x && git push`, `git -C dir push`, quotes, heredocs
// ("$(cat <<'EOF' ...)"), PowerShell here-strings and simple variables.
// Anything it cannot work out is marked "dynamic" (unknown), never guessed.

import path from 'node:path';

const POWERSHELL = /^(?:powershell|pwsh)$/i;
const MAX_DEPTH = 5;
const MAX_NESTING = 100;

class Reader {
  constructor(text, powershell, vars) {
    this.s = text.replace(/\r\n?/g, '\n');
    this.i = 0;
    this.ps = powershell;
    this.vars = vars;
    this.nesting = 0;
  }

  // Reads commands until the end, or until the ")" that closes "$(" or "(".
  // Returns a flat list: commands, plus { open } and { close } for subshells.
  list(closer = null) {
    if (++this.nesting > MAX_NESTING) throw new Error('the command is too complicated to read');
    const out = [];
    let cmd = this.#fresh();
    let word = null;
    const pending = []; // heredocs whose text starts on the next line
    const part = () => (word ??= { value: '', dynamic: false, quoted: false });
    const endWord = () => {
      if (!word) return;
      if (cmd.redirectNext) {
        cmd.redirects.push({ op: cmd.redirectNext, target: word });
        cmd.redirectNext = null;
      } else cmd.words.push(word);
      word = null;
    };
    const endCommand = () => {
      endWord();
      out.push(...cmd.nested);
      if (cmd.words.length) {
        this.#remember(cmd);
        if (cmd.words.length) out.push(cmd);
      }
      cmd = this.#fresh();
    };
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i];
      const two = s.slice(this.i, this.i + 2);
      if (c === '\n') {
        this.i++;
        endWord();
        for (const doc of pending.splice(0)) doc.cmd.heredoc = this.#heredoc(doc);
        endCommand();
      } else if (/\s/.test(c)) {
        this.i++;
        endWord();
      } else if (c === '#' && !word) {
        while (this.i < s.length && s[this.i] !== '\n') this.i++;
      } else if (this.ps && (two === "@'" || two === '@"') && /^@['"][ \t]*\n/.test(s.slice(this.i, this.i + 80))) {
        this.#hereString(part(), two[1]);
      } else if (c === "'") {
        this.#single(part());
      } else if (c === '"') {
        this.#double(part(), cmd);
      } else if (c === (this.ps ? '`' : '\\')) {
        const next = s[this.i + 1];
        this.i += 2;
        if (next === '\n') continue; // the command goes on on the next line
        if (next !== undefined) part().value += next;
      } else if (c === '`') {
        this.#backticks(part(), cmd);
      } else if (c === '$') {
        this.#dollar(part(), cmd);
      } else if (two === '&&' || two === '||') {
        this.i += 2;
        endCommand();
      } else if (two === '&>' || two === '>&') {
        this.i += 2;
        endWord();
        cmd.redirectNext = '>&';
      } else if (c === ';' || c === '|') {
        this.i++;
        endCommand();
      } else if (c === '&') {
        this.i++;
        // PowerShell's call operator: & "C:\Program Files\Git\cmd\git.exe" push
        if (!(this.ps && !cmd.words.length && !word)) endCommand();
      } else if (c === '(') {
        this.i++;
        if (word) word.dynamic = true;
        endCommand();
        out.push({ open: true }, ...this.list(')'), { close: true });
      } else if (c === ')') {
        this.i++;
        if (closer === ')') {
          endCommand();
          this.nesting--;
          return out;
        }
        endCommand();
      } else if (!this.ps && two === '<<' && s[this.i + 2] !== '<') {
        endWord();
        const m = s.slice(this.i).match(/^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([^\s;&|<>()]+))/);
        if (!m) {
          this.i += 2;
          continue;
        }
        this.i += m[0].length;
        pending.push({ cmd, tabs: m[1] === '-', end: m[2] ?? m[3] ?? m[4], raw: m[4] === undefined || m[0].includes('\\') });
      } else if (c === '>' || c === '<') {
        // "2>&1", "> file", ">> file"
        if (word && /^\d$/.test(word.value) && !word.quoted) word = null;
        endWord();
        const m = s.slice(this.i).match(/^(?:<<<|>>|>\||>|<)/)[0];
        this.i += m.length;
        cmd.redirectNext = m;
      } else {
        this.i++;
        part().value += c;
      }
    }
    for (const doc of pending) doc.cmd.heredoc ??= null;
    endCommand();
    return out;
  }

  #fresh() {
    return { words: [], redirects: [], heredoc: null, nested: [], env: {}, redirectNext: null };
  }

  // NAME=value (bash) and $name = value (PowerShell) at the start of a command.
  #remember(cmd) {
    if (this.ps) {
      const [name, eq, value, ...rest] = cmd.words;
      if (name.variable && eq?.value === '=' && value && !rest.length) {
        this.vars.set(name.variable.toLowerCase(), value.dynamic ? null : value.value);
        cmd.words = [];
      }
      return;
    }
    const found = {};
    while (cmd.words.length) {
      const m = cmd.words[0].value.match(/^([A-Za-z_]\w*)=([\s\S]*)$/);
      if (!m) break;
      found[m[1]] = cmd.words[0].dynamic ? null : m[2];
      cmd.words.shift();
    }
    if (cmd.words[0]?.value === 'export' && cmd.words[1]) {
      const m = cmd.words[1].value.match(/^([A-Za-z_]\w*)=([\s\S]*)$/);
      if (m) this.vars.set(m[1], cmd.words[1].dynamic ? null : m[2]);
    }
    if (cmd.words.length) cmd.env = found;
    else for (const [k, v] of Object.entries(found)) this.vars.set(k, v);
  }

  #heredoc({ end, tabs, raw }) {
    const lines = [];
    while (this.i < this.s.length) {
      let stop = this.s.indexOf('\n', this.i);
      if (stop === -1) stop = this.s.length;
      let line = this.s.slice(this.i, stop);
      if (tabs) line = line.replace(/^\t+/, '');
      if (line === end) {
        this.i = stop; // the newline ends the command as usual
        break;
      }
      this.i = Math.min(stop + 1, this.s.length);
      lines.push(line);
    }
    const text = lines.join('\n');
    return raw ? text : text.replace(/\\([$`\\])/g, '$1');
  }

  #hereString(word, quote) {
    const start = this.s.indexOf('\n', this.i) + 1;
    const end = this.s.indexOf(`\n${quote}@`, start - 1);
    word.quoted = true;
    if (end === -1) {
      word.dynamic = true;
      this.i = this.s.length;
      return;
    }
    word.value += this.s.slice(start, Math.max(start, end));
    this.i = end + 3;
  }

  #single(word) {
    word.quoted = true;
    this.i++;
    while (this.i < this.s.length) {
      const c = this.s[this.i++];
      if (c !== "'") word.value += c;
      else if (this.ps && this.s[this.i] === "'") word.value += this.s[this.i++];
      else return;
    }
    word.dynamic = true; // never closed
  }

  #double(word, cmd) {
    word.quoted = true;
    this.i++;
    while (this.i < this.s.length) {
      const c = this.s[this.i];
      const next = this.s[this.i + 1];
      if (c === '"') {
        this.i++;
        if (this.ps && next === '"') {
          word.value += '"';
          this.i++;
          continue;
        }
        return;
      }
      if (this.ps ? c === '`' : c === '\\') {
        this.i += 2;
        if (this.ps) word.value += next === 'n' ? '\n' : next === 't' ? '\t' : (next ?? '');
        else if (next === '\n') continue;
        // Bash keeps the backslash in "D:\Projects".
        else word.value += next !== undefined && '$`"\\'.includes(next) ? next : `\\${next ?? ''}`;
      } else if (c === '`') this.#backticks(word, cmd);
      else if (c === '$') this.#dollar(word, cmd);
      else {
        word.value += c;
        this.i++;
      }
    }
    word.dynamic = true;
  }

  #dollar(word, cmd) {
    const rest = this.s.slice(this.i, this.i + 200);
    if (rest.startsWith('$((')) {
      word.dynamic = true;
      this.i += 3;
      return;
    }
    if (rest.startsWith('$(')) {
      this.i += 2;
      this.#substitute(word, cmd, this.list(')'));
      return;
    }
    if (!this.ps && rest.startsWith("$'")) {
      this.i++;
      const start = word.value.length;
      let end = this.i + 1;
      while (end < this.s.length && this.s[end] !== "'") end += this.s[end] === '\\' ? 2 : 1;
      word.value = word.value.slice(0, start) + this.s.slice(this.i + 1, end).replace(/\\([nt'"\\])/g, (_, c) => ({ n: '\n', t: '\t' })[c] ?? c);
      word.quoted = true;
      this.i = end + 1;
      return;
    }
    const m = rest.match(/^\$(?:\{([\w:]+)\}|((?:env:)?[A-Za-z_]\w*))/);
    if (!m) {
      if (/^\$[\w{?!@*#$-]/.test(rest)) word.dynamic = true;
      word.value += '$';
      this.i++;
      return;
    }
    this.i += m[0].length;
    const name = m[1] ?? m[2];
    const value = this.vars.get(this.ps ? name.toLowerCase() : name);
    if (this.ps && !word.value && !word.quoted) word.variable = name;
    if (value === undefined || value === null) word.dynamic = true;
    else word.value += value;
  }

  #backticks(word, cmd) {
    let end = this.i + 1;
    while (end < this.s.length && this.s[end] !== '`') end += this.s[end] === '\\' ? 2 : 1;
    const inner = this.s.slice(this.i + 1, end).replace(/\\([$`\\])/g, '$1');
    this.i = end + 1;
    this.#substitute(word, cmd, new Reader(inner, false, this.vars).list());
  }

  // "$(cat <<'EOF' ... EOF)" and "$(echo text)" have a value we can read.
  #substitute(word, cmd, commands) {
    cmd.nested.push({ open: true }, ...commands, { close: true });
    const only = commands.length === 1 ? commands[0] : null;
    const [name, ...args] = only?.words ?? [];
    if (name?.value === 'cat' && !args.length && only.heredoc !== null) word.value += only.heredoc.replace(/\n+$/, '');
    else if (name?.value === 'echo' && args.length && args.every((a) => !a.dynamic && !a.value.startsWith('-'))) word.value += args.map((a) => a.value).join(' ');
    else word.dynamic = true;
  }
}

const KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}', 'time', 'command', 'exec', 'nohup', 'sudo', 'builtin']);

// "C:\Program Files\Git\cmd\git.exe" -> "git"
const programName = (word) => (word ? word.value.split(/[\\/]/).at(-1).replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase() : '');

function unwrap(words) {
  let rest = words;
  while (rest.length) {
    if (KEYWORDS.has(rest[0].value)) rest = rest.slice(1);
    else if (programName(rest[0]) === 'env' || programName(rest[0]) === 'winpty') {
      rest = rest.slice(1);
      while (rest.length && (/^[A-Za-z_]\w*=/.test(rest[0].value) || rest[0].value.startsWith('-'))) rest = rest.slice(1);
    } else break;
  }
  return rest;
}

// /d/Projects/app (Git Bash) -> d:/Projects/app
export function toNativePath(text, { platform = process.platform, home = '' } = {}) {
  let p = text;
  if (/^~(?=$|[\\/])/.test(p) && home) p = home + p.slice(1);
  if (platform === 'win32') p = p.replace(/^\/(?:cygdrive\/|mnt\/)?([a-zA-Z])(?=\/|$)/, (_, d) => `${d}:`).replace(/^([a-zA-Z]:)$/, '$1/');
  return p;
}

// Short options that take a value, for reading "-Bdev" and "-am message".
const GIT_COMMIT_VALUES = new Set(['m', 'F', 'C', 'c', 't']);
const GIT_PUSH_VALUES = new Set(['o']);
const GH_CREATE = {
  R: 'repo', B: 'base', t: 'title', b: 'body', F: 'body-file', H: 'head', a: 'assignee', l: 'label', m: 'milestone', p: 'project', r: 'reviewer', T: 'template',
};
const GH_VALUES = new Set([...Object.values(GH_CREATE), 'recover']);
const GH_SHORT = { f: 'fill', d: 'draft', w: 'web', e: 'editor' };

// Options and other words of a command. values: letters or names that take one.
function readOptions(words, shortValues, longValues = new Set(), names = {}) {
  const options = [];
  const rest = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const text = w.value;
    if (text === '--') {
      rest.push(...words.slice(i + 1));
      options.dashes = true;
      break;
    }
    if (text.startsWith('--')) {
      const eq = text.indexOf('=');
      const name = eq === -1 ? text.slice(2) : text.slice(2, eq);
      if (eq !== -1) options.push({ name, value: { value: text.slice(eq + 1), dynamic: w.dynamic } });
      else if (longValues.has(name)) options.push({ name, value: words[++i] });
      else options.push({ name });
    } else if (/^-[A-Za-z]/.test(text)) {
      for (let j = 1; j < text.length; j++) {
        const letter = text[j];
        const name = names[letter] ?? letter;
        if (shortValues.has(letter)) {
          const inline = text.slice(j + 1).replace(/^=/, '');
          options.push({ name, value: inline || (j + 1 < text.length) ? { value: inline, dynamic: w.dynamic } : words[++i] });
          break;
        }
        options.push({ name });
      }
    } else rest.push(w);
  }
  return { options, rest };
}

const known = (word) => (word && !word.dynamic ? word.value : null);

function readCommit(args, cmd, files) {
  const { options, rest } = readOptions(args, GIT_COMMIT_VALUES, new Set(['message', 'file', 'author', 'date', 'reuse-message', 'reedit-message', 'template', 'fixup', 'squash', 'trailer', 'cleanup']));
  const commit = { type: 'commit', message: null, signOff: false, amend: false, noEdit: false, all: false, paths: rest.map(known) };
  const parts = [];
  let unknown = false;
  for (const { name, value } of options) {
    if (name === 'm' || name === 'message') {
      if (known(value) === null) unknown = true;
      else parts.push(value.value);
    } else if (name === 'F' || name === 'file') {
      const text = readFileWord(value, cmd, files);
      if (typeof text === 'string') parts.push(text);
      else if (text) commit.messageFile = text.file;
      else unknown = true;
    } else if (name === 'trailer') {
      if (known(value) === null) unknown = true;
      else (commit.trailers ??= []).push(value.value.replace('=', ': '));
    } else if (name === 's' || name === 'signoff') commit.signOff = true;
    else if (name === 'no-signoff') commit.signOff = false;
    else if (name === 'amend') commit.amend = true;
    else if (name === 'no-edit') commit.noEdit = true;
    else if (name === 'a' || name === 'all') commit.all = true;
    else if (['C', 'c', 'reuse-message', 'reedit-message', 'fixup', 'squash'].includes(name)) unknown = true;
    else if (name === 'dry-run') return null;
  }
  if (!unknown && parts.length) commit.message = [parts.join('\n\n'), ...(commit.trailers ? [commit.trailers.join('\n')] : [])].join('\n\n');
  return commit;
}

// The text behind -F: "-" with a heredoc, a file written earlier in the same
// command, or { file } to read from disk. null when unknown.
function readFileWord(word, cmd, files) {
  const name = known(word);
  if (name === null) return null;
  if (name === '-') return cmd.heredoc;
  return files.has(name) ? files.get(name) : { file: name };
}

function readPush(args) {
  const { options, rest } = readOptions(args, GIT_PUSH_VALUES, new Set(['repo', 'push-option', 'receive-pack', 'exec']));
  const has = (...names) => options.some((o) => names.includes(o.name));
  if (has('dry-run', 'n', 'delete', 'd', 'h', 'help')) return null;
  const words = rest.map(known);
  const refspecs = words.slice(1);
  const sources = refspecs.map((r) => (r === null ? null : r.replace(/^\+/, '').split(':')[0]));
  if (refspecs.length && sources.every((r) => r === '')) return null; // only deletes: git push origin :old
  if (has('tags') && !refspecs.length) return null;
  const source = sources.find((r) => r !== '');
  return { type: 'push', remote: words[0] ?? options.find((o) => o.name === 'repo')?.value?.value ?? null, source: source === undefined ? 'HEAD' : source, noVerify: has('no-verify') };
}

function readCreate(args, cmd, files) {
  const { options } = readOptions(args, new Set(Object.keys(GH_CREATE)), GH_VALUES, { ...GH_CREATE, ...GH_SHORT });
  const get = (name) => options.findLast((o) => o.name === name);
  if (get('dry-run') || get('help')) return null;
  // undefined: not given; null: given, but its value is not known.
  const text = (name) => (get(name) ? known(get(name).value) : undefined);
  const pr = { type: 'pr', repo: text('repo'), base: text('base'), title: text('title'), body: text('body'), head: text('head') };
  const bodyFile = get('body-file');
  if (bodyFile) {
    const found = readFileWord(bodyFile.value, cmd, files);
    if (found && typeof found === 'object') {
      pr.bodyFile = found.file;
      pr.body = null;
    } else pr.body = found;
  }
  if (get('fill') || get('fill-first') || get('fill-verbose')) pr.fill = true;
  return pr;
}

const REWRITES = new Set(['rebase', 'cherry-pick', 'merge', 'pull', 'am', 'reset', 'revert', 'filter-branch', 'filter-repo', 'commit-tree', 'update-ref']);

// Returns { steps, skipRequested }. steps: in order, what the command does that
// matters here, each with the folder it runs in (dir: null = unknown):
//   push, pr, commit, add, branch (new branch from a start point), rewrite.
export function readCommand(text, { cwd, powershell = false, platform = process.platform, home = '' } = {}, depth = 0) {
  const steps = [];
  let skipRequested = false;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const resolve = (from, word) => {
    const to = known(word);
    if (to === null || to === '' || to === '-') return null;
    const native = toNativePath(to, { platform, home });
    if (from === null && !paths.isAbsolute(native)) return null;
    return paths.resolve(from ?? '/', native);
  };
  const files = new Map(); // files a command writes before it reads them
  const stack = [];
  let dir = cwd;

  for (const item of new Reader(String(text), powershell, new Map()).list()) {
    if (item.open) {
      stack.push(dir);
      continue;
    }
    if (item.close) {
      dir = stack.pop();
      continue;
    }
    const words = unwrap(item.words);
    const name = programName(words[0]);
    const args = words.slice(1);
    const out = item.redirects.find((r) => r.op === '>' || r.op === '>|');
    if (out && known(out.target)) {
      const echoed = name === 'echo' && args.every((a) => !a.dynamic) ? args.map((a) => a.value).join(' ') : null;
      files.set(out.target.value, name === 'cat' && !args.length ? item.heredoc : echoed);
    }

    if (['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location'].includes(name)) {
      const to = args.filter((a) => !/^(?:-(?:Path|LiteralPath)|\/d|--)$/i.test(a.value));
      dir = resolve(dir, to[0]);
    } else if (/^(?:bash|sh|zsh|dash)$/.test(name) || POWERSHELL.test(name) || name === 'cmd') {
      const at = args.findIndex((a) => (name === 'cmd' ? /^\/[ck]$/i : /^-(?:[a-z]*c|command)$/i).test(a.value));
      if (at !== -1 && args[at + 1] && depth < MAX_DEPTH) {
        const joined = /^(?:bash|sh|zsh|dash)$/.test(name) ? args[at + 1].value : args.slice(at + 1).map((a) => a.value).join(' ');
        const inner = readCommand(joined, { cwd: dir, powershell: POWERSHELL.test(name), platform, home }, depth + 1);
        steps.push(...inner.steps);
        skipRequested ||= inner.skipRequested;
      }
    } else if (name === 'git') {
      let where = dir;
      let i = 0;
      for (; i < args.length && args[i].value.startsWith('-'); i++) {
        const a = args[i].value;
        if (a === '-C') where = resolve(where, args[++i]);
        else if (a === '-c' || a === '--namespace' || a === '--exec-path') i++;
        else if (a === '--git-dir' || a === '--work-tree') {
          i++;
          where = null;
        } else if (/^--(?:git-dir|work-tree)=/.test(a)) where = null;
      }
      const sub = args[i]?.value;
      const more = args.slice(i + 1);
      let step = null;
      if (sub === 'push') step = readPush(more);
      else if (sub === 'commit') step = readCommit(more, item, files);
      else if (sub === 'add' || sub === 'stage') {
        const { options, rest } = readOptions(more, new Set());
        step = { type: 'add', all: options.some((o) => o.name === 'A' || o.name === 'all'), paths: rest.map(known) };
      } else if (sub === 'checkout' || sub === 'switch') {
        const { options, rest } = readOptions(more, new Set(['b', 'B', 'c', 'C']), new Set(['create', 'force-create', 'orphan']));
        const makes = options.find((o) => ['b', 'B', 'c', 'C', 'create', 'force-create'].includes(o.name));
        if (makes) step = { type: 'branch', name: known(makes.value), start: rest.length ? known(rest[0]) : 'HEAD' };
        else if (options.some((o) => o.name === 'orphan')) step = { type: 'rewrite' };
        else if (!options.dashes && rest.length === 1 && rest[0].value !== '.') step = { type: 'branch', name: null, start: known(rest[0]), maybeFile: true };
      } else if (REWRITES.has(sub)) step = { type: 'rewrite' };
      if (step) steps.push({ ...step, dir: where });
    } else if (name === 'gh') {
      // "gh -R owner/repo pr create" and "gh pr create -R owner/repo"
      const at = args.findIndex((a, n) => a.value === 'pr' && /^(?:create|new)$/.test(args[n + 1]?.value ?? ''));
      const before = at > 0 ? args.slice(0, at) : [];
      if (at === 0 || (before.length && before[0].value.startsWith('-'))) {
        const step = readCreate([...before, ...args.slice(at + 2)], item, files);
        if (step) steps.push({ ...step, dir });
      }
    }
    // The skip is for a person, so the hook does not let an AI tool run it.
    const all = words.map((w) => w.value);
    const guardAt = all.indexOf('guard');
    if (guardAt > 0 && all[guardAt + 1] === 'skip' && all.slice(0, guardAt).some((w) => /can-i-contribute|ai-policy-check|cli\.js/.test(w))) skipRequested = true;
  }
  return { steps, skipRequested };
}
