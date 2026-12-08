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

function renderToday() {
  const today = L.localDate();
  const weekday = L.dayName();
  const day = L.todayPlanDay(readSwap(), today);
  const plan = L.rowsForDay(data.workouts, day);
  const root = $('view-today');
  const pick = h('select', { onchange: () => setSwap(today, pick.value) },
    L.DAYS.map((d) => h('option', { value: d, textContent: d === weekday ? `${d} (today)` : `${d}'s workout` })));
  pick.value = day;
  const wk = L.weekProgress(data.workouts, data.strength, data.cardio);
  root.replaceChildren(
    h('h2', { textContent: `${weekday} · ${today}` }),
    h('label', { className: 'field' }, h('span', { textContent: 'Doing' }), pick));
  if (wk.target) root.append(h('p', { className: 'totals', textContent: `This week: ${wk.done} / ${wk.target} gym days` }));
  if (!plan.length) root.append(h('p', { className: 'empty', textContent: `No workout planned for ${day}. Pick another day above, or add one in Plan.` }));
  for (const w of plan) root.append(w.type === 'cardio' ? cardioCard(w, today) : strengthCard(w, today));
}

function cardHead(title, sub) {
  return h('header', { className: 'card-head' }, h('h3', { textContent: title }), sub ? h('span', { className: 'muted', textContent: sub }) : null);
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
    const name = h('span', { className: 'set-no', textContent: `Set ${r.set}` });
    if (r.log) {
      return h('li', { className: 'set-row logged' }, name,
        h('span', { className: 'set-done', textContent: `${r.reps ?? '?'} reps × ${r.weight ?? 0} kg` }),
        h('span', { className: 'tick', textContent: '✓', ariaLabel: 'logged' }));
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
    return h('li', { className: 'set-row' }, name,
      h('label', { className: 'unit' }, reps, h('span', { textContent: 'reps' })),
      h('label', { className: 'unit' }, weight, h('span', { textContent: 'kg' })),
      h('button', { type: 'button', className: 'primary', textContent: 'Done', onclick: log }));
  };

  const lastRow = rows.at(-1);
  const canRemove = rows.length > 1 && !lastRow.log;
  const target = `${w.sets || '?'} × ${w.reps || '?'}${w.weight ? ` @ ${w.weight} kg` : ''}`;
  return h('article', { className: 'card' },
    cardHead(w.exercise, target),
    w.notes ? h('p', { className: 'muted', textContent: w.notes }) : null,
    last.length ? h('p', { className: 'hint', textContent: `Last time (${last[0].date}): ${L.formatSets(last)}` }) : null,
    h('ol', { className: 'set-list' }, rows.map(rowEl)),
    h('div', { className: 'set-actions' },
      h('button', { type: 'button', className: 'secondary', textContent: '− set', disabled: !canRemove, onclick: () => {
        st.edits.delete(lastRow.set);
        st.extra = rows.length - 1 - planned;
        render();
      } }),
      h('button', { type: 'button', className: 'secondary', textContent: '+ set', onclick: () => {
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
    cardHead(w.exercise, 'Cardio'),
    w.notes ? h('p', { className: 'muted', textContent: w.notes }) : null,
    last ? h('p', { className: 'hint', textContent: `Last time (${last.date}): ${fmtCardio(last)}` }) : null,
    done.length ? h('ul', { className: 'sets' }, done.map((c) => h('li', { textContent: fmtCardio(c) }))) : null,
    h('div', { className: 'grid' }, Object.values(f).map((x) => x.label)),
    h('button', { type: 'button', className: 'primary', textContent: 'Log cardio', onclick: add }));
}

function renderDiet() {
  const today = L.localDate();
  const day = L.dayName();
  const meals = L.rowsForDay(data.diet, day).sort((a, b) => a.time.localeCompare(b.time));
  const planned = L.dayTotals(meals);
  const eaten = data.food.filter((x) => x.date === today);
  const ate = L.dayTotals(eaten);
  const vs = (a, b) => (b ? `${a} / ${b}` : `${a}`);
  const logFood = (v) => logEntry('FoodLog', L.foodToRow({ id: crypto.randomUUID(), ts: new Date().toISOString(), date: today, ...v }));

  const f = {
    food: field('Food', '', 'text'), qty: field('Quantity', '', 'text'),
    cal: field('Calories (est.)'), protein: field('Protein (g)'),
  };
  const add = () => {
    const v = Object.fromEntries(Object.entries(f).map(([k, x]) => [k, x.input.value]));
    if (!L.str(v.food)) return setStatus('Enter what you ate.', true);
    if ((L.num(v.cal) ?? 0) < 0 || (L.num(v.protein) ?? 0) < 0) return setStatus('Calories and protein cannot be negative.', true);
    setStatus('');
    logFood(v);
  };

  const root = $('view-diet');
  root.replaceChildren(
    h('h2', { textContent: `${day} · ${today}` }),
    h('p', { className: 'totals', textContent: `Eaten: ${vs(ate.cal, planned.cal)} kcal · ${vs(ate.protein, planned.protein)} g protein` }),
    h('article', { className: 'card' }, cardHead('Log food'),
      h('div', { className: 'grid' }, Object.values(f).map((x) => x.label)),
      h('button', { type: 'button', className: 'primary', textContent: 'Log food', onclick: add })));
  if (eaten.length) root.append(h('article', { className: 'card' }, cardHead('Eaten today'), h('ul', { className: 'sets' }, eaten.map(foodItem))));
  root.append(h('h3', { textContent: `${day}'s planned meals` }));
  if (!meals.length) root.append(h('p', { className: 'empty', textContent: `No meals planned for ${day}. Add some in Plan.` }));
  for (const m of meals) {
    const macros = [m.cal && `${m.cal} kcal`, m.protein && `${m.protein} g protein`].filter(Boolean).join(' · ');
    root.append(h('article', { className: 'card' },
      cardHead(m.meal || 'Meal', m.time),
      h('p', { textContent: [m.food, m.qty].filter(Boolean).join(' — ') }),
      macros ? h('p', { className: 'muted', textContent: macros }) : null,
      h('button', { type: 'button', className: 'secondary', textContent: 'Ate this', onclick: () =>
        logFood({ food: m.food || m.meal, qty: m.qty, cal: m.cal, protein: m.protein }) })));
  }
}

const foodItem = (x) => h('li', {}, h('strong', { textContent: x.food }),
  [x.qty && ` (${x.qty})`, x.cal != null && ` · ${x.cal} kcal`, x.protein != null && ` · ${x.protein} g protein`].filter(Boolean).join(''),
  h('button', { type: 'button', className: 'link danger', textContent: 'Delete', ariaLabel: `Delete ${x.food}`, onclick: () => deleteFood(x) }));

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
  const hist = L.historyByDate(data, L.daysAgo(30));
  const root = $('view-history');
  root.replaceChildren(
    h('h2', { textContent: 'Last 30 days' }),
    h('a', { href: `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/edit`, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open in Google Sheets ↗' }));
  if (!hist.size) root.append(h('p', { className: 'empty', textContent: 'Nothing logged yet.' }));
  for (const [date, { strength, cardio, food }] of hist) {
    const sets = L.groupBy(strength.sort((a, b) => (a.set ?? 0) - (b.set ?? 0)), (s) => s.exercise);
    const t = L.dayTotals(food);
    root.append(h('article', { className: 'card' },
      cardHead(`${L.dayName(new Date(`${date}T12:00`))} · ${date}`, food.length ? `${t.cal} kcal · ${t.protein} g protein` : ''),
      strength.length || cardio.length ? h('ul', { className: 'sets' },
        [...sets].map(([ex, s]) => h('li', {}, h('strong', { textContent: ex }), `: ${L.formatSets(s)}`)),
        cardio.map((c) => h('li', {}, h('strong', { textContent: c.activity }), `: ${fmtCardio(c)}`))) : null,
      food.length ? h('ul', { className: 'sets' }, food.map(foodItem)) : null));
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
