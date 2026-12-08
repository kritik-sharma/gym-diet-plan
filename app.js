// Browser-only app: Google sign-in (GIS token client) + the user's own Google Sheet as the database.
// Security rules (see README): token in memory only; sheet data rendered via textContent/createElement only;
// all writes valueInputOption=RAW; everything stored locally is keyed by the Google permissionId.
import * as L from './logic.js';

// Public OAuth client IDs (not secrets). Separate clients so prod never allows localhost. See README.
const CLIENT_ID = location.hostname === 'localhost'
  ? 'YOUR_DEV_CLIENT_ID.apps.googleusercontent.com'
  : '20003004397-k2f7qn5ovg58rpv13lt8q7a6f68qeq1s.apps.googleusercontent.com';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const RANGES = ['Workouts!A2:G', 'Diet!A2:G', 'StrengthLog!A2:H', 'CardioLog!A2:J', 'FoodLog!A2:G'];
const LOG_TABS = ['StrengthLog', 'CardioLog', 'FoodLog'];

// ---- state: the token lives only in this variable ----
let token = null;
let lastGrant = null;
let user = null; // { id: permissionId, email }
let sheetId = null;
let data = emptyData();
let snapshot = { Workouts: '[]', Diet: '[]' };
let draft = null;
let planDay = L.dayName();
let view = 'today';

function emptyData() { return { workouts: [], diet: [], strength: [], cardio: [], food: [] }; }
const $ = (id) => document.getElementById(id);
const eq = (a, b) => a.toLowerCase() === b.toLowerCase();

// Safe DOM builder: props are DOM properties (textContent, never innerHTML), children become text nodes.
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...children.flat().filter((c) => c != null && c !== false && c !== ''));
  return el;
}

function setStatus(msg, isError = false) {
  const s = $('status');
  s.textContent = msg;
  s.classList.toggle('error', isError);
  s.hidden = !msg;
}

// ---------------- auth ----------------
class NeedAuth extends Error {}
let tokenClient = null;
let pendingGrant = null;
let regrant = null;

function initGis() {
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CLIENT_ID,
    scope: SCOPE,
    callback: (r) => pendingGrant?.(r),
    error_callback: (e) => pendingGrant?.({ error: e?.type || 'popup_error' }),
  });
}

function requestToken(prompt, hint) {
  return new Promise((resolve, reject) => {
    pendingGrant = (r) => {
      pendingGrant = null;
      if (r.error) reject(new NeedAuth(r.error));
      else resolve(r);
    };
    tokenClient.requestAccessToken(hint ? { prompt, login_hint: hint } : { prompt });
  });
}

// Get a token and find out whose it is. With expectId (re-auth), refuse a token for another account.
async function grant(prompt, expectId) {
  const r = await requestToken(prompt, user?.email);
  if (!google.accounts.oauth2.hasGrantedAllScopes(r, SCOPE)) {
    showAuthBar('Access to your tracker sheet was not granted.', 'Grant access');
    throw new NeedAuth('scope');
  }
  const res = await fetch(`${DRIVE}/about?fields=user(permissionId,emailAddress)`, {
    headers: { Authorization: `Bearer ${r.access_token}` },
  });
  if (!res.ok) throw new Error(`Could not read account (${res.status})`);
  const u = (await res.json()).user;
  if (expectId && u.permissionId !== expectId) {
    google.accounts.oauth2.revoke(r.access_token, () => {});
    throw new NeedAuth('account mismatch');
  }
  token = r.access_token;
  lastGrant = r;
  return { id: u.permissionId, email: u.emailAddress };
}

// One shared silent re-auth, so parallel 401s don't stack popups.
const reauth = () => (regrant ??= grant('', user.id).finally(() => { regrant = null; }));

async function api(url, opts = {}, retried = false) {
  if (!token) throw new NeedAuth('signed out');
  const headers = { Authorization: `Bearer ${token}` };
  if (opts.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { ...opts, headers });
  if (res.status === 401) {
    token = null;
    if (retried) { showReconnect(); throw new NeedAuth('401'); }
    try { await reauth(); } catch (e) { showReconnect(); throw e instanceof NeedAuth ? e : new NeedAuth(String(e)); }
    return api(url, opts, true);
  }
  if (res.status === 403 && lastGrant && !google.accounts.oauth2.hasGrantedAllScopes(lastGrant, SCOPE)) {
    showAuthBar('Access to your tracker sheet is missing.', 'Grant access');
    throw new NeedAuth('403');
  }
  if (!res.ok) throw Object.assign(new Error(`Google API error ${res.status}`), { status: res.status });
  return res.status === 204 ? null : res.json();
}

function showAuthBar(msg, label) {
  $('authmsg').textContent = msg;
  $('authbtn').textContent = label;
  $('authbar').hidden = false;
}
const showReconnect = () => showAuthBar('Your session expired.', 'Tap to reconnect');

