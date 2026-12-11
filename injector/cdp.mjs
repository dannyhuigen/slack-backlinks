import { EventEmitter } from 'node:events';

// Chrome DevTools Protocol over --remote-debugging-pipe (fd 3 = to browser, fd 4 = from browser),
// NUL-delimited JSON, flattened sessions.
export class PipeCdp extends EventEmitter {
  constructor(toBrowser, fromBrowser) {
    super();
    this.out = toBrowser;
    this.nextId = 1;
    this.pending = new Map();
    let buf = '';
    fromBrowser.setEncoding('utf8');
    fromBrowser.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\0')) >= 0) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        this.#dispatch(msg);
      }
    });
    fromBrowser.on('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('CDP pipe closed'));
      this.pending.clear();
      this.emit('close');
    });
  }

  #dispatch(msg) {
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { cdp: msg.error }));
      else p.resolve(msg.result);
      return;
    }
    this.emit('event', msg.method, msg.params, msg.sessionId);
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.out.write(JSON.stringify(msg) + '\0');
    });
  }
}
