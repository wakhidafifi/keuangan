// Prices from CoinGecko's free public API, which browsers may call directly.
// Gold comes from Tether Gold (XAUT): one token is backed by one troy ounce.
// Only coin ids leave the phone, never amounts or names of assets.

const API = 'https://api.coingecko.com/api/v3';
export const GOLD_COIN = 'tether-gold';

async function getJSON(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (res.status === 429) throw new Error('terlalu sering, coba lagi sebentar');
    if (!res.ok) throw new Error(`server harga menjawab ${res.status}`);
    return await res.json();
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('server harga tidak menjawab');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// { [coinId]: { idr } } for gold and the given coins.
export async function fetchPrices(coinIds) {
  const ids = [...new Set([GOLD_COIN, ...coinIds])].join(',');
  return getJSON(`${API}/simple/price?ids=${encodeURIComponent(ids)}&vs_currencies=idr`);
}

export async function searchCoins(query) {
  const data = await getJSON(`${API}/search?query=${encodeURIComponent(query)}`);
  return (data.coins ?? []).slice(0, 12).map((c) => ({ id: c.id, name: c.name, symbol: c.symbol }));
}

export const POPULAR_COINS = [
  { id: 'bitcoin', name: 'Bitcoin', symbol: 'BTC' },
  { id: 'ethereum', name: 'Ethereum', symbol: 'ETH' },
  { id: 'tether', name: 'Tether', symbol: 'USDT' },
  { id: 'binancecoin', name: 'BNB', symbol: 'BNB' },
  { id: 'solana', name: 'Solana', symbol: 'SOL' },
  { id: 'ripple', name: 'XRP', symbol: 'XRP' },
  { id: 'dogecoin', name: 'Dogecoin', symbol: 'DOGE' },
];