async function reconnect() {
  if (!user) return signIn();
  try {
    await reauth(); // runs from a user tap, so the popup isn't blocked
    $('authbar').hidden = true;
    setStatus('');
    if (!sheetId) return startSession();
    await flush();
  } catch (e) {
    setStatus(e.message === 'account mismatch'
      ? 'That was a different Google account. Sign out first to switch accounts.'
      : 'Could not reconnect. Try again.', true);
  }
}

async function signIn() {
  try {
    setStatus('Signing in…');
    user = await grant('select_account');
    $('authbar').hidden = true;
    await startSession();
  } catch (e) {
    fail(e, 'Sign-in was cancelled or failed.');
  }
}

function signOut() {
  if (token) google.accounts.oauth2.revoke(token, () => {});
  token = null; lastGrant = null; user = null; sheetId = null;
  data = emptyData(); draft = null; session.clear();
  $('authbar').hidden = true;
  setStatus('');
  $('app').hidden = true;
  $('signin').hidden = false;
  // That user's unsent queue stays in localStorage under their own permissionId.
}

function fail(e, fallback) {
  if (e instanceof NeedAuth) { if (!user) setStatus(fallback || '', true); return; }
  console.error(e);
  setStatus(navigator.onLine ? (fallback || e.message || 'Something went wrong.') : 'You are offline. Logs are queued and will sync.', true);
}

// ---------------- sheet ----------------
async function startSession() {
  $('signin').hidden = true;
  $('app').hidden = false;
  $('who').textContent = user.email;
  setStatus('Loading your sheet…');
  sheetId = await openSheet();
  await loadAll();
  setStatus('');
  render();
  flush();
}

// Cached sheet ID per user: checked (not trashed/deleted) in parallel with the tab check,
// so a cached start costs no extra round trip. Falls back to a Drive search.
async function openSheet() {
  const key = `gt:${user.id}:sheetId`;
  let cached = null;
  try { cached = localStorage.getItem(key); } catch { /* storage blocked: just search */ }
  if (cached) {
    try {
      const [file] = await Promise.all([
        api(`${DRIVE}/files/${encodeURIComponent(cached)}?fields=trashed`),
        ensureTabs(cached, false),
      ]);
      if (!file.trashed) return cached;
    } catch (e) {
      if (e.status !== 403 && e.status !== 404) throw e;
    }
    try { localStorage.removeItem(key); } catch { /* ignore */ }
  }
  const { id, created } = await findOrCreateSheet();
  // Only cache an ID that search returned. A sheet this device just created might be a duplicate
  // from a two-device first login, and the next search will point us at the oldest one instead.
  if (!created) try { localStorage.setItem(key, id); } catch { /* ignore */ }
  return id;
}

async function findOrCreateSheet() {
  const q = "appProperties has { key='app' and value='gymtracker' } and trashed = false"
    + " and mimeType = 'application/vnd.google-apps.spreadsheet'";
  const params = new URLSearchParams({ q, orderBy: 'createdTime', fields: 'files(id,createdTime)', pageSize: '10' });
  // Oldest wins, in case two devices both created one on first login.
  let id = (await api(`${DRIVE}/files?${params}`)).files?.[0]?.id;
  const created = !id;
  if (created) {
    id = (await api(`${DRIVE}/files?fields=id`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Gym & Diet Tracker', mimeType: 'application/vnd.google-apps.spreadsheet', appProperties: { app: 'gymtracker' } }),
    })).id;
  }
  await ensureTabs(id, created);
  return { id, created };
}

async function ensureTabs(id, created) {
  const existing = (await api(`${SHEETS}/${id}?fields=sheets.properties(sheetId,title)`)).sheets.map((s) => s.properties);
  const missing = Object.keys(L.HEADERS).filter((t) => !existing.some((s) => s.title === t));
  if (!missing.length) return;
  const requests = missing.map((title) => ({ addSheet: { properties: { title, gridProperties: { frozenRowCount: 1 } } } }));
  if (created) requests.push(...existing.map((s) => ({ deleteSheet: { sheetId: s.sheetId } }))); // default "Sheet1"
  await api(`${SHEETS}/${id}:batchUpdate`, { method: 'POST', body: JSON.stringify({ requests }) });
  await api(`${SHEETS}/${id}/values:batchUpdate`, {
    method: 'POST',
    body: JSON.stringify({ valueInputOption: 'RAW', data: missing.map((t) => ({ range: `${t}!A1`, values: [L.HEADERS[t]] })) }),
  });
}

async function batchGet(ranges) {
  const p = new URLSearchParams({ valueRenderOption: 'UNFORMATTED_VALUE' });
  ranges.forEach((r) => p.append('ranges', r));
  return (await api(`${SHEETS}/${sheetId}/values:batchGet?${p}`)).valueRanges.map((v) => v.values ?? []);
}

