// Pure logic: dates, recurring schedules, balances, valuations, summaries and
// formatting. No DOM and no storage here, so Node.js can test all of it.

export const GRAMS_PER_TROY_OUNCE = 31.1034768;

export const ASSET_TYPES = [
  { id: 'tabungan', label: 'Tabungan', icon: '🏦' },
  { id: 'emas', label: 'Emas', icon: '🥇' },
  { id: 'saham', label: 'Saham', icon: '📈' },
  { id: 'kripto', label: 'Kripto', icon: '🪙' },
  { id: 'lainnya', label: 'Lainnya', icon: '📦' },
];

export function assetType(id) {
  return ASSET_TYPES.find((t) => t.id === id) ?? ASSET_TYPES[ASSET_TYPES.length - 1];
}

export const DEFAULT_CATEGORIES = {
  expense: [
    'Makan & Minum', 'Transportasi', 'Belanja', 'Tagihan & Utilitas', 'Rumah Tangga',
    'Kesehatan', 'Pendidikan', 'Hiburan', 'Keluarga', 'Sedekah & Zakat', 'Cicilan', 'Biaya Admin Bank', 'Lainnya',
  ],
  income: ['Gaji', 'Bonus', 'Usaha', 'Investasi', 'Hadiah', 'Lainnya'],
};

export const MONTHS = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

// ---------- dates (always local calendar dates as 'YYYY-MM-DD') ----------

const pad = (n) => String(n).padStart(2, '0');

export function toISODate(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function todayISO(now = new Date()) {
  return toISODate(now);
}

export function ymOf(iso) {
  return iso.slice(0, 7);
}

export function addMonths(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const idx = y * 12 + (m - 1) + n;
  return `${Math.floor(idx / 12)}-${pad((idx % 12) + 1)}`;
}

export function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

export function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function clampDate(y, m, day) {
  return `${y}-${pad(m)}-${pad(Math.min(day, daysInMonth(y, m)))}`;
}

export function isISODate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && addDays(s, 0) === s;
}

// ---------- recurring schedules ----------
// rule: { freq: 'monthly' | 'yearly', day: 1..31, month: 1..12 (yearly),
//         startDate, endDate?, active, lastGenerated? }
// A day past the month's end falls on its last day (31 -> 28 Feb).

export function occurrences(rule, afterISO, untilISO, limit = 240) {
  const start = rule.startDate;
  const end = rule.endDate && rule.endDate < untilISO ? rule.endDate : untilISO;
  if (!isISODate(start) || start > end) return [];
  const yearly = rule.freq === 'yearly';
  const step = yearly ? 12 : 1;
  let [y, m] = start.split('-').map(Number);
  if (yearly) m = rule.month;
  const out = [];
  while (out.length < limit) {
    const d = clampDate(y, m, rule.day);
    if (d > end) break;
    if (d >= start && (!afterISO || d > afterISO)) out.push(d);
    m += step;
    while (m > 12) { m -= 12; y += 1; }
  }
  return out;
}

export function nextOccurrence(rule, afterISO) {
  return occurrences(rule, afterISO, '9999-12-31', 1)[0] ?? null;
}

// The dates a rule still has to record, up to and including today.
export function dueOccurrences(rule, today) {
  if (!rule.active) return [];
  return occurrences(rule, rule.lastGenerated ?? null, today);
}

export function scheduleText(rule) {
  if (rule.freq === 'yearly') return `Setiap ${rule.day} ${MONTHS[rule.month - 1]}`;
  return `Setiap tanggal ${rule.day}${rule.day > 28 ? ' (atau akhir bulan)' : ''}`;
}

// ---------- monthly admin fee of a savings account ----------

export const ADMIN_CATEGORY = 'Biaya Admin Bank';

