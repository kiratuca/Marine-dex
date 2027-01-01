// ─────────────────────────────────────────────────────────────
//  FOTOS · comprimides al mòbil i sincronitzades per Firestore
//  Es guarden a IndexedDB (localStorage és massa petit per a fotos).
// ─────────────────────────────────────────────────────────────
import { onBackend, uid } from './store.js';

const MAX_CHARS = 450_000; // ~330 KB per foto (el límit de Firestore és 1 MB)
const photos = new Map();
const listeners = new Set();
let fb = null, unsub = null, error = '';

const emit = () => listeners.forEach(fn => fn());

const dbp = new Promise((ok, ko) => {
  const r = indexedDB.open('marinedex-media', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('photos', { keyPath: 'id' });
  r.onsuccess = () => ok(r.result);
  r.onerror = () => ko(r.error);
});
async function save(rec) {
  const db = await dbp;
  await new Promise((ok, ko) => {
    const tx = db.transaction('photos', 'readwrite');
    tx.objectStore('photos').put(rec);
    tx.oncomplete = ok;
    tx.onerror = tx.onabort = () => ko(tx.error);
  });
  photos.set(rec.id, rec);
}
const ready = dbp.then(db => new Promise((ok, ko) => {
  const q = db.transaction('photos').objectStore('photos').getAll();
  q.onsuccess = () => { q.result.forEach(r => photos.set(r.id, r)); emit(); ok(); };
  q.onerror = () => ko(q.error);
}));

// pending = encara no s'ha pujat (no s'envia al núvol)
function upload(rec) {
  if (!fb || !navigator.onLine) return;
  const { pending, ...remote } = rec;
  // _s = hora de pujada: permet baixar només les novetats
  fb.setDoc(fb.doc(fb.db, 'books', fb.book, 'photos', rec.id), { ...remote, _s: Date.now() })
    .then(async () => { if (photos.get(rec.id)?._u === rec._u) { await save({ ...remote }); error = ''; emit(); } })
    .catch(fail);
}
function fail(err) {
  console.warn('Fotos', err);
  error = err.code === 'permission-denied'
    ? 'Les fotos no es poden sincronitzar: cal afegir «photos» a les regles de Firebase.'
    : 'Les fotos no s\'han pogut sincronitzar.';
  emit();
}
const flush = () => { for (const r of photos.values()) if (r.pending) upload(r); };

onBackend(async backend => {
  unsub?.(); unsub = null; fb = backend; error = '';
  await ready;
  if (!fb || fb !== backend) return;
  // Només es baixen les fotos pujades des de l'última vegada (amb 1 dia de marge),
  // per no gastar la quota gratuïta tornant a baixar-ho tot cada cop
  const key = 'marinedex:photos:since:' + fb.book;
  const ref = fb.collection(fb.db, 'books', fb.book, 'photos');
  const since = Number(localStorage.getItem(key)) || 0;
  unsub = fb.onSnapshot(fb.query(ref, fb.where('_s', '>', Math.max(0, since - 86_400_000))), async snap => {
    let latest = Number(localStorage.getItem(key)) || 0;
    for (const ch of snap.docChanges()) {
      if (ch.type === 'removed' || ch.doc.metadata.hasPendingWrites) continue;
      const { _s, ...r } = ch.doc.data(), l = photos.get(ch.doc.id);
      if (!l || (r._u || 0) > (l._u || 0)) await save(r);
      latest = Math.max(latest, _s || 0);
    }
    localStorage.setItem(key, latest);
    emit();
  }, fail);
  flush();
});
window.addEventListener('online', flush);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') flush(); });

function loadImage(file) {
  return new Promise((ok, ko) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); ok(img); };
    img.onerror = () => { URL.revokeObjectURL(url); ko(new Error('format')); };
    img.src = url;
  });
}
// Redueix mida i qualitat fins que la foto pesa prou poc
async function compress(file) {
  const img = await loadImage(file);
  const canvas = document.createElement('canvas');
  for (let side = 1600; side >= 600; side -= 200) {
    const k = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
    canvas.width = Math.round(img.naturalWidth * k);
    canvas.height = Math.round(img.naturalHeight * k);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const q of [.82, .72, .62]) {
      const out = canvas.toDataURL('image/jpeg', q);
      if (out.length <= MAX_CHARS) return out;
    }
  }
  throw new Error('massa gran');
}

export const media = {
  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  get error() { return error; },
  list(diveId) { return [...photos.values()].filter(p => p.diveId === diveId && !p._d).sort((a, b) => a.createdAt - b.createdAt); },
  async add(diveId, file) {
    const now = Date.now();
    const rec = { id: uid(), diveId, src: await compress(file), createdAt: now, _u: now, pending: true };
    await save(rec); emit(); upload(rec);
  },
  async importPhotos(list) {
    await ready;
    let n = 0;
    for (const p of list) {
      const old = photos.get(p.id);
      if (old && (old._u || 0) >= (p._u || 0)) continue; // no recupera fotos ja esborrades
      if (!p.id || !p.diveId || !/^data:image\//.test(p.src || '') || p.src.length > MAX_CHARS) continue;
      const rec = { id: p.id, diveId: p.diveId, src: p.src, createdAt: p.createdAt || Date.now(), _u: p._u || Date.now(), pending: true };
      await save(rec); upload(rec); n++;
    }
    emit();
    return n;
  },
  async remove(id) {
    const old = photos.get(id); if (!old) return;
    const rec = { id, diveId: old.diveId, _d: true, _u: Date.now(), pending: true };
    await save(rec); emit(); upload(rec);
  },
};
