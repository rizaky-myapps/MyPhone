#!/usr/bin/env node
/**
 * MyPhone : affiche l'interface de FiveM (donc le téléphone) dans un navigateur
 * et permet d'interagir avec, comme dans le jeu.
 *
 * Utilisation (FiveM lancé sur ce PC) :
 *   node src/serveur.mjs [--port 8686] [--ecoute 127.0.0.1] [--port-fivem 13172] [--cible root.html]
 *
 * Par défaut, la page n'est accessible que depuis ce PC (127.0.0.1). Pour y accéder
 * depuis ton téléphone, utilise un VPN privé (Tailscale) et --ecoute 0.0.0.0.
 * Ne redirige jamais ce port sur ta box Internet.
 */
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { NuiMirror } from './miroir.mjs';

const { values: opts } = parseArgs({
  options: {
    port: { type: 'string', default: '8686' },
    ecoute: { type: 'string', default: '127.0.0.1' },
    'port-fivem': { type: 'string', default: '13172' },
    cible: { type: 'string' },
    config: { type: 'string', default: 'myphone.config.json' },
    'nouveau-mot-de-passe': { type: 'boolean', default: false },
  },
});

if (typeof WebSocket === 'undefined') {
  console.error(`Node.js 22 ou plus est nécessaire (version actuelle : ${process.version}).`);
  process.exit(1);
}

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const SESSION_COOKIE = 'myphone_session';
const SESSION_DAYS = 30;
const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// Mot de passe : seule son empreinte (scrypt) est enregistrée sur le disque.
// ---------------------------------------------------------------------------

function hashPassword(password, salt) {
  return scryptSync(password, Buffer.from(salt, 'base64'), 32).toString('base64');
}

async function loadOrCreateConfig() {
  if (!opts['nouveau-mot-de-passe']) {
    try {
      const config = JSON.parse(await readFile(opts.config, 'utf8'));
      if (config.sel && config.empreinte) return { config, newPassword: null };
    } catch {
      // Pas encore de configuration : on en crée une.
    }
  }
  const password = randomBytes(9).toString('base64url');
  const sel = randomBytes(16).toString('base64');
  const config = { sel, empreinte: hashPassword(password, sel) };
  await writeFile(opts.config, JSON.stringify(config, null, 2));
  return { config, newPassword: password };
}

const { config, newPassword } = await loadOrCreateConfig();

function checkPassword(password) {
  const expected = Buffer.from(config.empreinte, 'base64');
  const actual = Buffer.from(hashPassword(String(password), config.sel), 'base64');
  return timingSafeEqual(expected, actual);
}

// ---------------------------------------------------------------------------
// Sessions (en mémoire : un redémarrage du serveur demande de se reconnecter).
// ---------------------------------------------------------------------------

const sessions = new Map();
const failedLogins = new Map();