async function loadAll() {
  const [w, d, s, c, f] = await batchGet(RANGES);
  snapshot = { Workouts: JSON.stringify(w), Diet: JSON.stringify(d) };
  const q = readQueue(user.id); // show queued (unsynced) logs too; IDs dedupe once they land
  const queued = (tab) => q.filter((i) => i.tab === tab).map((i) => i.row);
  data = {
    workouts: L.parseWorkouts(w),
    diet: L.parseDiet(d),
    strength: L.parseStrengthLog([...s, ...queued('StrengthLog')]),
    cardio: L.parseCardioLog([...c, ...queued('CardioLog')]),
    food: L.parseFoodLog([...f, ...queued('FoodLog')]),
  };
  draft = null;
}

// ---------------- offline queue (per user) ----------------
const qKey = (owner) => `gt:${owner}:queue`;
function readQueue(owner) {
  try { return L.queueForOwner(JSON.parse(localStorage.getItem(qKey(owner)) ?? '[]'), owner); } catch { return []; }
}
function writeQueue(owner, q) {
  try {
    if (q.length) localStorage.setItem(qKey(owner), JSON.stringify(q));
    else localStorage.removeItem(qKey(owner));
  } catch { setStatus('Could not save the offline queue on this device.', true); }
}

function logEntry(tab, row) {
  const owner = user.id;
  writeQueue(owner, [...readQueue(owner), { owner, tab, id: row[0], row }]);
  if (tab === 'StrengthLog') data.strength.push(...L.parseStrengthLog([row]));
  else if (tab === 'CardioLog') data.cardio.push(...L.parseCardioLog([row]));
  else data.food.push(...L.parseFoodLog([row]));
  render();
  flush();
}

