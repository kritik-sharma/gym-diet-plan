import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from './logic.js';

test('strength log: defensive parse, dedupe by ID, roundtrip', () => {
  const row = L.strengthToRow({ id: 'a', ts: 't', date: '2026-12-01', exercise: 'Bench', set: 1, reps: '10', weight: '40.5', notes: '=1+1' });
  assert.deepEqual(row, ['a', 't', '2026-12-01', 'Bench', 1, 10, 40.5, '=1+1']);
  const parsed = L.parseStrengthLog([row, row, ['', 't', '2026-12-01', 'Squat', 'x', 5], 'junk', null, ['b']]);
  assert.equal(parsed.length, 2); // duplicate ID dropped, rows without date/exercise dropped
  assert.equal(parsed[0].notes, '=1+1');
  assert.equal(parsed[1].set, null); // non-numeric -> null
  assert.equal(parsed[1].notes, ''); // missing column -> ''
  assert.deepEqual(L.parseStrengthLog(undefined), []);
});

test('cardio log roundtrip keeps text resistance', () => {
  const c = { id: 'c1', ts: 't', date: '2026-12-01', activity: 'Bike', duration: '30', distance: '', resistance: 'lvl 6', incline: '2', speed: '', notes: '' };
  const [p] = L.parseCardioLog([L.cardioToRow(c)]);
  assert.equal(p.duration, 30);
  assert.equal(p.distance, null);
  assert.equal(p.resistance, 'lvl 6');
});

test('lastSessionFor picks latest prior date, works with __proto__ name', () => {
  const log = [
    { exercise: '__proto__', date: '2026-11-20', set: 1, reps: 8, weight: 30 },
    { exercise: '__proto__', date: '2026-11-27', set: 2, reps: 10, weight: 40 },
    { exercise: '__proto__', date: '2026-11-27', set: 1, reps: 10, weight: 40 },
    { exercise: '__proto__', date: '2026-12-01', set: 1, reps: 12, weight: 50 },
  ];
  const last = L.lastSessionFor(log, '__PROTO__', '2026-12-01');
  assert.deepEqual(last.map((s) => s.set), [1, 2]);
  assert.equal(L.formatSets(last), '2×10 @ 40 kg');
  assert.equal(L.formatSets([{ reps: 10, weight: 40 }, { reps: 8, weight: 45 }]), '10×40, 8×45 kg');
  const g = L.groupBy(log, (s) => s.exercise);
  assert.equal(g.get('__proto__').length, 4);
});

test('buildSetRows: planned rows, logged sets locked, prefill, extra/fewer sets', () => {
  const last = [{ set: 1, reps: 10, weight: 40 }, { set: 2, reps: 8, weight: 42.5 }];
  const today = [{ set: 1, reps: 12, weight: 45 }];
  let rows = L.buildSetRows({ planned: 4, today, last, targetReps: 10, targetWeight: 35 });
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0], { set: 1, log: today[0], reps: 12, weight: 45 }); // logged values win
  assert.deepEqual([rows[1].reps, rows[1].weight], [8, 42.5]); // same set # from last session
  assert.deepEqual([rows[3].reps, rows[3].weight], [10, 35]); // no history for set 4 -> plan target
  assert.equal(L.buildSetRows({ planned: 4, extra: 1, today, last }).length, 5); // + set
  assert.equal(L.buildSetRows({ planned: 4, extra: -3, today, last }).length, 1); // - set, floor at logged
  assert.equal(L.buildSetRows({ planned: 2, today: [{ set: 3, reps: 5, weight: 1 }] }).length, 3); // logged beyond plan still shows
  const edits = new Map([[2, { reps: '6', weight: '50' }]]);
  rows = L.buildSetRows({ planned: 3, today, last, edits });
  assert.deepEqual([rows[1].reps, rows[1].weight], ['6', '50']); // typed values survive re-render
});

test('propagateWeight fills later unlogged sets only, never reps', () => {
  const rows = L.buildSetRows({ planned: 4, today: [{ set: 3, reps: 5, weight: 30 }], targetReps: 10, targetWeight: 40 });
  const edits = new Map([[4, { reps: '7' }]]);
  const changed = L.propagateWeight(edits, rows, 1, '50');
  assert.deepEqual(changed, [2, 4]); // set 3 is logged -> untouched; set 1 is the one typed in
  assert.equal(edits.get(2).weight, '50');
  assert.deepEqual(edits.get(4), { reps: '7', weight: '50' });
  assert.equal(edits.get(2).reps, undefined);
});

test('planUpdateRange pads with blanks over old rows', () => {
  const r = L.planUpdateRange('Workouts', [L.workoutToRow({ day: 'Mon', exercise: 'Bench', sets: '3', reps: '8-12' })], 3);
  assert.equal(r.range, 'Workouts!A2');
  assert.equal(r.values.length, 3);
  assert.deepEqual(r.values[0], ['Mon', 'Bench', 'strength', 3, '8-12', '', '']);
  assert.deepEqual(r.values[2], Array(7).fill(''));
  assert.equal(L.planUpdateRange('Diet', [], 0), null);
});

test('queueForOwner filters by owner and survives junk', () => {
  const q = [{ owner: 'A', id: 1 }, { owner: 'B', id: 2 }, null, 'x'];
  assert.deepEqual(L.queueForOwner(q, 'A').map((i) => i.id), [1]);
  assert.deepEqual(L.queueForOwner('nope', 'A'), []);
});

