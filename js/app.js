import * as db from './db.js';
import * as L from './logic.js';
import { fetchPrices, searchCoins, POPULAR_COINS } from './prices.js';
import { buildXlsx } from './xlsx.js';
import { barList, monthlyBars, trendLine, installChartHandlers } from './charts.js';

export const APP_VERSION = '1.3.0';
const PRICE_MAX_AGE = 15 * 60 * 1000;

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const newId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

const state = {
  assets: [],
  transactions: [],
  recurring: [],
  snapshots: [],
  settings: {},
  month: L.ymOf(L.todayISO()),
  txFilter: 'all',
  txSearch: '',
  pricesBusy: false,
};

const premium = () => Number(state.settings.goldPremium) || 0;
const categories = () => state.settings.categories ?? L.DEFAULT_CATEGORIES;
const tabungan = () => state.assets.filter((a) => a.type === 'tabungan').sort((a, b) => a.name.localeCompare(b.name));
const assetName = (id) => state.assets.find((a) => a.id === id)?.name ?? 'akun terhapus';

// ---------- loading ----------

async function loadAll() {
  const [assets, transactions, recurring, snapshots, settings] = await Promise.all(db.STORES.map((s) => db.getAll(s)));
  Object.assign(state, { assets, transactions, recurring, snapshots: snapshots.sort((a, b) => a.date.localeCompare(b.date)) });
  state.settings = Object.fromEntries(settings.map((s) => [s.key, s.value]));
}

async function reloadData() {
  const [assets, transactions, recurring] = await Promise.all(['assets', 'transactions', 'recurring'].map((s) => db.getAll(s)));
  Object.assign(state, { assets, transactions, recurring });
}

async function saveSetting(key, value) {
  await db.setSetting(key, value);
  state.settings[key] = value;
}

// ---------- recurring income and expenses ----------

async function runRecurring() {
  const today = L.todayISO();
  let count = 0;
  for (const rule of state.recurring) {
    const due = L.dueOccurrences(rule, today);
    if (!due.length) continue;
    const txs = due.map((date) => ({
      id: newId(), kind: rule.kind, amount: rule.amount, category: rule.category, date,
      note: rule.name, assetId: rule.assetId || null, recurringId: rule.id, createdAt: Date.now(),
    }));
    await db.recordRecurring({ ...rule, lastGenerated: due[due.length - 1] }, txs);
    count += txs.length;
  }
  if (count) {
    await reloadData();
    toast(`${count} transaksi rutin dicatat otomatis`);
  }
  return count;
}

// ---------- prices ----------

async function refreshPrices(manual = false) {
  if (state.pricesBusy) return;
  if (!navigator.onLine) {
    if (manual) toast('Tidak ada internet. Harga terakhir tetap dipakai.');
    return;
  }
  const coinIds = [...new Set(state.assets.filter((a) => a.type === 'kripto' && a.coinId).map((a) => a.coinId))];
  state.pricesBusy = true;
  updatePriceStatus();
  try {
    const data = await fetchPrices(coinIds);
    const now = Date.now();
    const old = state.settings.prices ?? {};
    const prices = { gold: old.gold ?? null, crypto: { ...(old.crypto ?? {}) }, fetchedAt: now };
    if (data['tether-gold']?.idr > 0) prices.gold = { idrPerOz: data['tether-gold'].idr, at: now };
    for (const id of coinIds) if (data[id]?.idr != null) prices.crypto[id] = { idr: data[id].idr, at: now };
    await saveSetting('prices', prices);
    if (manual) toast('Harga emas & kripto diperbarui');
    render();
    scheduleSnapshot();
  } catch (e) {
    if (manual) toast(`Gagal mengambil harga: ${e.message}`);
  } finally {
    state.pricesBusy = false;
    updatePriceStatus();
  }
}

function pricesStale() {
  const p = state.settings.prices;
  if (!p?.fetchedAt || Date.now() - p.fetchedAt > PRICE_MAX_AGE) return true;
  if (state.assets.some((a) => a.type === 'emas') && !p.gold) return true;
  return state.assets.some((a) => a.type === 'kripto' && a.coinId && !p.crypto?.[a.coinId]);
}

function updatePriceStatus() {
  const el = $('#net-status');
  if (!el) return;
  if (!navigator.onLine) { el.textContent = 'Offline'; el.dataset.state = 'off'; return; }
  if (state.pricesBusy) { el.textContent = 'Memperbarui…'; el.dataset.state = 'busy'; return; }
  const at = state.settings.prices?.fetchedAt;
  el.textContent = at ? `Harga ${L.fmtAgo(at)}` : 'Online';
  el.dataset.state = 'on';
}

// ---------- net worth snapshots (one per day, for the trend) ----------

let snapTimer;
function scheduleSnapshot() {
  clearTimeout(snapTimer);
  snapTimer = setTimeout(async () => {
    const nw = L.netWorth(state.assets, state.settings.prices, premium());
    if (!state.assets.length && !state.snapshots.length) return;
    const snap = { date: L.todayISO(), total: Math.round(nw.total), byType: Object.fromEntries(nw.byType.map((t) => [t.type, Math.round(t.value)])) };
    await db.put('snapshots', snap);
    const i = state.snapshots.findIndex((s) => s.date === snap.date);
    if (i >= 0) state.snapshots[i] = snap; else state.snapshots.push(snap);
  }, 400);
}

// ---------- views ----------

const VIEWS = {
  beranda: { title: 'Beranda', render: viewHome, fab: true },
  aset: { title: 'Aset', render: viewAssets, fab: false },
  transaksi: { title: 'Transaksi', render: viewTransactions, fab: true },
  rutin: { title: 'Rutin', render: viewRecurring, fab: false },
  lainnya: { title: 'Lainnya', render: viewMore, fab: false },
};

function currentView() {
  const v = location.hash.slice(1);
  return VIEWS[v] ? v : 'beranda';
}

