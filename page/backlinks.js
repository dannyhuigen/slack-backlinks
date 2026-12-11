// Injected into app.slack.com pages by injector/main.mjs (main world, every load).
(() => {
  if (window.__sbl || !location.pathname.startsWith('/client/')) return;

  // The CDP binding can appear after this script runs; queue until it does.
  const outbox = [];
  const flush = () => {
    if (typeof window.__sblSend !== 'function') return false;
    while (outbox.length) window.__sblSend(outbox.shift());
    return true;
  };
  const send = msg => { outbox.push(JSON.stringify(msg)); flush(); };
  const log = text => send({ type: 'log', text });

  function teamConfig() {
    const id = location.pathname.split('/')[2];
    const cfg = JSON.parse(localStorage.getItem('localConfig_v2') ?? '{}');
    const t = cfg.teams?.[id];
    if (!t) return null;
    return { id, domain: t.domain, url: t.url, token: t.token };
  }

  // Calls the Slack Web API with the page's own session (xoxc token + d cookie), same origin.
  async function api(method, params = {}) {
    const team = teamConfig();
    if (!team?.token) return { ok: false, error: 'no_session' };
    const body = new FormData();
    body.append('token', team.token);
    for (const [k, v] of Object.entries(params)) body.append(k, String(v));
    const res = await fetch(`/api/${method}`, { method: 'POST', body, credentials: 'include' });
    if (res.status === 429) return { ok: false, error: 'ratelimited', retryAfter: Number(res.headers.get('retry-after')) || 30 };
    return res.json();
  }

  // ---- state ------------------------------------------------------------------
  const PREFS_KEY = 'sbl:prefs';
  const prefs = { root: true, reply: true, collapsed: false, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') };
  const savePrefs = () => localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));

  const RECHECK_MS = 5 * 60_000;
  const threads = new Map();   // "C/ts" -> { rows, final, error }
  const requested = new Map(); // "C/ts" -> ms
  const replyTs = new Map();   // "C/ts" -> Promise<string[]> (root + reply ts, ascending)

  function recv(msg) {
    if (msg.type === 'backlinks' || msg.type === 'error') {
      const key = `${msg.channel}/${msg.threadTs}`;
      const prev = threads.get(key) ?? { rows: [] };
      threads.set(key, msg.type === 'error'
        ? { ...prev, final: true, error: msg.error }
        : { rows: msg.rows, final: msg.final, error: null });
      schedule();
    }
  }

  window.__sbl = { api, recv, send, log, threads };

  // ---- DOM helpers --------------------------------------------------------------
  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (v === true) el.setAttribute(k, '');
      else if (v !== false && v != null) el.setAttribute(k, v);
    }
    for (const c of children.flat()) if (c != null) el.append(c);
    return el;
  }

  const SAFE_LINK = /^https:\/\/[a-z0-9-]+(\.enterprise)?\.slack\.com\/archives\//i;
  const year = new Date().getFullYear();
  function when(ts) {
    const d = new Date(Number(ts) * 1000);
    return d.toLocaleString('en-GB', {
      day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
      ...(d.getFullYear() !== year ? { year: 'numeric' } : {}),
    });
  }
  const cut = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s ?? '');
  const who = r => r.userName || 'Someone';
  const verb = r => (r.kind === 'reply' ? 'mentioned a reply' : 'mentioned this');
  const link = (r, ...children) => h('a', {
    class: 'c-link sbl-link', href: SAFE_LINK.test(r.permalink ?? '') ? r.permalink : null,
    target: '_blank', rel: 'noopener noreferrer',
  }, ...children);
  const stop = e => e.stopPropagation();

  const STYLE = `
  .sbl-top { margin: 6px 20px 8px; padding: 6px 10px; border: 1px solid rgba(127,127,127,.3); border-radius: 8px; font-size: 13px; }
  .sbl-head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
  .sbl-head button { background: none; border: 0; padding: 0; color: inherit; font: inherit; cursor: pointer; }
  .sbl-title { font-weight: 700; }
  .sbl-head label { display: flex; align-items: center; gap: 4px; opacity: .75; cursor: pointer; }
  .sbl-refresh { margin-left: auto; opacity: .7; }
  .sbl-list { margin: 6px 0 0; padding: 0; list-style: none; }
  .sbl-list li { padding: 2px 0; line-height: 1.4; }
  .sbl-meta { opacity: .7; }
  .sbl-divider { display: flex; align-items: center; gap: 8px; margin: 2px 20px 4px; font-size: 12px; opacity: .65; }
  .sbl-divider::before, .sbl-divider::after { content: ""; flex: 1; border-top: 1px dashed currentColor; opacity: .5; }
  .sbl-divider > span { max-width: 85%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sbl-divider a { color: inherit; }
  .sbl-muted { opacity: .6; font-style: italic; }
  `;
  function ensureStyle() {
    if (document.getElementById('sbl-style')) return;
    document.head.append(h('style', { id: 'sbl-style' }, STYLE));
  }

  // ---- finding threads on screen -------------------------------------------------
  // Thread list items, by element id. Each pattern yields [channel, root ts, item key];
  // item key is a message ts for message items.
  const ITEM_PATTERNS = [
    // side pane: "<channel>-<root ts>-thread-list-Thread_<item key>"
    [/^([CDG][A-Z0-9]+)-(\d{10}\.\d{6})-thread-list-Thread_(.+)$/, m => [m[1], m[2], m[3]]],
    // Threads view root: "threads_view_root-<channel>-<root ts>"
    [/^threads_view_root-([CDG][A-Z0-9]+)-(\d{10}\.\d{6})$/, m => [m[1], m[2], m[2]]],
    // Threads view reply: "threads_view_<channel>-<root ts>-<reply ts>"
    [/^threads_view_([CDG][A-Z0-9]+)-(\d{10}\.\d{6})-(\d{10}\.\d{6})$/, m => [m[1], m[2], m[3]]],
  ];
  function threadsOnScreen() {
    const found = new Map();
    for (const el of document.querySelectorAll('[id*="-thread-list-Thread_"], [id^="threads_view_"]')) {
      let hit = null;
      for (const [re, pick] of ITEM_PATTERNS) {
        const m = el.id.match(re);
        if (m) { hit = pick(m); break; }
      }
      if (!hit) continue;
      const [channel, ts, itemKey] = hit;
      const key = `${channel}/${ts}`;
      let t = found.get(key);
      if (!t) found.set(key, t = { key, channel, ts, items: new Map() });
      t.items.set(itemKey, el);
    }
    return [...found.values()];
  }

  function request(t, force = false) {
    const last = requested.get(t.key) ?? 0;
    if (!force && Date.now() - last < RECHECK_MS) return;
    requested.set(t.key, Date.now());
    send({ type: 'thread', channel: t.channel, threadTs: t.ts, force });
  }

  function repliesOf(t) {
    let p = replyTs.get(t.key);
    if (!p) {
      p = api('conversations.replies', { channel: t.channel, ts: t.ts, limit: 1000 })
        .then(r => (r.ok ? r.messages.map(m => m.ts) : [t.ts]))
        .catch(() => [t.ts])
        .then(list => { schedule(); return [...new Set([t.ts, ...list])].sort(); });
      p.done = false;
      p.then(list => { p.list = list; p.done = true; });
      replyTs.set(t.key, p);
    }
    return p.done ? p.list : null;
  }

  // ---- rendering ----------------------------------------------------------------
  function visibleRows(data) {
    return (data?.rows ?? []).filter(r => prefs[r.kind]);
  }

  function renderTop(t, data, rootItem) {
    const all = data?.rows ?? [];
    let top = rootItem.querySelector(':scope > .sbl-top');
    if (!all.length && !data?.error) { top?.remove(); return; }
    const rows = visibleRows(data);
    const sig = JSON.stringify([rows.map(r => r.channel + r.ts + r.linkedTs), all.length, prefs, data.final, data.error]);
    if (top?.dataset.sig === sig) return;

    const toggle = (k, label) => h('label', { onclick: stop },
      h('input', { type: 'checkbox', checked: prefs[k], onchange: e => { prefs[k] = e.target.checked; savePrefs(); schedule(); } }),
      label);
    const title = `Mentioned in ${rows.length} place${rows.length === 1 ? '' : 's'}`;
    const el = h('div', { class: 'sbl-top', onclick: stop, onkeydown: stop },
      h('div', { class: 'sbl-head' },
        h('button', { class: 'sbl-title', onclick: () => { prefs.collapsed = !prefs.collapsed; savePrefs(); schedule(); } },
          `${prefs.collapsed ? '▸' : '▾'} 🔗 ${title}`),
        toggle('root', 'Root links'),
        toggle('reply', 'Reply links'),
        h('button', { class: 'sbl-refresh', title: 'Refresh backlinks', onclick: () => request(t, true) }, data.final ? '↻' : '…')),
      data.error ? h('div', { class: 'sbl-muted' }, `Could not refresh: ${data.error}`) : null,
      prefs.collapsed ? null : h('ul', { class: 'sbl-list' }, rows.map(r => h('li', {},
        link(r, `${r.channelName || r.channel}`),
        h('span', { class: 'sbl-meta' }, ` · ${who(r)} · ${when(r.ts)}${r.kind === 'reply' ? ' · reply' : ''}: `),
        cut(r.snippet, 120)))));
    el.dataset.sig = sig;
    if (top) top.replaceWith(el); else rootItem.prepend(el);
  }

  function renderDividers(t, data) {
    const rows = visibleRows(data);
    const order = rows.length ? repliesOf(t) : [];
    const want = new Map(); // item key -> rows
    if (order) {
      for (const r of rows) {
        let anchor = order[0];
        for (const ts of order) { if (ts <= r.ts) anchor = ts; else break; }
        if (!want.has(anchor)) want.set(anchor, []);
        want.get(anchor).push(r);
      }
    }
    for (const [key, item] of t.items) {
      const mine = (want.get(key) ?? []).sort((a, b) => (a.ts < b.ts ? -1 : 1));
      const sig = JSON.stringify(mine.map(r => r.channel + r.ts + r.linkedTs));
      let box = item.querySelector(':scope > .sbl-dividers');
      if (!mine.length) { box?.remove(); continue; }
      if (box?.dataset.sig === sig) continue;
      const el = h('div', { class: 'sbl-dividers', onclick: stop },
        mine.map(r => h('div', { class: 'sbl-divider' },
          h('span', {}, link(r, `🔗 ${who(r)} ${verb(r)} in ${r.channelName || r.channel} · ${when(r.ts)}`),
            r.snippet ? `: "${cut(r.snippet, 80)}"` : ''))));
      el.dataset.sig = sig;
      if (box) box.replaceWith(el); else item.append(el);
    }
  }

  let hookState = null;
  let paneSeenAt = 0;
  function reportHook(ok) {
    if (hookState === ok) return;
    hookState = ok;
    send({ type: 'uiHook', ok });
  }

  function render() {
    ensureStyle();
    const onScreen = threadsOnScreen();
    for (const t of onScreen) {
      request(t);
      const data = threads.get(t.key);
      const root = t.items.get(t.ts);
      if (root) renderTop(t, data, root);
      renderDividers(t, data);
    }
    // A thread pane without recognisable items means Slack changed its DOM.
    if (onScreen.length) reportHook(true);
    else if (document.querySelector('[data-qa="threads_flexpane"]')) {
      paneSeenAt ||= Date.now();
      if (Date.now() - paneSeenAt > 3000) reportHook(false);
    } else paneSeenAt = 0;
  }

  let queued = false;
  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      try { render(); } catch (e) { log(`render: ${e.stack}`); }
    });
  }

  // Wait for the client to have its config, then say hello and start watching.
  const hello = setInterval(() => {
    const team = teamConfig();
    if (!team?.token || !document.body || !flush()) return;
    clearInterval(hello);
    send({ type: 'hello', team: { id: team.id, domain: team.domain } });
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    setInterval(schedule, 2000); // catches the pane-without-items case
    schedule();
  }, 1000);
})();
