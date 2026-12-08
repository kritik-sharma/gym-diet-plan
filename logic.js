// Pure functions: parsing untrusted sheet data, building rows, grouping. No DOM, no network.

export const HEADERS = {
  Workouts: ['Day', 'Exercise', 'Type', 'Sets', 'Target reps', 'Target weight (kg)', 'Notes'],
  Diet: ['Day', 'Meal', 'Time', 'Food', 'Quantity', 'Calories', 'Protein (g)'],
  StrengthLog: ['ID', 'Timestamp', 'Date', 'Exercise', 'Set #', 'Reps', 'Weight (kg)', 'Notes'],
  CardioLog: ['ID', 'Timestamp', 'Date', 'Activity', 'Duration (min)', 'Distance (km)', 'Resistance/Level', 'Incline (%)', 'Speed (km/h)', 'Notes'],
  FoodLog: ['ID', 'Timestamp', 'Date', 'Food', 'Quantity', 'Calories', 'Protein (g)'],
};

export const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const dayName = (d = new Date()) => DAYS[(d.getDay() + 6) % 7];
export const localDate = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const daysAgo = (n, from = new Date()) => localDate(new Date(from.getFullYear(), from.getMonth(), from.getDate() - n));

export const str = (v) => (v == null ? '' : String(v).trim());
export const num = (v) => {
  if (typeof v === 'boolean') return null;
  const s = str(v);
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};
// Numbers go to the sheet as numbers (so Sheets charts work), everything else as plain text.
export const cell = (v) => num(v) ?? str(v);

const rows = (v) => (Array.isArray(v) ? v.filter(Array.isArray) : []);
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const dedupe = (items) => {
  const seen = new Set();
  return items.filter((i) => !i.id || (!seen.has(i.id) && seen.add(i.id)));
};

export const parseWorkouts = (values) =>
  rows(values)
    .map((r) => ({
      day: str(r[0]), exercise: str(r[1]), type: same(str(r[2]), 'cardio') ? 'cardio' : 'strength',
      sets: str(r[3]), reps: str(r[4]), weight: str(r[5]), notes: str(r[6]),
    }))
    .filter((w) => w.exercise);

export const parseDiet = (values) =>
  rows(values)
    .map((r) => ({
      day: str(r[0]), meal: str(r[1]), time: str(r[2]), food: str(r[3]), qty: str(r[4]),
      cal: str(r[5]), protein: str(r[6]),
    }))
    .filter((m) => m.meal || m.food);

export const parseStrengthLog = (values) =>
  dedupe(
    rows(values)
      .map((r) => ({
        id: str(r[0]), ts: str(r[1]), date: str(r[2]), exercise: str(r[3]),
        set: num(r[4]), reps: num(r[5]), weight: num(r[6]), notes: str(r[7]),
      }))
      .filter((s) => s.date && s.exercise),
  );

export const parseCardioLog = (values) =>
  dedupe(
    rows(values)
      .map((r) => ({
        id: str(r[0]), ts: str(r[1]), date: str(r[2]), activity: str(r[3]),
        duration: num(r[4]), distance: num(r[5]), resistance: str(r[6]),
        incline: num(r[7]), speed: num(r[8]), notes: str(r[9]),
      }))
      .filter((c) => c.date && c.activity),
  );

export const parseFoodLog = (values) =>
  dedupe(
    rows(values)
      .map((r) => ({
        id: str(r[0]), ts: str(r[1]), date: str(r[2]), food: str(r[3]), qty: str(r[4]),
        cal: num(r[5]), protein: num(r[6]),
      }))
      .filter((f) => f.date && f.food),
  );

export const workoutToRow = (w) =>
  [str(w.day), str(w.exercise), w.type === 'cardio' ? 'cardio' : 'strength', cell(w.sets), cell(w.reps), cell(w.weight), str(w.notes)];
export const mealToRow = (m) =>
  [str(m.day), str(m.meal), str(m.time), str(m.food), str(m.qty), cell(m.cal), cell(m.protein)];