// The recurring rule that takes a savings account's monthly admin fee, or
// null for no fee. It is an ordinary rule (feeFor marks whose fee it is), so
// it shows under Rutin and moves the balance like any other.
// A new fee starts tomorrow: the balance just typed already reflects what the
// bank has taken so far. Moving the day never takes a second fee in a month
// that already had one.
export function adminFeeRule(asset, fee, day, existing, today, id, now) {
  if (!(fee > 0)) return null;
  let startDate = existing?.startDate ?? addDays(today, 1);
  if (existing && existing.day !== day && existing.lastGenerated) {
    const nextMonth = `${addMonths(ymOf(existing.lastGenerated), 1)}-01`;
    if (nextMonth > startDate) startDate = nextMonth;
  }
  return {
    ...(existing ?? { id, createdAt: now, lastGenerated: null, active: true, endDate: null }),
    kind: 'expense',
    name: `Admin ${asset.name}`,
    amount: fee,
    category: existing?.category ?? ADMIN_CATEGORY,
    freq: 'monthly',
    day,
    month: 1,
    startDate,
    assetId: asset.id,
    feeFor: asset.id,
    updatedAt: now,
  };
}

// ---------- savings goals ----------
// goal: { id, name, icon, target, targetDate, startDate, mode: 'kantong' | 'rekening',
//         assetId, entries: [{ id, date, amount, note, auto }], auto?: { amount, day,
//         startDate, lastGenerated, active }, done }
// A kantong goal is money earmarked inside a savings account: its entries add
// up to what it holds, and the account's balance must cover all its kantong.
// A rekening goal owns a whole savings account: it holds that balance.

export const GOAL_PRESETS = [
  { icon: '💍', name: 'Menikah' },
  { icon: '🏠', name: 'DP Rumah' },
  { icon: '🚗', name: 'Mobil' },
  { icon: '🏍️', name: 'Motor' },
  { icon: '🕋', name: 'Umrah' },
  { icon: '🎓', name: 'Pendidikan' },
  { icon: '✈️', name: 'Liburan' },
  { icon: '🛟', name: 'Dana Darurat' },
  { icon: '📱', name: 'Gadget' },
  { icon: '🎯', name: '' },
];

const monthIndex = (iso) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;

// 'YYYY-MM' -> the last day of that month.
export function endOfMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  return clampDate(y, m, 31);
}

export function goalSaved(goal, assets) {
  if (goal.mode === 'rekening') return Math.max(0, assets.find((a) => a.id === goal.assetId)?.balance ?? 0);
  return (goal.entries ?? []).reduce((s, e) => s + e.amount, 0);
}

// Monthly deposits still possible before the target month ends (at least 1 while it has not passed).
export function monthsLeft(today, targetDate) {
  if (targetDate < today) return 0;
  return Math.max(1, monthIndex(targetDate) - monthIndex(today));
}

const dayNumber = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86400000;
};
const daysBetween = (a, b) => dayNumber(b) - dayNumber(a);

export function goalPlan(goal, assets, today) {
  const saved = goalSaved(goal, assets);
  const remaining = Math.max(0, goal.target - saved);
  const pct = goal.target > 0 ? Math.min(1, saved / goal.target) : 0;
  const left = monthsLeft(today, goal.targetDate);
  const perMonth = remaining && left ? Math.ceil(remaining / left / 1000) * 1000 : 0;
  // Where a steady saver would be today, counting from the day the goal was set.
  const span = daysBetween(goal.startDate, goal.targetDate);
  const elapsed = Math.min(Math.max(daysBetween(goal.startDate, today), 0), Math.max(span, 0));
  const expected = span > 0 ? Math.round(goal.target * (elapsed / span)) : goal.target;
  let status;
  if (saved >= goal.target) status = 'achieved';
  else if (goal.targetDate < today) status = 'overdue';
  else if (saved + goal.target * 0.01 >= expected) status = 'ontrack';
  else status = 'behind';
  return { saved, remaining, pct, monthsLeft: left, perMonth, expected, behindBy: Math.max(0, expected - saved), status };
}

// What the open kantong goals hold inside one savings account.
export function kantongTotal(assetId, goals, exceptGoalId = null) {
  return goals
    .filter((g) => g.mode === 'kantong' && !g.done && g.assetId === assetId && g.id !== exceptGoalId)
    .reduce((s, g) => s + goalSaved(g, []), 0);
}

export function freeBalance(asset, goals, exceptGoalId = null) {
  return (asset?.balance ?? 0) - kantongTotal(asset?.id, goals, exceptGoalId);
}

