import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../injector/db.mjs';

const row = (o = {}) => ({
  teamId: 'T1', targetChannel: 'C1', targetThreadTs: '1700000000.000000', linkedTs: '1700000000.000000',
  kind: 'root', sourceChannel: 'C2', sourceTs: '1700000500.000000', sourceThreadTs: null,
  sourceChannelName: '#ops', userId: 'U1', userName: 'alice', snippet: 'see', permalink: null, ...o,
});

test('upsert counts only new rows and dedupes', () => {
  const db = openDb(':memory:');
  assert.equal(db.upsert([row(), row({ sourceTs: '1700000600.000000' })], 100), 2);
  assert.equal(db.upsert([row({ snippet: 'edited' })], 100), 0);
  const rows = db.forThread('T1', 'C1', '1700000000.000000');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].snippet, 'edited');
  assert.deepEqual({ ...db.counts() }, { backlinks: 2, threads: 1 });
});

test('reconcile soft-deletes missing rows older than a day, keeps recent ones', () => {
  const db = openDb(':memory:');
  const now = 1700000500 + 10 * 86400;
  const old = row();
  const recent = row({ sourceTs: String(now - 3600) + '.000000' });
  const kept = row({ sourceTs: '1700000700.000000' });
  db.upsert([old, recent, kept], now);
  assert.equal(db.reconcile('T1', 'C1', '1700000000.000000', [kept], now), 1);
  const left = db.forThread('T1', 'C1', '1700000000.000000').map(r => r.source_ts);
  assert.deepEqual(left, ['1700000700.000000', recent.sourceTs]);
  // seen again: comes back
  db.upsert([old], now);
  assert.equal(db.forThread('T1', 'C1', '1700000000.000000').length, 3);
});

test('crawl state round-trips', () => {
  const db = openDb(':memory:');
  const s = db.crawlState('T1');
  assert.equal(s.backfill_done, 0);
  db.saveCrawlState({ ...s, backfill_end: '2024-01-01', backfill_floor: '2020-05-01', last_incremental_at: 5 });
  assert.equal(db.crawlState('T1').backfill_end, '2024-01-01');
});
