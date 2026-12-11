// Injected into app.slack.com pages by injector/main.mjs (main world, every load).
(() => {
  if (window.__sbl || !location.pathname.startsWith('/client/')) return;

  const send = msg => { try { window.__sblSend(JSON.stringify(msg)); } catch {} };
  const log = text => send({ type: 'log', text });

  function teamConfig() {
    const id = location.pathname.split('/')[2];
    const cfg = JSON.parse(localStorage.getItem('localConfig_v2') ?? '{}');
    const t = cfg.teams?.[id];
    if (!t) return null;
    return { id, domain: t.domain, url: t.url, token: t.token };
  }

  // Calls the Slack Web API with the page's own session (xoxc token + d cookie).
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

  const listeners = new Set();
  const recv = msg => { for (const fn of listeners) { try { fn(msg); } catch (e) { log(`recv: ${e.stack}`); } } };

  window.__sbl = { api, recv, listeners, send, log };

  // Wait for the client to have its config, then say hello.
  const hello = setInterval(() => {
    const team = teamConfig();
    if (!team?.token) return;
    clearInterval(hello);
    send({ type: 'hello', team: { id: team.id, domain: team.domain } });
  }, 1000);
})();
