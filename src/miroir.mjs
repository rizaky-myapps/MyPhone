import { EventEmitter } from 'node:events';
import { Cdp } from './cdp.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Touches spéciales : code clavier Windows attendu par Chrome. */
const SPECIAL_KEYS = {
  Enter: 13,
  Backspace: 8,
  Tab: 9,
  Escape: 27,
  ' ': 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
};

/**
 * Miroir de l'interface (NUI) de FiveM.
 *
 * N'exécute aucun code dans la page : il reçoit l'image affichée par l'interface
 * (diffusion d'écran du débogueur) et y envoie des clics et des touches simulés,
 * comme un bureau à distance.
 *
 * Événements émis :
 *   'etat'  { etat: 'recherche' | 'connecte' | 'absent', message }
 *   'image' { data (JPEG en base64) }
 */
export class NuiMirror extends EventEmitter {
  #host;
  #port;
  #targetFilter;
  #cdp = null;
  #watching = false;
  #screencasting = false;
  #viewport = { width: 1920, height: 1080 };
  #status = { etat: 'recherche', message: 'Recherche de FiveM…' };
  #lastImage = null;
  #lastScreencastAt = 0;
  #pollTimer = null;
  #nudgeTimers = [];

  constructor({ host = '127.0.0.1', port = 13172, targetFilter = null } = {}) {
    super();
    this.#host = host;
    this.#port = port;
    this.#targetFilter = targetFilter;
  }

  get status() {
    return this.#status;
  }

  get lastImage() {
    return this.#lastImage;
  }

  start() {
    this.#connectLoop();
  }

