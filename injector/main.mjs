// Launches Slack in its own profile with CDP over a pipe, injects page/backlinks.js,
// owns the backlink DB and crawl, and reports status as JSON lines on stdout.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { PipeCdp } from './cdp.mjs';
import { openDb } from './db.mjs';
import { Crawler } from './crawl.mjs';

const SLACK_BIN = '/Applications/Slack.app/Contents/MacOS/Slack';
const DATA = path.join(os.homedir(), 'Library/Application Support/SlackBacklinks');
const PROFILE = path.join(DATA, 'profile');
const LOGS = path.join(DATA, 'logs');
const DB_FILE = path.join(DATA, 'backlinks.sqlite');
const PAGE_JS = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../page/backlinks.js'), 'utf8');
const CRAWL_EVERY_MS = 15 * 60_000;

fs.mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
fs.mkdirSync(LOGS, { recursive: true, mode: 0o700 });
fs.chmodSync(DATA, 0o700);

const logStream = fs.createWriteStream(path.join(LOGS, 'injector.log'), { flags: 'a', mode: 0o600 });
const log = msg => logStream.write(`${new Date().toISOString()} ${msg}\n`);

// ---- status -> stdout -------------------------------------------------------
const status = {
  slack: 'starting', injected: false, uiHook: 'unknown', slackVersion: null,
  crawl: { state: 'idle' }, db: { backlinks: 0, threads: 0 }, error: null,
};
let lastLine = '';
function report(patch = {}) {
  Object.assign(status, patch);
  const line = JSON.stringify({ type: 'status', ...status });
  if (line === lastLine) return;
  lastLine = line;
  process.stdout.write(line + '\n');
}

const db = openDb(DB_FILE);
const refreshCounts = () => report({ db: { ...db.counts() } });
refreshCounts();

// ---- Slack process ----------------------------------------------------------
// A Slack left over from a crashed injector would hold the profile lock; the new launch would hand off to it.
try {
  execFileSync('pkill', ['-f', '--', `--user-data-dir=${PROFILE}`], { stdio: 'ignore' });
  log('killed stale Slack on our profile');
  await new Promise(r => setTimeout(r, 1500));
} catch {}

const slackLog = fs.openSync(path.join(LOGS, 'slack.log'), 'a', 0o600);
const slack = spawn(SLACK_BIN, ['--remote-debugging-pipe', `--user-data-dir=${PROFILE}`], {
  stdio: ['ignore', slackLog, slackLog, 'pipe', 'pipe'],
});
log(`spawned Slack pid ${slack.pid}`);

let shuttingDown = false;
slack.on('exit', (code, signal) => {
  log(`Slack exited code=${code} signal=${signal}`);
  report({ slack: 'not_running', injected: false });
  shutdown(0);
});

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (slack.exitCode === null) slack.kill('SIGTERM');
  try { db.close(); } catch {}
  logStream.end(() => process.exit(code));
  setTimeout(() => process.exit(code), 3000).unref();
}
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('uncaughtException', e => { log(`uncaught: ${e.stack}`); report({ error: String(e.message) }); shutdown(1); });

// ---- CDP ----------------------------------------------------------------------
const cdp = new PipeCdp(slack.stdio[3], slack.stdio[4]);
const sessions = new Map(); // sessionId -> { targetId, team }
const attached = new Set(); // targetIds

const isSlackPage = info => info.type === 'page' && /^https:\/\/app\.slack\.com\//.test(info.url);

async function attach(info) {
  if (attached.has(info.targetId) || !isSlackPage(info)) return;
  attached.add(info.targetId);
  try {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: info.targetId, flatten: true });
    sessions.set(sessionId, { targetId: info.targetId, team: null });
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_JS }, sessionId);
    await inject(sessionId);
    log(`attached ${info.url}`);
  } catch (e) {
    attached.delete(info.targetId);
    log(`attach failed: ${e.message}`);
  }
}

// The page script is idempotent (guards on window.__sbl), so re-running it is safe. Besides
// addScriptToEvaluateOnNewDocument, it runs on attach, on every load event and every 30s, which
// covers attaching in the middle of a navigation.
// Bindings can be lost when attaching mid-navigation, so each inject re-adds it first.
const inject = async sessionId => {
  try {
    await cdp.send('Runtime.addBinding', { name: '__sblSend' }, sessionId).catch(() => {});
    await cdp.send('Runtime.evaluate', { expression: PAGE_JS }, sessionId);
  } catch (e) {
    log(`inject failed: ${e.message}`);
  }
};
setInterval(() => { for (const sid of sessions.keys()) inject(sid); }, 30_000).unref();

cdp.on('event', (method, params, sessionId) => {
  if (process.env.SBL_DEV_EVAL && method.startsWith('Target.')) log(`${method} ${JSON.stringify(params).slice(0, 300)}`);
  switch (method) {
    case 'Target.targetCreated':
    case 'Target.targetInfoChanged':
      attach(params.targetInfo);
      break;
    case 'Target.detachedFromTarget':
      attached.delete(sessions.get(params.sessionId)?.targetId);
      sessions.delete(params.sessionId);
      if (![...sessions.values()].some(s => s.team)) report({ injected: false });
      break;
    case 'Page.domContentEventFired':
    case 'Page.loadEventFired':
      if (sessions.has(sessionId)) inject(sessionId);
      break;
    case 'Runtime.bindingCalled':
      if (params.name === '__sblSend') onPageMessage(sessionId, params.payload);
      break;
  }
});
cdp.on('close', () => log('CDP pipe closed'));

