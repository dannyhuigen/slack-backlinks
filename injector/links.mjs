// Turns Slack search matches into backlink rows.

const LINK_RE = /https:\/\/([a-z0-9-]+(?:\.enterprise)?)\.slack\.com\/archives\/([CDG][A-Z0-9]+)\/p(\d{10})(\d{6})(\?[^\s|>]*)?/gi;

const toTs = (secs, micros) => `${secs}.${micros}`;

// Every Slack message link in `text` that points into workspace `domain`.
export function parseLinks(text, domain) {
  const out = [];
  for (const m of String(text ?? '').matchAll(LINK_RE)) {
    if (m[1].toLowerCase() !== domain.toLowerCase()) continue;
    const ts = toTs(m[3], m[4]);
    const query = new URLSearchParams((m[5] ?? '').replace(/&amp;/g, '&').slice(1));
    const threadTs = query.get('thread_ts');
    const targetThreadTs = threadTs && /^\d{10}\.\d{6}$/.test(threadTs) ? threadTs : ts;
    out.push({
      channel: m[2],
      linkedTs: ts,
      threadTs: targetThreadTs,
      kind: targetThreadTs === ts ? 'root' : 'reply',
    });
  }
  return out;
}

// Channel, ts and thread ts of the message a search match is.
export function sourceOf(match) {
  const ts = match.ts;
  let threadTs = null;
  try {
    const t = new URL(match.permalink).searchParams.get('thread_ts');
    if (t && t !== ts) threadTs = t;
  } catch {}
  return { channel: match.channel?.id, ts, threadTs };
}

export function channelLabel(channel) {
  if (!channel) return '';
  if (channel.is_im) return 'DM';
  if (channel.is_mpim) return 'group DM';
  return channel.name ? `#${channel.name}` : channel.id;
}

// Slack mrkdwn to plain text, capped.
export function snippetOf(text, max = 200) {
  const plain = String(text ?? '')
    .replace(/<@([A-Z0-9]+)(?:\|([^>]+))?>/g, (_, id, name) => `@${name ?? 'user'}`)
    .replace(/<#([A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id, name) => `#${name || 'channel'}`)
    .replace(/<!(here|channel|everyone)[^>]*>/g, '@$1')
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]+))?>/g, (_, name) => name ?? '@group')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<(https?:[^>]+)>/g, (_, url) => (/slack\.com\/archives\//.test(url) ? '🔗' : url))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

// One row per (target thread, linked message) a search match links to.
// Links from inside the target thread itself are dropped.
export function rowsFromMatch(match, team) {
  const parts = [match.text];
  for (const a of match.attachments ?? []) parts.push(a.from_url, a.original_url, a.title_link, a.text);
  const links = parseLinks(parts.filter(Boolean).join('\n'), team.domain);
  const src = sourceOf(match);
  if (!src.channel || !src.ts) return [];

  const rows = new Map();
  for (const l of links) {
    const selfLink = src.channel === l.channel && (src.ts === l.threadTs || src.threadTs === l.threadTs);
    if (selfLink) continue;
    const key = `${l.channel}/${l.threadTs}/${l.linkedTs}`;
    rows.set(key, {
      teamId: team.id,
      targetChannel: l.channel,
      targetThreadTs: l.threadTs,
      linkedTs: l.linkedTs,
      kind: l.kind,
      sourceChannel: src.channel,
      sourceTs: src.ts,
      sourceThreadTs: src.threadTs,
      sourceChannelName: channelLabel(match.channel),
      userId: match.user ?? match.bot_id ?? null,
      userName: match.username ?? null,
      snippet: snippetOf(match.text),
      permalink: match.permalink ?? null,
    });
  }
  return [...rows.values()];
}
