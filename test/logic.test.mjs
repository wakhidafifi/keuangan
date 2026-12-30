import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../js/logic.js';

const monthly = (over = {}) => ({ freq: 'monthly', day: 1, startDate: '2026-01-01', active: true, ...over });

test('monthly salary on the 1st, from January', () => {
  assert.deepEqual(L.occurrences(monthly(), null, '2026-04-15'), ['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01']);
});

test('a start after the day skips that month', () => {
  assert.deepEqual(L.occurrences(monthly({ day: 5, startDate: '2026-01-10' }), null, '2026-03-31'), ['2026-02-05', '2026-03-05']);
});

test('day 31 falls on the last day of shorter months', () => {
  assert.deepEqual(
    L.occurrences(monthly({ day: 31, startDate: '2026-01-01' }), null, '2026-04-30'),
    ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30'],
  );
  assert.equal(L.occurrences(monthly({ day: 29, startDate: '2028-02-01' }), null, '2028-02-29')[0], '2028-02-29');
});

test('yearly on 1 January', () => {
  const r = { freq: 'yearly', day: 1, month: 1, startDate: '2025-06-01', active: true };
  assert.deepEqual(L.occurrences(r, null, '2028-01-01'), ['2026-01-01', '2027-01-01', '2028-01-01']);
});

test('lastGenerated and endDate bound what is due', () => {
  const r = monthly({ lastGenerated: '2026-02-01', endDate: '2026-04-15' });
  assert.deepEqual(L.dueOccurrences(r, '2026-12-30'), ['2026-03-01', '2026-04-01']);
  assert.deepEqual(L.dueOccurrences({ ...r, active: false }, '2026-12-30'), []);
});

test('nothing is due before the start date, and today counts', () => {
  assert.deepEqual(L.dueOccurrences(monthly({ startDate: '2027-01-01' }), '2026-12-30'), []);
  assert.deepEqual(L.dueOccurrences(monthly({ startDate: '2026-12-30', day: 30 }), '2026-12-30'), ['2026-12-30']);
});

test('nextOccurrence', () => {
  assert.equal(L.nextOccurrence(monthly(), '2026-12-29'), '2027-01-01');
  assert.equal(L.nextOccurrence(monthly({ endDate: '2026-06-30' }), '2026-12-29'), null);
});

test('a new admin fee starts tomorrow and is taken monthly from the account', () => {
  const bca = { id: 'bca', name: 'BCA' };
  const r = L.adminFeeRule(bca, 10000, 28, null, '2026-12-30', 'r1', 1);
  assert.equal(r.startDate, '2026-12-31');
  assert.equal(r.name, 'Admin BCA');
  assert.equal(r.category, L.ADMIN_CATEGORY);
  assert.equal(r.kind, 'expense');
  assert.equal(r.assetId, 'bca');
  assert.equal(r.feeFor, 'bca');
  assert.deepEqual(L.dueOccurrences(r, '2026-12-30'), [], 'not today: the typed balance already has it');
  assert.deepEqual(L.dueOccurrences(r, '2027-02-28'), ['2027-01-28', '2027-02-28']);
  const endOfMonth = L.adminFeeRule(bca, 10000, 31, null, '2026-12-30', 'r1', 1);
  assert.deepEqual(L.dueOccurrences(endOfMonth, '2027-02-28'), ['2026-12-31', '2027-01-31', '2027-02-28']);
});