const ver = await cdp.send('Browser.getVersion').catch(() => null);
report({ slack: 'running', slackVersion: ver?.userAgent?.match(/Slack\/([\d.]+)/)?.[1] ?? null });
await cdp.send('Target.setDiscoverTargets', { discover: true });

// ---- page bridge ------------------------------------------------------------
const toPage = (sessionId, msg) =>
  cdp.send('Runtime.evaluate', { expression: `window.__sbl && window.__sbl.recv(${JSON.stringify(msg)})` }, sessionId)
    .catch(e => log(`toPage failed: ${e.message}`));

function pageApi(teamId) {
  return () => {
    const sid = [...sessions].find(([, s]) => s.team?.id === teamId)?.[0];
    if (!sid) return async () => { throw new Error('no Slack page attached'); };
    return async (method, params) => {
      const r = await cdp.send('Runtime.evaluate', {
        expression: `window.__sbl.api(${JSON.stringify(method)}, ${JSON.stringify(params)})`,
        awaitPromise: true, returnByValue: true,
      }, sid);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'page api failed');
      return r.result.value;
    };
  };
}

const crawlers = new Map(); // teamId -> Crawler
function crawlerFor(team) {
  let c = crawlers.get(team.id);
  if (!c) {
    c = new Crawler({
      db, team, api: pageApi(team.id), log,
      report: crawl => { report({ crawl: { ...crawl } }); refreshCounts(); },
    });
    crawlers.set(team.id, c);
    c.run();
  }
  return c;
}
setInterval(() => { for (const c of crawlers.values()) c.run(); }, CRAWL_EVERY_MS).unref();

const toRow = r => ({
  channel: r.source_channel, ts: r.source_ts, threadTs: r.source_thread_ts, linkedTs: r.linked_ts, kind: r.kind,
  channelName: r.source_channel_name, userId: r.user_id, userName: r.user_name, snippet: r.snippet, permalink: r.permalink,
});

async function onPageMessage(sessionId, payload) {
  let msg;
  try { msg = JSON.parse(payload); } catch { return; }
  const session = sessions.get(sessionId);
  if (!session) return;
  switch (msg.type) {
    case 'hello':
      session.team = msg.team; // { id, domain }
      log(`page hello team=${msg.team?.id} domain=${msg.team?.domain}`);
      report({ injected: true, error: null });
      if (msg.team?.id && msg.team?.domain) crawlerFor(msg.team);
      break;
    case 'uiHook':
      report({ uiHook: msg.ok ? 'ok' : 'broken' });
      break;
    case 'thread': {
      if (!session.team) return;
      const c = crawlerFor(session.team);
      const send = (rows, final) => toPage(sessionId, {
        type: 'backlinks', channel: msg.channel, threadTs: msg.threadTs, final, rows: rows.map(toRow),
      });
      try {
        const rows = await c.thread(msg.channel, msg.threadTs, { force: !!msg.force, onStored: rows => send(rows, false) });
        log(`thread ${msg.channel}/${msg.threadTs}: ${rows.length} backlinks`);
        send(rows, true);
        refreshCounts();
      } catch (e) {
        log(`thread lookup failed: ${e.message}`);
        toPage(sessionId, { type: 'error', channel: msg.channel, threadTs: msg.threadTs, error: e.message });
      }
      break;
    }
    case 'log':
      log(`page: ${String(msg.text).slice(0, 500)}`);
      break;
  }
}

// ---- commands from the menu bar app (stdin JSON lines) -----------------------
readline.createInterface({ input: process.stdin }).on('line', line => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  if (cmd.cmd === 'crawl') for (const c of crawlers.values()) c.run();
  if (cmd.cmd === 'quit') shutdown(0);
});

// ---- dev only: evaluate JS in the page over a user-only unix socket ------------
if (process.env.SBL_DEV_EVAL) {
  const sock = path.join(DATA, 'dev-eval.sock');
  try { fs.unlinkSync(sock); } catch {}
  net.createServer({ allowHalfOpen: true }, conn => {
    let src = '';
    conn.on('data', d => { src += d; });
    conn.on('end', async () => {
      const sid = [...sessions.keys()][0];
      if (!sid) return conn.end('no session\n');
      if (src.startsWith('!screenshot ')) {
        const r = await cdp.send('Page.captureScreenshot', { format: 'png' }, sid).catch(e => ({ error: e.message }));
        if (r.data) fs.writeFileSync(src.slice(12).trim(), Buffer.from(r.data, 'base64'));
        return conn.end((r.error ?? 'saved') + '\n');
      }
      const r = await cdp.send('Runtime.evaluate', { expression: src, awaitPromise: true, returnByValue: true }, sid)
        .catch(e => ({ error: e.message }));
      conn.end(JSON.stringify(r.result?.value ?? r.exceptionDetails ?? r, null, 1) + '\n');
    });
  }).listen(sock, () => fs.chmodSync(sock, 0o600));
  log('dev eval socket open');
}