function render() {
  const v = currentView();
  const def = VIEWS[v];
  $('#title').textContent = def.title;
  $('#view').innerHTML = def.render();
  $('#fab').hidden = !def.fab;
  document.querySelectorAll('.tabbar a').forEach((a) => {
    if (a.dataset.view === v) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  if (v === 'transaksi') renderTxList();
  if (v === 'lainnya') showStorageInfo().catch(() => {});
  updatePriceStatus();
}

const signed = (n) => `<span class="${n > 0 ? 'pos' : n < 0 ? 'neg' : ''}">${L.fmtSignedIDR(n)}</span>`;

function emptyState(text, action, label) {
  return `<div class="empty"><p>${text}</p>${action ? `<button class="primary" data-action="${action}">${label}</button>` : ''}</div>`;
}

function viewHome() {
  const today = L.todayISO();
  const ym = L.ymOf(today);
  const nw = L.netWorth(state.assets, state.settings.prices, premium());
  const sum = L.monthSummary(state.transactions, ym);

  const before = [...state.snapshots].reverse().find((s) => s.date <= L.addDays(today, -30)) ?? state.snapshots[0];
  const change = before && before.date !== today ? `<p class="hero-sub">${signed(Math.round(nw.total) - before.total)} sejak ${L.fmtDate(before.date)}</p>` : '';

  const upcoming = state.recurring.filter((r) => r.active)
    .map((r) => ({ r, next: L.nextOccurrence(r, r.lastGenerated ?? L.addDays(today, -1)) }))
    .filter((u) => u.next).sort((a, b) => a.next.localeCompare(b.next)).slice(0, 3);

  const recent = [...state.transactions].sort(byDateDesc).slice(0, 5);
  const series = L.monthlySeries(state.transactions, ym, 6);
  const trend = state.snapshots.slice(-180);

  return `
    <section class="hero">
      <p class="hero-label">Kekayaan bersih</p>
      <p class="hero-value">${L.fmtIDR(nw.total)}</p>
      ${change}
    </section>

    <section class="tiles">
      <div class="tile"><span>Pemasukan</span><strong>${L.fmtIDR(sum.income)}</strong></div>
      <div class="tile"><span>Pengeluaran</span><strong>${L.fmtIDR(sum.expense)}</strong></div>
      <div class="tile wide"><span>Sisa ${L.fmtMonth(ym)}</span><strong>${signed(sum.net)}</strong></div>
    </section>

    ${upcoming.length ? `<section class="card"><h2>Akan datang</h2><ul class="rows">${upcoming.map(({ r, next }) => `
      <li data-action="edit-rule" data-id="${r.id}"><div><strong>${esc(r.name)}</strong><small>${L.fmtDate(next)} · ${esc(L.scheduleText(r))}</small></div>
      <span class="${r.kind === 'income' ? 'pos' : 'neg'}">${r.kind === 'income' ? '+' : '−'}${L.fmtIDR(r.amount)}</span></li>`).join('')}</ul></section>` : ''}

    <section class="card"><h2>Pengeluaran ${L.fmtMonth(ym)}</h2>
      ${sum.byCategory.length ? barList(sum.byCategory.map((c) => ({ label: c.category, value: c.amount })), '--series-2') : '<p class="muted">Belum ada pengeluaran bulan ini.</p>'}
    </section>

    <section class="card"><h2>6 bulan terakhir</h2>
      ${state.transactions.length ? monthlyBars(series) : '<p class="muted">Grafik muncul setelah ada transaksi.</p>'}
    </section>

    <section class="card"><h2>Komposisi aset</h2>
      ${nw.byType.length ? barList(nw.byType.map((t) => ({ label: `${L.assetType(t.type).icon} ${t.label}`, value: t.value })), '--series-1') : emptyState('Belum ada aset.', 'add-asset', 'Tambah aset')}
    </section>

    <section class="card"><h2>Perkembangan kekayaan</h2>
      ${trend.length >= 2 ? trendLine(trend) : '<p class="muted">Grafik muncul setelah aplikasi dipakai beberapa hari. Nilai kekayaan dicatat sekali sehari.</p>'}
    </section>

    <section class="card"><h2>Transaksi terakhir</h2>
      ${recent.length ? `<ul class="rows">${recent.map((t) => txRow(t)).join('')}</ul><a class="more" href="#transaksi">Lihat semua</a>` : emptyState('Belum ada transaksi.', 'add-tx', 'Catat pengeluaran')}
    </section>`;
}

function byDateDesc(a, b) {
  return b.date.localeCompare(a.date) || (b.createdAt ?? 0) - (a.createdAt ?? 0);
}

function txRow(t, showDate = true) {
  const meta = [showDate ? L.fmtDateShort(t.date) : '', t.assetId ? assetName(t.assetId) : '', t.recurringId ? 'rutin' : ''].filter(Boolean).join(' · ');
  return `<li data-action="edit-tx" data-id="${t.id}">
    <div><strong>${esc(t.note || t.category)}</strong><small>${esc(t.note ? `${t.category} · ${meta}` : meta)}</small></div>
    <span class="${t.kind === 'income' ? 'pos' : 'neg'}">${t.kind === 'income' ? '+' : '−'}${L.fmtIDR(t.amount)}</span></li>`;
}

function assetDetail(a) {
  const p = state.settings.prices;
  switch (a.type) {
    case 'tabungan': {
      const fee = feeRuleOf(a.id);
      return fee?.active ? `Saldo · admin ${L.fmtIDR(fee.amount)}/bulan, tgl ${fee.day}` : 'Saldo';
    }
    case 'emas': {
      const auto = !(a.priceMode === 'manual' && a.manualPrice > 0) && p?.gold?.idrPerOz > 0;
      return `${L.fmtQty(a.grams, 4)} gram × ${L.fmtIDR(L.goldPerGram(a, p, premium()))}/g${auto ? '' : ' (manual)'}`;
    }
    case 'saham': return `${L.fmtQty(a.lots, 0)} lot × ${L.fmtIDR(L.unitPrice(a, p))}/lembar${a.priceAt ? ` · harga ${L.fmtDate(a.priceAt)}` : ''}`;
    case 'kripto': {
      const unit = L.unitPrice(a, p);
      return `${L.fmtQty(a.amount)} ${esc((a.coinSymbol || '').toUpperCase())} × ${unit ? L.fmtIDR(unit) : 'harga belum ada'}`;
    }
    default: return a.note ? esc(a.note) : 'Nilai';
  }
}

function viewAssets() {
  const p = state.settings.prices;
  const nw = L.netWorth(state.assets, p, premium());
  const hasMarket = state.assets.some((a) => a.type === 'emas' || a.type === 'kripto');
  const sections = L.ASSET_TYPES.map((t) => {
    const list = state.assets.filter((a) => a.type === t.id).sort((a, b) => L.assetValue(b, p, premium()) - L.assetValue(a, p, premium()));
    if (!list.length) return '';
    const subtotal = list.reduce((s, a) => s + L.assetValue(a, p, premium()), 0);
    return `<section class="card"><h2>${t.icon} ${t.label} <span class="h-sub">${L.fmtIDR(subtotal)}</span></h2>
      <ul class="rows">${list.map((a) => {
        const v = L.assetValue(a, p, premium());
        const priced = a.type !== 'kripto' || L.unitPrice(a, p) > 0;
        const cost = priced ? L.assetCost(a) : null;
        const gain = cost != null ? `<small>${signed(Math.round(v - cost))} (${cost ? (((v - cost) / cost) * 100).toFixed(1).replace('.', ',') : 0}%)</small>` : '';
        return `<li data-action="edit-asset" data-id="${a.id}">
          <div><strong>${esc(a.type === 'saham' ? `${a.ticker}${a.name ? ` · ${a.name}` : ''}` : a.name)}</strong><small>${assetDetail(a)}</small></div>
          <span class="num">${L.fmtIDR(v)}${gain}</span></li>`;
      }).join('')}</ul></section>`;
  }).join('');

  return `
    <section class="hero"><p class="hero-label">Total aset</p><p class="hero-value">${L.fmtIDR(nw.total)}</p>
      ${hasMarket || state.assets.some((a) => a.type === 'saham') ? `<p class="hero-sub">${p?.fetchedAt ? `Harga emas & kripto: ${L.fmtAgo(p.fetchedAt)}` : 'Harga emas & kripto belum diambil'}</p>` : ''}
    </section>
    <div class="toolbar">
      <button class="primary" data-action="add-asset">+ Tambah aset</button>
      ${hasMarket ? `<button data-action="refresh-prices" ${state.pricesBusy ? 'disabled' : ''}>↻ Perbarui harga</button>` : ''}
    </div>
    ${sections || emptyState('Catat tabungan, emas, saham, kripto atau aset lain untuk melihat total kekayaan Anda.', '', '')}
    ${state.assets.some((a) => a.type === 'saham') ? '<p class="footnote">Harga saham diisi manual: ketuk sahamnya untuk mengubah harga terakhir. Harga emas dan kripto dari CoinGecko.</p>' : ''}`;
}

function viewTransactions() {
  const sum = L.monthSummary(state.transactions, state.month);
  const isCurrent = state.month >= L.ymOf(L.todayISO());
  return `
    <div class="monthnav">
      <button data-action="month-prev" aria-label="Bulan sebelumnya">‹</button>
      <strong>${L.fmtMonth(state.month)}</strong>
      <button data-action="month-next" aria-label="Bulan berikutnya" ${isCurrent ? 'disabled' : ''}>›</button>
    </div>
    <section class="tiles">
      <div class="tile"><span>Pemasukan</span><strong>${L.fmtIDR(sum.income)}</strong></div>
      <div class="tile"><span>Pengeluaran</span><strong>${L.fmtIDR(sum.expense)}</strong></div>
      <div class="tile wide"><span>Sisa</span><strong>${signed(sum.net)}</strong></div>
    </section>
    <div class="segmented" role="group" aria-label="Saring">
      ${[['all', 'Semua'], ['expense', 'Pengeluaran'], ['income', 'Pemasukan']].map(([k, label]) => `<button data-action="tx-filter" data-filter="${k}" aria-pressed="${state.txFilter === k}">${label}</button>`).join('')}
    </div>
    <input type="search" id="tx-search" class="search" placeholder="Cari catatan atau kategori" value="${esc(state.txSearch)}">
    <div id="tx-list"></div>`;
}

function renderTxList() {
  const el = $('#tx-list');
  if (!el) return;
  const q = state.txSearch.trim().toLowerCase();
  const list = state.transactions
    .filter((t) => t.date.startsWith(state.month))
    .filter((t) => state.txFilter === 'all' || t.kind === state.txFilter)
    .filter((t) => !q || `${t.note} ${t.category}`.toLowerCase().includes(q))
    .sort(byDateDesc);
  if (!list.length) {
    el.innerHTML = `<p class="muted center">${q || state.txFilter !== 'all' ? 'Tidak ada yang cocok.' : 'Belum ada transaksi di bulan ini.'}</p>`;
    return;
  }
  const days = new Map();
  for (const t of list) { if (!days.has(t.date)) days.set(t.date, []); days.get(t.date).push(t); }
  el.innerHTML = [...days].map(([date, txs]) => {
    const net = txs.reduce((s, t) => s + L.txEffect(t), 0);
    return `<section class="card day"><h3>${L.fmtDate(date)} <span class="h-sub">${signed(net)}</span></h3>
      <ul class="rows">${txs.map((t) => txRow(t, false)).join('')}</ul></section>`;
  }).join('');
}

function viewRecurring() {
  const today = L.todayISO();
  const list = [...state.recurring].sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  return `
    <p class="intro">Penghasilan atau pengeluaran yang berulang, seperti gaji setiap tanggal 1. Saat tanggalnya tiba, transaksinya tercatat otomatis ketika aplikasi dibuka.</p>
    <div class="toolbar"><button class="primary" data-action="add-rule">+ Tambah rutin</button></div>
    ${list.length ? `<section class="card"><ul class="rows">${list.map((r) => {
      const next = r.active ? L.nextOccurrence(r, r.lastGenerated ?? L.addDays(today, -1)) : null;
      return `<li data-action="edit-rule" data-id="${r.id}" class="${r.active ? '' : 'inactive'}">
        <div><strong>${esc(r.name)}</strong>
          <small>${esc(L.scheduleText(r))} · ${esc(r.category)}${r.assetId ? ` · ${esc(assetName(r.assetId))}` : ''}</small>
          <small>${!r.active ? 'Dijeda' : next ? `Berikutnya ${L.fmtDate(next)}` : 'Sudah berakhir'}</small></div>
        <span class="${r.kind === 'income' ? 'pos' : 'neg'}">${r.kind === 'income' ? '+' : '−'}${L.fmtIDR(r.amount)}</span></li>`;
    }).join('')}</ul></section>` : emptyState('Belum ada. Contoh: Gaji, setiap tanggal 1.', '', '')}`;
}

// ---------- colour themes ----------
// The colours themselves live in css/app.css; here are the names, the swatch
// (light and dark brand) and the status bar colour (light brand, dark background).

const THEMES = [
  { id: 'hijau', label: 'Hijau', light: '#0d6b52', dark: '#3fbf93', darkBg: '#101513' },
  { id: 'ungu', label: 'Ungu', light: '#6b3fc8', dark: '#b79cff', darkBg: '#121018' },
  { id: 'biru', label: 'Biru', light: '#1f5fbf', dark: '#7cb1ff', darkBg: '#0e1218' },
  { id: 'emas', label: 'Emas', light: '#9a5a00', dark: '#f2b740', darkBg: '#15120d' },
  { id: 'grafit', label: 'Grafit', light: '#2f3640', dark: '#d7dce2', darkBg: '#111214' },
];
const THEME_KEY = 'keuangan-theme';

function currentTheme() {
  let id = null;
  try { id = localStorage.getItem(THEME_KEY); } catch { /* storage blocked */ }
  return THEMES.find((t) => t.id === id) ?? THEMES[0];
}

function applyTheme(theme) {
  if (theme.id === 'hijau') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme.id);
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => {
    m.setAttribute('content', m.media.includes('dark') ? theme.darkBg : theme.light);
  });
}