test('editing an admin fee keeps its history and never takes it twice in a month', () => {
  const bca = { id: 'bca', name: 'BCA Utama' };
  const old = { ...L.adminFeeRule({ id: 'bca', name: 'BCA' }, 10000, 25, null, '2026-10-01', 'r1', 1), lastGenerated: '2026-12-25', active: false, category: 'Bank' };
  const r = L.adminFeeRule(bca, 15000, 28, old, '2026-12-30', 'x', 2);
  assert.equal(r.id, 'r1');
  assert.equal(r.amount, 15000);
  assert.equal(r.name, 'Admin BCA Utama');
  assert.equal(r.lastGenerated, '2026-12-25');
  assert.equal(r.active, false, 'a pause made under Rutin stays');
  assert.equal(r.category, 'Bank', 'a category changed under Rutin stays');
  assert.equal(r.startDate, '2027-01-01');
  assert.deepEqual(L.occurrences(r, r.lastGenerated, '2027-01-31'), ['2027-01-28']);
  const sameDay = L.adminFeeRule(bca, 15000, 25, old, '2026-12-30', 'x', 2);
  assert.equal(sameDay.startDate, old.startDate);
  assert.equal(L.adminFeeRule(bca, 0, 25, old, '2026-12-30', 'x', 2), null);
  assert.equal(L.adminFeeRule(bca, NaN, 25, null, '2026-12-30', 'x', 2), null);
});

test('balanceChanges for create, edit, move and delete', () => {
  const t = { kind: 'expense', amount: 50000, assetId: 'a' };
  assert.deepEqual(L.balanceChanges(null, t), { a: -50000 });
  assert.deepEqual(L.balanceChanges(t, { ...t, amount: 70000 }), { a: -20000 });
  assert.deepEqual(L.balanceChanges(t, { ...t, assetId: 'b' }), { a: 50000, b: -50000 });
  assert.deepEqual(L.balanceChanges(t, null), { a: 50000 });
  assert.deepEqual(L.balanceChanges(t, t), {});
  assert.deepEqual(L.balanceChanges(null, { kind: 'income', amount: 10, assetId: null }), {});
});

test('valuation of each asset type', () => {
  const prices = { gold: { idrPerOz: 31.1034768 * 2_000_000 }, crypto: { bitcoin: { idr: 1_000_000_000 } } };
  assert.equal(L.assetValue({ type: 'tabungan', balance: 5_000_000 }, prices), 5_000_000);
  assert.equal(Math.round(L.assetValue({ type: 'emas', grams: 10 }, prices)), 20_000_000);
  assert.equal(Math.round(L.assetValue({ type: 'emas', grams: 10 }, prices, 5)), 21_000_000);
  assert.equal(L.assetValue({ type: 'emas', grams: 10, priceMode: 'manual', manualPrice: 1_500_000 }, prices), 15_000_000);
  assert.equal(L.assetValue({ type: 'emas', grams: 2, manualPrice: 1_000_000 }, null), 2_000_000);
  assert.equal(L.assetValue({ type: 'saham', lots: 3, price: 9000, avgPrice: 8000 }, prices), 2_700_000);
  assert.equal(L.assetValue({ type: 'saham', lots: 3, avgPrice: 8000 }, prices), 2_400_000);
  assert.equal(L.assetValue({ type: 'kripto', coinId: 'bitcoin', amount: 0.01 }, prices), 10_000_000);
  assert.equal(L.assetValue({ type: 'kripto', coinId: 'unknown', amount: 1 }, prices), 0);
  assert.equal(L.assetValue({ type: 'lainnya', value: 123 }, prices), 123);
  assert.equal(L.assetCost({ type: 'saham', lots: 3, avgPrice: 8000 }), 2_400_000);
  assert.equal(L.assetCost({ type: 'kripto', cost: 0 }), null);
});

test('netWorth groups by type in a fixed order', () => {
  const nw = L.netWorth([{ type: 'kripto', amount: 1, coinId: 'x' }, { type: 'tabungan', balance: 100 }, { type: 'tabungan', balance: 50 }], { crypto: { x: { idr: 10 } } });
  assert.equal(nw.total, 160);
  assert.deepEqual(nw.byType.map((t) => [t.type, t.value]), [['tabungan', 150], ['kripto', 10]]);
});