// Auto deposit settings: a new one starts tomorrow, and moving its day never
// deposits twice in a month that already had one (as with the admin fee).
export function goalAutoSettings(old, amount, day, today) {
  if (!(amount > 0)) return null;
  let startDate = old?.startDate ?? addDays(today, 1);
  if (old && old.day !== day && old.lastGenerated) {
    const nextMonth = `${addMonths(ymOf(old.lastGenerated), 1)}-01`;
    if (nextMonth > startDate) startDate = nextMonth;
  }
  return { amount, day, startDate, lastGenerated: old?.lastGenerated ?? null, active: old?.active ?? true };
}

// Records a kantong goal's due auto deposits, each capped by what the goal
// still needs and by the account's free balance. Returns the updated goal and
// how many deposits were recorded or cut short.
export function applyGoalAuto(goal, asset, goals, today, newId) {
  const a = goal.auto;
  if (goal.mode !== 'kantong' || goal.done || !a?.active || !(a.amount > 0)) return { goal, added: 0, short: 0 };
  const due = occurrences({ freq: 'monthly', day: a.day, startDate: a.startDate }, a.lastGenerated, today);
  if (!due.length) return { goal, added: 0, short: 0 };
  const entries = [...(goal.entries ?? [])];
  let added = 0;
  let short = 0;
  for (const date of due) {
    const g = { ...goal, entries };
    const need = goal.target - goalSaved(g, []);
    const free = asset ? freeBalance(asset, goals.map((x) => (x.id === goal.id ? g : x))) : 0;
    const amount = Math.min(a.amount, need, free);
    if (need <= 0) break;
    if (amount < a.amount) short += 1;
    if (amount > 0) {
      entries.push({ id: newId(), date, amount, note: 'Setoran otomatis', auto: true });
      added += 1;
    }
  }
  return { goal: { ...goal, entries, auto: { ...a, lastGenerated: due[due.length - 1] } }, added, short };
}

// The average money left over per month across the last n whole months that
// have any transactions, or null without history.
export function avgMonthlySurplus(transactions, today, n = 3) {
  const current = ymOf(today);
  const months = allMonths(transactions).filter((m) => m < current).slice(-n);
  if (!months.length) return null;
  return months.reduce((s, m) => s + monthSummary(transactions, m).net, 0) / months.length;
}

// ---------- transactions and balances ----------

export function txEffect(tx) {
  return tx.kind === 'income' ? tx.amount : -tx.amount;
}

// How saving newTx in place of oldTx changes linked savings balances:
// { assetId: delta }. Either side may be null (create / delete).
export function balanceChanges(oldTx, newTx) {
  const out = {};
  if (oldTx?.assetId) out[oldTx.assetId] = (out[oldTx.assetId] ?? 0) - txEffect(oldTx);
  if (newTx?.assetId) out[newTx.assetId] = (out[newTx.assetId] ?? 0) + txEffect(newTx);
  for (const k of Object.keys(out)) if (out[k] === 0) delete out[k];
  return out;
}

// ---------- valuation ----------
// prices: { gold: { idrPerOz, at }, crypto: { [coinId]: { idr, at } }, fetchedAt }

export function goldPerGram(asset, prices, premiumPct = 0) {
  if (asset.priceMode === 'manual' && asset.manualPrice > 0) return asset.manualPrice;
  const oz = prices?.gold?.idrPerOz;
  if (oz > 0) return (oz / GRAMS_PER_TROY_OUNCE) * (1 + (premiumPct || 0) / 100);
  return asset.manualPrice || 0;
}

export function unitPrice(asset, prices, premiumPct = 0) {
  switch (asset.type) {
    case 'emas': return goldPerGram(asset, prices, premiumPct);
    case 'saham': return asset.price || asset.avgPrice || 0;
    case 'kripto': return prices?.crypto?.[asset.coinId]?.idr ?? asset.lastPrice ?? 0;
    default: return null;
  }
}

export function quantity(asset) {
  switch (asset.type) {
    case 'emas': return asset.grams || 0;
    case 'saham': return (asset.lots || 0) * 100;
    case 'kripto': return asset.amount || 0;
    default: return null;
  }
}

export function assetValue(asset, prices, premiumPct = 0) {
  switch (asset.type) {
    case 'tabungan': return asset.balance || 0;
    case 'emas':
    case 'saham':
    case 'kripto': return quantity(asset) * unitPrice(asset, prices, premiumPct);
    default: return asset.value || 0;
  }
}