function themePicker() {
  const now = currentTheme();
  return `<section class="card"><h2>Tema</h2><div class="themes" role="group" aria-label="Tema warna">
    ${THEMES.map((t) => `<button data-action="set-theme" data-theme="${t.id}" aria-pressed="${t.id === now.id}">
      <span class="swatch" style="background:linear-gradient(135deg, ${t.light} 50%, ${t.dark} 50%)"></span>${t.label}</button>`).join('')}
  </div></section>`;
}

function viewMore() {
  const cats = categories();
  const lastBackup = state.settings.lastBackupAt;
  const chips = (kind) => cats[kind].map((c) => `<span class="chip">${esc(c)}<button data-action="del-category" data-kind="${kind}" data-name="${esc(c)}" aria-label="Hapus ${esc(c)}">×</button></span>`).join('');
  return `
    ${themePicker()}

    <section class="card"><h2>Ekspor & backup</h2>
      <p class="muted">Data hanya tersimpan di HP ini. Simpan backup secara berkala, misalnya ke Google Drive, agar tidak hilang saat ganti HP atau data browser dihapus.</p>
      <div class="stack">
        <button class="primary" data-action="export-xlsx">Ekspor ke Excel (.xlsx)</button>
        <button data-action="backup-json">Backup data (.json)</button>
        <button data-action="restore-json">Pulihkan dari backup</button>
      </div>
      <p class="muted small">${lastBackup ? `Backup terakhir: ${L.fmtDate(L.toISODate(new Date(lastBackup)))}` : 'Belum pernah backup.'}</p>
      <input type="file" id="restore-file" accept="application/json,.json" hidden>
    </section>

    <section class="card"><h2>Harga emas</h2>
      <form data-form="gold" class="inline">
        ${field('Selisih harga emas fisik (%)', `<input name="premium" inputmode="decimal" value="${esc(String(premium()).replace('.', ','))}">`)}
        <button type="submit">Simpan</button>
      </form>
      <p class="muted small">Harga otomatis mengikuti harga emas dunia${state.settings.prices?.gold ? ` (sekarang ${L.fmtIDR(state.settings.prices.gold.idrPerOz / L.GRAMS_PER_TROY_OUNCE)}/gram)` : ''}. Emas batangan seperti Antam biasanya lebih mahal beberapa persen: isi selisihnya di sini, atau isi harga manual di tiap emas.</p>
    </section>

    <section class="card"><h2>Kategori pengeluaran</h2><div class="chips">${chips('expense')}</div>
      <form data-form="category" data-kind="expense" class="inline"><input name="name" maxlength="40" placeholder="Kategori baru" required><button type="submit">Tambah</button></form>
    </section>
    <section class="card"><h2>Kategori pemasukan</h2><div class="chips">${chips('income')}</div>
      <form data-form="category" data-kind="income" class="inline"><input name="name" maxlength="40" placeholder="Kategori baru" required><button type="submit">Tambah</button></form>
    </section>

    <section class="card"><h2>Penyimpanan</h2>
      <p class="muted" id="storage-info">Memeriksa…</p>
      <button class="danger" data-action="wipe-all">Hapus semua data</button>
    </section>

    <p class="footnote">Keuangan ${APP_VERSION} · data tidak dikirim ke mana pun. Hanya nama koin yang dikirim ke CoinGecko untuk mengambil harga.</p>
    <div class="center"><button data-action="check-update">Periksa update</button></div>
    <p class="copyright">Copyright by warclorf</p>`;
}