export const strengthToRow = (s) =>
  [str(s.id), str(s.ts), str(s.date), str(s.exercise), cell(s.set), cell(s.reps), cell(s.weight), str(s.notes)];
export const cardioToRow = (c) =>
  [str(c.id), str(c.ts), str(c.date), str(c.activity), cell(c.duration), cell(c.distance),
    cell(c.resistance), cell(c.incline), cell(c.speed), str(c.notes)];

export const foodToRow = (f) =>
  [str(f.id), str(f.ts), str(f.date), str(f.food), str(f.qty), cell(f.cal), cell(f.protein)];

export const rowsForDay = (items, day) => items.filter((i) => i.day === day);
const dayIndex = (d) => (DAYS.includes(d) ? DAYS.indexOf(d) : DAYS.length);
export const sortByDay = (items) => items.slice().sort((a, b) => dayIndex(a.day) - dayIndex(b.day));

// Sets from the most recent date before `beforeDate` on which `exercise` was logged.
export function lastSessionFor(log, exercise, beforeDate) {
  const prior = log.filter((s) => same(s.exercise, exercise) && s.date < beforeDate);
  if (!prior.length) return [];
  const last = prior.reduce((m, s) => (s.date > m ? s.date : m), '');
  return prior.filter((s) => s.date === last).sort((a, b) => (a.set ?? 0) - (b.set ?? 0));
}

export function formatSets(sets) {
  if (!sets.length) return '';
  const f = (v) => (v == null ? '?' : String(v));
  const first = sets[0];
  if (sets.every((s) => s.reps === first.reps && s.weight === first.weight)) {
    return `${sets.length}×${f(first.reps)} @ ${f(first.weight)} kg`;
  }
  return sets.map((s) => `${f(s.reps)}×${f(s.weight)}`).join(', ') + ' kg';
}

// Today's set rows for one exercise: one per planned set (+/- today's extra), never fewer than logged.
// Value precedence: logged > typed today (edits) > same set # last session > plan target.
export function buildSetRows({ planned, extra = 0, today = [], last = [], targetReps = null, targetWeight = null, edits = new Map() }) {
  const logged = new Map(today.filter((s) => s.set != null).map((s) => [s.set, s]));
  const floor = Math.max(1, today.length, ...logged.keys());
  const count = Math.max(planned + extra, floor);
  const rows = [];
  for (let set = 1; set <= count; set++) {
    const log = logged.get(set) ?? null;
    const prev = last.find((s) => s.set === set);
    const e = edits.get(set) ?? {};
    rows.push({
      set,
      log,
      reps: log ? log.reps : (e.reps ?? prev?.reps ?? targetReps ?? ''),
      weight: log ? log.weight : (e.weight ?? prev?.weight ?? targetWeight ?? ''),
    });
  }
  return rows;
}

// Typing a weight in set `fromSet` carries it to every later set that isn't logged yet. Reps never carry.
export function propagateWeight(edits, rows, fromSet, weight) {
  const changed = [];
  for (const r of rows) {
    if (r.set <= fromSet || r.log) continue;
    edits.set(r.set, { ...edits.get(r.set), weight });
    changed.push(r.set);
  }
  return changed;
}

export const dayTotals = (meals) =>
  meals.reduce((t, m) => ({ cal: t.cal + (num(m.cal) ?? 0), protein: t.protein + (num(m.protein) ?? 0) }), { cal: 0, protein: 0 });

export function groupBy(items, keyFn) {
  const m = new Map();
  for (const i of items) {
    const k = keyFn(i);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(i);
  }
  return m;
}

// Map<date, {strength, cardio, food}>, newest first, only dates >= sinceDate.
export function historyByDate({ strength = [], cardio = [], food = [] }, sinceDate) {
  const m = new Map();
  const slot = (d) => m.get(d) ?? m.set(d, { strength: [], cardio: [], food: [] }).get(d);
  for (const s of strength) if (s.date >= sinceDate) slot(s.date).strength.push(s);
  for (const c of cardio) if (c.date >= sinceDate) slot(c.date).cardio.push(c);
  for (const f of food) if (f.date >= sinceDate) slot(f.date).food.push(f);
  return new Map([...m].sort((a, b) => (a[0] < b[0] ? 1 : -1)));
}

