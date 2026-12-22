import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DAILY_COLUMNS, dailyRows, mergeDaily, mergeSnapshots, parseCsv, summary, toCsv,
} from '../scripts/stats-lib.js';

const npm = { downloads: [{ day: '2026-12-10', downloads: 5 }, { day: '2026-12-11', downloads: 7 }] };
const views = { views: [{ timestamp: '2026-12-11T00:00:00Z', count: 3, uniques: 2 }] };
const clones = { clones: [{ timestamp: '2026-12-10T00:00:00Z', count: 9, uniques: 4 }] };

test('dailyRows joins npm downloads, views and clones by day', () => {
  assert.deepEqual(dailyRows('pkg', npm, views, clones), [
    { date: '2026-12-10', name: 'pkg', npm_downloads: 5, clones: 9, clone_uniques: 4 },
    { date: '2026-12-11', name: 'pkg', npm_downloads: 7, views: 3, view_uniques: 2 },
  ]);
  assert.deepEqual(dailyRows('pkg', null, null, null), []);
});

test('mergeDaily keeps old days, updates seen ones and zero-fills traffic inside the window', () => {
  const saved = parseCsv(toCsv([
    { date: '2026-11-01', name: 'pkg', npm_downloads: 2, views: 8 },
    { date: '2026-12-10', name: 'pkg', npm_downloads: 1, views: 6 },
  ], DAILY_COLUMNS));
  const out = mergeDaily(saved, dailyRows('pkg', npm, views, clones), '2026-12-11',
    { pkg: ['views', 'view_uniques', 'clones', 'clone_uniques'] });
  assert.equal(out.length, 3);
  assert.equal(out[0].views, '8');                    // outside the new data: untouched
  assert.equal(out[1].npm_downloads, 5);             // updated
  assert.equal(out[1].views, '6');                    // GitHub window passed: kept
  assert.equal(out[2].clones, 0);                     // inside the window, GitHub omitted it
});

test('traffic GitHub refused to show stays unknown, never 0', () => {
  const out = mergeDaily([], dailyRows('pkg', npm, null, null), '2026-12-01', { pkg: [] });
  assert.equal(out[1].views, undefined);
  assert.equal(out[1].clones, undefined);
  assert.match(summary(out, [], '2026-12-11'), /\| pkg \| 12 \| 12 \| 12 \| \? \| \? \|/);
});

test('mergeSnapshots replaces a package\'s rows for the same day only', () => {
  const saved = [
    { date: '2026-12-10', name: 'pkg', referrer: 'a' },
    { date: '2026-12-11', name: 'pkg', referrer: 'a' },
    { date: '2026-12-11', name: 'other', referrer: 'b' },
  ];
  const out = mergeSnapshots(saved, [{ date: '2026-12-11', name: 'pkg', referrer: 'c' }]);
  assert.deepEqual(out.map((r) => `${r.date} ${r.name} ${r.referrer}`),
    ['2026-12-10 pkg a', '2026-12-11 other b', '2026-12-11 pkg c']);
});

test('toCsv strips commas so a referrer name cannot break a row', () => {
  assert.equal(toCsv([{ a: 'x,y' }], ['a']), 'a\nx y\n');
});

test('summary totals the last 7 and 30 days', () => {
  const daily = [
    { date: '2026-11-01', name: 'pkg', npm_downloads: '100' },
    { date: '2026-12-01', name: 'pkg', npm_downloads: '10', views: '4' },
    { date: '2026-12-11', name: 'pkg', npm_downloads: '5', views: '3', clones: '2' },
  ];
  const md = summary(daily, [{ name: 'pkg', stars: '1', npm_version: '0.7.0' }], '2026-12-11');
  assert.match(md, /\| pkg \| 5 \| 15 \| 115 \| 3 \| 2 \| 1 \| 0\.7\.0 \|/);
});
