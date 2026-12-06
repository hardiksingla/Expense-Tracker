// Default prices for the models this bot uses, in USD per 1M tokens (checked 2026-12-06).
// A document in the model_prices collection for the same model overrides these.
// For each model, the newest entry with effectiveFrom <= now applies.
//
// cachedInputPerM is the price of a cache *read*; Gemini's per-hour cache storage fee is not
// included (the bot does not create explicit caches; implicit caching has no storage fee).

// Velona bills: provider USD price x live USD/INR rate x 1.005 (forex buffer) x 1.07 (platform fee),
// charged in INR. Kept in USD here (provider price x 1.005 x 1.07) so totals can be added up.
// Source: https://velona.in/pricing
const VELONA_MARKUP = 1.005 * 1.07;
const round = (n) => Math.round(n * 1e6) / 1e6;

const DEFAULT_MODEL_PRICES = [
    // Google AI Studio, Standard paid tier. https://aistudio.google.com/docs/pricing
    // Output price includes thinking tokens. Introductory price through 2026-12-31.
    { model: 'gemini-3.6-flash', inputPerM: 0.75, cachedInputPerM: 0.075, outputPerM: 3.75,
      effectiveFrom: new Date(0), note: 'Google intro price, through 2026-12-31' },
    { model: 'gemini-3.6-flash', inputPerM: 1.50, cachedInputPerM: 0.15, outputPerM: 7.50,
      effectiveFrom: new Date('2027-01-01T00:00:00Z'), note: 'Google standard price from 2027-01-01' },
    { model: 'gemini-3.5-flash-lite', inputPerM: 0.30, cachedInputPerM: 0.03, outputPerM: 2.50,
      effectiveFrom: new Date(0), note: 'Google standard price' },

    // Qwen3.8 Flash through Velona (FALLBACK_MODEL). Velona does not publish this model's price;
    // Alibaba's list price, also on OpenRouter, is $0.15 in / $0.016 cache read / $0.47 out.
    // https://openrouter.ai/qwen/qwen3.8-flash. Estimate: whether Velona passes on the cache
    // discount is unknown. Check the real charges in the Velona dashboard.
    { model: 'qwen/qwen3.8-flash', inputPerM: round(0.15 * VELONA_MARKUP), cachedInputPerM: round(0.016 * VELONA_MARKUP),
      outputPerM: round(0.47 * VELONA_MARKUP), effectiveFrom: new Date(0), note: 'Estimate: Alibaba list price + Velona fees' }
];

/**
 * entries (defaults and database rows mixed) -> Map(model -> price in effect at `now`).
 * At equal effectiveFrom a database row beats a default.
 */
function pickPrices(entries, now = new Date()) {
    const byModel = new Map();
    for (const e of entries) {
        const from = new Date(e.effectiveFrom ?? 0);
        if (from > now) continue;
        const cur = byModel.get(e.model);
        const curFrom = cur ? new Date(cur.effectiveFrom ?? 0) : null;
        if (!cur || from > curFrom || (+from === +curFrom && e._fromDb && !cur._fromDb)) byModel.set(e.model, e);
    }
    return byModel;
}

module.exports = { DEFAULT_MODEL_PRICES, pickPrices, VELONA_MARKUP };