// What was paid for the asset, when known.
export function assetCost(asset) {
  if (asset.type === 'saham') return asset.avgPrice > 0 ? quantity(asset) * asset.avgPrice : null;
  if (asset.type === 'emas' || asset.type === 'kripto') return asset.cost > 0 ? asset.cost : null;
  return null;
}

export function netWorth(assets, prices, premiumPct = 0) {
  const sums = new Map();
  let total = 0;
  for (const a of assets) {
    const v = assetValue(a, prices, premiumPct);
    total += v;
    sums.set(a.type, (sums.get(a.type) ?? 0) + v);
  }
  const byType = ASSET_TYPES.filter((t) => sums.has(t.id)).map((t) => ({ type: t.id, label: t.label, value: sums.get(t.id) }));
  return { total, byType };
}

// ---------- summaries ----------

export function monthSummary(transactions, ym) {
  let income = 0;
  let expense = 0;
  const cats = new Map();
  for (const t of transactions) {
    if (!t.date.startsWith(ym)) continue;
    if (t.kind === 'income') income += t.amount;
    else {
      expense += t.amount;
      cats.set(t.category, (cats.get(t.category) ?? 0) + t.amount);
    }
  }
  const byCategory = [...cats].map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount);
  return { income, expense, net: income - expense, byCategory };
}

export function monthlySeries(transactions, endYm, n) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const ym = addMonths(endYm, -i);
    const s = monthSummary(transactions, ym);
    out.push({ ym, income: s.income, expense: s.expense });
  }
  return out;
}

export function allMonths(transactions) {
  return [...new Set(transactions.map((t) => ymOf(t.date)))].sort();
}

// ---------- parsing user input ----------

// Rupiah amounts: whole numbers; dots and other separators are ignored.
export function parseMoney(str) {
  const digits = String(str ?? '').replace(/\D/g, '');
  return digits ? Number(digits) : NaN;
}

// Quantities (grams, coins, lots): "1,5", "1.5" and "1.234,5" all work.
export function parseQty(str) {
  let s = String(str ?? '').trim().replace(/\s/g, '');
  if (!s) return NaN;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  if (!/^\d*\.?\d+$/.test(s) && !/^\d+\.$/.test(s)) return NaN;
  return Number(s);
}

// ---------- formatting ----------

// "Rp 1.234.567" -> "Rp •••••" for the hidden-amounts mode. A sign stays: it tells
// income from expense in a list without telling how much.
export function maskAmounts(text) {
  return String(text).replace(/([+\-−]?)Rp\s?\d[\d.]*(?:,\d+)?/g, '$1Rp •••••');
}

const idr = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 });
const idrCompact = new Intl.NumberFormat('id-ID', { notation: 'compact', maximumFractionDigits: 1 });

export function fmtIDR(n) {
  return idr.format(Math.round(n || 0)).replace(/\u00a0/g, ' ');
}

export function fmtCompact(n) {
  return idrCompact.format(n || 0).replace(/\u00a0/g, ' ');
}

export function fmtSignedIDR(n) {
  if (!n) return fmtIDR(0);
  return (n > 0 ? '+' : '−') + fmtIDR(Math.abs(n));
}

export function fmtQty(n, maxFrac = 8) {
  return new Intl.NumberFormat('id-ID', { maximumFractionDigits: maxFrac }).format(n || 0);
}

export function fmtMoneyInput(n) {
  return Number.isFinite(n) && n !== '' ? new Intl.NumberFormat('id-ID').format(n) : '';
}

export function fmtDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS_SHORT[m - 1]} ${y}`;
}

export function fmtDateShort(iso) {
  const [, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS_SHORT[m - 1]}`;
}

export function fmtMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

export function fmtMonthShort(ym) {
  const [y, m] = ym.split('-').map(Number);
  return `${MONTHS_SHORT[m - 1]} ${String(y).slice(2)}`;
}

export function fmtAgo(ms, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'baru saja';
  if (s < 3600) return `${Math.floor(s / 60)} mnt lalu`;
  if (s < 86400) return `${Math.floor(s / 3600)} jam lalu`;
  return `${Math.floor(s / 86400)} hari lalu`;
}
