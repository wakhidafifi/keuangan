import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../js/logic.js';

const bca = { id: 'bca', type: 'tabungan', name: 'BCA', balance: 30_000_000 };
const kantong = (over = {}) => ({
  id: 'g1', name: 'Menikah', icon: '💍', target: 80_000_000, targetDate: '2028-06-30', startDate: '2026-12-30',
  mode: 'kantong', assetId: 'bca', entries: [], done: false, ...over,
});
let n = 0;
const id = () => `e${++n}`;

test('endOfMonth and monthsLeft', () => {
  assert.equal(L.endOfMonth('2028-06'), '2028-06-30');
  assert.equal(L.endOfMonth('2028-02'), '2028-02-29');
  assert.equal(L.monthsLeft('2026-12-30', '2028-06-30'), 18);
  assert.equal(L.monthsLeft('2026-12-30', '2026-12-31'), 1, 'the target month itself still counts once');
  assert.equal(L.monthsLeft('2026-12-30', '2026-12-01'), 0, 'passed');
});

test('a kantong holds its entries; a rekening holds its account', () => {
  const g = kantong({ entries: [{ amount: 10_000_000 }, { amount: 2_000_000 }, { amount: -1_000_000 }] });
  assert.equal(L.goalSaved(g, [bca]), 11_000_000);
  assert.equal(L.goalSaved({ ...g, mode: 'rekening' }, [bca]), 30_000_000);
  assert.equal(L.goalSaved({ ...g, mode: 'rekening', assetId: 'gone' }, [bca]), 0);
  assert.equal(L.goalSaved({ ...g, mode: 'rekening' }, [{ ...bca, balance: -5 }]), 0);
});

test('goalPlan: per month, on track, behind, achieved, overdue', () => {
  const fresh = L.goalPlan(kantong(), [bca], '2026-12-30');
  assert.equal(fresh.remaining, 80_000_000);
  assert.equal(fresh.monthsLeft, 18);
  assert.equal(fresh.perMonth, 4_445_000, 'rounded up to the next thousand');
  assert.equal(fresh.status, 'ontrack', 'nothing is expected on day one');

  // Halfway through the time with a quarter saved: behind.
  const mid = L.goalPlan(kantong({ startDate: '2026-01-01', targetDate: '2027-12-31', entries: [{ amount: 20_000_000 }] }), [bca], '2027-01-01');
  assert.equal(mid.status, 'behind');
  assert.ok(mid.behindBy > 19_000_000 && mid.behindBy < 21_000_000);

  const ahead = L.goalPlan(kantong({ startDate: '2026-01-01', targetDate: '2027-12-31', entries: [{ amount: 50_000_000 }] }), [bca], '2027-01-01');
  assert.equal(ahead.status, 'ontrack');

  const done = L.goalPlan(kantong({ entries: [{ amount: 80_000_000 }] }), [bca], '2026-12-30');
  assert.equal(done.status, 'achieved');
  assert.equal(done.pct, 1);
  assert.equal(done.perMonth, 0);

  const late = L.goalPlan(kantong({ targetDate: '2026-11-30', startDate: '2026-01-01' }), [bca], '2026-12-30');
  assert.equal(late.status, 'overdue');
  assert.equal(late.monthsLeft, 0);
  assert.equal(late.perMonth, 0);
});

test('free balance counts only open kantong goals of that account', () => {
  const goals = [
    kantong({ id: 'a', entries: [{ amount: 10_000_000 }] }),
    kantong({ id: 'b', entries: [{ amount: 5_000_000 }] }),
    kantong({ id: 'c', entries: [{ amount: 7_000_000 }], done: true }),
    kantong({ id: 'd', entries: [{ amount: 9_000_000 }], assetId: 'bri' }),
    kantong({ id: 'e', mode: 'rekening' }),
  ];
  assert.equal(L.kantongTotal('bca', goals), 15_000_000);
  assert.equal(L.freeBalance(bca, goals), 15_000_000);
  assert.equal(L.freeBalance(bca, goals, 'a'), 25_000_000, 'leaving one goal out, as its own form does');
});

test('auto deposit settings start tomorrow and never twice in a month', () => {
  const a = L.goalAutoSettings(null, 2_000_000, 1, '2026-12-30');
  assert.deepEqual(a, { amount: 2_000_000, day: 1, startDate: '2026-12-31', lastGenerated: null, active: true });
  const moved = L.goalAutoSettings({ ...a, lastGenerated: '2027-03-01' }, 2_000_000, 25, '2027-03-10');
  assert.equal(moved.startDate, '2027-04-01');
  assert.equal(L.goalAutoSettings(a, 0, 1, '2026-12-30'), null);
});

test('applyGoalAuto deposits monthly, capped by need and free balance', () => {
  const auto = { amount: 10_000_000, day: 1, startDate: '2027-01-01', lastGenerated: null, active: true };
  const g = kantong({ target: 25_000_000, auto });
  const r = L.applyGoalAuto(g, bca, [g], '2027-04-15', id);
  assert.deepEqual(r.goal.entries.map((e) => [e.date, e.amount, e.auto]), [
    ['2027-01-01', 10_000_000, true], ['2027-02-01', 10_000_000, true], ['2027-03-01', 5_000_000, true],
  ]);
  assert.equal(r.added, 3);
  assert.equal(r.goal.auto.lastGenerated, '2027-04-01', 'due dates past the target are used up, so a later withdrawal is not backfilled');

  // Only 12 million free in BCA: the second deposit is cut short.
  const other = kantong({ id: 'x', entries: [{ amount: 18_000_000 }] });
  const g2 = kantong({ auto });
  const r2 = L.applyGoalAuto(g2, bca, [g2, other], '2027-03-15', id);
  assert.deepEqual(r2.goal.entries.map((e) => e.amount), [10_000_000, 2_000_000]);
  assert.equal(r2.short, 2);

  assert.equal(L.applyGoalAuto({ ...g, auto: { ...auto, active: false } }, bca, [g], '2027-04-15', id).added, 0);
  assert.equal(L.applyGoalAuto({ ...g, mode: 'rekening' }, bca, [g], '2027-04-15', id).added, 0);
  assert.equal(L.applyGoalAuto({ ...g, done: true }, bca, [g], '2027-04-15', id).added, 0);
  assert.equal(L.applyGoalAuto(g, bca, [g], '2026-12-31', id).added, 0, 'nothing due yet');
});

test('avgMonthlySurplus uses the last whole months with data', () => {
  const txs = [
    { kind: 'income', amount: 10_000_000, date: '2026-09-01', category: 'Gaji' },
    { kind: 'income', amount: 10_000_000, date: '2026-10-01', category: 'Gaji' },
    { kind: 'expense', amount: 4_000_000, date: '2026-10-05', category: 'Lainnya' },
    { kind: 'income', amount: 10_000_000, date: '2026-11-01', category: 'Gaji' },
    { kind: 'expense', amount: 7_000_000, date: '2026-11-05', category: 'Lainnya' },
    { kind: 'income', amount: 99_000_000, date: '2026-12-01', category: 'Gaji' },
  ];
  assert.equal(L.avgMonthlySurplus(txs, '2026-12-30', 2), (6_000_000 + 3_000_000) / 2, 'the current month is left out');
  assert.equal(L.avgMonthlySurplus([], '2026-12-30'), null);
});
