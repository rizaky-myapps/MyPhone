'use strict';

// Affiche l'image de l'interface de FiveM et renvoie clics, défilement et touches.
// Les coordonnées envoyées au serveur sont relatives à l'écran complet (de 0 à 1).

const canvas = document.getElementById('ecran');
const context = canvas.getContext('2d');
const zone = document.getElementById('zone');
const statusLabel = document.getElementById('etat');
const help = document.getElementById('aide');
const cropButton = document.getElementById('recadrer');
const fullButton = document.getElementById('tout');

const FULL = { x: 0, y: 0, w: 1, h: 1 };
const CROP_KEY = 'myphone.recadrage';
const MAX_DELTA = 5000;

let image = null;
let crop = loadCrop();
let cropMode = false;
let cropDrag = null;
let status = { etat: 'recherche', message: 'Connexion…' };

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const clampDelta = (v) => Math.max(-MAX_DELTA, Math.min(MAX_DELTA, Math.round(v)));

function loadCrop() {
  try {
    const c = JSON.parse(localStorage.getItem(CROP_KEY));
    if (c && [c.x, c.y, c.w, c.h].every(Number.isFinite) && c.w > 0.02 && c.h > 0.02) return c;
  } catch {
    // Recadrage illisible : on l'ignore.
  }
  return null;
}

function region() {
  return cropMode ? FULL : crop ?? FULL;
}

// ---------------------------------------------------------------------------
// Affichage
// ---------------------------------------------------------------------------

function draw() {
  if (!image) return;
  const r = region();
  const sx = r.x * image.naturalWidth;
  const sy = r.y * image.naturalHeight;
  const sw = Math.max(1, Math.round(r.w * image.naturalWidth));
  const sh = Math.max(1, Math.round(r.h * image.naturalHeight));
  if (canvas.width !== sw || canvas.height !== sh) {
    canvas.width = sw;
    canvas.height = sh;
  }
  context.drawImage(image, sx, sy, sw, sh, 0, 0, sw, sh);

  if (cropMode && cropDrag) {
    const x = Math.min(cropDrag.x0, cropDrag.x1) * sw;
    const y = Math.min(cropDrag.y0, cropDrag.y1) * sh;
    const w = Math.abs(cropDrag.x1 - cropDrag.x0) * sw;
    const h = Math.abs(cropDrag.y1 - cropDrag.y0) * sh;
    context.fillStyle = 'rgba(0, 0, 0, 0.55)';
    context.fillRect(0, 0, sw, sh);
    if (w > 0 && h > 0) context.drawImage(image, x, y, w, h, x, y, w, h);
    context.strokeStyle = '#4f8cff';
    context.lineWidth = Math.max(2, sw / 500);
    context.strokeRect(x, y, w, h);
  }
  fit();
}

function fit() {
  if (!canvas.width || !canvas.height) return;
  const scale = Math.min(zone.clientWidth / canvas.width, zone.clientHeight / canvas.height);
  canvas.style.width = `${Math.floor(canvas.width * scale)}px`;
  canvas.style.height = `${Math.floor(canvas.height * scale)}px`;
}

window.addEventListener('resize', fit);

// Ne décode qu'une image à la fois ; si d'autres arrivent entre-temps, seule la dernière compte.
let decoding = false;
let pendingFrame = null;

function showFrame(data) {
  if (decoding) {
    pendingFrame = data;
    return;
  }
  decoding = true;
  const next = new Image();
  const done = () => {
    decoding = false;
    if (pendingFrame) {
      const frame = pendingFrame;
      pendingFrame = null;
      showFrame(frame);
    }
  };
  next.onload = () => {
    image = next;
    draw();
    done();
  };
  next.onerror = done;
  next.src = `data:image/jpeg;base64,${data}`;
}

function updateUi() {
  statusLabel.textContent = status.message;
  statusLabel.className = `etat etat-${status.etat}`;
  zone.classList.toggle('recadrage', cropMode);
  cropButton.classList.toggle('actif', cropMode);
  fullButton.disabled = !crop && !cropMode;
  if (cropMode) help.textContent = 'Trace un rectangle autour du téléphone.';
  else if (status.etat !== 'connecte') help.textContent = '';
  else help.textContent = crop ? '' : 'Ouvre le téléphone en jeu, puis « Recadrer » pour ne garder que lui.';
}

