// USD -> INR rate for showing AI costs in rupees (costs are stored in USD).
// Order: USD_INR_RATE env var (fixed rate), else a live rate cached for 6 hours, else the
// last live rate this instance saw, else FALLBACK_RATE.
const LIVE_URL = 'https://open.er-api.com/v6/latest/USD'; // free, no API key, updates daily
const CACHE_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3000;
const FALLBACK_RATE = 92.5; // approximate rate on 2026-12-21

let cached = null; // { rate, source, asOf, at }
let fetchImpl = (...args) => globalThis.fetch(...args);

/** Test hook: replace fetch (pass null to restore) and clear the cache. */
function setFetch(fn) {
    fetchImpl = fn || ((...args) => globalThis.fetch(...args));
    cached = null;
}

async function fetchLiveRate() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
        const res = await fetchImpl(LIVE_URL, { signal: ctrl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        const rate = Number(body?.rates?.INR);
        if (!(rate > 0)) throw new Error('no INR rate in response');
        const asOf = body.time_last_update_unix ? new Date(body.time_last_update_unix * 1000).toISOString() : new Date().toISOString();
        return { rate, source: 'live', asOf };
    } finally {
        clearTimeout(timer);
    }
}

/** Returns { rate, source: 'env' | 'live' | 'fallback', asOf }. Never throws. */
async function getUsdInrRate() {
    const fixed = Number(process.env.USD_INR_RATE);
    if (fixed > 0) return { rate: fixed, source: 'env', asOf: null };

    if (cached && Date.now() - cached.at < CACHE_MS) return { rate: cached.rate, source: cached.source, asOf: cached.asOf };
    try {
        const live = await fetchLiveRate();
        cached = { ...live, at: Date.now() };
        return live;
    } catch (err) {
        console.warn(`[FX] Couldn't fetch the USD/INR rate (${err.message}); using ${cached ? 'the last known' : 'the fallback'} rate.`);
        if (!cached) cached = { rate: FALLBACK_RATE, source: 'fallback', asOf: null };
        cached.at = Date.now() - CACHE_MS + 10 * 60 * 1000; // try the live rate again in 10 minutes
        return { rate: cached.rate, source: cached.source, asOf: cached.asOf };
    }
}

module.exports = { getUsdInrRate, setFetch, FALLBACK_RATE };
