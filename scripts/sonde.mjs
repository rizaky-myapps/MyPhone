#!/usr/bin/env node
/**
 * Sonde MyPhone (lecture seule).
 *
 * Se branche sur le débogueur de l'interface de FiveM (CEF, port 13172 par défaut),
 * trouve la page du téléphone et décrit sa STRUCTURE : framework utilisé, clés du
 * store, actions disponibles, noms des messages échangés entre le jeu et le téléphone.
 *
 * Aucun texte de message, aucun numéro, aucun nom de contact n'est affiché ni
 * enregistré : seulement des noms de clés et des types. Les chiffres présents dans
 * les noms de clés sont remplacés par « # ».
 *
 * Utilisation (FiveM lancé et connecté au serveur) :
 *   node scripts/sonde.mjs [--port 13172] [--ressource gcphone] [--duree 60]
 *
 * Pendant l'écoute, ouvre le téléphone et passe dans Messages, Contacts, Appels :
 * la sonde note quels échanges ont lieu. À la fin, le résultat est écrit dans
 * sonde-resultat.json.
 */
import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';

const { values: opts } = parseArgs({
  options: {
    port: { type: 'string', default: '13172' },
    ressource: { type: 'string', default: 'gcphone' },
    duree: { type: 'string', default: '60' },
    sortie: { type: 'string', default: 'sonde-resultat.json' },
  },
});

const HOST = '127.0.0.1';
const PORT = Number(opts.port);
const RESOURCE = opts.ressource.toLowerCase();
const DURATION_MS = Math.max(5, Number(opts.duree) || 60) * 1000;

function fail(message, code = 1) {
  console.error(`\n✖ ${message}`);
  process.exit(code);
}

if (typeof WebSocket === 'undefined') {
  fail(`Node.js 22 ou plus est nécessaire (version actuelle : ${process.version}).`);
}

