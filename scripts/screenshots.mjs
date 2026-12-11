// Renders docs/demo (real page/backlinks.js, invented data) and saves README screenshots
// to docs/screenshots/. Needs Google Chrome.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PipeCdp } from '../injector/cdp.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const out = path.join(root, 'docs/screenshots');
fs.mkdirSync(out, { recursive: true });

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const file = url.pathname === '/page/backlinks.js'
    ? path.join(root, 'page/backlinks.js')
    : path.join(root, 'docs/demo/index.html');
  res.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'text/html');
  res.end(fs.readFileSync(file));
}).listen(0, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}/client/T0DEMO/`;

const shots = [
  { name: 'thread.png', query: '' },
  { name: 'root-links-only.png', query: '?reply=off' },
  { name: 'collapsed.png', query: '?collapsed=1' },
];
for (const s of shots) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sbl-shot-'));
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`,
    '--hide-scrollbars', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const cdp = new PipeCdp(chrome.stdio[3], chrome.stdio[4]);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 520, height: 1400, deviceScaleFactor: 2, mobile: false }, sessionId);
  await cdp.send('Page.navigate', { url: base + s.query }, sessionId);
  await new Promise(r => setTimeout(r, 2500));
  const { result } = await cdp.send('Runtime.evaluate', {
    expression: "Math.ceil(document.querySelector('.pane').getBoundingClientRect().bottom) + 16", returnByValue: true,
  }, sessionId);
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png', clip: { x: 0, y: 0, width: 520, height: result.value, scale: 1 },
  }, sessionId);
  fs.writeFileSync(path.join(out, s.name), Buffer.from(data, 'base64'));
  chrome.kill();
  await new Promise(r => chrome.once('exit', r));
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  console.log(`saved docs/screenshots/${s.name}`);
}
server.close();
