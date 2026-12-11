import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLinks, rowsFromMatch, snippetOf } from '../injector/links.mjs';

const team = { id: 'T1', domain: 'acme' };

test('root link', () => {
  assert.deepEqual(parseLinks('see <https://acme.slack.com/archives/C111/p1700000000123456>', 'acme'), [
    { channel: 'C111', linkedTs: '1700000000.123456', threadTs: '1700000000.123456', kind: 'root' },
  ]);
});

test('reply link carries thread_ts, html-escaped ampersand', () => {
  const t = '<https://acme.slack.com/archives/C111/p1700000099000001?thread_ts=1700000000.123456&amp;cid=C111|here>';
  assert.deepEqual(parseLinks(t, 'acme'), [
    { channel: 'C111', linkedTs: '1700000099.000001', threadTs: '1700000000.123456', kind: 'reply' },
  ]);
});

test('root link with thread_ts equal to itself stays root', () => {
  const t = 'https://acme.slack.com/archives/C111/p1700000000123456?thread_ts=1700000000.123456&cid=C111';
  assert.equal(parseLinks(t, 'acme')[0].kind, 'root');
});

test('other workspaces ignored', () => {
  assert.deepEqual(parseLinks('https://other.slack.com/archives/C111/p1700000000123456', 'acme'), []);
});

test('rowsFromMatch drops links from inside the same thread', () => {
  const link = 'https://acme.slack.com/archives/C111/p1700000000123456';
  const inThread = { channel: { id: 'C111', name: 'dev' }, ts: '1700000100.000000', text: link,
    permalink: 'https://acme.slack.com/archives/C111/p1700000100000000?thread_ts=1700000000.123456' };
  assert.deepEqual(rowsFromMatch(inThread, team), []);
  const elsewhere = { channel: { id: 'C222', name: 'ops' }, ts: '1700000200.000000', text: `see <${link}>`,
    user: 'U1', username: 'alice', permalink: 'https://acme.slack.com/archives/C222/p1700000200000000' };
  const [row] = rowsFromMatch(elsewhere, team);
  assert.equal(row.targetChannel, 'C111');
  assert.equal(row.sourceChannel, 'C222');
  assert.equal(row.sourceThreadTs, null);
  assert.equal(row.sourceChannelName, '#ops');
  assert.equal(row.snippet, 'see 🔗');
});

test('forward attachment from_url counts', () => {
  const m = { channel: { id: 'D1', is_im: true }, ts: '1700000300.000000', text: '',
    attachments: [{ from_url: 'https://acme.slack.com/archives/C111/p1700000000123456', text: 'orig' }],
    permalink: 'https://acme.slack.com/archives/D1/p1700000300000000' };
  const [row] = rowsFromMatch(m, team);
  assert.equal(row.sourceChannelName, 'DM');
  assert.equal(row.targetThreadTs, '1700000000.123456');
});

test('snippet strips markup and caps length', () => {
  assert.equal(snippetOf('hi <@U1|bob> in <#C1|dev> &amp; <https://x.io|docs>'), 'hi @bob in #dev & docs');
  assert.equal(snippetOf('a'.repeat(300)).length, 200);
});
