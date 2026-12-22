#!/usr/bin/env node
// Records npm downloads and GitHub stars/traffic for the packages below into CSV files.
// Usage: STATS_TOKEN=<token> node scripts/stats.js [out-dir]   (default: stats)
// The token needs read access to the repos' traffic (classic: repo scope; fine-grained:
// "Administration: read-only" on each repo). Without it, traffic columns stay empty.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DAILY_COLUMNS, REFERRER_COLUMNS, SNAPSHOT_COLUMNS,
  dailyRows, mergeDaily, mergeSnapshots, parseCsv, summary, toCsv,
} from './stats-lib.js';

const PACKAGES = [
  { npm: 'can-i-contribute', repo: 'animatorluffy/can-i-contribute' },
  { npm: 'pr-scoreboard', repo: 'animatorluffy/pr-scoreboard' },
];

const token = process.env.STATS_TOKEN || process.env.GITHUB_TOKEN;
const outDir = process.argv[2] || 'stats';

async function getJson(url, headers = {}) {
  let res;
  try {
    res = await fetch(url, { headers: { 'user-agent': 'package-stats', ...headers } });
  } catch (err) {
    console.warn(`${url}: ${err.cause?.message ?? err.message}`); // one failed source must not lose the rest
    return null;
  }
  if (!res.ok) {
    console.warn(`${url}: HTTP ${res.status}`);
    return null;
  }
  return res.json();
}

const gh = (path) => getJson(`https://api.github.com/${path}`, {
  accept: 'application/vnd.github+json',
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

async function readCsv(file) {
  try {
    return parseCsv(await readFile(file, 'utf8'));
  } catch {
    return [];
  }
}

const today = new Date().toISOString().slice(0, 10);
const trafficSince = new Date(Date.now() - 13 * 86400000).toISOString().slice(0, 10);
const fresh = { daily: [], snapshots: [], referrers: [] };
const answered = {}; // traffic fields GitHub answered for, per package

for (const p of PACKAGES) {
  const enc = encodeURIComponent(p.npm);
  const [npm, meta, repo, views, clones, refs] = await Promise.all([
    getJson(`https://api.npmjs.org/downloads/range/last-month/${enc}`),
    getJson(`https://registry.npmjs.org/${enc}/latest`),
    gh(`repos/${p.repo}`),
    gh(`repos/${p.repo}/traffic/views`),
    gh(`repos/${p.repo}/traffic/clones`),
    gh(`repos/${p.repo}/traffic/popular/referrers`),
  ]);
  fresh.daily.push(...dailyRows(p.npm, npm, views, clones));
  answered[p.npm] = [...(views ? ['views', 'view_uniques'] : []), ...(clones ? ['clones', 'clone_uniques'] : [])];
  fresh.snapshots.push({
    date: today, name: p.npm, stars: repo?.stargazers_count, forks: repo?.forks_count,
    watchers: repo?.subscribers_count, open_issues: repo?.open_issues_count, npm_version: meta?.version,
  });
  for (const r of refs ?? []) {
    fresh.referrers.push({ date: today, name: p.npm, referrer: r.referrer, count: r.count, uniques: r.uniques });
  }
}

await mkdir(outDir, { recursive: true });
const files = { daily: join(outDir, 'daily.csv'), snapshots: join(outDir, 'snapshots.csv'), referrers: join(outDir, 'referrers.csv') };
const daily = mergeDaily(await readCsv(files.daily), fresh.daily, trafficSince, answered);
const snapshots = mergeSnapshots(await readCsv(files.snapshots), fresh.snapshots);
const referrers = mergeSnapshots(await readCsv(files.referrers), fresh.referrers);
await writeFile(files.daily, toCsv(daily, DAILY_COLUMNS));
await writeFile(files.snapshots, toCsv(snapshots, SNAPSHOT_COLUMNS));
await writeFile(files.referrers, toCsv(referrers, REFERRER_COLUMNS));
const md = summary(daily, snapshots, today);
await writeFile(join(outDir, 'README.md'), md);
console.log(md);