  /** Active la diffusion seulement quand quelqu'un regarde, pour ne pas charger le PC pour rien. */
  async setWatching(watching) {
    this.#watching = watching;
    if (!this.#cdp) return;
    if (watching) await this.#startCapture();
    else await this.#stopCapture();
  }

  #setStatus(etat, message) {
    if (this.#status.etat === etat && this.#status.message === message) return;
    this.#status = { etat, message };
    this.emit('etat', this.#status);
  }

  async #findTarget() {
    let targets;
    try {
      const response = await fetch(`http://${this.#host}:${this.#port}/json/list`);
      targets = await response.json();
    } catch {
      return null;
    }
    const pages = targets.filter((t) => t.type === 'page');
    if (this.#targetFilter) return pages.find((t) => t.url.includes(this.#targetFilter)) ?? null;
    return (
      pages.find((t) => /root\.html/i.test(t.url)) ??
      pages.find((t) => t.url.startsWith('nui://')) ??
      pages[0] ??
      null
    );
  }

  #debuggerUrl(target) {
    const url = new URL(target.webSocketDebuggerUrl ?? `ws://${this.#host}:${this.#port}/devtools/page/${target.id}`);
    url.hostname = this.#host;
    url.port = String(this.#port);
    return url.toString();
  }

  async #connectLoop() {
    for (;;) {
      const target = await this.#findTarget();
      if (!target) {
        this.#setStatus('absent', "FiveM n'est pas lancé, ou pas connecté à un serveur.");
        await sleep(3000);
        continue;
      }
      try {
        const cdp = await Cdp.connect(this.#debuggerUrl(target));
        this.#cdp = cdp;
        cdp.on('Page.screencastFrame', (frame) => this.#onScreencastFrame(frame));
        await cdp.send('Page.enable');
        await this.#refreshViewport();
        this.#setStatus('connecte', 'Connecté à FiveM.');
        if (this.#watching) await this.#startCapture();
        await cdp.closed;
      } catch {
        // La page a disparu ou le jeu s'est fermé : on recommence.
      }
      this.#cdp = null;
      this.#screencasting = false;
      this.#clearTimers();
      this.#setStatus('absent', 'Connexion à FiveM perdue, nouvelle tentative…');
      await sleep(2000);
    }
  }

  async #refreshViewport() {
    const metrics = await this.#cdp.send('Page.getLayoutMetrics');
    const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport;
    if (viewport?.clientWidth && viewport?.clientHeight) {
      this.#viewport = { width: viewport.clientWidth, height: viewport.clientHeight };
    }
  }

  async #startCapture() {
    if (this.#screencasting) return;
    this.#screencasting = true;
    await this.#cdp.send('Page.startScreencast', { format: 'jpeg', quality: 75, maxWidth: 2560, maxHeight: 1440 });
    await this.#capture();
    // Filet de sécurité : si la diffusion se tait (image fixe, ou non prise en charge),
    // on prend une capture par seconde. Une image identique n'est pas renvoyée.
    this.#pollTimer = setInterval(() => {
      if (Date.now() - this.#lastScreencastAt > 1000) this.#capture();
      this.#refreshViewport().catch(() => {});
    }, 1000);
  }

  async #stopCapture() {
    this.#clearTimers();
    if (!this.#screencasting) return;
    this.#screencasting = false;
    await this.#cdp?.send('Page.stopScreencast').catch(() => {});
  }

  #clearTimers() {
    clearInterval(this.#pollTimer);
    this.#pollTimer = null;
    this.#nudgeTimers.forEach(clearTimeout);
    this.#nudgeTimers = [];
  }

  #onScreencastFrame({ data, metadata, sessionId }) {
    this.#cdp?.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    this.#lastScreencastAt = Date.now();
    if (metadata?.deviceWidth && metadata?.deviceHeight) {
      this.#viewport = { width: metadata.deviceWidth, height: metadata.deviceHeight };
    }
    this.#publish(data);
  }

  async #capture() {
    if (!this.#cdp || !this.#screencasting) return;
    try {
      const { data } = await this.#cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 75 });
      this.#publish(data);
    } catch {
      // Page en cours de rechargement : la prochaine capture rattrapera.
    }
  }

  #publish(data) {
    if (data === this.#lastImage) return;
    this.#lastImage = data;
    this.emit('image', data);
  }

  /** Après une action, rafraîchit l'image rapidement si la diffusion ne l'a pas déjà fait. */
  #nudge() {
    const since = Date.now();
    for (const delay of [120, 400]) {
      this.#nudgeTimers.push(
        setTimeout(() => {
          if (this.#lastScreencastAt < since) this.#capture();
        }, delay),
      );
    }
    if (this.#nudgeTimers.length > 20) this.#nudgeTimers.splice(0, this.#nudgeTimers.length - 20);
  }

  /**
   * Rejoue une action de l'utilisateur. Les coordonnées x et y sont relatives à
   * l'écran de l'interface (de 0 à 1) ; l'entrée a déjà été validée par le serveur web.
   */
  async input(action) {
    const cdp = this.#cdp;
    if (!cdp) throw new Error('FiveM non connecté');
    const x = Math.round(action.x * this.#viewport.width);
    const y = Math.round(action.y * this.#viewport.height);
    const mouse = (params) => cdp.send('Input.dispatchMouseEvent', { x, y, ...params });

    switch (action.type) {
      case 'appui':
        await mouse({ type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1 });
        break;
      case 'relache':
        await mouse({ type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1 });
        break;
      case 'deplace':
        await mouse({ type: 'mouseMoved', button: action.bouton ? 'left' : 'none', buttons: action.bouton ? 1 : 0 });
        break;
      case 'clic':
        await mouse({ type: 'mouseMoved', button: 'none', buttons: 0 });
        await mouse({ type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1 });
        await mouse({ type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1 });
        break;
      case 'molette':
        await mouse({ type: 'mouseWheel', deltaX: action.deltaX, deltaY: action.deltaY });
        break;
      case 'touche': {
        const printable = action.key.length === 1;
        const keyCode = SPECIAL_KEYS[action.key] ?? action.keyCode;
        const text = action.key === 'Enter' ? '\r' : printable ? action.key : undefined;
        if (action.phase === 'bas') {
          await cdp.send('Input.dispatchKeyEvent', {
            type: text ? 'keyDown' : 'rawKeyDown',
            key: action.key,
            code: action.code,
            windowsVirtualKeyCode: keyCode,
            text,
            unmodifiedText: text,
          });
        } else {
          await cdp.send('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: action.key,
            code: action.code,
            windowsVirtualKeyCode: keyCode,
          });
        }
        break;
      }
      case 'texte':
        await cdp.send('Input.insertText', { text: action.texte });
        break;
      default:
        throw new Error(`action inconnue : ${action.type}`);
    }
    this.#nudge();
  }
}