async function flush() {
  if (!token || !user || !sheetId) return updateBadge();
  const owner = user.id;
  const sid = sheetId;
  const run = async () => {
    for (const [tab, items] of L.groupBy(readQueue(owner), (i) => i.tab)) {
      if (!LOG_TABS.includes(tab)) continue;
      if (user?.id !== owner) return; // account changed mid-flush: never write A's rows with B's session
      await api(`${SHEETS}/${sid}/values/${tab}!A1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
        method: 'POST',
        body: JSON.stringify({ values: items.map((i) => i.row) }),
      });
      const sent = new Set(items.map((i) => i.id));
      writeQueue(owner, readQueue(owner).filter((i) => !sent.has(i.id)));
    }
  };
  try {
    if (navigator.locks) await navigator.locks.request('gt-flush', run);
    else await run();
  } catch (e) {
    fail(e);
  } finally {
    updateBadge();
  }
}

function updateBadge() {
  const n = user ? readQueue(user.id).length : 0;
  $('pending').textContent = n ? `${n} pending` : '';
  $('pending').hidden = !n;
}

// ---------------- views ----------------
function render() {
  for (const v of ['today', 'diet', 'plan', 'history']) {
    $(`view-${v}`).hidden = v !== view;
    document.querySelector(`[data-view="${v}"]`).setAttribute('aria-current', v === view ? 'page' : 'false');
  }
  ({ today: renderToday, diet: renderDiet, plan: renderPlan, history: renderHistory })[view]();
  updateBadge();
}

function field(text, value = '', type = 'number') {
  const props = { type, value: value == null ? '' : String(value) };
  if (type === 'number') Object.assign(props, { inputMode: 'decimal', step: 'any', min: '0' });
  const input = h('input', props);
  return { input, label: h('label', { className: 'field' }, h('span', { textContent: text }), input) };
}

const fmtCardio = (c) => [
  c.duration != null && `${c.duration} min`,
  c.distance != null && `${c.distance} km`,
  c.resistance && `resistance ${c.resistance}`,
  c.incline != null && `${c.incline}% incline`,
  c.speed != null && `${c.speed} km/h`,
].filter(Boolean).join(' · ');

// Today's workout swap (e.g. do Tue's missed plan on Wed). Per user, this device, today only; the plan itself is untouched.
const swapKey = () => `gt:${user.id}:swap`;
function readSwap() {
  try { return JSON.parse(localStorage.getItem(swapKey())); } catch { return null; }
}
function setSwap(date, day) {
  try {
    if (day === L.dayName()) localStorage.removeItem(swapKey());
    else localStorage.setItem(swapKey(), JSON.stringify({ date, day }));
  } catch { setStatus('Could not save the swap on this device.', true); }
  render();
}

// ---- small render helpers (no innerHTML; dynamic sizes go through CSSOM so the CSP needs no inline styles) ----
const NS = 'http://www.w3.org/2000/svg';
function svg(tag, attrs, ...kids) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  el.append(...kids);
  return el;
}
const ICON = { check: 'M5 12l5 5 9-10', trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3', swap: 'M7 7h12l-3-3M17 17H5l3 3' };
const icon = (d, size = 18, width = 2) => svg('svg', {
  width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
  'stroke-width': width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
}, svg('path', { d }));
function ring(size, stroke, frac, label, cls, ...center) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const f = Math.max(0, Math.min(frac || 0, 1));
  const circle = (kind, extra = {}) => svg('circle', { class: kind, cx: size / 2, cy: size / 2, r, fill: 'none', 'stroke-width': stroke, ...extra });
  const el = h('div', { className: `ring ${cls}`, role: 'img', ariaLabel: label },
    svg('svg', { width: size, height: size, viewBox: `0 0 ${size} ${size}`, 'aria-hidden': 'true' },
      circle('track'), ...(f > 0 ? [circle('fill', { 'stroke-linecap': 'round', 'stroke-dasharray': `${(c * f).toFixed(1)} ${c.toFixed(1)}` })] : [])),
    h('div', { className: 'center' }, ...center));
  el.style.width = el.style.height = `${size}px`;
  return el;
}
function meter(frac) {
  const bar = h('div');
  bar.style.width = `${Math.max(0, Math.min(frac || 0, 1)) * 100}%`;
  return h('div', { className: 'meter' }, bar);
}
const fmt = (n) => Math.round(n).toLocaleString('en-IN');
const kicker = (d) => `${L.dayName(d)} · ${String(d.getDate()).padStart(2, '0')} ${d.toLocaleDateString('en-GB', { month: 'short' })}`;
const WORD = { done: 'done', missed: 'missed', today: 'today', rest: 'rest day', next: 'upcoming' };
const pageHead = (kick, title, side) => h('div', { className: 'page-head' },
  h('div', {}, h('span', { className: 'kicker', textContent: kick }), h('h1', { textContent: title })), side);
const smallHead = (title, hint) => h('div', { className: 'card-head' },
  h('h2', { className: 'small', textContent: title }), hint ? h('span', { className: 'hint', textContent: hint }) : null);

function renderToday() {
  const now = new Date();
  const today = L.localDate(now);
  const weekday = L.dayName(now);
  const day = L.todayPlanDay(readSwap(), today, now);
  const plan = L.rowsForDay(data.workouts, day);
  const week = L.weekDays(data.workouts, data.strength, data.cardio, now);
  const wk = L.weekProgress(data.workouts, data.strength, data.cardio, now);
  const status = week.find((d) => d.day === day)?.status;
  const swapped = day !== weekday;

  const goal = wk.target
    ? ring(60, 6, wk.done / wk.target, `${wk.done} of ${wk.target} gym days this week`, 'sm', h('span', { className: 'big', textContent: `${wk.done}/${wk.target}` }))
    : null;
  const strip = h('div', { className: 'week' }, week.map((d) => h('button', {
    type: 'button', className: `day ${d.status}`, ariaPressed: String(d.day === day),
    ariaLabel: `${d.day} ${d.date.slice(8)}: ${WORD[d.status]}`, onclick: () => setSwap(today, d.day),
  }, h('span', { className: 'd', textContent: d.day[0] }), h('span', { className: 'n', textContent: d.date.slice(8) }), h('span', { className: 'dot' }))));
  const note = swapped
    ? h('div', { className: 'swap' }, icon(ICON.swap),
      h('span', { textContent: `Doing ${day}'s workout today${status === 'missed' ? ' (missed)' : ''}` }),
      h('button', { type: 'button', textContent: `Back to ${weekday}`, onclick: () => setSwap(today, weekday) }))
    : h('p', { className: 'hint', textContent: wk.target
      ? `Missed a day? Pick it above and do it today. It counts toward your ${wk.target}.`
      : 'Add workouts in Plan to set your weekly goal.' });

  const title = !plan.length ? 'Rest day' : swapped ? `${day}'s workout` : 'Today';
  const root = $('view-today');
  root.replaceChildren(
    pageHead(kicker(now), title, goal),
    h('section', { className: 'card' }, smallHead('This week', 'Tap a day to do its workout'), strip, note));
  if (!plan.length) root.append(h('p', { className: 'empty', textContent: `Nothing planned for ${day}. Recover, or pick a missed day above.` }));
  for (const w of plan) root.append(w.type === 'cardio' ? cardioCard(w, today) : strengthCard(w, today));
}

function cardHead(title, sub, tag) {
  return h('header', { className: 'card-head' },
    h('div', {}, tag ? h('span', { className: tag === 'CARDIO' ? 'tag cardio' : 'tag', textContent: tag }) : null, h('h3', { textContent: title })),
    sub ? h('span', { className: 'chip', textContent: sub }) : null);
}

// Today's per-exercise session state, in memory only: +/- set count and typed-but-unlogged values.
// The plan is never changed from here; only logs are written.
const session = new Map();
function sessionFor(today, exercise) {
  const k = `${today}|${exercise.toLowerCase()}`;
  if (!session.has(k)) session.set(k, { extra: 0, edits: new Map() });
  return session.get(k);
}

function strengthCard(w, today) {
  const done = data.strength.filter((s) => s.date === today && eq(s.exercise, w.exercise));
  const last = L.lastSessionFor(data.strength, w.exercise, today);
  const planned = Math.min(Math.max(parseInt(w.sets, 10) || 1, 1), 20);
  const st = sessionFor(today, w.exercise);
  const rows = L.buildSetRows({
    planned, extra: st.extra, today: done, last,
    targetReps: L.num(w.reps), targetWeight: L.num(w.weight), edits: st.edits,
  });
  const weightInputs = new Map();

  const numInput = (value, label, oninput) => {
    const input = h('input', { type: 'number', inputMode: 'decimal', step: 'any', min: '0', value: value == null ? '' : String(value), ariaLabel: label });
    input.oninput = () => oninput(input.value);
    return input;
  };
  const edit = (set, key, value) => st.edits.set(set, { ...st.edits.get(set), [key]: value });

  const rowEl = (r) => {
    const no = h('span', { className: 'set-no', textContent: String(r.set) });
    if (r.log) {
      return h('li', { className: 'set-row logged', ariaLabel: `Set ${r.set} logged: ${r.reps ?? '?'} reps at ${r.weight ?? 0} kg` }, no,
        h('span', { className: 'val', textContent: String(r.reps ?? '?') }),
        h('span', { className: 'val', textContent: String(r.weight ?? 0) }),
        h('span', { className: 'done-chip' }, icon(ICON.check, 16, 3), 'Done'));
    }
    const reps = numInput(r.reps, `Set ${r.set} reps`, (v) => edit(r.set, 'reps', v));
    const weight = numInput(r.weight, `Set ${r.set} weight in kg`, (v) => {
      edit(r.set, 'weight', v);
      for (const n of L.propagateWeight(st.edits, rows, r.set, v)) weightInputs.get(n).value = v;
    });
    weightInputs.set(r.set, weight);
    const log = () => {
      const rp = L.num(reps.value);
      const wt = L.num(weight.value);
      if (rp == null || rp <= 0) return setStatus(`Enter reps for set ${r.set}.`, true);
      if (wt != null && wt < 0) return setStatus('Weight cannot be negative.', true);
      setStatus('');
      logEntry('StrengthLog', L.strengthToRow({
        id: crypto.randomUUID(), ts: new Date().toISOString(), date: today, exercise: w.exercise,
        set: r.set, reps: rp, weight: wt ?? 0, notes: '',
      }));
    };
    return h('li', { className: 'set-row' }, no, reps, weight,
      h('button', { type: 'button', className: 'ghost', textContent: 'Log', ariaLabel: `Log set ${r.set}`, onclick: log }));
  };

  const lastRow = rows.at(-1);
  const canRemove = rows.length > 1 && !lastRow.log;
  const target = `${w.sets || '?'} × ${w.reps || '?'}${w.weight ? ` @ ${w.weight}` : ''}`;
  return h('article', { className: 'card' },
    h('header', { className: 'card-head' },
      h('div', {}, h('span', { className: 'tag', textContent: 'LIFT' }), h('h3', { textContent: w.exercise }),
        last.length ? h('span', { className: 'hint', textContent: `Last (${last[0].date}): ${L.formatSets(last)}` }) : null),
      h('span', { className: 'chip', textContent: target })),
    w.notes ? h('p', { className: 'hint', textContent: w.notes }) : null,
    h('div', { className: 'set-cols', ariaHidden: 'true' },
      h('span', { textContent: 'SET' }), h('span', { textContent: 'REPS' }), h('span', { textContent: 'KG' }), h('span')),
    h('ol', { className: 'set-list' }, rows.map(rowEl)),
    h('div', { className: 'set-actions' },
      h('button', { type: 'button', className: 'secondary', textContent: '− Set', disabled: !canRemove, onclick: () => {
        st.edits.delete(lastRow.set);
        st.extra = rows.length - 1 - planned;
        render();
      } }),
      h('button', { type: 'button', className: 'secondary', textContent: '+ Set', onclick: () => {
        st.extra = rows.length + 1 - planned;
        render();
      } })));
}

function cardioCard(w, today) {
  const done = data.cardio.filter((c) => c.date === today && eq(c.activity, w.exercise));
  const prior = data.cardio.filter((c) => c.date < today && eq(c.activity, w.exercise));
  const last = prior.reduce((m, c) => (!m || c.date > m.date ? c : m), null);
  const f = {
    duration: field('Duration (min)', last?.duration ?? L.num(w.reps) ?? ''),
    distance: field('Distance (km)', ''),
    resistance: field('Resistance / level', last?.resistance ?? '', 'text'),
    incline: field('Incline (%)', last?.incline ?? ''),
    speed: field('Speed (km/h)', last?.speed ?? ''),
    notes: field('Notes', '', 'text'),
  };
  const add = () => {
    const v = Object.fromEntries(Object.entries(f).map(([k, x]) => [k, x.input.value]));
    const dur = L.num(v.duration);
    if (dur == null || dur <= 0) return setStatus('Enter the duration in minutes.', true);
    setStatus('');
    logEntry('CardioLog', L.cardioToRow({ id: crypto.randomUUID(), ts: new Date().toISOString(), date: today, activity: w.exercise, ...v }));
  };
  return h('article', { className: 'card' },
    cardHead(w.exercise, w.reps ? `${w.reps} min` : '', 'CARDIO'),
    w.notes ? h('p', { className: 'hint', textContent: w.notes }) : null,
    last ? h('p', { className: 'hint', textContent: `Last (${last.date}): ${fmtCardio(last)}` }) : null,
    done.length ? h('ul', { className: 'list' }, done.map((c) => h('li', {},
      h('span', { className: 'done-chip' }, icon(ICON.check, 16, 3)), h('div', { className: 'body' }, h('strong', { textContent: fmtCardio(c) }))))) : null,
    h('div', { className: 'grid' }, Object.values(f).map((x) => x.label)),
    h('button', { type: 'button', className: 'primary', textContent: 'Log cardio', onclick: add }));
}

function renderDiet() {
  const now = new Date();
  const today = L.localDate(now);
  const day = L.dayName(now);
  const meals = L.rowsForDay(data.diet, day).sort((a, b) => a.time.localeCompare(b.time));
  const planned = L.dayTotals(meals);
  const eaten = data.food.filter((x) => x.date === today);
  const ate = L.dayTotals(eaten);
  const logFood = (v) => logEntry('FoodLog', L.foodToRow({ id: crypto.randomUUID(), ts: new Date().toISOString(), date: today, ...v }));

  const f = {
    food: field('What did you eat?', '', 'text'), qty: field('Qty', '', 'text'),
    cal: field('kcal (est.)'), protein: field('Protein g'),
  };
  f.food.input.placeholder = 'e.g. Paneer wrap';
  f.qty.input.placeholder = '1 plate';
  const add = () => {
    const v = Object.fromEntries(Object.entries(f).map(([k, x]) => [k, x.input.value]));
    if (!L.str(v.food)) return setStatus('Enter what you ate.', true);
    if ((L.num(v.cal) ?? 0) < 0 || (L.num(v.protein) ?? 0) < 0) return setStatus('Calories and protein cannot be negative.', true);
    setStatus('');
    logFood(v);
  };

  const fuel = h('section', { className: 'card fuel' },
    ring(128, 10, planned.cal ? ate.cal / planned.cal : 0,
      planned.cal ? `${ate.cal} of ${planned.cal} planned kcal eaten` : `${ate.cal} kcal eaten`, '',
      h('span', { className: 'big', textContent: fmt(ate.cal) }),
      h('span', { className: 'small', textContent: planned.cal ? `of ${fmt(planned.cal)} kcal` : 'kcal eaten' })),
    h('div', { className: 'side' },
      h('div', {},
        h('span', { className: 'label', textContent: planned.cal ? 'Left today' : 'Eaten today' }),
        h('div', { className: 'left', textContent: `${fmt(planned.cal ? Math.max(planned.cal - ate.cal, 0) : ate.cal)} kcal` })),
      h('div', {},
        h('div', { className: 'meter-row' }, h('span', { className: 'muted', textContent: 'Protein' }),
          h('b', { textContent: planned.protein ? `${ate.protein} / ${planned.protein} g` : `${ate.protein} g` })),
        meter(planned.protein ? ate.protein / planned.protein : 0))));

  const root = $('view-diet');
  root.replaceChildren(
    pageHead(kicker(now), 'Fuel'),
    fuel,
    h('section', { className: 'card' }, smallHead('Log food'), f.food.label,
      h('div', { className: 'grid three' }, f.qty.label, f.cal.label, f.protein.label),
      h('button', { type: 'button', className: 'primary', textContent: 'Log food', onclick: add })),
    h('h2', { className: 'label', textContent: `${day}'s planned meals · tap when eaten` }));
  if (!meals.length) root.append(h('p', { className: 'empty', textContent: `No meals planned for ${day}. Add some in Plan.` }));
  for (const m of meals) {
    const isEaten = eaten.some((x) => eq(x.food, m.food || m.meal));
    root.append(h('div', { className: 'meal' },
      h('span', { className: 'time', textContent: m.time || '—' }),
      h('div', { className: 'body' }, h('strong', { textContent: m.meal || 'Meal' }),
        h('span', { textContent: [m.food, m.qty, m.cal && `${m.cal} kcal`].filter(Boolean).join(' · ') })),
      h('button', {
        type: 'button', className: isEaten ? 'primary' : 'ghost', textContent: isEaten ? 'Eaten' : 'Ate this', disabled: isEaten,
        ariaLabel: isEaten ? `${m.meal || 'Meal'} eaten` : `Mark ${m.meal || 'meal'} as eaten`,
        onclick: () => logFood({ food: m.food || m.meal, qty: m.qty, cal: m.cal, protein: m.protein }),
      })));
  }
  root.append(h('section', { className: 'card' }, smallHead('Eaten today'),
    eaten.length ? h('ul', { className: 'list' }, eaten.map(foodItem)) : h('p', { className: 'hint', textContent: 'Nothing logged yet today.' })));
}

const foodItem = (x) => h('li', {},
  h('div', { className: 'body' }, h('strong', { textContent: x.food }),
    h('span', { textContent: [x.qty, x.cal != null && `${x.cal} kcal`, x.protein != null && `${x.protein} g protein`].filter(Boolean).join(' · ') })),
  h('button', { type: 'button', className: 'icon danger', ariaLabel: `Delete ${x.food}`, onclick: () => deleteFood(x) }, icon(ICON.trash)));

// Removes a food entry: from the offline queue if it hasn't synced yet, else its row(s) in the sheet.
// Holds the flush lock so a sync can't land the row mid-delete.
async function deleteFood(x) {
  if (!confirm(`Delete "${x.food}"?`)) return;
  const owner = user.id;
  const run = async () => {
    const q = readQueue(owner);
    if (q.some((i) => i.id === x.id)) return writeQueue(owner, q.filter((i) => i.id !== x.id));
    const [[col], meta] = await Promise.all([
      batchGet(['FoodLog!A2:A']),
      api(`${SHEETS}/${sheetId}?fields=sheets.properties(sheetId,title)`),
    ]);
    const tab = meta.sheets.find((s) => s.properties.title === 'FoodLog')?.properties.sheetId;
    if (tab == null) return; // no FoodLog tab: nothing in the sheet to delete
    // ponytail: read-then-delete by index; a concurrent delete on another device in between could shift rows.
    const requests = L.rowIndexesOf(col, x.id).map((i) => ({ deleteDimension: { range: { sheetId: tab, dimension: 'ROWS', startIndex: i, endIndex: i + 1 } } }));
    if (requests.length) await api(`${SHEETS}/${sheetId}:batchUpdate`, { method: 'POST', body: JSON.stringify({ requests }) });
  };
  try {
    setStatus('Deleting…');
    if (navigator.locks) await navigator.locks.request('gt-flush', run);
    else await run();
    if (user?.id !== owner) return;
    data.food = data.food.filter((f) => f.id !== x.id);
    setStatus('');
    render();
  } catch (e) {
    fail(e, 'Could not delete. Try again.');
  }
}

function renderPlan() {
  draft ??= { workouts: structuredClone(data.workouts), diet: structuredClone(data.diet) };
  const root = $('view-plan');
  const daySel = h('select', { onchange: () => { planDay = daySel.value; render(); } },
    L.DAYS.map((d) => h('option', { value: d, textContent: d })));
  daySel.value = planDay;
  const bind = (obj, key, label, type = 'text') => {
    const f = field(label, obj[key], type);
    f.input.oninput = () => { obj[key] = f.input.value; };
    return f.label;
  };
  const remove = (list, item) => h('button', {
    type: 'button', className: 'link danger', textContent: 'Remove',
    onclick: () => { list.splice(list.indexOf(item), 1); render(); },
  });

  const exercises = draft.workouts.filter((w) => w.day === planDay).map((w) => {
    const type = h('select', { onchange: () => { w.type = type.value; } },
      ['strength', 'cardio'].map((t) => h('option', { value: t, textContent: t })));
    type.value = w.type;
    return h('article', { className: 'card' }, h('div', { className: 'grid' },
      bind(w, 'exercise', 'Exercise / activity'),
      h('label', { className: 'field' }, h('span', { textContent: 'Type' }), type),
      bind(w, 'sets', 'Sets'), bind(w, 'reps', 'Reps (or minutes)'),
      bind(w, 'weight', 'Weight (kg)'), bind(w, 'notes', 'Notes')), remove(draft.workouts, w));
  });
  const meals = draft.diet.filter((m) => m.day === planDay).map((m) => h('article', { className: 'card' },
    h('div', { className: 'grid' },
      bind(m, 'meal', 'Meal'), bind(m, 'time', 'Time', 'time'),
      bind(m, 'food', 'Food'), bind(m, 'qty', 'Quantity'),
      bind(m, 'cal', 'Calories', 'number'), bind(m, 'protein', 'Protein (g)', 'number')),
    remove(draft.diet, m)));

  root.replaceChildren(
    h('h2', { textContent: 'Plan' }),
    h('label', { className: 'field' }, h('span', { textContent: 'Day' }), daySel),
    h('h3', { textContent: 'Workout' }), ...exercises,
    h('button', { type: 'button', className: 'secondary', textContent: '+ Add exercise', onclick: () => {
      draft.workouts.push({ day: planDay, exercise: '', type: 'strength', sets: '3', reps: '10', weight: '', notes: '' }); render();
    } }),
    h('h3', { textContent: 'Diet' }), ...meals,
    h('button', { type: 'button', className: 'secondary', textContent: '+ Add meal', onclick: () => {
      draft.diet.push({ day: planDay, meal: '', time: '', food: '', qty: '', cal: '', protein: '' }); render();
    } }),
    h('div', { className: 'actions' },
      h('button', { type: 'button', className: 'link', textContent: 'Discard changes', onclick: () => { draft = null; render(); } }),
      h('button', { type: 'button', className: 'primary', textContent: 'Save plan', onclick: savePlan })));
}

async function savePlan() {
  try {
    setStatus('Saving…');
    const [w0, d0] = await batchGet(RANGES.slice(0, 2));
    if (JSON.stringify(w0) !== snapshot.Workouts || JSON.stringify(d0) !== snapshot.Diet) {
      setStatus('');
      if (confirm('Your plan was changed on another device since you opened it. Load the latest version? Your unsaved edits here will be lost.')) {
        await loadAll();
        render();
      }
      return;
    }
    const w = L.sortByDay(draft.workouts.filter((x) => L.str(x.exercise))).map(L.workoutToRow);
    const d = L.sortByDay(draft.diet.filter((x) => L.str(x.meal) || L.str(x.food)).sort((a, b) => a.time.localeCompare(b.time))).map(L.mealToRow);
    const ranges = [L.planUpdateRange('Workouts', w, w0.length), L.planUpdateRange('Diet', d, d0.length)].filter(Boolean);
    if (ranges.length) {
      await api(`${SHEETS}/${sheetId}/values:batchUpdate`, { method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data: ranges }) });
    }
    await loadAll();
    render();
    setStatus('Plan saved.');
  } catch (e) {
    fail(e, 'Could not save the plan. Your edits are still here; try again.');
  }
}

