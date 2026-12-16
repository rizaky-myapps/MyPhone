/**
 * Client minimal du protocole DevTools de Chrome (celui du débogueur de FiveM),
 * sur le WebSocket natif de Node 22.
 */
export class Cdp {
  #ws;
  #nextId = 0;
  #pending = new Map();
  #handlers = new Map();

  /** Se résout quand la connexion est fermée, quelle qu'en soit la raison. */
  closed;

  static connect(url, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('délai de connexion dépassé'));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new Cdp(ws));
      }, { once: true });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('connexion refusée'));
      }, { once: true });
    });
  }

  constructor(ws) {
    this.#ws = ws;
    this.closed = new Promise((resolve) => {
      ws.addEventListener('close', () => {
        for (const { reject } of this.#pending.values()) reject(new Error('connexion fermée'));
        this.#pending.clear();
        resolve();
      });
    });
    ws.addEventListener('message', (event) => this.#onMessage(event.data));
  }

  #onMessage(raw) {
    const msg = JSON.parse(raw);
    if (msg.id !== undefined) {
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      this.#pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message));
      else pending.resolve(msg.result);
      return;
    }
    for (const handler of this.#handlers.get(msg.method) ?? []) handler(msg.params);
  }

  send(method, params = {}) {
    if (this.#ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('connexion fermée'));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, handler) {
    if (!this.#handlers.has(method)) this.#handlers.set(method, []);
    this.#handlers.get(method).push(handler);
  }

  close() {
    this.#ws.close();
  }
}