// ---------------------------------------------------------------------------
// Flux d'images et d'état
// ---------------------------------------------------------------------------

function connectStream() {
  const source = new EventSource('/api/flux');
  source.addEventListener('image', (event) => showFrame(event.data));
  source.addEventListener('etat', (event) => {
    status = JSON.parse(event.data);
    updateUi();
  });
  source.addEventListener('error', async () => {
    status = { etat: 'recherche', message: 'Connexion à MyPhone perdue…' };
    updateUi();
    if (source.readyState !== EventSource.CLOSED) return; // le navigateur réessaie tout seul
    const session = await fetch('/api/session').catch(() => null);
    if (session?.status === 401) location.href = '/connexion';
    else setTimeout(connectStream, 2000);
  });
}

// ---------------------------------------------------------------------------
// Envoi des actions, dans l'ordre. Les mouvements et le défilement sont regroupés.
// ---------------------------------------------------------------------------

let queue = Promise.resolve();
let pendingMove = null;
let pendingWheel = null;

async function post(action) {
  const response = await fetch('/api/entree', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(action),
  });
  if (response.status === 401) location.href = '/connexion';
}

function send(action) {
  queue = queue.then(() => post(action)).catch(() => {});
}

function sendMove(action) {
  if (pendingMove) {
    Object.assign(pendingMove, action);
    return;
  }
  pendingMove = action;
  queue = queue
    .then(() => {
      const move = pendingMove;
      pendingMove = null;
      return post(move);
    })
    .catch(() => {});
}

function sendWheel(action) {
  if (pendingWheel) {
    pendingWheel.x = action.x;
    pendingWheel.y = action.y;
    pendingWheel.deltaX = clampDelta(pendingWheel.deltaX + action.deltaX);
    pendingWheel.deltaY = clampDelta(pendingWheel.deltaY + action.deltaY);
    return;
  }
  pendingWheel = { ...action, deltaX: clampDelta(action.deltaX), deltaY: clampDelta(action.deltaY) };
  queue = queue
    .then(() => {
      const wheel = pendingWheel;
      pendingWheel = null;
      return post(wheel);
    })
    .catch(() => {});
}

function sendKey(key, code = '', keyCode = 0) {
  send({ type: 'touche', phase: 'bas', key, code, keyCode });
  send({ type: 'touche', phase: 'haut', key, code, keyCode });
}

/** Position du pointeur, rapportée à l'écran complet de l'interface (0 à 1). */
function toScreen(event) {
  const rect = canvas.getBoundingClientRect();
  const u = clamp01((event.clientX - rect.left) / rect.width);
  const v = clamp01((event.clientY - rect.top) / rect.height);
  const r = region();
  return { x: clamp01(r.x + u * r.w), y: clamp01(r.y + v * r.h) };
}

/** Nombre de pixels de l'interface par pixel affiché, pour un défilement tactile naturel. */
function pixelRatio() {
  if (!image) return 1;
  return (region().h * image.naturalHeight) / canvas.getBoundingClientRect().height;
}

// ---------------------------------------------------------------------------
// Souris et écran tactile
// ---------------------------------------------------------------------------

let pointer = null;

canvas.addEventListener('contextmenu', (event) => event.preventDefault());

canvas.addEventListener('pointerdown', (event) => {
  event.preventDefault();
  canvas.focus();
  const p = toScreen(event);
  canvas.setPointerCapture(event.pointerId);

  if (cropMode) {
    cropDrag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    draw();
    return;
  }
  if (event.button !== 0) return;
  pointer = {
    id: event.pointerId,
    touch: event.pointerType !== 'mouse',
    start: p,
    startX: event.clientX,
    startY: event.clientY,
    lastX: event.clientX,
    lastY: event.clientY,
    scrolling: false,
  };
  // Au doigt, on attend de savoir s'il s'agit d'un appui ou d'un glissement.
  if (!pointer.touch) send({ type: 'appui', ...p });
});