test('diet totals, day helpers, history ordering', () => {
  assert.deepEqual(L.dayTotals([{ cal: '500', protein: '30' }, { cal: 'abc', protein: 20 }]), { cal: 500, protein: 50 });
  assert.equal(L.dayName(new Date(2026, 11, 1)), 'Tue');
  assert.equal(L.daysAgo(1, new Date(2026, 0, 1)), '2025-12-31');
  assert.deepEqual(L.sortByDay([{ day: 'Sun' }, { day: '??' }, { day: 'Mon' }]).map((x) => x.day), ['Mon', 'Sun', '??']);
  const h = L.historyByDate({ strength: [{ date: '2026-11-01' }, { date: '2026-12-01' }], cardio: [{ date: '2026-11-30' }], food: [{ date: '2026-12-02' }] }, '2026-11-15');
  assert.deepEqual([...h.keys()], ['2026-12-02', '2026-12-01', '2026-11-30']);
  assert.equal(h.get('2026-12-02').food.length, 1);
});

test('todayPlanDay: swap only applies on its own date, junk ignored', () => {
  const wed = new Date(2026, 11, 2);
  assert.equal(L.todayPlanDay({ date: '2026-12-02', day: 'Tue' }, '2026-12-02', wed), 'Tue');
  assert.equal(L.todayPlanDay({ date: '2026-12-01', day: 'Tue' }, '2026-12-02', wed), 'Wed'); // stale swap expires
  assert.equal(L.todayPlanDay({ date: '2026-12-02', day: '__proto__' }, '2026-12-02', wed), 'Wed');
  assert.equal(L.todayPlanDay(null, '2026-12-02', wed), 'Wed');
});

test('weekProgress: distinct logged dates since Monday vs planned days', () => {
  const wed = new Date(2026, 11, 2); // week starts Mon 2026-11-30
  const plan = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sat', 'junk'].map((day) => ({ day }));
  const strength = [{ date: '2026-11-29' }, { date: '2026-11-30' }, { date: '2026-11-30' }, { date: '2026-12-03' }];
  const cardio = [{ date: '2026-12-02' }];
  assert.deepEqual(L.weekProgress(plan, strength, cardio, wed), { done: 2, target: 6 }); // Sun before & future excluded
  assert.deepEqual(L.weekProgress([], [], [], wed), { done: 0, target: 0 });
});

test('food log: roundtrip, numbers kept, junk rows dropped, totals', () => {
  const row = L.foodToRow({ id: 'f1', ts: 't', date: '2026-12-08', food: 'Rice', qty: '1 bowl', cal: '350', protein: '' });
  assert.deepEqual(row, ['f1', 't', '2026-12-08', 'Rice', '1 bowl', 350, '']);
  const parsed = L.parseFoodLog([row, row, ['f2', 't', '2026-12-08', ''], ['f3', 't', '2026-12-08', 'Egg', '', 'x', 6]]);
  assert.equal(parsed.length, 2); // dup ID and row without food dropped
  assert.equal(parsed[0].protein, null);
  assert.equal(parsed[1].cal, null); // non-numeric -> null
  assert.deepEqual(L.dayTotals(parsed), { cal: 350, protein: 6 });
});

test('rowIndexesOf: all matches incl. duplicates, bottom first, gaps keep positions', () => {
  const col = [['a'], [], ['b'], ['a'], [' b ']];
  assert.deepEqual(L.rowIndexesOf(col, 'b'), [5, 3]); // sheet rows 6 and 4 -> 0-based 5 and 3
  assert.deepEqual(L.rowIndexesOf(col, 'a'), [4, 1]);
  assert.deepEqual(L.rowIndexesOf(col, 'zz'), []);
  assert.deepEqual(L.rowIndexesOf(undefined, 'a'), []);
});

test('weekDays: statuses for current and past weeks', () => {
  const wed = new Date(2026, 11, 9); // week Mon 07 .. Sun 13
  const plan = ['Mon', 'Tue', 'Wed', 'Fri', 'Sat'].map((day) => ({ day }));
  const s = [{ date: '2026-12-07' }, { date: '2026-12-01' }];
  const wk = L.weekDays(plan, s, [], wed);
  assert.deepEqual(wk.map((x) => x.status), ['done', 'missed', 'today', 'rest', 'next', 'next', 'rest']);
  assert.equal(wk[0].date, '2026-12-07');
  const prev = L.weekDays(plan, s, [], wed, 1);
  assert.equal(prev[0].date, '2026-11-30');
  assert.deepEqual(prev.map((x) => x.status), ['missed', 'done', 'missed', 'rest', 'missed', 'missed', 'rest']);
});

test('historyStats: streak skips an unfinished current week, sessions, avg kcal', () => {
  const wed = new Date(2026, 11, 9);
  const plan = ['Mon', 'Tue'].map((day) => ({ day }));
  const s = ['2026-11-30', '2026-12-01', '2026-11-23', '2026-11-24', '2026-11-16'].map((date) => ({ date }));
  const food = [{ date: '2026-12-01', cal: 1000 }, { date: '2026-12-01', cal: 500 }, { date: '2026-12-02', cal: 1500 }, { date: '2026-12-03', cal: null }];
  assert.deepEqual(L.historyStats(plan, s, [], food, wed), { target: 2, streak: 2, sessions: 5, avgCal: 1000 });
  assert.equal(L.historyStats([], s, [], [], wed).streak, 0);
  assert.equal(L.historyStats([], [], [], [], wed).avgCal, null);
});