function parseCookies(header = '') {
  const cookies = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

function isAuthenticated(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  const expiresAt = token && sessions.get(token);
  if (!expiresAt) return false;
  if (expiresAt < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

/** Refuse les requêtes envoyées par un autre site (protection CSRF). */
function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Validation des actions envoyées par la page.
// ---------------------------------------------------------------------------

const isUnit = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const isDelta = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 5000;
const isShortString = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;

function validateAction(body) {
  if (!body || typeof body !== 'object') return null;
  switch (body.type) {
    case 'appui':
    case 'relache':
    case 'clic':
      return isUnit(body.x) && isUnit(body.y) ? { type: body.type, x: body.x, y: body.y } : null;
    case 'deplace':
      return isUnit(body.x) && isUnit(body.y) ? { type: 'deplace', x: body.x, y: body.y, bouton: body.bouton === true } : null;
    case 'molette':
      return isUnit(body.x) && isUnit(body.y) && isDelta(body.deltaX ?? 0) && isDelta(body.deltaY ?? 0)
        ? { type: 'molette', x: body.x, y: body.y, deltaX: body.deltaX ?? 0, deltaY: body.deltaY ?? 0 }
        : null;
    case 'touche':
      return (body.phase === 'bas' || body.phase === 'haut') &&
        isShortString(body.key, 30) &&
        (body.code === undefined || typeof body.code === 'string') &&
        Number.isInteger(body.keyCode ?? 0)
        ? { type: 'touche', phase: body.phase, key: body.key, code: (body.code ?? '').slice(0, 30), keyCode: body.keyCode ?? 0 }
        : null;
    case 'texte':
      return isShortString(body.texte, 500) ? { type: 'texte', texte: body.texte } : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Miroir de FiveM et diffusion vers les navigateurs connectés (Server-Sent Events).
// ---------------------------------------------------------------------------

const mirror = new NuiMirror({ port: Number(opts['port-fivem']), targetFilter: opts.cible ?? null });
const viewers = new Set();

function sendEvent(viewer, event, data) {
  return viewer.res.write(`event: ${event}\ndata: ${data}\n\n`);
}

function sendImage(viewer, data) {
  if (viewer.busy) {
    viewer.pendingImage = data; // la connexion est lente : on n'envoie que la plus récente
    return;
  }
  if (!sendEvent(viewer, 'image', data)) {
    viewer.busy = true;
    viewer.res.once('drain', () => {
      viewer.busy = false;
      const pending = viewer.pendingImage;
      viewer.pendingImage = null;
      if (pending) sendImage(viewer, pending);
    });
  }
}

mirror.on('image', (data) => viewers.forEach((viewer) => sendImage(viewer, data)));
mirror.on('etat', (status) => viewers.forEach((viewer) => sendEvent(viewer, 'etat', JSON.stringify(status))));

setInterval(() => viewers.forEach((viewer) => viewer.res.write(': ping\n\n')), 20000).unref();

// ---------------------------------------------------------------------------
// Serveur HTTP.
// ---------------------------------------------------------------------------

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

// [fichier, type, accessible sans connexion]
const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8', false],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8', false],
  '/style.css': ['style.css', 'text/css; charset=utf-8', true],
};

function send(res, status, body = '', headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('trop gros'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function loginPage(res, error) {
  const template = await readFile(path.join(PUBLIC_DIR, 'connexion.html'), 'utf8');
  const message = error ? `<p class="erreur">${error}</p>` : '';
  send(res, error ? 401 : 200, template.replace('<!--erreur-->', message), { 'Content-Type': 'text/html; charset=utf-8' });
}

async function handleLogin(req, res) {
  const ip = req.socket.remoteAddress;
  const record = failedLogins.get(ip);
  if (record && record.until > Date.now()) {
    return loginPage(res, 'Trop de tentatives. Réessaie dans quelques minutes.');
  }
  const password = new URLSearchParams(await readBody(req)).get('mot_de_passe') ?? '';
  if (!checkPassword(password)) {
    const lockoutExpired = record?.until && record.until <= Date.now();
    const fails = (record && !lockoutExpired ? record.fails : 0) + 1;
    failedLogins.set(ip, { fails, until: fails >= MAX_FAILED_LOGINS ? Date.now() + LOCKOUT_MS : 0 });
    return loginPage(res, 'Mot de passe incorrect.');
  }
  failedLogins.delete(ip);
  const token = randomBytes(32).toString('base64url');
  sessions.set(token, Date.now() + SESSION_DAYS * 86400 * 1000);
  send(res, 303, '', {
    Location: '/',
    'Set-Cookie': `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}`,
  });
}

function handleStream(req, res) {
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/event-stream; charset=utf-8',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const viewer = { res, busy: false, pendingImage: null };
  viewers.add(viewer);
  sendEvent(viewer, 'etat', JSON.stringify(mirror.status));
  if (mirror.lastImage) sendImage(viewer, mirror.lastImage);
  if (viewers.size === 1) mirror.setWatching(true).catch(() => {});
  req.on('close', () => {
    viewers.delete(viewer);
    if (viewers.size === 0) mirror.setWatching(false).catch(() => {});
  });
}

async function handleInput(req, res) {
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415);
  let action;
  try {
    action = validateAction(JSON.parse(await readBody(req)));
  } catch {
    action = null;
  }
  if (!action) return send(res, 400, 'action invalide');
  try {
    await mirror.input(action);
    send(res, 204);
  } catch (error) {
    send(res, 503, error.message);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && pathname === '/connexion') return loginPage(res);
    if (req.method === 'POST' && pathname === '/connexion') return handleLogin(req, res);

    const authenticated = isAuthenticated(req);
    if (req.method === 'POST' && !isSameOrigin(req)) return send(res, 403, 'origine refusée');

    if (req.method === 'GET' && STATIC_FILES[pathname]) {
      const [file, type, isPublic] = STATIC_FILES[pathname];
      if (!authenticated && !isPublic) return send(res, 303, '', { Location: '/connexion' });
      return send(res, 200, await readFile(path.join(PUBLIC_DIR, file)), { 'Content-Type': type });
    }

    if (!authenticated) return send(res, 401, 'non connecté');

    if (req.method === 'GET' && pathname === '/api/session') return send(res, 204);
    if (req.method === 'GET' && pathname === '/api/flux') return handleStream(req, res);
    if (req.method === 'POST' && pathname === '/api/entree') return handleInput(req, res);
    if (req.method === 'POST' && pathname === '/api/deconnexion') {
      sessions.delete(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
      return send(res, 204, '', { 'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
    }
    send(res, 404, 'introuvable');
  } catch (error) {
    console.error(error);
    if (!res.headersSent) send(res, 500, 'erreur interne');
  }
});

server.listen(Number(opts.port), opts.ecoute, () => {
  const local = ['127.0.0.1', 'localhost', '::1'].includes(opts.ecoute);
  console.log(`MyPhone est prêt : http://${local ? 'localhost' : opts.ecoute}:${opts.port}`);
  if (newPassword) {
    console.log(`\nMot de passe : ${newPassword}`);
    console.log('Note-le : il ne sera plus affiché. Pour en créer un nouveau : --nouveau-mot-de-passe\n');
  }
  if (!local) {
    console.log("Attention : la page est accessible depuis le réseau. Ne redirige jamais ce port sur ta box Internet.");
  }
  mirror.on('etat', ({ message }) => console.log(`[FiveM] ${message}`));
  mirror.start();
});