canvas.addEventListener('pointermove', (event) => {
  const p = toScreen(event);
  if (cropMode) {
    if (cropDrag) {
      cropDrag.x1 = p.x;
      cropDrag.y1 = p.y;
      draw();
    }
    return;
  }
  if (!pointer) {
    if (event.pointerType === 'mouse') sendMove({ type: 'deplace', ...p, bouton: false });
    return;
  }
  if (event.pointerId !== pointer.id) return;

  if (!pointer.touch) {
    sendMove({ type: 'deplace', ...p, bouton: true });
    return;
  }
  if (!pointer.scrolling && Math.hypot(event.clientX - pointer.startX, event.clientY - pointer.startY) > 8) {
    pointer.scrolling = true;
  }
  if (pointer.scrolling) {
    const ratio = pixelRatio();
    sendWheel({
      type: 'molette',
      ...pointer.start,
      deltaX: (pointer.lastX - event.clientX) * ratio,
      deltaY: (pointer.lastY - event.clientY) * ratio,
    });
    pointer.lastX = event.clientX;
    pointer.lastY = event.clientY;
  }
});

function finishCrop() {
  const x = Math.min(cropDrag.x0, cropDrag.x1);
  const y = Math.min(cropDrag.y0, cropDrag.y1);
  const w = Math.abs(cropDrag.x1 - cropDrag.x0);
  const h = Math.abs(cropDrag.y1 - cropDrag.y0);
  cropDrag = null;
  if (w > 0.02 && h > 0.02) {
    crop = { x, y, w, h };
    localStorage.setItem(CROP_KEY, JSON.stringify(crop));
    cropMode = false;
  }
  updateUi();
  draw();
}

canvas.addEventListener('pointerup', (event) => {
  if (cropMode) {
    if (cropDrag) finishCrop();
    return;
  }
  if (!pointer || event.pointerId !== pointer.id) return;
  if (!pointer.touch) send({ type: 'relache', ...toScreen(event) });
  else if (!pointer.scrolling) send({ type: 'clic', ...pointer.start });
  pointer = null;
});

canvas.addEventListener('pointercancel', () => {
  if (pointer && !pointer.touch) send({ type: 'relache', ...pointer.start });
  pointer = null;
  cropDrag = null;
});

canvas.addEventListener(
  'wheel',
  (event) => {
    event.preventDefault();
    if (cropMode) return;
    const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1;
    sendWheel({ type: 'molette', ...toScreen(event), deltaX: event.deltaX * unit, deltaY: event.deltaY * unit });
  },
  { passive: false },
);

// ---------------------------------------------------------------------------
// Clavier
// ---------------------------------------------------------------------------

const IGNORED_KEYS = new Set(['Unidentified', 'Dead', 'Process']);

function onKey(phase, event) {
  if (cropMode || event.ctrlKey || event.metaKey || event.altKey || IGNORED_KEYS.has(event.key)) return;
  event.preventDefault();
  send({ type: 'touche', phase, key: event.key, code: event.code, keyCode: event.keyCode });
}

canvas.addEventListener('keydown', (event) => onKey('bas', event));
canvas.addEventListener('keyup', (event) => onKey('haut', event));

document.querySelectorAll('[data-touche]').forEach((button) => {
  button.addEventListener('click', () => sendKey(button.dataset.touche));
});

document.getElementById('saisie').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = document.getElementById('texte');
  if (!input.value) return;
  send({ type: 'texte', texte: input.value });
  input.value = '';
});

// ---------------------------------------------------------------------------
// Boutons
// ---------------------------------------------------------------------------

cropButton.addEventListener('click', () => {
  cropMode = !cropMode;
  cropDrag = null;
  updateUi();
  draw();
});

fullButton.addEventListener('click', () => {
  crop = null;
  cropMode = false;
  localStorage.removeItem(CROP_KEY);
  updateUi();
  draw();
});

document.getElementById('deconnexion').addEventListener('click', async () => {
  await fetch('/api/deconnexion', { method: 'POST' }).catch(() => {});
  location.href = '/connexion';
});

updateUi();
connectStream();