/** Nom de ressource FiveM à partir d'une URL ou d'une origine (https://cfx-nui-<nom>/...). */
function resourceFromUrl(url) {
  const match = /cfx-nui-([^/:?#]+)/i.exec(url || '');
  return match ? match[1].toLowerCase() : null;
}

/** Client minimal du protocole DevTools de Chrome, sur le WebSocket natif de Node. */
class Cdp {
  #ws;
  #nextId = 0;
  #pending = new Map();
  #handlers = new Map();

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
    ws.addEventListener('message', (event) => this.#onMessage(event.data));
    ws.addEventListener('close', () => {
      for (const { reject } of this.#pending.values()) reject(new Error('connexion fermée'));
      this.#pending.clear();
    });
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

/**
 * Exécuté DANS la page du téléphone : décrit le framework et la forme du store,
 * sans jamais renvoyer de valeur (seulement des clés et des types).
 */
function probePage() {
  const maskKey = (key) => String(key).replace(/\d/g, '#');
  const shape = (value, depth) => {
    if (Array.isArray(value)) {
      const first = value.find((x) => x && typeof x === 'object' && !Array.isArray(x));
      const out = { type: 'tableau', taille: value.length };
      if (first) out.clesElements = [...new Set(Object.keys(first).slice(0, 30).map(maskKey))];
      return out;
    }
    if (value && typeof value === 'object') {
      const keys = Object.keys(value);
      if (depth <= 0) {
        return { type: 'objet', cles: [...new Set(keys.slice(0, 30).map(maskKey))], nombreCles: keys.length };
      }
      const out = {};
      for (const key of keys.slice(0, 60)) {
        const masked = maskKey(key);
        if (!(masked in out)) out[masked] = shape(value[key], depth - 1);
      }
      return out;
    }
    return value === null ? 'null' : typeof value;
  };

  const result = {
    page: location.origin + location.pathname,
    framework: 'inconnu',
  };
  const elements = [document.documentElement, ...document.querySelectorAll('body *')];
  const vue2 = elements.find((el) => el.__vue__);
  const vue3 = elements.find((el) => el.__vue_app__);
  let store = null;

  if (vue2) {
    const root = vue2.__vue__.$root;
    result.framework = `Vue 2 (${root.constructor?.version ?? 'version ?'})`;
    store = root.$store ?? null;
  } else if (vue3) {
    const app = vue3.__vue_app__;
    result.framework = `Vue 3 (${app.version ?? 'version ?'})`;
    const globals = app.config?.globalProperties ?? {};
    store = globals.$store ?? null;
    if (globals.$pinia) {
      result.pinia = {
        stores: [...globals.$pinia._s.keys()],
        etat: shape(globals.$pinia.state.value, 2),
      };
    }
  } else if (elements.some((el) => Object.keys(el).some((k) => k.startsWith('__react')))) {
    result.framework = 'React';
  } else if (window.jQuery) {
    result.framework = 'jQuery (aucun framework moderne détecté)';
  }

  if (store) {
    result.vuex = {
      etat: shape(store.state, 2),
      actions: Object.keys(store._actions ?? {}).sort(),
      mutations: Object.keys(store._mutations ?? {}).sort(),
      getters: Object.keys(store.getters ?? {}).sort(),
    };
  }
  return result;
}

/**
 * Exécuté DANS la page du téléphone : écoute les messages venant du jeu et les appels
 * que le téléphone envoie au jeu (fetch / XMLHttpRequest). Ne garde que les noms et
 * les clés. Tout est retiré par restore() à la fin de la sonde.
 */
function installSpy() {
  if (window.__sondeMyPhone) return 'déjà en place';
  const MAX_EVENTS = 500;
  const events = [];
  const maskKey = (key) => String(key).replace(/\d/g, '#');
  const push = (entry) => {
    if (events.length < MAX_EVENTS) events.push({ t: Date.now(), ...entry });
  };
  const keysOf = (v) =>
    v && typeof v === 'object' && !Array.isArray(v) ? [...new Set(Object.keys(v).slice(0, 30).map(maskKey))] : [];
  const parseBody = (body) => {
    if (typeof body !== 'string') return null;
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  };
  const nameOf = (data) => {
    if (!data || typeof data !== 'object') return '(sans nom)';
    const name = data.event ?? data.type ?? data.action;
    return typeof name === 'string' && name.length <= 60 ? name : '(sans nom)';
  };
  const callbackName = (url) => {
    try {
      const u = new URL(url, location.href);
      return u.host + u.pathname;
    } catch {
      return '(url illisible)';
    }
  };

  const onMessage = (event) => {
    push({ sens: 'jeu → téléphone', nom: nameOf(event.data), cles: keysOf(event.data) });
  };
  window.addEventListener('message', onMessage);

  const originalFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      const url = typeof input === 'string' ? input : input?.url;
      push({ sens: 'téléphone → jeu', via: 'fetch', nom: callbackName(url), cles: keysOf(parseBody(init?.body)) });
    } catch {}
    return originalFetch.apply(this, arguments);
  };

  const xhr = XMLHttpRequest.prototype;
  const originalOpen = xhr.open;
  const originalSend = xhr.send;
  xhr.open = function (method, url) {
    this.__sondeUrl = url;
    return originalOpen.apply(this, arguments);
  };
  xhr.send = function (body) {
    try {
      push({ sens: 'téléphone → jeu', via: 'xhr', nom: callbackName(this.__sondeUrl), cles: keysOf(parseBody(body)) });
    } catch {}
    return originalSend.apply(this, arguments);
  };

  window.__sondeMyPhone = {
    drain: () => events.splice(0),
    restore: () => {
      window.removeEventListener('message', onMessage);
      window.fetch = originalFetch;
      xhr.open = originalOpen;
      xhr.send = originalSend;
      delete window.__sondeMyPhone;
    },
  };
  return 'installée';
}

async function listTargets() {
  let response;
  try {
    response = await fetch(`http://${HOST}:${PORT}/json/list`);
  } catch {
    fail(`Rien ne répond sur le port ${PORT}. Lance FiveM, connecte-toi au serveur, puis relance la sonde.`);
  }
  if (!response.ok) fail(`Le débogueur a répondu ${response.status} sur /json/list.`);
  return response.json();
}

function debuggerUrl(target) {
  const url = new URL(target.webSocketDebuggerUrl ?? `ws://${HOST}:${PORT}/devtools/page/${target.id}`);
  url.hostname = HOST;
  url.port = String(PORT);
  return url.toString();
}

/** Ouvre une session sur une cible et suit ses contextes d'exécution JavaScript. */
async function openSession(target) {
  const cdp = await Cdp.connect(debuggerUrl(target));
  const contexts = new Map();
  cdp.on('Runtime.executionContextCreated', ({ context }) => contexts.set(context.id, context));
  cdp.on('Runtime.executionContextDestroyed', ({ executionContextId }) => contexts.delete(executionContextId));
  cdp.on('Runtime.executionContextsCleared', () => contexts.clear());
  await cdp.send('Runtime.enable');
  await new Promise((resolve) => setTimeout(resolve, 400));
  return { cdp, contexts, target };
}

function findPhoneContext(contexts) {
  for (const context of contexts.values()) {
    if (resourceFromUrl(context.origin) === RESOURCE && context.auxData?.isDefault !== false) return context;
  }
  return null;
}

async function evaluate(session, contextId, fn) {
  const { result, exceptionDetails } = await session.cdp.send('Runtime.evaluate', {
    expression: `(${fn.toString()})()`,
    contextId,
    returnByValue: true,
  });
  if (exceptionDetails) {
    throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  }
  return result.value;
}

function time(ms) {
  return new Date(ms).toLocaleTimeString('fr-FR');
}

async function main() {
  console.log(`Sonde MyPhone : port ${PORT}, ressource « ${RESOURCE} », écoute ${DURATION_MS / 1000} s.\n`);

  const targets = await listTargets();
  const resources = new Set(targets.map((t) => resourceFromUrl(t.url)).filter(Boolean));

  // Cherche le contexte JavaScript du téléphone dans chaque cible (page racine ou iframe isolée).
  const candidates = [...targets].sort((a, b) => {
    const score = (t) => (resourceFromUrl(t.url) === RESOURCE ? 0 : t.type === 'page' ? 1 : 2);
    return score(a) - score(b);
  });
  let phone = null;
  for (const target of candidates) {
    if (!['page', 'iframe', 'other'].includes(target.type)) continue;
    let session;
    try {
      session = await openSession(target);
    } catch (error) {
      console.warn(`  (cible ignorée : ${target.url} — ${error.message})`);
      continue;
    }
    for (const context of session.contexts.values()) {
      const name = resourceFromUrl(context.origin);
      if (name) resources.add(name);
    }
    const context = findPhoneContext(session.contexts);
    if (context && !phone) {
      phone = session;
    } else {
      session.cdp.close();
    }
  }

  const sortedResources = [...resources].sort();
  console.log(`Interfaces NUI trouvées (${sortedResources.length}) : ${sortedResources.join(', ') || 'aucune'}`);

  if (!phone) {
    const guesses = sortedResources.filter((name) => /phone|tel|gsm|mobile/i.test(name));
    await writeFile(opts.sortie, JSON.stringify({ date: new Date().toISOString(), ressourcesNui: sortedResources }, null, 2));
    fail(
      `Le téléphone « ${RESOURCE} » n'a pas été trouvé.` +
        (guesses.length ? `\n  Essaie : node scripts/sonde.mjs --ressource ${guesses[0]}` : '') +
        `\n  Liste enregistrée dans ${opts.sortie}.`,
      2,
    );
  }

  const phoneContextId = () => findPhoneContext(phone.contexts)?.id;

  const initial = await evaluate(phone, phoneContextId(), probePage);
  console.log(`\nTéléphone trouvé : ${initial.page}`);
  console.log(`Framework : ${initial.framework}`);
  if (initial.vuex) console.log(`Store Vuex : ${initial.vuex.actions.length} actions, ${initial.vuex.mutations.length} mutations`);

  await evaluate(phone, phoneContextId(), installSpy);
  console.log(`\nÉcoute en cours. Ouvre le téléphone et passe dans Messages, Contacts, Appels… (Ctrl+C pour arrêter)\n`);

  const exchanges = new Map();
  const record = (event) => {
    const key = `${event.sens}|${event.nom}`;
    const entry = exchanges.get(key) ?? { sens: event.sens, nom: event.nom, via: event.via, nombre: 0, cles: [] };
    entry.nombre += 1;
    entry.cles = [...new Set([...entry.cles, ...event.cles])];
    exchanges.set(key, entry);
    if (entry.nombre === 1) {
      console.log(`[${time(event.t)}] ${event.sens.padEnd(16)} ${event.nom}  {${event.cles.join(', ')}}`);
    }
  };

  let lastContextId = phoneContextId();
  const poll = setInterval(async () => {
    const contextId = phoneContextId();
    if (!contextId) return;
    try {
      if (contextId !== lastContextId) {
        // La page du téléphone a été rechargée : on remet l'écoute en place.
        lastContextId = contextId;
        await evaluate(phone, contextId, installSpy);
      }
      const events = await evaluate(phone, contextId, () => window.__sondeMyPhone?.drain() ?? []);
      events.forEach(record);
    } catch {
      // Contexte en cours de remplacement : on réessaie au tour suivant.
    }
  }, 1000);

  let finished = false;
  const finish = async () => {
    if (finished) return;
    finished = true;
    clearInterval(poll);
    let final = initial;
    const contextId = phoneContextId();
    if (contextId) {
      try {
        const remaining = await evaluate(phone, contextId, () => window.__sondeMyPhone?.drain() ?? []);
        remaining.forEach(record);
        final = await evaluate(phone, contextId, probePage);
        await evaluate(phone, contextId, () => window.__sondeMyPhone?.restore());
      } catch (error) {
        console.warn(`  (nettoyage incomplet : ${error.message})`);
      }
    }
    phone.cdp.close();

    const report = {
      date: new Date().toISOString(),
      port: PORT,
      ressourcesNui: sortedResources,
      telephone: { ressource: RESOURCE, ...final },
      echanges: [...exchanges.values()].sort((a, b) => a.sens.localeCompare(b.sens) || a.nom.localeCompare(b.nom)),
    };
    await writeFile(opts.sortie, JSON.stringify(report, null, 2));
    console.log(`\n${report.echanges.length} types d'échanges observés.`);
    console.log(`Résultat enregistré dans ${opts.sortie} (aucun message ni numéro dedans, seulement la structure).`);
    process.exit(0);
  };

  setTimeout(finish, DURATION_MS);
  process.on('SIGINT', finish);
}

main().catch((error) => fail(error.message));
