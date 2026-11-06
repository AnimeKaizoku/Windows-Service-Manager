import './style.css';
import {
    ListServices, QueryStatus, StartServices, StopServices, RestartServices,
    SetStartType, GetConfig, SaveConfig, GetVersion, GetServiceDetails,
    SetRecovery, OpenLogs, OpenEventViewer, RevealPath, OpenPath,
} from '../wailsjs/go/main/App';
import { BrowserOpenURL } from '../wailsjs/runtime/runtime';

// Populated from the Go backend at startup (stamped at build time). Falls back
// to "dev" for un-stamped local builds.
let VERSION = 'dev';
const versionLabel = () => (VERSION[0] >= '0' && VERSION[0] <= '9' ? 'v' + VERSION : VERSION);
const GITHUB_URL = 'https://github.com/AnimeKaizoku/Windows-Service-Manager';

// ---------- state ----------
const state = {
    services: [],
    config: { views: [], favorites: [], autoRefresh: 0 },
    view: { type: 'builtin', id: 'all' },   // builtin|custom|account
    selection: new Set(),
    search: '',
    sort: { key: 'displayName', dir: 1 },
    lastIndex: -1,
    rendered: [],   // currently rendered (filtered+sorted) services
    expanded: new Map(),   // service name -> its detail <tr>, kept across renders
    busy: false,    // an action is running; only one runs at a time
};

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, html) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
};
const esc = (s) => String(s ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const svcByName = (name) => state.services.find((s) => s.name === name);
const fail = (what) => (err) => toast(`${what} failed: ${err}`, 'err');

const isRunning = (s) => s.state === 'Running';
const isStopped = (s) => s.state === 'Stopped';
const BUILTINS = [
    { id: 'all', label: 'All Services', dot: 'var(--blue)', match: () => true },
    { id: 'running', label: 'Running', dot: 'var(--green)', match: isRunning },
    { id: 'stopped', label: 'Stopped', dot: 'var(--red)', match: isStopped },
    { id: 'favorites', label: 'Favorites', dot: 'var(--yellow)', match: (s) => state.config.favorites.includes(s.name) },
];
const builtin = (id) => BUILTINS.find((b) => b.id === id) || BUILTINS[0];

// ---------- data ----------
// quiet refreshes come from polling and leave the status bar alone. Calls can
// overlap: a status poll never overrides a newer full list, but a full list
// still applies over a newer poll since it is the only thing that brings
// config changes.
let refreshSeq = 0, listAppliedSeq = 0;
async function refresh(quiet = false) {
    const seq = ++refreshSeq;
    if (!quiet) setStatus('Loading services…', 'busy');
    try {
        const services = await ListServices();
        if (seq < listAppliedSeq) return;
        listAppliedSeq = seq;
        state.services = services;
        if (!quiet) setStatus(`Loaded ${state.services.length} services.`);
    } catch (err) {
        if (!quiet) setStatus('Failed to load services: ' + err, 'error');
    }
    pruneSelection();
    renderAll();
}

// Updates just the state and PID of the named services. Far cheaper than
// refresh() since it skips every config read, so polling uses it.
let polling = false;
async function refreshStatus(names) {
    if (polling || !names.length) return;
    polling = true;
    const seq = ++refreshSeq;
    try {
        const statuses = await QueryStatus(names);
        if (seq < listAppliedSeq) return;
        const byName = new Map(statuses.map((st) => [st.name, st]));
        const changed = [];
        for (const s of state.services) {
            const st = byName.get(s.name);
            if (st && (st.state !== s.state || st.pid !== s.pid)) {
                s.state = st.state;
                s.pid = st.pid;
                changed.push(s);
            }
        }
        if (changed.length) renderStatus(changed);
    } catch (err) {
        console.error('query status', err);
    } finally {
        polling = false;
    }
}

// Polls the services an action touches while it runs and for a few seconds
// after, so pending transitions and services that exit right after starting
// show up without pressing F5.
const isPending = (s) => ['Starting', 'Stopping', 'Resuming', 'Pausing'].includes(s.state);
const tracked = new Set();
let pollTimer = null, pollUntil = 0;
function trackStatus(names) {
    names.forEach((n) => tracked.add(n));
    pollUntil = Date.now() + 5000;
    if (pollTimer) return;
    pollTimer = setInterval(() => {
        const pending = state.services.some((s) => tracked.has(s.name) && isPending(s));
        if (!state.busy && Date.now() > pollUntil && (!pending || Date.now() > pollUntil + 25000)) {
            clearInterval(pollTimer);
            pollTimer = null;
            tracked.clear();
            return;
        }
        refreshStatus([...tracked]);
    }, 1000);
}

// Optional background status refresh of every service, set from the toolbar.
// Skipped while the window is hidden or an action is already being polled.
let autoTimer = null;
function setAutoRefresh(sec) {
    clearInterval(autoTimer);
    autoTimer = sec > 0 ? setInterval(() => {
        if (!document.hidden && !pollTimer) refreshStatus(state.services.map((s) => s.name));
    }, sec * 1000) : null;
}

function accountLabel(a) {
    return (a && a.trim()) ? a : 'LocalSystem';
}

// Friendly, shortened account for display: drops the domain/authority prefix
// (e.g. "NT AUTHORITY\LocalService" -> "LocalService", ".\kaizoku" -> "kaizoku").
function shortAccount(a) {
    const full = accountLabel(a);
    const i = full.lastIndexOf('\\');
    return i >= 0 ? full.slice(i + 1) : full;
}

function accountCounts() {
    const map = new Map();
    for (const s of state.services) {
        const k = accountLabel(s.account);
        map.set(k, (map.get(k) || 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

// ---------- view / filter ----------
function viewLabel() {
    const v = state.view;
    if (v.type === 'custom') return state.config.views.find((x) => x.id === v.id)?.name;
    if (v.type === 'account') return shortAccount(v.id);
    return builtin(v.id).label;
}

function viewMatcher() {
    const v = state.view;
    if (v.type === 'account') return (s) => accountLabel(s.account) === v.id;
    if (v.type === 'custom') {
        const cv = state.config.views.find((x) => x.id === v.id);
        return cv ? (s) => inCustomView(cv, s) : () => true;
    }
    return builtin(v.id).match;
}

// A custom view matches by account substring or explicit list; a view with
// neither matches everything.
function inCustomView(cv, s) {
    const acct = (cv.account || '').trim().toLowerCase();
    const list = cv.services || [];
    if (!acct && !list.length) return true;
    return (acct && accountLabel(s.account).toLowerCase().includes(acct)) || list.includes(s.name);
}

function computeRendered() {
    const { key, dir } = state.sort;
    const inView = viewMatcher();
    const q = state.search.trim().toLowerCase();
    const matchesSearch = (s) => !q || [s.name, s.displayName, s.account, s.state, s.startType, String(s.pid || '')]
        .some((f) => String(f || '').toLowerCase().includes(q));
    const list = state.services.filter((s) => inView(s) && matchesSearch(s));
    list.sort((a, b) => {
        let av = a[key], bv = b[key];
        if (key === 'pid') { av = a.pid || 0; bv = b.pid || 0; return (av - bv) * dir; }
        av = String(av || '').toLowerCase();
        bv = String(bv || '').toLowerCase();
        return av < bv ? -dir : av > bv ? dir : 0;
    });
    state.rendered = list;
    return list;
}

// ---------- rendering ----------
function renderAll() {
    renderSidebar();
    renderTable();
}

function sideItem({ active, dotColor, label, badge, onClick, onEdit }) {
    const item = el('div', 'side-item' + (active ? ' active' : ''));
    if (dotColor) {
        const d = el('span', 'dot');
        d.style.background = dotColor;
        item.appendChild(d);
    }
    item.appendChild(el('span', 'label', esc(label)));
    if (onEdit) {
        const e = el('button', 'edit', '✎');
        e.title = 'Edit view';
        e.onclick = (ev) => { ev.stopPropagation(); onEdit(); };
        item.appendChild(e);
    }
    if (badge != null) item.appendChild(el('span', 'badge', String(badge)));
    item.onclick = onClick;
    return item;
}

function countFor(predicate) {
    return state.services.filter(predicate).length;
}

function renderSidebar() {
    const bv = $('#builtin-views');
    bv.innerHTML = '';
    for (const b of BUILTINS) {
        // Favorites counts the list itself, including services that are gone.
        const badge = b.id === 'favorites' ? state.config.favorites.length : countFor(b.match);
        bv.appendChild(sideItem({
            active: state.view.type === 'builtin' && state.view.id === b.id,
            dotColor: b.dot, label: b.label, badge,
            onClick: () => selectView({ type: 'builtin', id: b.id }),
        }));
    }

    const cv = $('#custom-views');
    cv.innerHTML = '';
    if (!state.config.views.length) {
        cv.appendChild(el('div', 'side-item', '<span class="label" style="color:var(--overlay0)">No views yet</span>'));
    }
    for (const v of state.config.views) {
        cv.appendChild(sideItem({
            active: state.view.type === 'custom' && state.view.id === v.id,
            dotColor: 'var(--mauve)', label: v.name, badge: countFor((s) => inCustomView(v, s)),
            onClick: () => selectView({ type: 'custom', id: v.id }),
            onEdit: () => openViewModal(v),
        }));
    }

    const al = $('#account-list');
    al.innerHTML = '';
    for (const [acct, n] of accountCounts()) {
        const item = sideItem({
            active: state.view.type === 'account' && state.view.id === acct,
            dotColor: 'var(--teal)', label: shortAccount(acct), badge: n,
            onClick: () => selectView({ type: 'account', id: acct }),
        });
        item.title = acct;
        al.appendChild(item);
    }
}

function statePill(s) {
    const cls = isRunning(s) ? 'running' : isStopped(s) ? 'stopped' : 'pending';
    return `<span class="pill ${cls}"><span class="dot"></span>${esc(s.state)}</span>`;
}

function rowHtml(s, i) {
    const sel = state.selection.has(s.name);
    const fav = state.config.favorites.includes(s.name);
    return `<tr data-i="${i}"${sel ? ' class="selected"' : ''}>
        <td class="col-check"><input type="checkbox" ${sel ? 'checked' : ''}/></td>
        <td>
          <div class="svc-cell">
            <button class="expander${state.expanded.has(s.name) ? ' open' : ''}" title="Details">▸</button>
            <div class="svc-name">
              <span class="svc-display">${fav ? '★ ' : ''}${esc(s.displayName || s.name)}</span>
              <span class="svc-id">${esc(s.name)}</span>
            </div>
          </div>
        </td>
        <td>${statePill(s)}</td>
        <td class="cell-start">${esc(s.startType)}</td>
        <td class="cell-pid">${s.pid ? s.pid : '-'}</td>
        <td class="cell-acct" title="${esc(accountLabel(s.account))}">${esc(shortAccount(s.account))}</td>
      </tr>`;
}

// Rows by service name, for patching selection and status in place.
const rowEls = new Map();

// Rebuilds the rows. Only needed when which rows show, or their order, may
// have changed; selection and status changes patch rows in place instead.
function renderTable() {
    // Re-attaching a details row drops focus; give it back afterwards.
    const focused = document.activeElement?.closest('tr.detail') ? document.activeElement : null;
    const list = computeRendered();
    const tbody = $('#rows');
    tbody.innerHTML = list.map(rowHtml).join('');
    rowEls.clear();
    const rows = [...tbody.children];
    list.forEach((s, i) => {
        rowEls.set(s.name, rows[i]);
        const detail = state.expanded.get(s.name);
        if (detail) rows[i].after(detail);
    });

    $('#view-title').textContent = viewLabel() || 'Services';
    const acctNote = state.view.type === 'account' ? ` · account "${state.view.id}"` : '';
    $('#view-meta').textContent = `${list.length} shown${acctNote}`;
    renderCounts(list);
    $('#empty').classList.toggle('hidden', list.length > 0);

    updateSortHeaders();
    updateSelCount();
    focused?.focus();
}

function renderCounts(list) {
    $('#counts').innerHTML =
        `<span class="count-pill run"><span class="dot"></span>${list.filter(isRunning).length} running</span>` +
        `<span class="count-pill stop"><span class="dot"></span>${list.filter(isStopped).length} stopped</span>`;
}

// Applies new states and PIDs to the changed rows. Rows only come or go, or
// move, when the view, sort or search looks at state or PID; then rebuild if
// they actually did.
function renderStatus(changed) {
    const v = state.view;
    const statusShapesRows = (v.type === 'builtin' && (v.id === 'running' || v.id === 'stopped'))
        || state.sort.key === 'state' || state.sort.key === 'pid' || state.search.trim();
    if (statusShapesRows) {
        const before = state.rendered.map((s) => s.name).join('\n');
        if (computeRendered().map((s) => s.name).join('\n') !== before) { renderAll(); return; }
    }
    for (const s of changed) {
        const tr = rowEls.get(s.name);
        if (!tr) continue;
        tr.children[2].innerHTML = statePill(s);
        tr.children[4].textContent = s.pid || '-';
    }
    renderCounts(state.rendered);
    renderSidebar();
}

function updateSortHeaders() {
    document.querySelectorAll('#grid th.sortable').forEach((th) => {
        th.classList.remove('sorted', 'asc');
        if (th.dataset.sort === state.sort.key) {
            th.classList.add('sorted');
            if (state.sort.dir === 1) th.classList.add('asc');
        }
    });
}

// ---------- selection ----------
function selectRow(name, index, ev) {
    if (ev.shiftKey && state.lastIndex >= 0) {
        const [a, b] = [state.lastIndex, index].sort((x, y) => x - y);
        if (!ev.ctrlKey) state.selection.clear();
        for (let i = a; i <= b; i++) state.selection.add(state.rendered[i].name);
    } else if (ev.ctrlKey) {
        if (state.selection.has(name)) state.selection.delete(name);
        else state.selection.add(name);
    } else {
        state.selection.clear();
        state.selection.add(name);
    }
    state.lastIndex = index;
    renderSelection();
}

function clearSelection() {
    state.selection.clear();
    state.lastIndex = -1;
}

function selectAllShown() {
    state.rendered.forEach((s) => state.selection.add(s.name));
    renderSelection();
}

function renderSelection() {
    for (const [name, tr] of rowEls) {
        const on = state.selection.has(name);
        tr.classList.toggle('selected', on);
        tr.querySelector('input').checked = on;
    }
    updateSelCount();
}

function pruneSelection() {
    const names = new Set(state.services.map((s) => s.name));
    for (const n of [...state.selection]) if (!names.has(n)) state.selection.delete(n);
}

// Only rows currently shown count, so a row hidden by a view filter or a
// refresh is never acted on.
function selectedNames() {
    return state.rendered.filter((s) => state.selection.has(s.name)).map((s) => s.name);
}

function updateSelCount() {
    const n = selectedNames().length;
    $('#selcount').textContent = n ? `${n} selected` : '';
    $('#check-all').checked = state.rendered.length > 0 && n === state.rendered.length;
}

function toggleFavorite(name) {
    const f = state.config.favorites;
    const i = f.indexOf(name);
    if (i >= 0) f.splice(i, 1); else f.push(name);
    persist();
    renderAll();
}

// ---------- actions ----------
const ACTIONS = {
    start: () => runAction('Started', StartServices),
    stop: () => stopSelected(),
    restart: () => runAction('Restarted', RestartServices),
};

function setBusy(on) {
    state.busy = on;
    document.querySelectorAll('[data-act], [data-startmode], #start-all-auto').forEach((b) => { b.disabled = on; });
}

async function runAction(label, fn, names = selectedNames()) {
    if (!names.length) { toast('Select one or more services first.', 'err'); return; }
    if (state.busy) { toast('Another action is still running.', 'err'); return; }
    setBusy(true);
    setStatus(`${label} ${names.length} service(s)…`, 'busy');
    trackStatus(names);
    try {
        const results = await fn(names);
        const ok = results.filter((r) => r.ok).length;
        const failed = results.filter((r) => !r.ok);
        if (failed.length) {
            toast(`${label}: ${ok} ok, ${failed.length} failed. ${failed[0].error}`, 'err');
            setStatus(`${label}: ${ok} succeeded, ${failed.length} failed.`, 'error');
        } else {
            toast(`${label} ${ok} service(s).`, 'ok');
            setStatus(`${label} ${ok} service(s).`);
        }
    } catch (err) {
        toast(`${label} failed: ${err}`, 'err');
        setStatus(`${label} failed: ${err}`, 'error');
    }
    setBusy(false);
    trackStatus([]);
    await refresh(true);
}

async function stopSelected() {
    const names = selectedNames();
    let msg = names.length > 1
        ? `Stop ${names.length} services? Running services that depend on them are stopped too.` : '';
    if (names.length === 1) {
        const d = await GetServiceDetails(names[0]).catch(() => null);
        const running = (d?.dependents || []).filter((n) => svcByName(n)?.state === 'Running');
        if (running.length) msg = `Stopping ${names[0]} also stops: ${running.join(', ')}.`;
    }
    if (msg && !await confirmModal('Stop services', msg, 'Stop')) return;
    runAction('Stopped', StopServices, names);
}

async function setStartMode(mode) {
    const n = selectedNames().length;
    if (mode === 'disabled' && n && !await confirmModal('Disable services',
        `Set ${n} service(s) to Disabled? They won't start, even manually, until re-enabled.`, 'Disable')) return;
    runAction('Set ' + mode, (names) => SetStartType(names, mode));
}

function startAllAuto() {
    const names = state.rendered
        .filter((s) => isStopped(s) && s.startType.startsWith('Automatic'))
        .map((s) => s.name);
    if (!names.length) { toast('No stopped Automatic services in this view.', 'err'); return; }
    runAction('Started', StartServices, names);
}

async function openLogs(name) {
    try { toast('Opened ' + await OpenLogs(name), 'ok'); }
    catch (err) { fail('Open logs')(err); }
}

function openEventViewer(name) {
    OpenEventViewer(name, svcByName(name)?.displayName || '').catch(fail('Event Viewer'));
}

// ---------- context menu ----------
function closeContextMenu() {
    const m = document.getElementById('ctx-menu');
    if (m) m.remove();
}

function openContextMenu(ev, svc, index) {
    closeContextMenu();
    // If the right-clicked row isn't part of the selection, select just it.
    if (!state.selection.has(svc.name)) selectRow(svc.name, index, {});
    const n = selectedNames().length;
    const fav = state.config.favorites.includes(svc.name);

    const menu = el('div', 'ctx-menu');
    menu.id = 'ctx-menu';
    const target = n > 1 ? `${n} services` : (svc.displayName || svc.name);
    menu.appendChild(el('div', 'ctx-title', esc(target)));

    const add = (ico, label, fn, cls) => {
        const it = el('div', 'ctx-item' + (cls ? ' ' + cls : ''));
        it.innerHTML = `<span class="ico">${ico}</span><span>${esc(label)}</span>`;
        it.onclick = () => { closeContextMenu(); fn(); };
        menu.appendChild(it);
    };
    const sep = () => menu.appendChild(el('div', 'ctx-sep'));

    add('▶', 'Start', ACTIONS.start);
    add('⏹', 'Stop', ACTIONS.stop, 'danger');
    add('↻', 'Restart', ACTIONS.restart);
    sep();
    add('A', 'Set Automatic', () => setStartMode('auto'));
    add('M', 'Set Manual', () => setStartMode('manual'));
    add('D', 'Set Disabled', () => setStartMode('disabled'), 'danger');
    sep();
    add('▸', state.expanded.has(svc.name) ? 'Hide details' : 'Show details', () => toggleDetails(svc.name));
    add('≡', 'Open logs', () => openLogs(svc.name));
    add('⚑', 'Event Viewer', () => openEventViewer(svc.name));
    sep();
    add('★', fav ? 'Remove from Favorites' : 'Add to Favorites', () => toggleFavorite(svc.name));
    add('⧉', 'Copy service name', () => copyText(svc.name));

    // position, keeping the menu on-screen
    document.body.appendChild(menu);
    const r = menu.getBoundingClientRect();
    let x = ev.clientX, y = ev.clientY;
    if (x + r.width > window.innerWidth) x = window.innerWidth - r.width - 6;
    if (y + r.height > window.innerHeight) y = window.innerHeight - r.height - 6;
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
}

async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        toast('Copied: ' + text, 'ok');
    } catch {
        toast('Copy failed.', 'err');
    }
}

// ---------- modals ----------
// Renders a modal into #modal-root. Clicking the backdrop calls onDismiss,
// which defaults to closing it. Returns close.
function openModal({ width, head, body, foot, onDismiss }) {
    const root = $('#modal-root');
    root.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal"${width ? ` style="width:${width}px;"` : ''}>
          <div class="modal-head">${head}</div>
          <div class="modal-body">${body}</div>
          <div class="modal-foot">${foot}</div>
        </div>
      </div>`;
    const close = () => { root.innerHTML = ''; };
    $('.modal-backdrop').onclick = (e) => { if (e.target === e.currentTarget) (onDismiss || close)(); };
    return close;
}

function confirmModal(title, message, okLabel) {
    return new Promise((resolve) => {
        const done = (ok) => { close(); resolve(ok); };
        const close = openModal({
            width: 420,
            head: esc(title),
            body: `<p style="color:var(--subtext1);">${esc(message)}</p>`,
            foot: `<button class="btn ghost" id="c-cancel">Cancel</button>
                   <button class="btn act-stop" id="c-ok">${esc(okLabel)}</button>`,
            onDismiss: () => done(false),
        });
        $('#c-cancel').onclick = () => done(false);
        $('#c-ok').onclick = () => done(true);
        $('#c-ok').focus();
    });
}

// ---------- export ----------
function exportData() {
    const close = openModal({
        width: 420,
        head: 'Export view',
        body: `<p style="color:var(--subtext1);">Export <b>${state.rendered.length}</b> service(s) from
            “${esc(viewLabel() || 'services')}”. Choose a format:</p>`,
        foot: `<button class="btn ghost" id="x-cancel">Cancel</button>
            <div style="display:flex;gap:8px;">
              <button class="btn ghost" id="x-json">Export JSON</button>
              <button class="btn primary" id="x-csv">Export CSV</button>
            </div>`,
    });
    $('#x-cancel').onclick = close;
    $('#x-csv').onclick = () => { close(); doExport('csv'); };
    $('#x-json').onclick = () => { close(); doExport('json'); };
}

function doExport(fmt) {
    const rows = state.rendered;
    let blob, fname;
    if (fmt === 'csv') {
        const head = ['Name', 'DisplayName', 'State', 'StartType', 'PID', 'Account'];
        const lines = [head.join(',')].concat(rows.map((s) =>
            [s.name, s.displayName, s.state, s.startType, s.pid || '', accountLabel(s.account)]
                .map((v) => `"${String(v).replaceAll('"', '""')}"`).join(',')));
        blob = new Blob([lines.join('\r\n')], { type: 'text/csv' });
        fname = 'services.csv';
    } else {
        blob = new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' });
        fname = 'services.json';
    }
    const url = URL.createObjectURL(blob);
    const a = el('a');
    a.href = url; a.download = fname; a.click();
    URL.revokeObjectURL(url);
    toast(`Exported ${rows.length} services.`, 'ok');
}

// ---------- custom views modal ----------
function openViewModal(existing) {
    const view = existing || { id: '', name: '', account: '', services: [] };
    const isEdit = !!existing;
    const picked = new Set(view.services || []);

    const close = openModal({
        head: isEdit ? 'Edit view' : 'New view',
        body: `
            <div class="field">
              <label>View name</label>
              <input type="text" id="m-name" value="${esc(view.name)}" placeholder="e.g. Bots, Web stack, SQL…"/>
            </div>
            <div class="field">
              <label>Filter by logon account (optional)</label>
              <input type="text" id="m-acct" value="${esc(view.account || '')}" placeholder="substring, e.g. svc-bots"/>
              <span class="hint">Any service whose “Log On As” account contains this text is included.</span>
            </div>
            <div class="field">
              <label>Pick specific services (optional)</label>
              <input type="text" id="m-filter" placeholder="filter list…"/>
              <div class="svc-picker" id="m-picker"></div>
            </div>`,
        foot: `
            <button class="btn ghost" id="m-delete" style="${isEdit ? '' : 'visibility:hidden'}">Delete</button>
            <div style="display:flex;gap:8px;">
              <button class="btn ghost" id="m-cancel">Cancel</button>
              <button class="btn primary" id="m-save">Save</button>
            </div>`,
    });

    const picker = $('#m-picker');
    const drawPicker = (filter = '') => {
        picker.innerHTML = '';
        const f = filter.toLowerCase();
        state.services
            .filter((s) => !f || s.name.toLowerCase().includes(f) || (s.displayName || '').toLowerCase().includes(f))
            .slice(0, 400)
            .forEach((s) => {
                const lab = el('label');
                lab.innerHTML = `<input type="checkbox" ${picked.has(s.name) ? 'checked' : ''}/>
                    <span>${esc(s.displayName || s.name)} <span style="color:var(--overlay1)">· ${esc(s.name)}</span></span>`;
                lab.querySelector('input').onchange = (e) => {
                    if (e.target.checked) picked.add(s.name); else picked.delete(s.name);
                };
                picker.appendChild(lab);
            });
    };
    drawPicker();
    $('#m-filter').oninput = (e) => drawPicker(e.target.value);

    $('#m-cancel').onclick = close;
    $('#m-save').onclick = () => {
        const name = $('#m-name').value.trim();
        if (!name) { toast('Give the view a name.', 'err'); return; }
        const data = {
            id: view.id || ('v' + Date.now().toString(36)),
            name,
            account: $('#m-acct').value.trim(),
            services: [...picked],
        };
        if (isEdit) {
            const idx = state.config.views.findIndex((v) => v.id === view.id);
            state.config.views[idx] = data;
        } else {
            state.config.views.push(data);
        }
        persist();
        state.view = { type: 'custom', id: data.id };
        close();
        renderAll();
        toast(`View “${name}” saved.`, 'ok');
    };
    $('#m-delete').onclick = () => {
        state.config.views = state.config.views.filter((v) => v.id !== view.id);
        if (state.view.type === 'custom' && state.view.id === view.id)
            state.view = { type: 'builtin', id: 'all' };
        persist();
        close();
        renderAll();
        toast('View deleted.', 'ok');
    };
}

// ---------- details ----------
function toggleDetails(name) {
    const row = rowEls.get(name);
    let detail = state.expanded.get(name);
    if (detail) {
        detail.remove();
        state.expanded.delete(name);
    } else {
        detail = el('tr', 'detail', '<td colspan="6"><div class="detail-body">Loading…</div></td>');
        state.expanded.set(name, detail);
        row?.after(detail);
        loadDetails(name);
    }
    row?.querySelector('.expander').classList.toggle('open', state.expanded.has(name));
}

async function loadDetails(name) {
    const tr = state.expanded.get(name);
    if (!tr) return;
    const body = tr.querySelector('.detail-body');
    try {
        renderDetails(body, await GetServiceDetails(name));
    } catch (err) {
        body.textContent = `Could not read details: ${err}`;
    }
}

const RECOVERY_LABELS = {
    none: 'Take no action',
    restart: 'Restart the service',
    run: 'Run a program',
    reboot: 'Restart the computer',
};

function renderDetails(body, d) {
    const none = (msg) => `<span class="muted">${msg}</span>`;
    const list = (xs) => (xs.length ? xs.map(esc).join(', ') : none('None'));
    const r = d.recovery;
    // Windows repeats the last action for every later failure, so pad to the
    // three slots services.msc shows.
    const steps = [0, 1, 2].map((i) => r.steps[Math.min(i, r.steps.length - 1)] || { type: 'none', delayMs: 60000 });
    // "Run a program" is only offered when one is configured; it can't be set here.
    const types = Object.keys(RECOVERY_LABELS)
        .filter((t) => t !== 'run' || r.command || steps.some((st) => st.type === 'run'));
    const step = (i, label) => `<div class="step"><label>${label}<select data-step="${i}">${types.map((t) =>
        `<option value="${t}" ${steps[i].type === t ? 'selected' : ''}>${RECOVERY_LABELS[t]}</option>`).join('')}</select></label>
        <label>Delay (seconds)<input type="number" min="0" step="any" data-delay="${i}" value="${steps[i].delayMs / 1000}"/></label></div>`;
    const logs = d.logFiles.map((f, i) =>
        `<span class="mono">${esc(f)}</span> <button class="link" data-open="${i}">Open</button>`).join('<br>');

    body.innerHTML = `
      <dl class="detail-grid">
        <dt>Description</dt><dd>${esc(d.description) || none('None')}</dd>
        <dt>Path</dt><dd><span class="mono">${esc(d.binaryPath)}</span>
          ${d.exePath ? '<button class="link" data-reveal>Show in Explorer</button>' : ''}</dd>
        <dt>Depends on</dt><dd>${list(d.dependencies)}</dd>
        <dt>Needed by</dt><dd>${list(d.dependents)}</dd>
        <dt>Logs</dt><dd>${logs || none('No log file configured')}
          <button class="link" data-events>Event Viewer</button></dd>
      </dl>
      <div class="recovery">
        <div class="recovery-head">Recovery</div>
        <div class="recovery-row">
          ${step(0, 'First failure')}${step(1, 'Second failure')}${step(2, 'Later failures')}
        </div>
        <div class="recovery-row">
          <label>Reset fail count after (hours)<input type="number" min="0" step="any" data-reset
            data-orig="${r.resetPeriodSec}" value="${+(r.resetPeriodSec / 3600).toFixed(2)}"/></label>
          <label class="check"><input type="checkbox" data-noncrash ${r.nonCrash ? 'checked' : ''}/>
            Also when it stops with an error</label>
          <button class="btn primary" data-save>Save recovery</button>
        </div>
        ${r.command ? `<div class="muted">Program: <span class="mono">${esc(r.command)}</span></div>` : ''}
      </div>`;

    const reveal = body.querySelector('[data-reveal]');
    if (reveal) reveal.onclick = () => RevealPath(d.exePath).catch(fail('Show in Explorer'));
    body.querySelectorAll('[data-open]').forEach((b) => {
        b.onclick = () => OpenPath(d.logFiles[b.dataset.open]).catch(fail('Open'));
    });
    body.querySelector('[data-events]').onclick = () => openEventViewer(d.name);
    body.querySelector('[data-save]').onclick = () => saveRecovery(body, d.name);
}

async function saveRecovery(body, name) {
    const num = (input) => Math.max(0, Number(input.value) || 0);
    const steps = [...body.querySelectorAll('[data-step]')].map((sel) => ({
        type: sel.value,
        delayMs: Math.round(num(body.querySelector(`[data-delay="${sel.dataset.step}"]`)) * 1000),
    }));
    // The hours box is rounded for display; keep the exact value unless edited.
    const reset = body.querySelector('[data-reset]');
    const resetPeriodSec = reset.value === reset.defaultValue
        ? Number(reset.dataset.orig) : Math.round(num(reset) * 3600);
    if (steps.some((st) => st.type === 'reboot') && !await confirmModal('Restart the computer',
        `A failure of ${name} will restart the whole computer. Save anyway?`, 'Save')) return;
    try {
        await SetRecovery(name, {
            steps,
            resetPeriodSec,
            nonCrash: body.querySelector('[data-noncrash]').checked,
            command: '',
        });
        toast(`Recovery settings saved for ${name}.`, 'ok');
        loadDetails(name);
    } catch (err) {
        fail('Saving recovery')(err);
    }
}

// ---------- about ----------
function openAbout() {
    const close = openModal({
        width: 440,
        head: 'About',
        body: `
            <div class="about-row">
              <img class="about-logo" src="/logo.png" alt="Kaizoku"/>
              <div>
                <div style="font-size:17px;font-weight:700;">Kaizoku Service Manager</div>
                <div style="color:var(--subtext0);margin-top:2px;">${versionLabel()}</div>
                <div style="color:var(--overlay1);font-size:12px;margin-top:6px;">AGPL-3.0 &copy; 2026 TsunayoshiSawada</div>
              </div>
            </div>
            <p style="color:var(--subtext1);">Manage Windows services grouped by logon account and your own custom views.</p>`,
        foot: `<button class="btn ghost" id="a-close">Close</button>
            <button class="btn primary" id="a-github">View on GitHub</button>`,
    });
    $('#a-close').onclick = close;
    $('#a-github').onclick = () => { BrowserOpenURL(GITHUB_URL); };
}

// ---------- misc ----------
function selectView(v) {
    state.view = v;
    clearSelection();
    renderAll();
}

function setStatus(msg, cls) {
    const s = $('#status');
    s.textContent = msg;
    s.className = cls || '';
}

function toast(msg, kind) {
    const t = el('div', 'toast ' + (kind || ''));
    t.textContent = msg;
    $('#toast-root').appendChild(t);
    setTimeout(() => t.remove(), 4200);
}

async function persist() {
    try { await SaveConfig(state.config); }
    catch (err) { console.error('save config', err); }
}

// ---------- wiring ----------
function wire() {
    $('#refresh-btn').onclick = () => refresh();
    $('#new-view-btn').onclick = () => openViewModal(null);
    $('#about-btn').onclick = openAbout;
    $('#start-all-auto').onclick = startAllAuto;
    $('#export-btn').onclick = exportData;

    document.querySelectorAll('[data-act]').forEach((b) => {
        b.onclick = () => ACTIONS[b.dataset.act]();
    });
    document.querySelectorAll('[data-startmode]').forEach((b) => {
        b.onclick = () => setStartMode(b.dataset.startmode);
    });

    $('#auto-refresh').onchange = (e) => {
        state.config.autoRefresh = Number(e.target.value);
        persist();
        setAutoRefresh(state.config.autoRefresh);
    };

    $('#search').oninput = (e) => {
        state.search = e.target.value;
        clearSelection();
        renderTable();
    };

    $('#check-all').onclick = (e) => {
        if (e.target.checked) selectAllShown();
        else {
            state.rendered.forEach((s) => state.selection.delete(s.name));
            renderSelection();
        }
    };

    // Row events are delegated so a render doesn't rebind them per row. Detail
    // rows carry no data-i, so clicks inside them are ignored here.
    const rows = $('#rows');
    const rowOf = (e) => {
        const tr = e.target.closest('tr[data-i]');
        return tr && { i: Number(tr.dataset.i), s: state.rendered[tr.dataset.i] };
    };
    rows.onclick = (e) => {
        const r = rowOf(e);
        if (!r) return;
        if (e.target.matches('input[type="checkbox"]')) selectRow(r.s.name, r.i, { shiftKey: e.shiftKey, ctrlKey: true });
        else if (e.target.closest('.expander')) toggleDetails(r.s.name);
        else selectRow(r.s.name, r.i, e);
    };
    rows.ondblclick = (e) => {
        const r = rowOf(e);
        if (r) toggleDetails(r.s.name);
    };
    rows.oncontextmenu = (e) => {
        const r = rowOf(e);
        if (!r) return;
        e.preventDefault();
        openContextMenu(e, r.s, r.i);
    };

    document.querySelectorAll('#grid th.sortable').forEach((th) => {
        th.onclick = () => {
            const k = th.dataset.sort;
            if (state.sort.key === k) state.sort.dir *= -1;
            else state.sort = { key: k, dir: 1 };
            renderTable();
        };
    });

    document.addEventListener('mousedown', (e) => {
        const m = document.getElementById('ctx-menu');
        if (m && !m.contains(e.target)) closeContextMenu();
    });
    document.addEventListener('scroll', closeContextMenu, true);
    window.addEventListener('blur', closeContextMenu);

    document.addEventListener('keydown', (e) => {
        // Leave keys alone while typing in the search box or a details field.
        const typing = document.activeElement?.matches('input:not([type="checkbox"]), select, textarea');
        if (e.key === 'Escape') closeContextMenu();
        if (e.key === 'F5') { e.preventDefault(); refresh(); }
        if (e.key === '/' && !typing) { e.preventDefault(); $('#search').focus(); }
        if (e.ctrlKey && e.key.toLowerCase() === 'a' && !typing) {
            e.preventDefault();
            selectAllShown();
        }
    });
}

async function init() {
    wire();
    const [version, config] = await Promise.all([
        GetVersion().catch((err) => { console.error('load version', err); return VERSION; }),
        GetConfig().catch((err) => { console.error('load config', err); return state.config; }),
    ]);
    VERSION = version;
    state.config = config;
    $('#auto-refresh').value = String(state.config.autoRefresh);
    setAutoRefresh(state.config.autoRefresh);
    await refresh();
}

init();
