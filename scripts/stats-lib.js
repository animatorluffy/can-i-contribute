// Pure helpers for scripts/stats.js: turn API answers into rows and merge them into CSV history.
// GitHub keeps traffic for 14 days and npm's range API gives per-day downloads, so each run
// rewrites the days it can see and keeps older days from the saved file.

export const DAILY_COLUMNS = ['date', 'name', 'npm_downloads', 'views', 'view_uniques', 'clones', 'clone_uniques'];
export const SNAPSHOT_COLUMNS = ['date', 'name', 'stars', 'forks', 'watchers', 'open_issues', 'npm_version'];
export const REFERRER_COLUMNS = ['date', 'name', 'referrer', 'count', 'uniques'];

export function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  const head = lines[0].split(',');
  return lines.slice(1).map((line) => Object.fromEntries(line.split(',').map((v, i) => [head[i], v])));
}

const cell = (v) => String(v ?? '').replace(/[,\r\n]/g, ' ');

export function toCsv(rows, columns) {
  return [columns.join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\n') + '\n';
}

const day = (iso) => iso.slice(0, 10);

/** npm range answer + GitHub views/clones answers -> one row per day for one package. */
export function dailyRows(name, npm, views, clones) {
  const byDate = new Map();
  const row = (date) => {
    if (!byDate.has(date)) byDate.set(date, { date, name });
    return byDate.get(date);
  };
  for (const d of npm?.downloads ?? []) row(d.day).npm_downloads = d.downloads;
  for (const v of views?.views ?? []) Object.assign(row(day(v.timestamp)), { views: v.count, view_uniques: v.uniques });
  for (const c of clones?.clones ?? []) Object.assign(row(day(c.timestamp)), { clones: c.count, clone_uniques: c.uniques });
  return [...byDate.values()];
}

/**
 * New values win per field; fields a run could not see keep their saved value.
 * GitHub omits days with zero traffic, so a missing day inside its 14-day window (`trafficSince`)
 * means 0, but only for the fields GitHub answered for (`answered[name]`). A failed request
 * (no token, expired token) must stay blank: a 0 there would be a false number.
 */
export function mergeDaily(saved, fresh, trafficSince, answered = {}) {
  const key = (r) => `${r.date}|${r.name}`;
  const out = new Map(saved.map((r) => [key(r), { ...r }]));
  for (const r of fresh) {
    const merged = { ...out.get(key(r)), ...r };
    if (r.date >= trafficSince) {
      for (const k of answered[r.name] ?? []) {
        if (merged[k] === undefined || merged[k] === '') merged[k] = 0;
      }
    }
    out.set(key(r), merged);
  }
  return [...out.values()].sort((a, b) => (a.date + a.name).localeCompare(b.date + b.name));
}

/** Replace a package's rows for the run date (a second run on the same day overwrites the first). */
export function mergeSnapshots(saved, fresh) {
  const keys = new Set(fresh.map((r) => `${r.date}|${r.name}`));
  return [...saved.filter((r) => !keys.has(`${r.date}|${r.name}`)), ...fresh]
    .sort((a, b) => (a.date + a.name).localeCompare(b.date + b.name));
}

/** Total of the known values, or '?' when none are known. */
function sum(rows, field) {
  const known = rows.map((r) => r[field]).filter((v) => v !== undefined && v !== '');
  return known.length ? known.reduce((n, v) => n + Number(v), 0) : '?';
}

/** Markdown table: last 7 and 30 days per package, plus the newest snapshot. */
export function summary(daily, snapshots, today) {
  const since = (n) => new Date(Date.parse(today) - n * 86400000).toISOString().slice(0, 10);
  const names = [...new Set(daily.map((r) => r.name))].sort();
  const lines = [
    `# Package stats (updated ${today})`,
    '',
    '| Package | npm 7 d | npm 30 d | npm total | Views 7 d | Clones 7 d | Stars | Version |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const name of names) {
    const rows = daily.filter((r) => r.name === name);
    const last = (n) => rows.filter((r) => r.date > since(n) && r.date <= today);
    const snap = snapshots.filter((s) => s.name === name).at(-1) ?? {};
    lines.push(`| ${name} | ${sum(last(7), 'npm_downloads')} | ${sum(last(30), 'npm_downloads')} | ` +
      `${sum(rows, 'npm_downloads')} | ${sum(last(7), 'views')} | ${sum(last(7), 'clones')} | ` +
      `${snap.stars ?? '?'} | ${snap.npm_version ?? '?'} |`);
  }
  lines.push('', 'npm counts include mirrors and bots; a new package gets a few a day from them alone.',
    'Clones include CI and bots too. Views and stars are the human signal.');
  return lines.join('\n') + '\n';
}
