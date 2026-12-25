// Keeps a project's rules on disk for some hours, so repeated pushes are quick
// and do not use up GitHub's rate limit.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const HOUR = 60 * 60 * 1000;
const VERSION = 1;
export const RULES_HOURS = 6;
const KEEP_HOURS = 7 * 24; // how old a copy may be when GitHub can't be reached

export function cacheDir({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  if (env.CAN_I_CONTRIBUTE_CACHE) return env.CAN_I_CONTRIBUTE_CACHE;
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'can-i-contribute');
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'can-i-contribute');
  return path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'can-i-contribute');
}

export function createCache({ dir, now = Date.now, rulesHours = RULES_HOURS }) {
  const fileFor = (key) => path.join(dir, `${key.toLowerCase().replace(/[^a-z0-9.-]+/g, '__')}.json`);

  function read(key) {
    try {
      const saved = JSON.parse(readFileSync(fileFor(key), 'utf8'));
      return saved?.version === VERSION && typeof saved.savedAt === 'number' && saved.key === key.toLowerCase() ? saved : null;
    } catch {
      return null; // missing or damaged: fetch it again
    }
  }

  function write(key, value) {
    try {
      mkdirSync(dir, { recursive: true });
      const file = fileFor(key);
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: VERSION, key: key.toLowerCase(), savedAt: now(), value }));
      renameSync(temporary, file);
    } catch {
      // A read-only disk only means the next push asks GitHub again.
    }
  }

  // A fresh copy, else load(), else an older copy if load() fails.
  return async function cached(key, load, hours = rulesHours) {
    const saved = read(key);
    const age = saved ? now() - saved.savedAt : Infinity;
    if (age >= 0 && age < hours * HOUR) return { value: saved.value, stale: false };
    try {
      const value = await load();
      write(key, value);
      return { value, stale: false };
    } catch (error) {
      if (age >= 0 && age < KEEP_HOURS * HOUR) return { value: saved.value, stale: true };
      throw error;
    }
  };
}
