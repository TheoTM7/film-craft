/* Film Craft web: sync with Google Drive (hidden appDataFolder), run from the shell.
   The shell shares the apps' origin, so it reads and writes the same localStorage and IndexedDB.

   Drive holds:
     state.json          every synced item: { t: modified time, h: content hash, d: deleted?, v: value }
     still-<id>.jpg      a still's image, uploaded once
     thumb-<id>.jpg      its thumbnail
     personal.json       the personal pack (its time and hash are in state.json under "personal")

   Items:
     ls:<key>            a whole localStorage key (filmcraft.print, studio.postits, ...)
     mk:c/<id> ...       filmcraft.marks, entry by entry (c, t, q, pm maps), mk:=<field> for the rest
     v1:notes/<id> ...   filmcraft.v1 (Film Craft progress), entry by entry (st, notes, rev, prac), v1:=<field>
     idb:<store>/<id>    a Film Studio record without its image blobs
     personal            the personal pack

   Merge, item by item: the newest modified time wins; deletions are tombstones with a time.
   Local changes are found by hashing against a ledger kept in this browser; a change is stamped with the
   time it is first seen (Studio records use their own "updated" time). On the first sync of a browser,
   what is already here has no known age (time 0): if the other side has a different value, the fuller one
   wins, so a new device's empty defaults never overwrite real work.
   Never synced: File System Access handles, video files, UI-only keys, this shell's own keys. */