async function showStorageInfo() {
  const el = $('#storage-info');
  if (!el || !navigator.storage) { if (el) el.textContent = ''; return; }
  const persisted = await navigator.storage.persisted?.();
  const est = await navigator.storage.estimate?.();
  const used = est?.usage ? `${(est.usage / 1024).toFixed(0)} KB terpakai. ` : '';
  el.textContent = `${used}${persisted ? 'Browser tidak akan menghapus data ini otomatis.' : 'Browser bisa menghapus data saat memori penuh. Pasang aplikasi di layar utama dan rutin backup.'}`;
}

// ---------- forms ----------

function field(label, input, hint = '') {
  return `<label class="field"><span>${label}</span>${input}${hint ? `<small>${hint}</small>` : ''}</label>`;
}

function moneyInput(name, value, required = false) {
  return `<input name="${name}" class="money" inputmode="numeric" autocomplete="off" value="${Number.isFinite(value) ? L.fmtMoneyInput(value) : ''}" placeholder="0" ${required ? 'required' : ''}>`;
}

function qtyInput(name, value, placeholder = '0', required = false) {
  return `<input name="${name}" inputmode="decimal" autocomplete="off" value="${Number.isFinite(value) ? String(value).replace('.', ',') : ''}" placeholder="${placeholder}" ${required ? 'required' : ''}>`;
}

function categoryOptions(kind, selected) {
  const list = [...categories()[kind]];
  if (selected && !list.includes(selected)) list.unshift(selected);
  return list.map((c) => `<option ${c === selected ? 'selected' : ''}>${esc(c)}</option>`).join('');
}

