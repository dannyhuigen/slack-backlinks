import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const DAY = 86400;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS backlink (
  team_id             TEXT NOT NULL,
  target_channel      TEXT NOT NULL,
  target_thread_ts    TEXT NOT NULL,
  linked_ts           TEXT NOT NULL,
  kind                TEXT NOT NULL CHECK (kind IN ('root', 'reply')),
  source_channel      TEXT NOT NULL,
  source_ts           TEXT NOT NULL,
  source_thread_ts    TEXT,
  source_channel_name TEXT,
  user_id             TEXT,
  user_name           TEXT,
  snippet             TEXT CHECK (length(snippet) <= 200),
  permalink           TEXT,
  first_seen_at       INTEGER NOT NULL,
  last_seen_at        INTEGER NOT NULL,
  gone_at             INTEGER,
  PRIMARY KEY (team_id, target_channel, target_thread_ts, linked_ts, source_channel, source_ts)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS crawl_state (
  team_id             TEXT PRIMARY KEY,
  backfill_end        TEXT,     -- next backfill window ends before this day (YYYY-MM-DD)
  backfill_floor      TEXT,     -- earliest day with a link; backfill done when end <= floor
  backfill_done       INTEGER NOT NULL DEFAULT 0,
  last_incremental_at INTEGER
);
`;

export function openDb(file) {
  const fresh = file !== ':memory:' && !fs.existsSync(file);
  const db = new DatabaseSync(file);
  if (fresh) fs.chmodSync(file, 0o600);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return new BacklinkDb(db);
}

class BacklinkDb {
  constructor(db) {
    this.db = db;
    this.insertStmt = db.prepare(`
      INSERT INTO backlink (team_id, target_channel, target_thread_ts, linked_ts, kind,
        source_channel, source_ts, source_thread_ts, source_channel_name, user_id, user_name,
        snippet, permalink, first_seen_at, last_seen_at, gone_at)
      VALUES (:teamId, :targetChannel, :targetThreadTs, :linkedTs, :kind,
        :sourceChannel, :sourceTs, :sourceThreadTs, :sourceChannelName, :userId, :userName,
        :snippet, :permalink, :now, :now, NULL)
      ON CONFLICT DO NOTHING`);
    this.refreshStmt = db.prepare(`
      UPDATE backlink SET
        source_thread_ts = :sourceThreadTs,
        source_channel_name = :sourceChannelName,
        user_name = coalesce(:userName, user_name),
        snippet = :snippet,
        permalink = :permalink,
        last_seen_at = :now,
        gone_at = NULL
      WHERE team_id = :teamId AND target_channel = :targetChannel AND target_thread_ts = :targetThreadTs
        AND linked_ts = :linkedTs AND source_channel = :sourceChannel AND source_ts = :sourceTs`);
    this.refreshStmt.setAllowUnknownNamedParameters(true);
    this.forThreadStmt = db.prepare(`
      SELECT * FROM backlink
      WHERE team_id = ? AND target_channel = ? AND target_thread_ts = ? AND gone_at IS NULL
      ORDER BY source_ts`);
    this.liveForThreadStmt = db.prepare(`
      SELECT source_channel, source_ts, linked_ts, first_seen_at FROM backlink
      WHERE team_id = ? AND target_channel = ? AND target_thread_ts = ? AND gone_at IS NULL`);
    this.markGoneStmt = db.prepare(`
      UPDATE backlink SET gone_at = :now
      WHERE team_id = :teamId AND target_channel = :channel AND target_thread_ts = :threadTs
        AND linked_ts = :linkedTs AND source_channel = :sourceChannel AND source_ts = :sourceTs`);
  }

  // Returns how many rows were new.
  upsert(rows, now = Math.floor(Date.now() / 1000)) {
    let added = 0;
    this.db.exec('BEGIN');
    try {
      for (const r of rows) {
        const p = { ...r, now };
        if (this.insertStmt.run(p).changes) added++;
        else this.refreshStmt.run(p);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return added;
  }

  forThread(teamId, channel, threadTs) {
    return this.forThreadStmt.all(teamId, channel, threadTs);
  }

  // `seen` holds rows a complete live search returned for this thread.
  // Stored rows missing from it, whose message is older than a day, get gone_at.
  reconcile(teamId, channel, threadTs, seen, now = Math.floor(Date.now() / 1000)) {
    const keep = new Set(seen.map(r => `${r.sourceChannel}/${r.sourceTs}/${r.linkedTs}`));
    let gone = 0;
    for (const r of this.liveForThreadStmt.all(teamId, channel, threadTs)) {
      if (keep.has(`${r.source_channel}/${r.source_ts}/${r.linked_ts}`)) continue;
      if (Number(r.source_ts) > now - DAY) continue;
      this.markGoneStmt.run({ now, teamId, channel, threadTs, linkedTs: r.linked_ts,
        sourceChannel: r.source_channel, sourceTs: r.source_ts });
      gone++;
    }
    return gone;
  }

  counts() {
    return this.db.prepare(`
      SELECT count(*) AS backlinks,
             count(DISTINCT team_id || target_channel || target_thread_ts) AS threads
      FROM backlink WHERE gone_at IS NULL`).get();
  }

  crawlState(teamId) {
    return this.db.prepare('SELECT * FROM crawl_state WHERE team_id = ?').get(teamId)
      ?? { team_id: teamId, backfill_end: null, backfill_floor: null, backfill_done: 0, last_incremental_at: null };
  }

  saveCrawlState(s) {
    this.db.prepare(`
      INSERT INTO crawl_state (team_id, backfill_end, backfill_floor, backfill_done, last_incremental_at)
      VALUES (:team_id, :backfill_end, :backfill_floor, :backfill_done, :last_incremental_at)
      ON CONFLICT (team_id) DO UPDATE SET backfill_end = excluded.backfill_end,
        backfill_floor = excluded.backfill_floor, backfill_done = excluded.backfill_done,
        last_incremental_at = excluded.last_incremental_at`).run(s);
  }

  close() { this.db.close(); }
}