// 0-based sheet row indexes (header = 0) of every data row with this ID, bottom first,
// so deleting them in order never shifts a row still to be deleted. `values` is the tab's A2:A.
export const rowIndexesOf = (values, id) =>
  rows(values).map((r, i) => (str(r[0]) === id ? i + 1 : -1)).filter((i) => i > 0).reverse();

// One values.batchUpdate range that overwrites a plan tab in place: new rows, then blanks
// over any leftover old rows. No separate clear, so a dropped connection can't wipe the plan.
export function planUpdateRange(tab, rowArrays, oldRowCount) {
  const width = HEADERS[tab].length;
  const values = rowArrays.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ''));
  while (values.length < oldRowCount) values.push(Array(width).fill(''));
  return values.length ? { range: `${tab}!A2`, values } : null;
}

export const queueForOwner = (queue, owner) =>
  (Array.isArray(queue) ? queue : []).filter((i) => i && typeof i === 'object' && i.owner === owner);

// Which plan day to show on Today: a swap saved for today's date (e.g. doing Tue's missed workout on Wed), else today's weekday.
export function todayPlanDay(stored, date, d = new Date()) {
  return stored && typeof stored === 'object' && stored.date === date && DAYS.includes(stored.day) ? stored.day : dayName(d);
}

// This week's (Mon..today) gym days vs. the plan: target = weekdays that have any exercise in the plan.
export function weekProgress(workouts, strength, cardio, d = new Date()) {
  const since = daysAgo((d.getDay() + 6) % 7, d);
  const today = localDate(d);
  const done = new Set([...strength, ...cardio].map((x) => x.date).filter((x) => x >= since && x <= today)).size;
  const target = new Set(workouts.map((w) => w.day).filter((x) => DAYS.includes(x))).size;
  return { done, target };
}

// One week (Mon..Sun) of day statuses for the week strip and the consistency grid.
// weeksBack = 0 is the current week. Status: done (anything logged) > today > rest (not in plan) > missed (past) > next.
export function weekDays(workouts, strength, cardio, d = new Date(), weeksBack = 0) {
  const planned = new Set(workouts.map((w) => w.day));
  const logged = new Set([...strength, ...cardio].map((x) => x.date));
  const today = localDate(d);
  const mon = (d.getDay() + 6) % 7;
  return DAYS.map((day, i) => {
    const date = localDate(new Date(d.getFullYear(), d.getMonth(), d.getDate() - mon + i - 7 * weeksBack));
    const status = logged.has(date) ? 'done' : date === today ? 'today' : !planned.has(day) ? 'rest' : date < today ? 'missed' : 'next';
    return { day, date, status };
  });
}

// History summary: full weeks in a row that hit the plan's day count (the current week counts once it's hit),
// gym days and average calories (over days with food logged) in the last 30 days.
export function historyStats(workouts, strength, cardio, food, d = new Date()) {
  const target = new Set(workouts.map((w) => w.day).filter((x) => DAYS.includes(x))).size;
  let streak = 0;
  for (let wb = 0; target && wb < 52; wb++) {
    const n = weekDays(workouts, strength, cardio, d, wb).filter((x) => x.status === 'done').length;
    if (n >= target) streak++;
    else if (wb > 0) break;
  }
  const since = daysAgo(30, d);
  const sessions = new Set([...strength, ...cardio].map((x) => x.date).filter((x) => x >= since)).size;
  const recent = food.filter((f) => f.date >= since);
  const foodDays = new Set(recent.map((f) => f.date)).size;
  const avgCal = foodDays ? Math.round(recent.reduce((t, f) => t + (f.cal ?? 0), 0) / foodDays) : null;
  return { target, streak, sessions, avgCal };
}
