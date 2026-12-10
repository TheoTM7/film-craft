/* Film Craft web: the shell. Two same-origin iframes (craft.html, studio.html) that both stay loaded;
   tabs only show or hide them, so each keeps its place, scroll and state like a browser tab.
   Cross-links from inside the apps arrive here through window.__filmShell.open (see bridge.js). */
(function () {
  'use strict';
  const $ = s => document.querySelector(s);
  const APPS = ['craft', 'studio'];
  const FILE = { craft: 'craft.html', studio: 'studio.html' };
  const NAME = { craft: 'Film Craft', studio: 'Film Studio' };
  const ST_KEY = 'shell.state';
  const frames = { craft: $('#f-craft'), studio: $('#f-studio') };
  let st = {}; try { st = JSON.parse(localStorage.getItem(ST_KEY) || '{}') || {}; } catch (e) { st = {}; }
  const hashes = { craft: st.craft || '', studio: st.studio || '' };
  let active = null;
  const snap = {};          /* storage as each app last showed it */
  const dirty = { craft: {}, studio: {} };  /* changes sync made while the app was hidden */

  const saveState = () => { try { localStorage.setItem(ST_KEY, JSON.stringify({ tab: active, craft: hashes.craft, studio: hashes.studio })); } catch (e) {} };
  const win = app => { try { return frames[app].contentWindow; } catch (e) { return null; } };
  const ready = app => { const w = win(app); try { return !!(w && w.document && w.document.readyState !== 'loading' && w.location.pathname.endsWith(FILE[app])); } catch (e) { return false; } };

  function parseHash(h) {
    const m = (h || '').replace(/^#/, '').match(/^(craft|studio)(?:\/(.*))?$/s);
    return m ? { app: m[1], hash: m[2] ? '#' + m[2] : '' } : null;
  }
  function shellHash(app) { const h = hashes[app]; return '#' + app + (h && h !== '#' ? '/' + h.slice(1) : ''); }
  function writeUrl() { if (!active) return; const h = shellHash(active); if (location.hash !== h) history.replaceState(null, '', h); }

  /* storage the apps keep: a cheap fingerprint to decide whether a tab needs a refresh when it is shown */
  function lsFingerprint() {
    const out = [];
    try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (/^(filmcraft|studio|film-studio)\./.test(k) && k !== 'filmcraft.look') out.push(k + '\u0001' + localStorage.getItem(k)); } } catch (e) {}
    return out.sort().join('\u0002');
  }

  function refresh(app, o) {
    const w = win(app);
    if (!ready(app) || !w.__appRefresh) return;
    try { w.__appRefresh(o); } catch (e) { console.error(e); }
  }

  function show(app, opts) {
    opts = opts || {};
    if (!APPS.includes(app)) app = 'craft';
    const prev = active;
    if (prev && prev !== app) snap[prev] = lsFingerprint();
    active = app;
    APPS.forEach(a => {
      const on = a === app;
      frames[a].classList.toggle('on', on);
      if (on) { frames[a].removeAttribute('inert'); frames[a].removeAttribute('aria-hidden'); }
      else { frames[a].setAttribute('inert', ''); frames[a].setAttribute('aria-hidden', 'true'); }
      const t = $('#tab-' + a); t.setAttribute('aria-selected', String(on)); t.tabIndex = on ? 0 : -1;
    });
    writeUrl(); saveState(); mirrorTitle();
    if (prev && prev !== app) {
      /* show what the other tab changed: re-render only if storage or synced data moved since this tab was last seen */
      const changed = snap[app] !== undefined && snap[app] !== lsFingerprint();
      const d = dirty[app]; dirty[app] = {};
      refresh(app, { ls: changed || !!d.ls, idb: !!d.idb, render: true });
      if (!opts.noFocus) { try { frames[app].focus(); } catch (e) {} }
      if (window.FCSync) FCSync.trigger('tab');
    }
  }

  /* cross-links: switch the tab and route the other app; the app that sent the link keeps its place */
  function open(app, hash) {
    if (!APPS.includes(app)) return;
    show(app);
    if (hash === undefined || hash === null || hash === '') return;
    const w = win(app);
    if (!ready(app)) { hashes[app] = hash; frames[app].src = FILE[app] + hash; return; }
    if (w.location.hash === hash) refresh(app, { force: true });
    else w.location.hash = hash;
  }

  function mirrorTitle() {
    const w = win(active);
    let t = ''; try { t = w && w.document ? w.document.title : ''; } catch (e) {}
    document.title = t || NAME[active] || 'Film Craft';
  }

  function onFrameLoad(app) {
    const f = frames[app], w = win(app);
    let path = ''; try { path = w.location.pathname; } catch (e) { return; }
    /* safety net: if something navigated this frame to the other app, switch tabs and put this one back */
    const other = APPS.find(a => a !== app && path.endsWith(FILE[a]));
    if (other) {
      const h = w.location.hash;
      f.src = FILE[app] + (hashes[app] || '');
      open(other, h);
      return;
    }
    if (!path.endsWith(FILE[app])) return;
    hashes[app] = w.location.hash;
    w.addEventListener('hashchange', () => { hashes[app] = w.location.hash; if (app === active) { writeUrl(); setTimeout(mirrorTitle, 50); } saveState(); });
    try { new MutationObserver(() => { if (app === active) mirrorTitle(); }).observe(w.document.querySelector('title'), { childList: true, characterData: true, subtree: true }); } catch (e) {}
    if (app === active) { writeUrl(); mirrorTitle(); }
    saveState();
    snap[app] = lsFingerprint();
  }

  /* reload an app in place (personal pack changed): its hash is kept */
  function reloadApp(app) {
    const w = win(app);
    try { if (w && w.__appFlush) w.__appFlush(); } catch (e) {}
    try { w.location.reload(); } catch (e) { frames[app].src = FILE[app] + (hashes[app] || ''); }
  }

  window.__filmShell = { open, show, refresh, reloadApp, get active() { return active; }, frames };

  /* ---------- start ---------- */
  const first = parseHash(location.hash);
  const startApp = (first && first.app) || (APPS.includes(st.tab) ? st.tab : 'craft');
  if (first && first.hash) hashes[first.app] = first.hash;
  APPS.forEach(a => frames[a].addEventListener('load', () => onFrameLoad(a)));
  show(startApp, { noFocus: true });
  frames[startApp].src = FILE[startApp] + (hashes[startApp] || '');
  const otherApp = APPS.find(a => a !== startApp);
  let otherStarted = false;
  const startOther = () => { if (otherStarted) return; otherStarted = true; frames[otherApp].src = FILE[otherApp] + (hashes[otherApp] || ''); };
  frames[startApp].addEventListener('load', () => setTimeout(startOther, 300), { once: true });
  setTimeout(startOther, 2500);

  window.addEventListener('hashchange', () => { const p = parseHash(location.hash); if (p) open(p.app, p.hash || undefined); });
  document.querySelectorAll('.stabs [role=tab]').forEach(b => {
    b.addEventListener('click', () => show(b.dataset.app));
    b.addEventListener('keydown', e => { if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); const o = APPS.find(a => a !== b.dataset.app); show(o, { noFocus: true }); $('#tab-' + o).focus(); } });
  });
  $('.sbrand').addEventListener('click', e => { e.preventDefault(); show('craft'); });

  /* theme follows the apps' shared look setting */
  const lookApply = () => { let l = {}; try { l = JSON.parse(localStorage.getItem('filmcraft.look') || '{}'); } catch (e) {} if (l.theme) document.documentElement.dataset.theme = l.theme; else delete document.documentElement.dataset.theme; };
  window.addEventListener('storage', e => { if (e.key === 'filmcraft.look' || e.key === null) lookApply(); });

  /* ---------- toast ---------- */
  let toastT;
  function toast(msg, ms) { const t = $('#stoast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, ms || 3500); }
  window.__shellToast = toast;

  /* ---------- menu ---------- */
  const menu = $('#smenu'), menuBtn = $('#menuBtn');
  function menuOpen(on) {
    menu.hidden = !on; menuBtn.setAttribute('aria-expanded', String(on));
    if (on) { paintMenu(); const f = menu.querySelector('button:not([hidden])'); if (f) f.focus(); }
  }
  menuBtn.addEventListener('click', () => menuOpen(menu.hidden));
  document.addEventListener('click', e => { if (!menu.hidden && !menu.contains(e.target) && !menuBtn.contains(e.target)) menuOpen(false); });
  window.addEventListener('blur', () => { setTimeout(() => { if (document.activeElement && document.activeElement.tagName === 'IFRAME') menuOpen(false); }, 0); });
  menu.addEventListener('keydown', e => {
    if (e.key === 'Escape') { menuOpen(false); menuBtn.focus(); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const b = [...menu.querySelectorAll('button:not([hidden])')]; const i = b.indexOf(document.activeElement); b[(i + (e.key === 'ArrowDown' ? 1 : b.length - 1)) % b.length].focus(); }
  });
  function paintMenu() {
    const s = window.FCSync ? FCSync.state() : { connected: false };
    $('#mConnect').hidden = !!s.connected;
    $('#mSyncNow').hidden = !s.connected;
    $('#mSyncLine').textContent = s.connected ? (s.line || 'Connected.') : 'Your marks, notes, stills and projects, on every device.';
  }
  menu.addEventListener('click', e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    menuOpen(false); act(b.dataset.act);
  });
  document.addEventListener('click', e => { const b = e.target.closest('dialog [data-act]'); if (b) { b.closest('dialog').close(); act(b.dataset.act); } });

  function act(a) {
    if (a === 'connect') FCSync.connect();
    else if (a === 'syncnow') FCSync.syncNow('button');
    else if (a === 'syncsettings') openSyncSettings();
    else if (a === 'migrate') $('#dlgMigrate').showModal();
    else if (a === 'personal') $('#filePersonal').click();
    else if (a === 'restore') $('#fileBackup').click();
    else if (a === 'about') {
      $('#buildId').textContent = window.FC_BUILD;
      const p = personalInfo();
      $('#personalLine').textContent = p ? `Personal pack: ${p}.` : 'No personal pack in this browser.';
      $('#dlgAbout').showModal();
    }
  }

  function personalInfo() {
    let P = null; try { P = JSON.parse(localStorage.getItem('fc.personal') || 'null'); } catch (e) {}
    if (!P || !P.craft) return '';
    const y = P.craft.yours || {};
    return `${(P.craft.books || []).length} books, ${(y.films || []).length} films, ${(y.series || []).length} series, ${(y.people || []).length} people`;
  }

  /* ---------- personal pack ---------- */
  $('#filePersonal').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    let P;
    try { P = JSON.parse(await f.text()); } catch (err) { return toast('That file is not a personal pack (not JSON).', 5000); }
    if (!P || P.format !== 'film-craft-personal' || !P.craft) return toast('That file is not a Film Craft personal pack.', 5000);
    try { localStorage.setItem('fc.personal', JSON.stringify(P)); } catch (err) { return toast('Could not save the pack: ' + err.message, 6000); }
    if (window.FCSync) await FCSync.localChanged('personal');
    APPS.forEach(reloadApp);
    toast('Personal pack imported: ' + personalInfo() + '.', 5000);
  });
  window.__shellPersonalChanged = () => APPS.forEach(reloadApp);

  /* ---------- restore a Studio backup (the old offline data) ---------- */
  $('#fileBackup').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    show('studio');
    const wait = async () => { for (let i = 0; i < 100 && !(ready('studio') && win('studio').restoreBackup && win('studio').D); i++) await new Promise(r => setTimeout(r, 100)); };
    await wait();
    const w = win('studio');
    if (!w || !w.restoreBackup) return toast('Studio is still opening. Try again in a moment.', 5000);
    try {
      await w.restoreBackup(f);
      dirty.craft.ls = true;
      if (window.FCSync) FCSync.localChanged('restore');
    } catch (err) {
      try { w.modal(`<h3>Could not restore</h3><p class="muted">${String(err.message).replace(/[<&]/g, '')}</p>`); } catch (e2) { toast('Could not restore: ' + err.message, 8000); }
    }
  });

  /* ---------- sync settings ---------- */
  function openSyncSettings() {
    const d = $('#dlgSync');
    $('#clientId').value = localStorage.getItem('fc.sync.clientId') || '';
    const s = FCSync.state();
    $('#btnDisconnect').hidden = !s.connected;
    $('#syncInfo').textContent = s.connected ? (s.line || '') : 'Not connected.';
    d.showModal();
    d.addEventListener('close', function onClose() {
      d.removeEventListener('close', onClose);
      if (d.returnValue === 'save') {
        const v = $('#clientId').value.trim();
        if (v) localStorage.setItem('fc.sync.clientId', v); else localStorage.removeItem('fc.sync.clientId');
        toast('Saved.');
      } else if (d.returnValue === 'disconnect') { FCSync.disconnect(); toast('Disconnected. Your data stays in this browser.'); }
    });
  }

  /* ---------- sync status ---------- */
  const statusEl = $('#syncStatus');
  function paintStatus(s) {
    statusEl.dataset.state = s.state;
    statusEl.querySelector('span').textContent = s.label;
    statusEl.title = s.title || s.label;
    if (!menu.hidden) paintMenu();
  }
  statusEl.addEventListener('click', () => {
    const s = FCSync.state();
    if (!s.connected) return FCSync.connect();
    FCSync.syncNow('button');
  });

  if (window.FCSync) {
    FCSync.init({
      onStatus: paintStatus,
      flushApps() { APPS.forEach(a => { const w = win(a); try { if (ready(a) && w.__appFlush) w.__appFlush(); } catch (e) {} }); },
      onApplied(ch) {
        /* sync wrote new data: in-memory copies reload at once (storage events, Studio's IndexedDB), and the
           visible tab re-renders; the hidden one re-renders when shown */
        if (ch.personal) { window.__shellPersonalChanged(); return; }
        APPS.forEach(a => {
          const vis = a === active;
          if (ch.idb && a === 'studio') refresh('studio', { idb: true, ls: !!ch.ls, render: vis });
          else if (ch.ls || ch.idb) refresh(a, { ls: !!ch.ls, render: vis });
          if (!vis) { if (ch.ls) dirty[a].ls = true; if (ch.idb) dirty[a].idb = true; }
          else snap[a] = lsFingerprint();
        });
      },
    });
  }

  /* ---------- service worker: offline, and updates that apply on the next open ---------- */
  const BUILD_KEY = 'shell.build';
  const lastBuild = localStorage.getItem(BUILD_KEY);
  if (lastBuild && lastBuild !== window.FC_BUILD) setTimeout(() => toast('Updated to the latest version.', 6000), 800);
  localStorage.setItem(BUILD_KEY, window.FC_BUILD);
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    /* a new version installs in the background and is used from the next open; nothing reloads under you */
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
      setInterval(() => reg.update().catch(() => {}), 60 * 60 * 1000);
    }).catch(e => console.warn('Service worker not registered', e));
  }
})();