(function () {
  'use strict';
  const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
  const STATE_FILE = 'state.json', PERSONAL_FILE = 'personal.json';
  const STUDIO_DB = 'film-studio', STORES = ['films', 'stills', 'projects', 'docs', 'boards'];
  const SKIP_LS = new Set(['filmcraft.look', 'filmcraft.atlasui', 'filmcraft.movednote', 'filmcraft.exercise', 'film-studio.prefs']);
  const LS_SYNCED = /^(filmcraft|studio|film-studio)\./;
  const SPLIT = { 'filmcraft.marks': { p: 'mk', maps: ['c', 't', 'q', 'pm'] }, 'filmcraft.v1': { p: 'v1', maps: ['st', 'notes', 'rev', 'prac'] } };
  const SPLIT_BY_P = Object.fromEntries(Object.entries(SPLIT).map(([k, v]) => [v.p, Object.assign({ key: k }, v)]));
  const SKIP_ID = /^__kv:(fh:|backupDir$)/; /* File System Access handles */
  const INTERVAL = 2 * 60 * 1000;

  /* ---------- small helpers ---------- */
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const isPlain = v => v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
  const isBinary = v => (typeof Blob !== 'undefined' && v instanceof Blob) || (typeof FileSystemHandle !== 'undefined' && v instanceof FileSystemHandle) || (typeof ArrayBuffer !== 'undefined' && (v instanceof ArrayBuffer || ArrayBuffer.isView(v)));
  function sortKeys(v) {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v instanceof Date) return v.toISOString();
    if (v && typeof v === 'object') { const o = {}; Object.keys(v).sort().forEach(k => { if (v[k] !== undefined && !isBinary(v[k])) o[k] = sortKeys(v[k]); }); return o; }
    return v;
  }
  const stable = v => JSON.stringify(sortKeys(v));
  function cyrb53(str, seed = 0) {
    let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
    for (let i = 0, ch; i < str.length; i++) { ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }
  const hashStr = s => cyrb53(s) + '.' + s.length.toString(36);
  const hashVal = v => hashStr(stable(v));
  const sizeOf = it => (it && !it.d && typeof it.n === 'number') ? it.n : 0;
  const now = () => Date.now();
  const rid = () => now().toString(36) + Math.random().toString(36).slice(2, 8);
  const b64 = { from: async blob => { const b = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); },
                to: (s, type) => { const bin = atob(s), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new Blob([u], { type: type || 'application/octet-stream' }); } };

  /* ---------- this browser's sync bookkeeping (IndexedDB 'fc-sync') ---------- */
  const Meta = {
    _db: null,
    open() {
      if (this._db) return Promise.resolve(this._db);
      return new Promise((res, rej) => { const r = indexedDB.open('fc-sync', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => { this._db = r.result; res(this._db); }; r.onerror = () => rej(r.error); });
    },
    async get(k) { const d = await this.open(); return new Promise((res, rej) => { const r = d.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); },
    async set(k, v) { const d = await this.open(); return new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); },
    async del(k) { const d = await this.open(); return new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').delete(k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); },
  };

  /* ---------- Film Studio's database ---------- */
  let studioDb = null;
  function openStudio() {
    if (studioDb) return Promise.resolve(studioDb);
    return new Promise((res, rej) => {
      const r = indexedDB.open(STUDIO_DB);
      r.onupgradeneeded = () => { const d = r.result; for (const s of STORES) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s, { keyPath: 'id' }); };
      r.onsuccess = () => { studioDb = r.result; studioDb.onversionchange = () => { studioDb.close(); studioDb = null; }; res(studioDb); };
      r.onerror = () => rej(r.error);
      r.onblocked = () => rej(new Error('Studio database is blocked'));
    });
  }
  async function studioAll(store) {
    const d = await openStudio(); if (!d.objectStoreNames.contains(store)) return [];
    return new Promise((res, rej) => { const r = d.transaction(store).objectStore(store).getAll(); r.onsuccess = () => res(r.result || []); r.onerror = () => rej(r.error); });
  }
  /* adds downloaded images to still records as they are now (never rewrites their other fields) */
  async function studioAddBlobs(map) {
    const d = await openStudio();
    return new Promise((res, rej) => {
      const t = d.transaction('stills', 'readwrite'), os = t.objectStore('stills');
      for (const [id, blobs] of map) { const g = os.get(id); g.onsuccess = () => { const ex = g.result; if (!ex) return; for (const [k, v] of Object.entries(blobs)) if (v && !ex[k]) ex[k] = v; os.put(ex); }; }
      t.oncomplete = () => res(); t.onerror = () => rej(t.error);
    });
  }
  /* writes: {store, id, v} (v null = delete). Local blob fields are kept; remote values never carry blobs. */
  async function studioWrite(store, list) {
    if (!list.length) return;
    const d = await openStudio();
    return new Promise((res, rej) => {
      const t = d.transaction(store, 'readwrite'), os = t.objectStore(store);
      list.forEach(c => {
        if (c.v === null) { os.delete(c.id); return; }
        const g = os.get(c.id);
        g.onsuccess = () => {
          const ex = g.result, rec = Object.assign({}, c.v);
          if (ex) for (const [k, v] of Object.entries(ex)) if (isBinary(v) && !(k in rec)) rec[k] = v;
          os.put(rec);
        };
      });
      t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('aborted'));
    });
  }

  /* ---------- local items ---------- */
  function lsKeys() { const out = []; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && LS_SYNCED.test(k) && !SKIP_LS.has(k)) out.push(k); } return out; }
  /* Map key -> {v, h, n (size), t0 (a known edit time, or 0)} ; plus still blobs */
  async function collectLocal() {
    const items = new Map(), blobs = new Map();
    const put = (k, v, t0, raw) => { const s = raw !== undefined ? raw : stable(v); items.set(k, { v, h: hashStr(s), n: s.length, t0: t0 || 0 }); };
    for (const key of lsKeys()) {
      const raw = localStorage.getItem(key); if (raw === null) continue;
      const sp = SPLIT[key];
      if (!sp) { put('ls:' + key, raw, 0, raw); continue; }
      let o; try { o = JSON.parse(raw); } catch (e) { continue; }
      if (!isPlain(o)) continue;
      for (const [f, val] of Object.entries(o)) {
        if (sp.maps.includes(f) && isPlain(val)) { for (const [id, x] of Object.entries(val)) if (x !== undefined) put(`${sp.p}:${f}/${id}`, x); }
        else if (val !== undefined) put(`${sp.p}:=${f}`, val);
      }
    }
    for (const store of STORES) {
      for (const rec of await studioAll(store)) {
        if (!rec || rec.id == null || SKIP_ID.test(String(rec.id))) continue;
        const v = JSON.parse(stable(rec)); /* drops blobs and handles */
        put(`idb:${store}/${rec.id}`, v, rec.updated || rec.created || 0);
        if (store === 'stills') blobs.set(String(rec.id), { blob: rec.blob || null, thumb: rec.thumb || null });
      }
    }
    const pr = localStorage.getItem('fc.personal');
    if (pr) items.set('personal', { v: null, h: hashStr(pr), n: pr.length, t0: 0, raw: pr });
    return { items, blobs };
  }

  /* ---------- writing remote values here ---------- */
  function applyLocal(changes) { /* [{k, v (undefined = delete)}] ; returns which areas changed */
    const ls = new Map(), idb = {}; let personal = false;
    for (const c of changes) {
      if (c.k === 'personal') { personal = true; continue; }
      if (c.k.startsWith('ls:')) { ls.set(c.k.slice(3), Object.assign(ls.get(c.k.slice(3)) || {}, { whole: c })); continue; }
      if (c.k.startsWith('idb:')) { const m = c.k.match(/^idb:([^/]+)\/(.*)$/s); (idb[m[1]] = idb[m[1]] || []).push({ id: m[2], v: c.v === undefined ? null : c.v }); continue; }
      const m = c.k.match(/^([a-z0-9]+):(=([^/]*)|([^/=][^/]*)\/(.*))$/s); if (!m || !SPLIT_BY_P[m[1]]) continue;
      const key = SPLIT_BY_P[m[1]].key, e = ls.get(key) || { parts: [] }; e.parts = e.parts || [];
      e.parts.push(m[3] !== undefined ? { f: m[3], v: c.v } : { f: m[4], id: m[5], v: c.v });
      ls.set(key, e);
    }
    for (const [key, e] of ls) {
      if (e.whole) { if (e.whole.v === undefined) localStorage.removeItem(key); else localStorage.setItem(key, e.whole.v); continue; }
      let o = {}; try { o = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch (err) { o = {}; }
      if (!isPlain(o)) o = {};
      for (const p of e.parts) {
        if (p.id === undefined) { if (p.v === undefined) delete o[p.f]; else o[p.f] = p.v; }
        else { if (!isPlain(o[p.f])) o[p.f] = {}; if (p.v === undefined) delete o[p.f][p.id]; else o[p.f][p.id] = p.v; }
      }
      if (key === 'filmcraft.marks') { o.c = o.c || {}; o.t = o.t || {}; }
      localStorage.setItem(key, JSON.stringify(o));
    }
    return { ls: ls.size > 0, idb, personal };
  }

  /* ---------- the merge (pure; tested) ---------- */
  /* l: ledger entry {h,t,d,n}; r: remote {h,t,d,n}; b: base (last agreed) {h,t,d}. Returns 'L', 'R', 'same', or null. */
  function decide(l, r, b) {
    if (!r) return l ? (l.d ? null : 'L') : null; /* a missing remote item never deletes local data */
    if (!l) return 'R';
    const lh = l.d ? null : l.h, rh = r.d ? null : r.h, bh = b ? (b.d ? null : b.h) : undefined;
    if (lh === rh) return 'same';
    const lc = lh !== bh, rc = rh !== bh;
    if (!lc && !rc) return 'same';
    if ((l.t || 0) !== (r.t || 0)) return (l.t || 0) > (r.t || 0) ? 'L' : 'R';
    if (lc && !rc) return 'L';
    if (rc && !lc) return 'R';
    /* both changed, same time: only on a first sync (time 0, no known age). The fuller value wins; a deletion never wins here. */
    if (lh === null) return 'R';
    if (rh === null) return 'L';
    return sizeOf(l) > sizeOf(r) ? 'L' : 'R';
  }

  /* ---------- adapters ---------- */
  /* Interface: list() -> [{id, name, modifiedTime, size, appProperties}], getText(id), getBlob(id),
     create(name, data(Blob|string), mime, props) -> {id}, update(id, data, mime, props), remove(id) */
  class DriveAdapter {
    constructor(auth) { this.auth = auth; this.kind = 'drive'; }
    async req(method, url, opt = {}, attempt = 0) {
      const tok = await this.auth.token(false);
      let res;
      try { res = await fetch(url, { method, headers: Object.assign({ Authorization: 'Bearer ' + tok }, opt.headers || {}), body: opt.body }); }
      catch (e) { const err = new Error('Network error'); err.offline = true; throw err; }
      if (res.status === 401 && attempt < 1) { this.auth.expire(); return this.req(method, url, opt, attempt + 1); }
      if ((res.status === 429 || res.status >= 500 || (res.status === 403 && /rate|quota|limit/i.test(await res.clone().text()))) && attempt < 4) {
        await sleep(1000 * 2 ** attempt + Math.random() * 500); return this.req(method, url, opt, attempt + 1);
      }
      if (opt.ok404 && res.status === 404) return null;
      if (!res.ok) { const t = await res.text().catch(() => ''); const e = new Error(`Drive ${res.status}: ${t.slice(0, 200)}`); e.status = res.status; throw e; }
      if (opt.type === 'json') return res.json();
      if (opt.type === 'text') return res.text();
      if (opt.type === 'blob') return res.blob();
      return null;
    }
    async list() {
      const out = []; let page = '';
      do {
        const q = new URLSearchParams({ spaces: 'appDataFolder', fields: 'nextPageToken,files(id,name,modifiedTime,size,appProperties)', pageSize: '1000' });
        if (page) q.set('pageToken', page);
        const r = await this.req('GET', `${API}/files?${q}`, { type: 'json' });
        out.push(...(r.files || [])); page = r.nextPageToken || '';
      } while (page);
      return out;
    }
    getText(id) { return this.req('GET', `${API}/files/${encodeURIComponent(id)}?alt=media`, { type: 'text' }); }
    getBlob(id) { return this.req('GET', `${API}/files/${encodeURIComponent(id)}?alt=media`, { type: 'blob' }); }
    multipart(meta, data, mime) {
      const b = 'fcsync' + rid();
      const body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${mime}\r\n\r\n`, data, `\r\n--${b}--`]);
      return { body, headers: { 'Content-Type': `multipart/related; boundary=${b}` } };
    }
    async create(name, data, mime, props) {
      const meta = { name, parents: ['appDataFolder'], mimeType: mime };
      if (props) meta.appProperties = props;
      const m = this.multipart(meta, data, mime);
      return this.req('POST', `${UPLOAD}/files?uploadType=multipart&fields=id,name,modifiedTime,size,appProperties`, { body: m.body, headers: m.headers, type: 'json' });
    }
    async update(id, data, mime, props) {
      if (props) { const m = this.multipart({ appProperties: props }, data, mime); return this.req('PATCH', `${UPLOAD}/files/${encodeURIComponent(id)}?uploadType=multipart&fields=id,name,modifiedTime,size,appProperties`, { body: m.body, headers: m.headers, type: 'json' }); }
      return this.req('PATCH', `${UPLOAD}/files/${encodeURIComponent(id)}?uploadType=media&fields=id,name,modifiedTime,size,appProperties`, { body: data, headers: { 'Content-Type': mime }, type: 'json' });
    }
    remove(id) { return this.req('DELETE', `${API}/files/${encodeURIComponent(id)}`, { ok404: true }); }
  }

  /* FakeDrive: the same interface over a simple backend, for tests and experiments.
     backend.call(op, args) -> Promise of JSON. memoryBackend() lives in this page; with
     window.__fakeDriveCall (a function the test harness exposes to every browser context) devices share one Drive. */
  function memoryBackend() {
    const files = new Map(); let seq = 0;
    return { async call(op, a) {
      if (op === 'list') return [...files.values()].map(({ data, ...m }) => m);
      if (op === 'get') { const f = files.get(a.id); if (!f) throw Object.assign(new Error('404'), { status: 404 }); return f; }
      if (op === 'create') { const id = 'f' + (++seq) + rid(); const f = Object.assign({ id, modifiedTime: new Date().toISOString() }, a.meta, { data: a.data, size: String(a.data.length) }); files.set(id, f); const { data, ...m } = f; return m; }
      if (op === 'update') { const f = files.get(a.id); if (!f) throw Object.assign(new Error('404'), { status: 404 }); Object.assign(f, a.meta || {}, { data: a.data, size: String(a.data.length), modifiedTime: new Date().toISOString() }); const { data, ...m } = f; return m; }
      if (op === 'remove') { files.delete(a.id); return null; }
    } };
  }
  function bridgeBackend(fn) { return { async call(op, a) { const r = await fn(op, JSON.stringify(a || {})); const o = JSON.parse(r); if (o && o.error) throw Object.assign(new Error(o.error), { status: o.status }); return o; } }; }
  class FakeDrive {
    constructor(backend) { this.b = backend; this.kind = 'fake'; this.calls = 0; }
    async c(op, a) { this.calls++; if (navigator.onLine === false) { const e = new Error('Network error'); e.offline = true; throw e; } return this.b.call(op, a); }
    list() { return this.c('list', {}); }
    async getText(id) { const f = await this.c('get', { id }); return f.enc === 'b64' ? b64.to(f.data).text() : f.data; }
    async getBlob(id) { const f = await this.c('get', { id }); return f.enc === 'b64' ? b64.to(f.data, f.mimeType) : new Blob([f.data], { type: f.mimeType }); }
    async pack(data) { return typeof data === 'string' ? { data, enc: 'text' } : { data: await b64.from(data), enc: 'b64' }; }
    async create(name, data, mime, props) { const p = await this.pack(data); return this.c('create', { meta: { name, mimeType: mime, appProperties: props || {}, enc: p.enc }, data: p.data }); }
    async update(id, data, mime, props) { const p = await this.pack(data); const meta = { mimeType: mime, enc: p.enc }; if (props) meta.appProperties = props; return this.c('update', { id, meta, data: p.data }); }
    remove(id) { return this.c('remove', { id }); }
  }

  /* ---------- Google sign-in (Identity Services token client) ---------- */
  const TOKEN_KEY = 'fc.sync.token';
  const Auth = {
    clientId() {
      const own = (localStorage.getItem('fc.sync.clientId') || '').trim();
      const cfg = ((window.FC_CONFIG || {}).CLIENT_ID || '').trim();
      const id = own || cfg;
      return /\.apps\.googleusercontent\.com$/.test(id) && !/^YOUR_/i.test(id) ? id : '';
    },
    cached() { try { const t = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null'); return t && t.exp > now() + 60000 ? t.access : null; } catch (e) { return null; } },
    expire() { localStorage.removeItem(TOKEN_KEY); },
    _gis: null,
    loadGis() {
      if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
      if (this._gis) return this._gis;
      this._gis = new Promise((res, rej) => {
        const s = document.createElement('script'); s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
        const to = setTimeout(() => { this._gis = null; rej(Object.assign(new Error('Google sign-in did not load'), { offline: !navigator.onLine })); }, 20000);
        s.onload = () => { clearTimeout(to); res(); };
        s.onerror = () => { clearTimeout(to); this._gis = null; s.remove(); rej(Object.assign(new Error('Google sign-in could not load'), { offline: true })); };
        document.head.appendChild(s);
      });
      return this._gis;
    },
    _pending: null,
    /* A valid token, re-requested when it expires. Without a click, Google decides silently (the account
       already granted access); if the browser blocks that, sync shows an error and the next click retries. */
    async token(interactive) {
      const c = this.cached(); if (c) return c;
      if (this._pending) return this._pending;
      const id = this.clientId();
      if (!id) throw Object.assign(new Error('No Google client id. Add it in Sync settings.'), { config: true });
      this._pending = (async () => {
        await this.loadGis();
        return await new Promise((res, rej) => {
          const tc = google.accounts.oauth2.initTokenClient({
            client_id: id, scope: SCOPE, prompt: '',
            callback: r => {
              if (r && r.access_token && google.accounts.oauth2.hasGrantedAllScopes(r, SCOPE)) {
                localStorage.setItem(TOKEN_KEY, JSON.stringify({ access: r.access_token, exp: now() + (Number(r.expires_in) || 3600) * 1000 }));
                res(r.access_token);
              } else rej(Object.assign(new Error(r && r.error ? 'Google: ' + r.error : 'Drive access was not granted'), { auth: true }));
            },
            error_callback: e => rej(Object.assign(new Error(e && e.type === 'popup_failed_to_open' ? 'Sign-in needed: click to reconnect' : 'Sign-in was closed'), { auth: true, type: e && e.type })),
          });
          tc.requestAccessToken({ prompt: interactive && !localStorage.getItem('fc.sync.connected') ? 'consent' : '' });
        });
      })();
      try { return await this._pending; } finally { this._pending = null; }
    },
    revoke() { const t = this.cached(); this.expire(); try { if (t && window.google) google.accounts.oauth2.revoke(t, () => {}); } catch (e) {} },
  };

  /* ---------- the engine ---------- */
  let adapter = null, hooks = {}, running = null, again = false, lastOk = 0, status = { state: 'off' }, timer = null, scanT = null;
  const connected = () => !!adapter && !!localStorage.getItem('fc.sync.connected');

  function setStatus(state, extra) {
    status = Object.assign({ state }, extra || {});
    paint();
  }
  function ago(t) { const s = Math.round((now() - t) / 1000); if (s < 45) return 'just now'; const m = Math.round(s / 60); if (m < 60) return m + ' min ago'; const h = Math.round(m / 60); if (h < 24) return h + ' h ago'; return Math.round(h / 24) + ' d ago'; }
  function view() {
    const s = status.state;
    if (!connected()) return { state: 'off', label: 'Not connected', title: 'Connect Google Drive to sync your devices' };
    if (s === 'syncing') return { state: 'syncing', label: 'Syncing…', title: status.detail || 'Syncing with Google Drive' };
    if (s === 'offline') return { state: 'offline', label: 'Offline', title: 'Offline: changes are kept here and sync when you are back online' };
    if (s === 'error') return { state: 'error', label: 'Sync error · retry', title: (status.error || 'Sync failed') + '. Click to retry.' };
    if (lastOk && s === 'ok') return { state: 'ok', label: 'Synced ' + ago(lastOk), title: 'Last synced ' + new Date(lastOk).toLocaleString() };
    if (lastOk) return { state: 'idle', label: 'Synced ' + ago(lastOk), title: 'Last synced ' + new Date(lastOk).toLocaleString() };
    return { state: 'idle', label: 'Connected', title: 'Connected to Google Drive' };
  }
  function paint() { if (hooks.onStatus) hooks.onStatus(view()); }

  /* stamp local changes into the ledger; init (first time) stamps what exists with time 0 */
  async function scan() {
    const { items, blobs } = await collectLocal();
    let L = await Meta.get('ledger');
    const t = now();
    if (!L) {
      L = {};
      for (const [k, it] of items) L[k] = { h: it.h, t: it.t0 || 0, n: it.n };
    } else {
      for (const [k, it] of items) {
        const e = L[k];
        if (!e || e.d || e.h !== it.h) L[k] = { h: it.h, t: Math.max(it.t0 > ((e && e.t) || 0) ? it.t0 : t, 1), n: it.n };
        else if (e.n !== it.n) e.n = it.n;
      }
      for (const k of Object.keys(L)) if (!items.has(k) && !L[k].d) L[k] = { h: null, d: true, t };
    }
    await Meta.set('ledger', L);
    return { items, blobs, L };
  }

  async function syncOnce(reason) {
    if (!connected()) return;
    if (navigator.onLine === false) { await scan(); return setStatus('offline'); }
    setStatus('syncing');
    if (hooks.flushApps) hooks.flushApps();
    await sleep(30);
    let { items, blobs, L } = await scan();
    const base = (await Meta.get('base')) || { items: {}, rev: null };
    let files = await adapter.list();
    const byName = n => files.find(f => f.name === n);
    const stateFile = byName(STATE_FILE);
    let R = null, remoteRev = stateFile ? (stateFile.appProperties || {}).rev || null : null;
    if (stateFile && (!remoteRev || remoteRev !== base.rev || !base.rev)) {
      const txt = await adapter.getText(stateFile.id);
      try { R = JSON.parse(txt).items || {}; } catch (e) { throw new Error('state.json on Drive is damaged'); }
    } else if (stateFile) {
      R = Object.fromEntries(Object.entries(base.items).map(([k, b]) => [k, Object.assign({}, b, { noval: true })]));
    } else R = {};

    /* decide */
    const keys = new Set([...Object.keys(L), ...Object.keys(R)]);
    const toApply = [], merged = {}, plan = {};
    let needUpload = !stateFile, needRemoteValues = false;
    for (const k of keys) {
      const l = L[k], r = R[k], b = base.items[k];
      const d = decide(l, r, b);
      if (!d) continue;
      plan[k] = d;
      if (d === 'R') {
        if (r.noval && !r.d && k !== 'personal') needRemoteValues = true;
        merged[k] = { h: r.d ? null : r.h, t: r.t || 0, d: !!r.d, n: r.n };
      } else if (d === 'L') {
        merged[k] = { h: l.d ? null : l.h, t: l.t || 0, d: !!l.d, n: l.n };
        needUpload = true;
      } else {
        const t = Math.max((l && l.t) || 0, (r && r.t) || 0);
        merged[k] = { h: l.d ? null : l.h, t, d: !!l.d, n: l.n };
        if (!r || (r.t || 0) !== t) needUpload = true;
      }
    }
    if (needRemoteValues) { base.rev = null; await Meta.set('base', base); return syncOnce(reason); }

    /* apply remote winners here: flush the apps again, then write storage in one go */
    let personalTxt = null;
    if (plan.personal === 'R' && !R.personal.d) {
      const pf = byName(PERSONAL_FILE);
      if (pf) personalTxt = await adapter.getText(pf.id);
      else { delete plan.personal; merged.personal = L.personal ? Object.assign({}, L.personal) : undefined; if (!merged.personal) delete merged.personal; }
    }
    for (const [k, d] of Object.entries(plan)) {
      if (d !== 'R' || k === 'personal') continue;
      toApply.push({ k, v: R[k].d ? undefined : R[k].v });
    }
    if (hooks.flushApps) hooks.flushApps();
    const ch = applyLocal(toApply);
    if (plan.personal === 'R') {
      if (R.personal.d) localStorage.removeItem('fc.personal'); else if (personalTxt != null) localStorage.setItem('fc.personal', personalTxt);
      ch.personal = true;
    }
    let idbChanged = false;
    for (const [store, list] of Object.entries(ch.idb)) { await studioWrite(store, list); idbChanged = true; }
    for (const k of Object.keys(plan)) if (plan[k] === 'R') L[k] = Object.assign({}, merged[k]);
    await Meta.set('ledger', L);
    if (ch.ls || idbChanged || ch.personal) { try { hooks.onApplied && hooks.onApplied({ ls: ch.ls, idb: idbChanged, personal: ch.personal }); } catch (e) { console.error(e); } }

    /* blobs: upload stills this browser has and Drive lacks; fetch what this browser lacks */
    const names = new Set(files.map(f => f.name));
    const live = id => merged['idb:stills/' + id] && !merged['idb:stills/' + id].d;
    const ups = [];
    for (const [id, b] of blobs) {
      if (!live(id)) continue;
      if (b.blob && !names.has(`still-${id}.jpg`)) ups.push([`still-${id}.jpg`, b.blob]);
      if (b.thumb && !names.has(`thumb-${id}.jpg`)) ups.push([`thumb-${id}.jpg`, b.thumb]);
    }
    let done = 0;
    const total = ups.length;
    await pool(ups, 3, async ([name, blob]) => { await adapter.create(name, blob, blob.type || 'image/jpeg'); setStatus('syncing', { detail: `Uploading stills ${++done} of ${total}` }); });
    const want = [];
    const localStills = new Map((await studioAll('stills')).map(s => [String(s.id), s]));
    for (const [id, s] of localStills) {
      if (!live(id)) continue;
      const need = {};
      if (!s.blob && names.has(`still-${id}.jpg`)) need.blob = files.find(f => f.name === `still-${id}.jpg`).id;
      if (!s.thumb && names.has(`thumb-${id}.jpg`)) need.thumb = files.find(f => f.name === `thumb-${id}.jpg`).id;
      if (need.blob || need.thumb) want.push([id, need]);
    }
    done = 0;
    let got = {}, gotN = 0;
    const flushGot = async () => { const ids = Object.keys(got); if (!ids.length) return; const add = new Map(ids.map(id => [localStills.get(id).id, got[id]])); got = {}; await studioAddBlobs(add); };
    await pool(want, 4, async ([id, need]) => {
      const o = {};
      if (need.thumb) o.thumb = await adapter.getBlob(need.thumb);
      if (need.blob) o.blob = await adapter.getBlob(need.blob);
      if (o.blob && !o.thumb && !localStills.get(id).thumb && !need.thumb) o.thumb = o.blob;
      got[id] = o; gotN++;
      setStatus('syncing', { detail: `Downloading stills ${++done} of ${want.length}` });
      if (gotN % 20 === 0) await flushGot();
    });
    await flushGot();
    if (want.length && hooks.onApplied) hooks.onApplied({ idb: true });

    /* upload: personal pack first, then the state that points at it */
    if (needUpload) {
      if (plan.personal === 'L' && !merged.personal.d) {
        const txt = localStorage.getItem('fc.personal'); const pf = byName(PERSONAL_FILE);
        if (pf) await adapter.update(pf.id, txt, 'application/json'); else await adapter.create(PERSONAL_FILE, txt, 'application/json');
      } else if (plan.personal === 'L' && merged.personal.d) { const pf = byName(PERSONAL_FILE); if (pf) await adapter.remove(pf.id); }
      const out = {};
      for (const [k, m] of Object.entries(merged)) {
        const it = { t: m.t, h: m.h }; if (m.d) it.d = true; if (m.n) it.n = m.n;
        if (!m.d && k !== 'personal') {
          const li = items.get(k);
          it.v = plan[k] === 'R' ? R[k].v : (li ? li.v : undefined);
          if (it.v === undefined) { delete merged[k]; continue; }
        }
        out[k] = it;
      }
      /* someone else wrote in the meantime? merge again instead of overwriting their work */
      if (stateFile) {
        const fresh = (await adapter.list()).find(f => f.name === STATE_FILE);
        const fr = fresh && (fresh.appProperties || {}).rev;
        if (fresh && fr !== remoteRev) { if ((syncOnce.depth = (syncOnce.depth || 0) + 1) < 4) { try { return await syncOnce(reason); } finally { syncOnce.depth--; } } }
      }
      const rev = rid();
      const body = JSON.stringify({ format: 'film-craft-sync', version: 1, rev, at: new Date().toISOString(), items: out });
      if (stateFile) await adapter.update(stateFile.id, body, 'application/json', { rev }); else await adapter.create(STATE_FILE, body, 'application/json', { rev });
      remoteRev = rev;
      /* stills deleted here: their images leave Drive too */
      const gone = Object.keys(plan).filter(k => plan[k] === 'L' && merged[k].d && k.startsWith('idb:stills/')).map(k => k.slice('idb:stills/'.length));
      for (const id of gone) for (const n of [`still-${id}.jpg`, `thumb-${id}.jpg`]) { const f = files.find(x => x.name === n); if (f) await adapter.remove(f.id).catch(() => {}); }
    }
    await Meta.set('base', { items: Object.fromEntries(Object.entries(merged).map(([k, m]) => [k, { h: m.h, t: m.t, d: m.d }])), rev: remoteRev });
    lastOk = now(); localStorage.setItem('fc.sync.last', String(lastOk));
    setStatus('ok');
    return { applied: toApply.length, uploaded: needUpload, stills: { up: ups.length, down: want.length } };
  }

  async function pool(list, n, fn) {
    let i = 0;
    const work = async () => { while (i < list.length) { const x = list[i++]; await fn(x); } };
    await Promise.all(Array.from({ length: Math.min(n, list.length) }, work));
  }

  const TAB_THROTTLE = 30 * 1000;
  let lastFinished = 0;
  async function syncNow(reason) {
    if (!connected()) { paint(); return null; }
    if (running) { again = true; return running; }
    const run = async () => {
      try {
        const lock = navigator.locks ? (f => navigator.locks.request('fc-sync', f)) : (f => f());
        return await lock(() => syncOnce(reason));
      } catch (e) {
        console.warn('Sync:', e);
        if (e.offline || navigator.onLine === false) setStatus('offline');
        else setStatus('error', { error: e.message });
        return null;
      }
    };
    running = run();
    try { return await running; } finally {
      running = null; lastFinished = now();
      if (again) { again = false; setTimeout(() => syncNow('again'), 50); }
    }
  }

  async function connect() {
    if (adapter && adapter.kind !== 'drive') { localStorage.setItem('fc.sync.connected', '1'); setStatus('syncing'); return syncNow('connect'); }
    try {
      setStatus('syncing', { detail: 'Signing in to Google' });
      adapter = new DriveAdapter(Auth);
      await Auth.token(true);
      localStorage.setItem('fc.sync.connected', '1');
      return await syncNow('connect');
    } catch (e) {
      console.warn(e);
      if (!localStorage.getItem('fc.sync.connected')) adapter = null;
      if (e.config) { setStatus('off'); alert(e.message); return null; }
      setStatus(e.offline ? 'offline' : 'error', { error: e.message });
      return null;
    }
  }

  async function disconnect() {
    Auth.revoke();
    localStorage.removeItem('fc.sync.connected');
    localStorage.removeItem('fc.sync.last');
    await Meta.del('base'); /* another account's Drive starts from scratch; the ledger (local times) stays */
    adapter = null; lastOk = 0; setStatus('off');
  }

  /* something changed locally outside the apps (import, restore): stamp it now */
  async function localChanged() { try { if (await Meta.get('ledger')) await scan(); } catch (e) {} schedule(5000); }
  let soon = null;
  function schedule(ms) { if (!connected()) return; clearTimeout(soon); soon = setTimeout(() => syncNow('soon'), ms); }

  function init(h) {
    hooks = h || {};
    lastOk = +localStorage.getItem('fc.sync.last') || 0;
    if (window.__fakeDriveCall && localStorage.getItem('fc.sync.adapter') === 'fake') adapter = new FakeDrive(bridgeBackend(window.__fakeDriveCall));
    else if (localStorage.getItem('fc.sync.adapter') === 'memory') adapter = new FakeDrive(memoryBackend());
    else if (localStorage.getItem('fc.sync.connected')) adapter = new DriveAdapter(Auth);
    paint();
    /* stamp edits as they happen (the apps' writes reach this page as storage events) */
    window.addEventListener('storage', e => {
      if (e.key && !LS_SYNCED.test(e.key) && e.key !== 'fc.personal') return;
      clearTimeout(scanT); scanT = setTimeout(async () => { try { if (await Meta.get('ledger')) await scan(); } catch (err) {} schedule(30000); }, 600);
    });
    setInterval(() => { if (document.visibilityState === 'visible') syncNow('timer'); else Meta.get('ledger').then(l => l && scan()).catch(() => {}); }, INTERVAL);
    setInterval(paint, 30000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') syncNow('hidden'); });
    window.addEventListener('online', () => syncNow('online'));
    window.addEventListener('offline', () => { if (connected()) setStatus('offline'); });
    if (connected()) setTimeout(() => syncNow('open'), 4000);
  }

  window.FCSync = {
    init, connect, disconnect, syncNow, localChanged,
    trigger(reason) {
      if (!connected()) return;
      /* a tab switch is frequent: skip it when a sync finished less than 30 s ago */
      if (reason === 'tab' && (running || now() - lastFinished < TAB_THROTTLE)) return;
      setTimeout(() => syncNow(reason), 200);
    },
    state() { const v = view(); return { connected: connected(), state: v.state, line: v.state === 'ok' ? v.label + '.' : v.title }; },
    /* for tests and for wiring other back ends */
    useAdapter(a) { adapter = a; paint(); },
    _internals: { decide, scan, collectLocal, applyLocal, hashVal, stable, Meta, FakeDrive, memoryBackend, bridgeBackend, DriveAdapter, Auth },
  };
})();
