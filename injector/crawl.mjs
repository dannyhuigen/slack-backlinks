import { rowsFromMatch } from './links.mjs';

const DAY_MS = 86400_000;
const QUERY = 'slack.com/archives';
const MAX_PAGES = 100;           // search.messages stops paging at 100 pages
const MIN_INTERVAL_MS = 3200;    // search.messages is Tier 2 (~20/min)
const WINDOW_DAYS = 30;
const THREAD_CACHE_MS = 5 * 60_000;

const day = ms => new Date(ms).toLocaleDateString('sv-SE'); // YYYY-MM-DD, local time
const dayMs = s => new Date(`${s}T00:00:00`).getTime();
const sleep = ms => new Promise(r => setTimeout(r, ms));

// One search request at a time, spaced for the rate limit; thread lookups jump the queue.
class SearchQueue {
  constructor(api) {
    this.api = api;
    this.high = [];
    this.low = [];
    this.running = false;
    this.lastAt = 0;
  }

  search(params, priority = 'low') {
    return new Promise((resolve, reject) => {
      (priority === 'high' ? this.high : this.low).push({ params, resolve, reject });
      this.#pump();
    });
  }

  async #pump() {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const job = this.high.shift() ?? this.low.shift();
        if (!job) break;
        await sleep(Math.max(0, this.lastAt + MIN_INTERVAL_MS - Date.now()));
        try {
          job.resolve(await this.#call(job.params));
        } catch (e) {
          job.reject(e);
        }
      }
    } finally {
      this.running = false;
    }
  }

  async #call(params) {
    for (let attempt = 0; ; attempt++) {
      this.lastAt = Date.now();
      const res = await this.api()('search.messages', {
        count: 100, sort: 'timestamp', sort_dir: 'desc', highlight: false, ...params,
      });
      if (res.ok) return res.messages;
      if (res.error === 'ratelimited' && attempt < 5) {
        await sleep((res.retryAfter ?? 30) * 1000);
        continue;
      }
      throw new Error(`search.messages: ${res.error ?? 'unknown error'}`);
    }
  }
}

export class Crawler {
  // api: () => (method, params) => Promise<slack response>; team: {id, domain}
  constructor({ db, team, api, report, log }) {
    this.db = db;
    this.team = team;
    this.queue = new SearchQueue(api);
    this.report = report;
    this.log = log;
    this.busy = null;
    this.threadCache = new Map();
    this.progress = { state: 'idle' };
  }