test('monthSummary and monthlySeries', () => {
  const txs = [
    { kind: 'income', amount: 10_000_000, category: 'Gaji', date: '2026-12-01' },
    { kind: 'expense', amount: 300_000, category: 'Makan & Minum', date: '2026-12-05' },
    { kind: 'expense', amount: 200_000, category: 'Makan & Minum', date: '2026-12-06' },
    { kind: 'expense', amount: 1_000_000, category: 'Tagihan & Utilitas', date: '2026-12-10' },
    { kind: 'expense', amount: 99, category: 'Lainnya', date: '2026-11-30' },
  ];
  const s = L.monthSummary(txs, '2026-12');
  assert.equal(s.income, 10_000_000);
  assert.equal(s.expense, 1_500_000);
  assert.equal(s.net, 8_500_000);
  assert.deepEqual(s.byCategory.map((c) => c.category), ['Tagihan & Utilitas', 'Makan & Minum']);
  const series = L.monthlySeries(txs, '2027-01', 3);
  assert.deepEqual(series.map((m) => m.ym), ['2026-11', '2026-12', '2027-01']);
  assert.equal(series[0].expense, 99);
  assert.deepEqual(L.allMonths(txs), ['2026-11', '2026-12']);
});

test('dates', () => {
  assert.equal(L.addMonths('2026-12', 1), '2027-01');
  assert.equal(L.addMonths('2026-01', -1), '2025-12');
  assert.equal(L.addMonths('2026-03', -27), '2023-12');
  assert.equal(L.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(L.isISODate('2026-02-30'), false);
  assert.equal(L.isISODate('2026-02-28'), true);
});

test('parsing amounts typed on an Indonesian keyboard', () => {
  assert.equal(L.parseMoney('1.500.000'), 1_500_000);
  assert.equal(L.parseMoney('Rp 25.000'), 25_000);
  assert.ok(Number.isNaN(L.parseMoney('')));
  assert.equal(L.parseQty('1,5'), 1.5);
  assert.equal(L.parseQty('0.00125'), 0.00125);
  assert.equal(L.parseQty('1.234,5'), 1234.5);
  assert.ok(Number.isNaN(L.parseQty('abc')));
  assert.ok(Number.isNaN(L.parseQty('-1')));
});

test('formatting', () => {
  assert.equal(L.fmtIDR(1_500_000), 'Rp 1.500.000');
  assert.equal(L.fmtSignedIDR(-2500), '−Rp 2.500');
  assert.equal(L.fmtDate('2026-01-01'), '1 Jan 2026');
  assert.equal(L.fmtMonth('2026-12'), 'Desember 2026');
  assert.equal(L.scheduleText({ freq: 'yearly', day: 1, month: 1 }), 'Setiap 1 Januari');
  assert.equal(L.scheduleText({ freq: 'monthly', day: 1 }), 'Setiap tanggal 1');
});

test('maskAmounts hides every Rupiah amount, keeps its sign, and nothing else', () => {
  assert.equal(L.maskAmounts(`Total ${L.fmtIDR(117499579)}`), 'Total Rp •••••');
  assert.equal(L.maskAmounts(L.fmtSignedIDR(-2500)), '−Rp •••••');
  assert.equal(L.maskAmounts(L.fmtSignedIDR(53149579)), '+Rp •••••');
  assert.equal(L.maskAmounts(L.fmtIDR(-3000)), '-Rp •••••');
  assert.equal(L.maskAmounts(L.fmtIDR(0)), 'Rp •••••');
  assert.equal(L.maskAmounts('data-tip="November 2026\nPemasukan: Rp 12.000.000"'), 'data-tip="November 2026\nPemasukan: Rp •••••"');
  assert.equal(L.maskAmounts('10 jt · 15% · 0,005 BTC · 2.000 gram · tgl 28'), '10 jt · 15% · 0,005 BTC · 2.000 gram · tgl 28');
  assert.equal(L.maskAmounts('Rp 1.500.000/bulan, tgl 1'), 'Rp •••••/bulan, tgl 1');
});
