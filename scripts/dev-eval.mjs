// Dev only: evaluate JS in the injected Slack page. Needs the injector started with SBL_DEV_EVAL=1.
// Usage: node scripts/dev-eval.mjs 'document.title'   or   node scripts/dev-eval.mjs - < file.js
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const sock = path.join(os.homedir(), 'Library/Application Support/SlackBacklinks/dev-eval.sock');
const src = process.argv[2] === '-' ? fs.readFileSync(0, 'utf8') : process.argv.slice(2).join(' ');
const c = net.connect(sock, () => c.end(src));
c.pipe(process.stdout);