function renderHistory() {
  const now = new Date();
  const st = L.historyStats(data.workouts, data.strength, data.cardio, data.food, now);
  const hist = L.historyByDate(data, L.daysAgo(30, now));
  const weeks = [4, 3, 2, 1, 0].map((wb) => L.weekDays(data.workouts, data.strength, data.cardio, now, wb));
  const stat = (value, label, cls = '') => h('div', { className: 'stat' }, h('b', { className: cls, textContent: value }), h('span', { textContent: label }));
  const heat = h('div', { className: 'heat' },
    L.DAYS.map((d) => h('span', { className: 'h', ariaHidden: 'true', textContent: d[0] })), h('span'),
    weeks.map((wk) => {
      const n = wk.filter((x) => x.status === 'done').length;
      return [
        ...wk.map((x) => h('span', { className: `cell ${x.status}`, role: 'img', ariaLabel: `${x.day} ${x.date}: ${WORD[x.status]}` })),
        h('span', { className: st.target && n >= st.target ? 'count hit' : 'count', textContent: st.target ? `${n}/${st.target}` : String(n) }),
      ];
    }).flat());
  const legend = h('div', { className: 'legend' },
    h('span', {}, h('i', { className: 'done' }), 'Trained'), h('span', {}, h('i', { className: 'missed' }), 'Missed'), h('span', {}, h('i', { className: 'rest' }), 'Rest'));

  const root = $('view-history');
  root.replaceChildren(
    pageHead('Last 30 days', 'History',
      h('a', { href: `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/edit`, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open sheet ↗' })),
    h('div', { className: 'stats' },
      stat(String(st.streak), st.streak === 1 ? 'week on goal' : 'weeks in a row on goal', 'accent'),
      stat(String(st.sessions), 'gym days'),
      stat(st.avgCal == null ? '—' : fmt(st.avgCal), 'avg kcal / day', 'cyan')),
    h('section', { className: 'card' }, smallHead('Consistency', st.target ? `goal ${st.target} / week` : 'add a plan to set a goal'), heat, legend));
  if (!hist.size) root.append(h('p', { className: 'empty', textContent: 'Nothing logged yet.' }));
  for (const [date, { strength, cardio, food }] of hist) {
    const sets = L.groupBy(strength.sort((a, b) => (a.set ?? 0) - (b.set ?? 0)), (s) => s.exercise);
    const t = L.dayTotals(food);
    const trained = strength.length || cardio.length;
    root.append(h('article', { className: 'card' },
      h('header', { className: 'card-head' },
        h('h3', { textContent: kicker(new Date(`${date}T12:00`)) }),
        trained ? h('span', { className: 'tag', textContent: 'TRAINED' }) : null),
      [...sets].map(([ex, s]) => h('div', { className: 'lift' }, h('span', { textContent: ex }), h('span', { textContent: L.formatSets(s) }))),
      cardio.map((c) => h('div', { className: 'lift' }, h('span', { textContent: c.activity }), h('span', { textContent: fmtCardio(c) }))),
      food.length ? h('div', { className: 'food-sum' },
        h('span', { textContent: `${food.length} item${food.length > 1 ? 's' : ''} eaten` }),
        h('b', { textContent: `${fmt(t.cal)} kcal · ${t.protein} g` })) : null,
      food.length ? h('ul', { className: 'list' }, food.map(foodItem)) : null));
  }
}

// ---------------- boot ----------------
$('signin-btn').onclick = signIn;
$('signout').onclick = signOut;
$('authbtn').onclick = reconnect;
document.querySelectorAll('[data-view]').forEach((b) => { b.onclick = () => { view = b.dataset.view; render(); }; });
window.addEventListener('online', flush);

if (window.google?.accounts?.oauth2) initGis();
else {
  $('signin-btn').disabled = true;
  setStatus('Could not load Google sign-in. Check your connection and reload.', true);
}