  #setProgress(p) {
    this.progress = { ...this.progress, ...p };
    this.report(this.progress);
  }

  #ingest(matches) {
    const rows = matches.flatMap(m => rowsFromMatch(m, this.team));
    return { rows, added: rows.length ? this.db.upsert(rows) : 0 };
  }

  // Walks every page of one query. Returns null when the query has more than MAX_PAGES pages
  // (caller should split it) unless `force` is set.
  async #walk(query, { force = false, onPage } = {}) {
    const first = await this.queue.search({ query, page: 1 });
    const pages = first.paging?.pages ?? 0;
    if (pages > MAX_PAGES && !force) return null;
    let added = 0;
    const handle = msgs => {
      const r = this.#ingest(msgs.matches ?? []);
      added += r.added;
      onPage?.(msgs.matches?.length ?? 0);
    };
    handle(first);
    for (let page = 2; page <= Math.min(pages, MAX_PAGES); page++) {
      handle(await this.queue.search({ query, page }));
    }
    return { added, total: first.total ?? 0 };
  }

  // Messages on days [start, end).
  async #crawlWindow(start, end, onPage) {
    const query = `${QUERY} after:${day(dayMs(start) - DAY_MS)} before:${end}`;
    const days = Math.round((dayMs(end) - dayMs(start)) / DAY_MS);
    const res = await this.#walk(query, { force: days <= 1, onPage });
    if (res) return res.added;
    const mid = day(dayMs(start) + Math.floor(days / 2) * DAY_MS);
    return (await this.#crawlWindow(mid, end, onPage)) + (await this.#crawlWindow(start, mid, onPage));
  }

  async #backfill() {
    let s = this.db.crawlState(this.team.id);
    if (s.backfill_done) return;
    if (!s.backfill_floor) {
      const oldest = await this.queue.search({ query: QUERY, page: 1, count: 1, sort_dir: 'asc' });
      const first = oldest.matches?.[0];
      if (!first) {
        this.db.saveCrawlState({ ...s, backfill_done: 1 });
        return;
      }
      s = { ...s, backfill_floor: day(Number(first.ts) * 1000), backfill_end: day(Date.now() + DAY_MS),
        last_incremental_at: s.last_incremental_at ?? Math.floor(Date.now() / 1000) };
      this.db.saveCrawlState(s);
    }
    const total = (await this.queue.search({ query: QUERY, page: 1, count: 1 })).total ?? 0;
    const remaining = (await this.queue.search({ query: `${QUERY} before:${s.backfill_end}`, page: 1, count: 1 })).total ?? 0;
    let done = total - remaining;
    this.#setProgress({ state: 'backfill', done, total, floor: s.backfill_floor });

    while (s.backfill_end > s.backfill_floor) {
      const start = [day(dayMs(s.backfill_end) - WINDOW_DAYS * DAY_MS), s.backfill_floor].sort().at(-1);
      const added = await this.#crawlWindow(start, s.backfill_end, n => {
        done += n;
        this.#setProgress({ done });
      });
      s = { ...s, backfill_end: start };
      this.db.saveCrawlState(s);
      this.log(`backfill window ${start}: +${added}`);
      this.#setProgress({ at: start, lastAdded: (this.progress.lastAdded ?? 0) + added });
    }
    this.db.saveCrawlState({ ...s, backfill_done: 1 });
  }

  async #incremental() {
    const s = this.db.crawlState(this.team.id);
    if (!s.last_incremental_at) return;
    const startedAt = Math.floor(Date.now() / 1000);
    this.#setProgress({ state: 'incremental' });
    // after: is exclusive; two days back gives at least a full day of overlap.
    const res = await this.#walk(`${QUERY} after:${day(s.last_incremental_at * 1000 - 2 * DAY_MS)}`, { force: true });
    this.db.saveCrawlState({ ...this.db.crawlState(this.team.id), last_incremental_at: startedAt });
    this.#setProgress({ lastAt: startedAt, lastAdded: res.added });
  }

  // Incremental first (cheap, fresh), then continue backfill. Concurrent calls share one run.
  run() {
    this.busy ??= (async () => {
      try {
        await this.#incremental();
        await this.#backfill();
        this.#setProgress({ state: 'idle', error: null });
      } catch (e) {
        this.log(`crawl failed: ${e.stack ?? e}`);
        this.#setProgress({ state: 'idle', error: String(e.message ?? e) });
      } finally {
        this.busy = null;
      }
    })();
    return this.busy;
  }

  // Live lookup for one thread: stored rows now, fresh rows after search.
  async thread(channel, threadTs, { force = false, onStored } = {}) {
    onStored?.(this.db.forThread(this.team.id, channel, threadTs));
    const key = `${channel}/${threadTs}`;
    const cached = this.threadCache.get(key);
    if (!force && cached && Date.now() - cached < THREAD_CACHE_MS) return this.db.forThread(this.team.id, channel, threadTs);

    const queries = [`p${threadTs.replace('.', '')}`, threadTs];
    const seen = [];
    for (const query of queries) {
      for (let page = 1, pages = 1; page <= Math.min(pages, 5); page++) {
        const msgs = await this.queue.search({ query, page }, 'high');
        pages = msgs.paging?.pages ?? 0;
        const { rows } = this.#ingest(msgs.matches ?? []);
        seen.push(...rows.filter(r => r.targetChannel === channel && r.targetThreadTs === threadTs));
        if (page === 5 && pages > 5) return this.db.forThread(this.team.id, channel, threadTs); // incomplete: no reconcile
      }
    }
    this.db.reconcile(this.team.id, channel, threadTs, seen);
    this.threadCache.set(key, Date.now());
    return this.db.forThread(this.team.id, channel, threadTs);
  }
}