function accountSelect(selected, hint) {
  const list = tabungan();
  if (!list.length) return '';
  return field('Tabungan', `<select name="assetId"><option value="">Tidak dikaitkan</option>${list.map((a) => `<option value="${a.id}" ${a.id === selected ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>`, hint);
}

function kindToggle(kind) {
  return `<div class="segmented" role="group" aria-label="Jenis">
    <button type="button" data-action="set-kind" data-kind="expense" aria-pressed="${kind === 'expense'}">Pengeluaran</button>
    <button type="button" data-action="set-kind" data-kind="income" aria-pressed="${kind === 'income'}">Pemasukan</button>
  </div><input type="hidden" name="kind" value="${kind}">`;
}

function actions(deleteAction, id) {
  return `<div class="actions">
    ${deleteAction ? `<button type="button" class="danger" data-action="${deleteAction}" data-id="${id}">Hapus</button>` : ''}
    <span class="spacer"></span>
    <button type="button" data-action="close-sheet">Batal</button>
    <button type="submit" class="primary">Simpan</button></div>`;
}

function txForm(tx, kind = 'expense') {
  const t = tx ?? { kind, amount: NaN, category: '', date: L.todayISO(), note: '', assetId: state.settings.lastAssetId ?? '' };
  return `<form data-form="tx" data-id="${tx?.id ?? ''}">
    <h2>${tx ? 'Ubah transaksi' : 'Catat transaksi'}</h2>
    ${kindToggle(t.kind)}
    ${field('Jumlah (Rp)', moneyInput('amount', t.amount, true))}
    ${field('Kategori', `<select name="category" required>${categoryOptions(t.kind, t.category)}</select>`)}
    ${field('Tanggal', `<input type="date" name="date" value="${t.date}" required>`)}
    ${field('Catatan', `<input name="note" maxlength="120" value="${esc(t.note)}" placeholder="mis. makan siang">`)}
    ${accountSelect(t.assetId, 'Saldo tabungan yang dipilih ikut bertambah atau berkurang.')}
    ${t.recurringId ? '<p class="muted small">Dicatat otomatis dari transaksi rutin. Mengubahnya di sini tidak mengubah jadwal rutinnya.</p>' : ''}
    ${actions(tx ? 'delete-tx' : '', tx?.id)}
  </form>`;
}

function assetTypePicker() {
  return `<div class="sheet-pad"><h2>Tambah aset</h2><div class="typegrid">
    ${L.ASSET_TYPES.map((t) => `<button type="button" data-action="pick-asset-type" data-type="${t.id}"><span>${t.icon}</span>${t.label}</button>`).join('')}
  </div><div class="actions"><span class="spacer"></span><button type="button" data-action="close-sheet">Batal</button></div></div>`;
}

const feeRuleOf = (assetId) => state.recurring.find((r) => r.feeFor === assetId) ?? null;

function adminFeeFields(asset) {
  const rule = asset ? feeRuleOf(asset.id) : null;
  const today = L.todayISO();
  let hint = `Dipotong otomatis dari saldo setiap bulan, tercatat sebagai pengeluaran ${L.ADMIN_CATEGORY}. Isi tanggal 31 untuk akhir bulan. Kosongkan bila tidak ada potongan.`;
  if (rule && !rule.active) hint = 'Potongan ini sedang dijeda di menu Rutin.';
  else if (rule) {
    const next = L.nextOccurrence(rule, rule.lastGenerated ?? L.addDays(today, -1));
    if (next) hint = `Potongan berikutnya ${L.fmtDate(next)}. Kosongkan untuk berhenti memotong; potongan yang sudah tercatat tetap disimpan.`;
  }
  return `<div class="row2">
      ${field('Admin per bulan (Rp)', moneyInput('adminFee', rule?.amount ?? NaN))}
      ${field('Tanggal potong', `<input type="number" name="adminDay" min="1" max="31" inputmode="numeric" value="${rule?.day ?? 1}">`)}
    </div><p class="muted small field-hint">${hint}</p>`;
}

function assetForm(a, type) {
  const t = a?.type ?? type;
  const x = a ?? {};
  let fields = '';
  switch (t) {
    case 'tabungan':
      fields = field('Nama', `<input name="name" maxlength="60" value="${esc(x.name)}" placeholder="mis. BCA, BRI, Dompet" required>`)
        + field('Saldo saat ini (Rp)', moneyInput('balance', x.balance ?? NaN, true), 'Transaksi yang dikaitkan ke tabungan ini akan mengubah saldonya.')
        + adminFeeFields(a);
      break;
    case 'emas':
      fields = field('Nama', `<input name="name" maxlength="60" value="${esc(x.name ?? '')}" placeholder="mis. Antam 10 gram" required>`)
        + field('Berat (gram)', qtyInput('grams', x.grams, '0', true))
        + `<fieldset class="field"><legend>Harga per gram</legend>
            <label class="radio"><input type="radio" name="priceMode" value="auto" ${x.priceMode !== 'manual' ? 'checked' : ''}> Otomatis (harga emas dunia${premium() ? ` + ${String(premium()).replace('.', ',')}%` : ''})</label>
            <label class="radio"><input type="radio" name="priceMode" value="manual" ${x.priceMode === 'manual' ? 'checked' : ''}> Manual</label></fieldset>`
        + field('Harga manual per gram (Rp)', moneyInput('manualPrice', x.manualPrice ?? NaN), 'Dipakai bila memilih Manual, atau bila harga otomatis belum ada.')
        + field('Modal / total harga beli (Rp)', moneyInput('cost', x.cost ?? NaN), 'Opsional, untuk menghitung untung/rugi.');
      break;
    case 'saham':
      fields = field('Kode saham', `<input name="ticker" maxlength="8" value="${esc(x.ticker ?? '')}" placeholder="mis. BBCA" autocapitalize="characters" required>`)
        + field('Nama (opsional)', `<input name="name" maxlength="60" value="${esc(x.name ?? '')}">`)
        + field('Jumlah lot', qtyInput('lots', x.lots, '0', true), '1 lot = 100 lembar.')
        + field('Harga rata-rata beli per lembar (Rp)', moneyInput('avgPrice', x.avgPrice ?? NaN))
        + field('Harga terakhir per lembar (Rp)', moneyInput('price', x.price ?? NaN),
          `Diisi manual dari aplikasi sekuritas${x.ticker ? `, atau <a href="https://www.google.com/finance/quote/${encodeURIComponent(x.ticker)}:IDX" target="_blank" rel="noopener noreferrer">cek di Google Finance</a>` : ''}.`);
      break;
    case 'kripto':
      fields = `<input type="hidden" name="coinId" value="${esc(x.coinId ?? '')}"><input type="hidden" name="coinSymbol" value="${esc(x.coinSymbol ?? '')}">`
        + field('Koin', `<div class="coinpick"><input name="name" maxlength="60" value="${esc(x.name ?? '')}" placeholder="Cari: bitcoin, eth, sol…" required>
            <button type="button" data-action="coin-search">Cari</button></div>`,
          x.coinId ? `Terpilih: ${esc(x.name)} (${esc((x.coinSymbol || '').toUpperCase())})` : 'Pilih koin agar harganya terambil otomatis.')
        + `<div class="chips" id="coin-results">${POPULAR_COINS.map(coinChip).join('')}</div>`
        + field('Jumlah koin', qtyInput('amount', x.amount, '0', true))
        + field('Modal / total harga beli (Rp)', moneyInput('cost', x.cost ?? NaN), 'Opsional, untuk menghitung untung/rugi.');
      break;
    default:
      fields = field('Nama', `<input name="name" maxlength="60" value="${esc(x.name ?? '')}" placeholder="mis. Piutang, Kendaraan, Reksa dana" required>`)
        + field('Nilai (Rp)', moneyInput('value', x.value ?? NaN, true));
  }
  return `<form data-form="asset" data-id="${a?.id ?? ''}" data-type="${t}">
    <h2>${a ? 'Ubah' : 'Tambah'} ${L.assetType(t).label.toLowerCase()}</h2>
    ${fields}
    ${field('Catatan (opsional)', `<input name="note" maxlength="120" value="${esc(x.note ?? '')}">`)}
    ${actions(a ? 'delete-asset' : '', a?.id)}
  </form>`;
}

function coinChip(c) {
  return `<button type="button" class="chip pick" data-action="coin-pick" data-id="${esc(c.id)}" data-name="${esc(c.name)}" data-symbol="${esc(c.symbol)}">${esc(c.name)} <small>${esc(c.symbol.toUpperCase())}</small></button>`;
}

function ruleForm(r) {
  const x = r ?? { kind: 'income', name: '', amount: NaN, category: 'Gaji', freq: 'monthly', day: 1, month: 1, startDate: L.todayISO(), endDate: '', assetId: '', active: true };
  return `<form data-form="rule" data-id="${r?.id ?? ''}">
    <h2>${r ? 'Ubah' : 'Tambah'} transaksi rutin</h2>
    ${kindToggle(x.kind)}
    ${field('Nama', `<input name="name" maxlength="60" value="${esc(x.name)}" placeholder="mis. Gaji, Listrik, Kos" required>`)}
    ${field('Jumlah (Rp)', moneyInput('amount', x.amount, true))}
    ${field('Kategori', `<select name="category" required>${categoryOptions(x.kind, x.category)}</select>`)}
    <div class="row2">
      ${field('Berulang', `<select name="freq"><option value="monthly" ${x.freq === 'monthly' ? 'selected' : ''}>Setiap bulan</option><option value="yearly" ${x.freq === 'yearly' ? 'selected' : ''}>Setiap tahun</option></select>`)}
      ${field('Tanggal', `<input type="number" name="day" min="1" max="31" value="${x.day}" required>`)}
    </div>
    <div id="rule-month" ${x.freq === 'yearly' ? '' : 'hidden'}>${field('Bulan', `<select name="month">${L.MONTHS.map((m, i) => `<option value="${i + 1}" ${x.month === i + 1 ? 'selected' : ''}>${m}</option>`).join('')}</select>`)}</div>
    <div class="row2">
      ${field('Mulai', `<input type="date" name="startDate" value="${x.startDate}" required>`)}
      ${field('Berakhir (opsional)', `<input type="date" name="endDate" value="${x.endDate ?? ''}">`)}
    </div>
    ${accountSelect(x.assetId, 'Saldo tabungan ini ikut berubah setiap kali tercatat.')}
    <label class="radio"><input type="checkbox" name="active" ${x.active ? 'checked' : ''}> Aktif</label>
    <p class="muted small">${x.feeFor ? `Ini potongan admin tabungan ${esc(assetName(x.feeFor))}; jumlah dan tanggalnya juga bisa diubah dari menu Aset.` : 'Bila tanggal mulai sudah lewat, transaksi untuk tanggal-tanggal yang terlewat ikut dicatat.'}</p>
    ${actions(r ? 'delete-rule' : '', r?.id)}
  </form>`;
}

// ---------- sheet (bottom dialog) ----------

const sheet = () => $('#sheet');

function openSheet(html, focusSelector) {
  $('#sheet-body').innerHTML = html;
  const dlg = sheet();
  if (!dlg.open) {
    dlg.showModal();
    history.pushState({ sheet: true }, '');
  }
  $('#sheet-body').scrollTop = 0;
  if (focusSelector) $(focusSelector, dlg)?.focus();
}

function closeSheet() {
  if (sheet().open) sheet().close();
}

// ---------- saving ----------

function formValues(form) {
  return Object.fromEntries(new FormData(form).entries());
}

async function submitTx(form) {
  const v = formValues(form);
  const amount = L.parseMoney(v.amount);
  if (!(amount > 0)) return toast('Isi jumlah lebih dari 0');
  if (!L.isISODate(v.date)) return toast('Tanggal tidak valid');
  const old = state.transactions.find((t) => t.id === form.dataset.id);
  const tx = {
    ...(old ?? { id: newId(), createdAt: Date.now() }),
    kind: v.kind === 'income' ? 'income' : 'expense', amount, category: v.category, date: v.date,
    note: v.note.trim(), assetId: v.assetId || null, updatedAt: Date.now(),
  };
  await db.saveTransaction(tx);
  if (!old) await saveSetting('lastAssetId', tx.assetId ?? '');
  await reloadData();
  await persistStorage();
  closeSheet();
  toast(old ? 'Transaksi diubah' : 'Transaksi dicatat');
  render();
  scheduleSnapshot();
}

async function submitAsset(form) {
  const v = formValues(form);
  const type = form.dataset.type;
  const old = state.assets.find((a) => a.id === form.dataset.id);
  const money = (k) => { const n = L.parseMoney(v[k]); return Number.isFinite(n) ? n : null; };
  const qty = (k) => L.parseQty(v[k]);
  const a = { ...(old ?? { id: newId(), type, createdAt: Date.now() }), note: (v.note ?? '').trim(), updatedAt: Date.now() };
  switch (type) {
    case 'tabungan':
      a.name = v.name.trim();
      a.balance = money('balance') ?? 0;
      break;
    case 'emas':
      a.name = v.name.trim();
      a.grams = qty('grams');
      if (!(a.grams > 0)) return toast('Isi berat emas dalam gram');
      a.priceMode = v.priceMode === 'manual' ? 'manual' : 'auto';
      a.manualPrice = money('manualPrice');
      a.cost = money('cost');
      if (a.priceMode === 'manual' && !(a.manualPrice > 0)) return toast('Isi harga manual per gram');
      break;
    case 'saham': {
      a.ticker = v.ticker.trim().toUpperCase();
      a.name = v.name.trim();
      a.lots = qty('lots');
      if (!(a.lots > 0)) return toast('Isi jumlah lot');
      a.avgPrice = money('avgPrice');
      const price = money('price');
      if (price !== (old?.price ?? null)) a.priceAt = L.todayISO();
      a.price = price;
      break;
    }
    case 'kripto':
      a.name = v.name.trim();
      a.coinId = v.coinId;
      a.coinSymbol = v.coinSymbol;
      a.amount = qty('amount');
      a.cost = money('cost');
      if (!a.coinId) return toast('Pilih koinnya dari daftar, agar harganya bisa diambil');
      if (!(a.amount > 0)) return toast('Isi jumlah koin');
      break;
    default:
      a.name = v.name.trim();
      a.value = money('value') ?? 0;
  }
  if (!a.name && type !== 'saham') return toast('Isi nama aset');
  if (type === 'tabungan') {
    const fee = L.parseMoney(v.adminFee);
    const day = Number(v.adminDay);
    if (fee > 0 && !(Number.isInteger(day) && day >= 1 && day <= 31)) return toast('Tanggal potong harus 1 sampai 31');
    const old = feeRuleOf(a.id);
    const rule = L.adminFeeRule(a, fee, day, old, L.todayISO(), newId(), Date.now());
    if (rule && !categories().expense.includes(rule.category)) {
      const cats = structuredClone(categories());
      cats.expense.splice(Math.max(0, cats.expense.length - 1), 0, rule.category);
      await saveSetting('categories', cats);
    }
    await db.saveAssetWithFee(a, rule, old?.id);
  } else {
    await db.put('assets', a);
  }
  await reloadData();
  await runRecurring();
  await persistStorage();
  closeSheet();
  toast(old ? 'Aset diubah' : 'Aset ditambahkan');
  render();
  scheduleSnapshot();
  if (pricesStale()) refreshPrices();
}

async function submitRule(form) {
  const v = formValues(form);
  const amount = L.parseMoney(v.amount);
  const day = Number(v.day);
  if (!v.name.trim()) return toast('Isi nama');
  if (!(amount > 0)) return toast('Isi jumlah lebih dari 0');
  if (!(day >= 1 && day <= 31)) return toast('Tanggal harus 1 sampai 31');
  if (!L.isISODate(v.startDate)) return toast('Tanggal mulai tidak valid');
  if (v.endDate && (!L.isISODate(v.endDate) || v.endDate < v.startDate)) return toast('Tanggal berakhir harus sesudah tanggal mulai');
  const old = state.recurring.find((r) => r.id === form.dataset.id);
  const today = L.todayISO();
  const rule = {
    ...(old ?? { id: newId(), createdAt: Date.now(), lastGenerated: null }),
    kind: v.kind === 'income' ? 'income' : 'expense', name: v.name.trim(), amount, category: v.category,
    freq: v.freq === 'yearly' ? 'yearly' : 'monthly', day, month: Number(v.month) || 1,
    startDate: v.startDate, endDate: v.endDate || null, assetId: v.assetId || null, active: v.active === 'on', updatedAt: Date.now(),
  };
  // Resuming a paused rule does not record what was missed while it was paused.
  if (old && !old.active && rule.active) {
    const yesterday = L.addDays(today, -1);
    if (!rule.lastGenerated || rule.lastGenerated < yesterday) rule.lastGenerated = yesterday;
  }
  const due = L.dueOccurrences(rule, today);
  if (due.length > 1 && !confirm(`Akan mencatat ${due.length} transaksi untuk tanggal yang sudah lewat (${L.fmtDate(due[0])} sampai ${L.fmtDate(due[due.length - 1])}). Lanjutkan?`)) return;
  await db.put('recurring', rule);
  state.recurring = await db.getAll('recurring');
  await runRecurring();
  await persistStorage();
  closeSheet();
  if (!due.length) toast(old ? 'Transaksi rutin diubah' : 'Transaksi rutin ditambahkan');
  render();
  scheduleSnapshot();
}

let persistAsked = false;
async function persistStorage() {
  if (persistAsked || !navigator.storage?.persist) return;
  persistAsked = true;
  try { await navigator.storage.persist(); } catch { /* not granted */ }
}

// ---------- export and backup ----------

function download(bytes, name, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function workbook() {
  const p = state.settings.prices;
  const today = L.todayISO();
  const nw = L.netWorth(state.assets, p, premium());
  const sum = L.monthSummary(state.transactions, L.ymOf(today));
  const kind = (k) => (k === 'income' ? 'Pemasukan' : 'Pengeluaran');
  const months = L.allMonths(state.transactions);
  const txs = [...state.transactions].sort((a, b) => a.date.localeCompare(b.date) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const units = { emas: 'gram', saham: 'lembar', kripto: 'koin' };

  const perCategory = [];
  for (const ym of months) {
    for (const c of L.monthSummary(state.transactions, ym).byCategory) perCategory.push([L.fmtMonth(ym), c.category, c.amount]);
  }

  return [
    {
      name: 'Ringkasan',
      columns: [{ header: 'Keterangan', width: 34 }, { header: 'Nilai', width: 20, type: 'money' }],
      rows: [
        ['Tanggal ekspor', today],
        ['Kekayaan bersih (Rp)', Math.round(nw.total)],
        ...nw.byType.map((t) => [`  ${t.label} (Rp)`, Math.round(t.value)]),
        [`Pemasukan ${L.fmtMonth(L.ymOf(today))} (Rp)`, sum.income],
        [`Pengeluaran ${L.fmtMonth(L.ymOf(today))} (Rp)`, sum.expense],
        ['Harga emas per gram (Rp)', p?.gold?.idrPerOz ? Math.round((p.gold.idrPerOz / L.GRAMS_PER_TROY_OUNCE) * (1 + premium() / 100)) : null],
      ],
    },
    {
      name: 'Aset',
      columns: [
        { header: 'Jenis', width: 11 }, { header: 'Nama', width: 24 }, { header: 'Kode/Koin', width: 11 },
        { header: 'Jumlah', width: 12, type: 'number' }, { header: 'Satuan', width: 9 },
        { header: 'Harga satuan (Rp)', width: 17, type: 'money' }, { header: 'Nilai (Rp)', width: 17, type: 'money' },
        { header: 'Modal (Rp)', width: 17, type: 'money' }, { header: 'Untung/Rugi (Rp)', width: 17, type: 'money' },
        { header: 'Catatan', width: 24 },
      ],
      rows: state.assets.map((a) => {
        const v = Math.round(L.assetValue(a, p, premium()));
        const cost = L.assetCost(a);
        const up = L.unitPrice(a, p, premium());
        return [
          L.assetType(a.type).label, a.type === 'saham' ? a.name || a.ticker : a.name,
          a.type === 'saham' ? a.ticker : a.type === 'kripto' ? (a.coinSymbol || '').toUpperCase() : '',
          L.quantity(a), units[a.type] ?? '', up == null ? null : Math.round(up), v,
          cost == null ? null : Math.round(cost), cost == null ? null : Math.round(v - cost), a.note,
        ];
      }),
    },
    {
      name: 'Transaksi',
      columns: [
        { header: 'Tanggal', width: 12, type: 'date' }, { header: 'Jenis', width: 13 }, { header: 'Kategori', width: 20 },
        { header: 'Jumlah (Rp)', width: 16, type: 'money' }, { header: 'Tabungan', width: 16 }, { header: 'Catatan', width: 30 },
        { header: 'Rutin', width: 7 },
      ],
      rows: txs.map((t) => [t.date, kind(t.kind), t.category, t.amount, t.assetId ? assetName(t.assetId) : '', t.note, t.recurringId ? 'Ya' : '']),
    },
    {
      name: 'Bulanan',
      columns: [{ header: 'Bulan', width: 18 }, { header: 'Pemasukan (Rp)', width: 17, type: 'money' }, { header: 'Pengeluaran (Rp)', width: 17, type: 'money' }, { header: 'Selisih (Rp)', width: 17, type: 'money' }],
      rows: months.map((ym) => { const s = L.monthSummary(state.transactions, ym); return [L.fmtMonth(ym), s.income, s.expense, s.net]; }),
    },
    {
      name: 'Per Kategori',
      columns: [{ header: 'Bulan', width: 18 }, { header: 'Kategori', width: 22 }, { header: 'Pengeluaran (Rp)', width: 17, type: 'money' }],
      rows: perCategory,
    },
    {
      name: 'Rutin',
      columns: [
        { header: 'Nama', width: 20 }, { header: 'Jenis', width: 13 }, { header: 'Jumlah (Rp)', width: 16, type: 'money' },
        { header: 'Kategori', width: 18 }, { header: 'Jadwal', width: 26 }, { header: 'Mulai', width: 12, type: 'date' },
        { header: 'Berakhir', width: 12, type: 'date' }, { header: 'Tabungan', width: 16 }, { header: 'Aktif', width: 7 },
      ],
      rows: state.recurring.map((r) => [r.name, kind(r.kind), r.amount, r.category, L.scheduleText(r), r.startDate, r.endDate, r.assetId ? assetName(r.assetId) : '', r.active ? 'Ya' : 'Tidak']),
    },
    {
      name: 'Riwayat Kekayaan',
      columns: [{ header: 'Tanggal', width: 12, type: 'date' }, { header: 'Kekayaan bersih (Rp)', width: 20, type: 'money' }],
      rows: state.snapshots.map((s) => [s.date, s.total]),
    },
  ];
}

function exportXlsx() {
  download(buildXlsx(workbook()), `keuangan-${L.todayISO()}.xlsx`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  toast('File Excel tersimpan di folder Download');
}

async function backupJson() {
  const data = await db.exportAll();
  const json = JSON.stringify({ app: 'keuangan', format: 1, exportedAt: new Date().toISOString(), data }, null, 1);
  download(new TextEncoder().encode(json), `keuangan-backup-${L.todayISO()}.json`, 'application/json');
  await saveSetting('lastBackupAt', Date.now());
  render();
  toast('Backup tersimpan di folder Download');
}

async function restoreJson(file) {
  let parsed;
  try { parsed = JSON.parse(await file.text()); } catch { return toast('File ini bukan backup yang valid'); }
  const d = parsed?.data;
  if (parsed?.app !== 'keuangan' || !d || !db.STORES.every((s) => Array.isArray(d[s] ?? []))) return toast('File ini bukan backup aplikasi Keuangan');
  const n = (d.transactions ?? []).length;
  if (!confirm(`Pulihkan backup dari ${parsed.exportedAt?.slice(0, 10) ?? '?'}? Isinya ${(d.assets ?? []).length} aset dan ${n} transaksi. Semua data di HP ini sekarang akan diganti.`)) return;
  await db.replaceAll(d);
  await loadAll();
  render();
  toast('Backup dipulihkan');
}

async function wipeAll() {
  const answer = prompt('Semua aset, transaksi dan pengaturan akan dihapus dari HP ini. Ketik HAPUS untuk melanjutkan.');
  if (answer?.trim().toUpperCase() !== 'HAPUS') return;
  await db.replaceAll(null);
  await loadAll();
  await saveSetting('categories', L.DEFAULT_CATEGORIES);
  render();
  toast('Semua data dihapus');
}

// ---------- events ----------

async function onAction(el) {
  const id = el.dataset.id;
  switch (el.dataset.action) {
    case 'add-tx': return openSheet(txForm(null, el.dataset.kind ?? 'expense'), 'input[name=amount]');
    case 'edit-tx': return openSheet(txForm(state.transactions.find((t) => t.id === id)));
    case 'delete-tx':
      if (!confirm('Hapus transaksi ini?')) return;
      await db.deleteTransaction(id);
      await reloadData();
      closeSheet(); render(); scheduleSnapshot();
      return toast('Transaksi dihapus');
    case 'add-asset': return openSheet(assetTypePicker());
    case 'pick-asset-type': return openSheet(assetForm(null, el.dataset.type));
    case 'edit-asset': return openSheet(assetForm(state.assets.find((a) => a.id === id)));
    case 'delete-asset': {
      const linked = state.transactions.filter((t) => t.assetId === id).length;
      const feeRules = state.recurring.filter((r) => r.feeFor === id).map((r) => r.id);
      if (!confirm(`Hapus aset ini?${feeRules.length ? ' Potongan admin bulanannya ikut berhenti.' : ''}${linked ? ` ${linked} transaksi yang terkait tetap disimpan.` : ''}`)) return;
      await db.deleteAsset(id, feeRules);
      await reloadData();
      closeSheet(); render(); scheduleSnapshot();
      return toast('Aset dihapus');
    }
    case 'add-rule': return openSheet(ruleForm(null));
    case 'edit-rule': return openSheet(ruleForm(state.recurring.find((r) => r.id === id)));
    case 'delete-rule':
      if (!confirm('Hapus transaksi rutin ini? Transaksi yang sudah tercatat tetap disimpan.')) return;
      await db.remove('recurring', id);
      await reloadData();
      closeSheet(); render();
      return toast('Transaksi rutin dihapus');
    case 'set-kind': {
      const form = el.closest('form');
      form.kind.value = el.dataset.kind;
      form.querySelectorAll('[data-action=set-kind]').forEach((b) => b.setAttribute('aria-pressed', String(b === el)));
      form.category.innerHTML = categoryOptions(el.dataset.kind, el.dataset.kind === 'income' && form.dataset.form === 'rule' ? 'Gaji' : '');
      return;
    }
    case 'coin-search': {
      const form = el.closest('form');
      const q = form.elements.namedItem('name').value.trim();
      if (!q) return toast('Ketik nama atau simbol koin');
      if (!navigator.onLine) return toast('Mencari koin butuh internet');
      el.disabled = true;
      try {
        const coins = await searchCoins(q);
        $('#coin-results').innerHTML = coins.length ? coins.map(coinChip).join('') : '<p class="muted small">Koin tidak ditemukan.</p>';
      } catch (e) {
        toast(`Gagal mencari: ${e.message}`);
      } finally { el.disabled = false; }
      return;
    }
    case 'coin-pick': {
      const form = el.closest('form');
      form.coinId.value = el.dataset.id;
      form.coinSymbol.value = el.dataset.symbol;
      form.elements.namedItem('name').value = el.dataset.name;
      const hint = form.elements.namedItem('name').closest('.field').querySelector('small');
      if (hint) hint.textContent = `Terpilih: ${el.dataset.name} (${el.dataset.symbol.toUpperCase()})`;
      form.querySelectorAll('.chip.pick').forEach((c) => c.classList.toggle('selected', c === el));
      return;
    }
    case 'close-sheet': return closeSheet();
    case 'refresh-prices': return refreshPrices(true);
    case 'month-prev': state.month = L.addMonths(state.month, -1); return render();
    case 'month-next': state.month = L.addMonths(state.month, 1); return render();
    case 'tx-filter': state.txFilter = el.dataset.filter; return render();
    case 'export-xlsx': return exportXlsx();
    case 'backup-json': return backupJson();
    case 'restore-json': return $('#restore-file').click();
    case 'wipe-all': return wipeAll();
    case 'set-theme': {
      const theme = THEMES.find((t) => t.id === el.dataset.theme) ?? THEMES[0];
      try { localStorage.setItem(THEME_KEY, theme.id); } catch { /* storage blocked: lasts this visit */ }
      applyTheme(theme);
      document.querySelectorAll('[data-action=set-theme]').forEach((b) => b.setAttribute('aria-pressed', String(b === el)));
      return;
    }
    case 'check-update': {
      if (!navigator.onLine) return toast('Memeriksa update butuh internet');
      if (!swRegistration) return toast('Update hanya bisa diperiksa dari aplikasi yang terpasang (HTTPS)');
      el.disabled = true;
      try {
        if (await checkForUpdate()) return toast('Versi baru ditemukan. Ketuk tulisan hijau di atas untuk memakainya.');
        return toast(`Sudah versi terbaru (${APP_VERSION})`);
      } finally { el.disabled = false; }
    }
    case 'del-category': {
      const cats = structuredClone(categories());
      const kind = el.dataset.kind;
      if (cats[kind].length <= 1) return toast('Sisakan minimal satu kategori');
      cats[kind] = cats[kind].filter((c) => c !== el.dataset.name);
      await saveSetting('categories', cats);
      return render();
    }
    default:
  }
}

async function onSubmit(form) {
  switch (form.dataset.form) {
    case 'tx': return submitTx(form);
    case 'asset': return submitAsset(form);
    case 'rule': return submitRule(form);
    case 'category': {
      const name = form.elements.namedItem('name').value.trim();
      const cats = structuredClone(categories());
      const kind = form.dataset.kind;
      if (!name) return;
      if (cats[kind].some((c) => c.toLowerCase() === name.toLowerCase())) return toast('Kategori itu sudah ada');
      cats[kind].push(name);
      await saveSetting('categories', cats);
      return render();
    }
    case 'gold': {
      const n = L.parseQty(form.premium.value || '0');
      if (!Number.isFinite(n) || n > 100) return toast('Isi persen antara 0 dan 100');
      await saveSetting('goldPremium', n);
      toast('Disimpan');
      render();
      return scheduleSnapshot();
    }
    default:
  }
}

let toastTimer;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function reportError(e) {
  console.error(e);
  toast(`Terjadi kesalahan: ${e?.message ?? e}`);
}

function installEvents() {
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el || el.disabled) return;
    onAction(el).catch(reportError);
  });
  document.addEventListener('submit', (e) => {
    e.preventDefault();
    onSubmit(e.target).catch(reportError);
  });
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t.matches('input.money')) {
      const n = L.parseMoney(t.value);
      t.value = Number.isFinite(n) ? L.fmtMoneyInput(n) : '';
    } else if (t.id === 'tx-search') {
      state.txSearch = t.value;
      renderTxList();
    }
  });
  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t.name === 'freq' && t.form?.dataset.form === 'rule') $('#rule-month').hidden = t.value !== 'yearly';
    if (t.id === 'restore-file' && t.files[0]) {
      restoreJson(t.files[0]).catch(reportError).finally(() => { t.value = ''; });
    }
  });
  const dlg = sheet();
  dlg.addEventListener('close', () => { if (history.state?.sheet) history.back(); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) closeSheet(); });
  window.addEventListener('popstate', () => { if (dlg.open) dlg.close(); });
  window.addEventListener('hashchange', () => { closeSheet(); render(); window.scrollTo(0, 0); });
  window.addEventListener('online', () => { updatePriceStatus(); if (pricesStale()) refreshPrices(); });
  window.addEventListener('offline', updatePriceStatus);
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    // A new day may have come while the app sat in the background.
    if (await runRecurring()) render();
    scheduleSnapshot();
    if (pricesStale()) refreshPrices();
    updatePriceStatus();
  });
  installChartHandlers();
}

let swRegistration = null;

function offerUpdate(worker) {
  const bar = $('#update');
  bar.hidden = false;
  bar.onclick = () => { bar.textContent = 'Memuat versi baru…'; worker.postMessage('skipWaiting'); };
}

// Asks the server for a newer version. Resolves to true when one is
// downloading or waiting; the banner then offers it.
async function checkForUpdate() {
  if (!swRegistration) return false;
  try { await swRegistration.update(); } catch { return false; }
  return !!(swRegistration.installing || swRegistration.waiting);
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  // On the first visit there is nothing to update from.
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    swRegistration = reg;
    // A version found earlier, e.g. while the app sat in the background, waits here.
    if (reg.waiting && hadController) offerUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      worker?.addEventListener('statechange', () => {
        if (worker.state === 'installed' && hadController) offerUpdate(worker);
      });
    });
    // Coming back from Recents is no page load, so the browser would not look by itself.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkForUpdate();
    });
  }).catch((e) => console.warn('service worker', e));
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloaded) { reloaded = true; location.reload(); }
  });
}

async function boot() {
  applyTheme(currentTheme());
  installEvents();
  await loadAll();
  if (!state.settings.categories) await saveSetting('categories', L.DEFAULT_CATEGORIES);
  await runRecurring();
  render();
  scheduleSnapshot();
  if (pricesStale()) refreshPrices();
  registerServiceWorker();
  setInterval(updatePriceStatus, 60000);
}

boot().catch((e) => {
  reportError(e);
  $('#view').innerHTML = `<div class="empty"><p>Aplikasi tidak bisa membuka penyimpanan HP: ${esc(e?.message ?? e)}.</p><p class="muted">Pastikan tidak memakai mode Incognito/Rahasia.</p></div>`;
});
