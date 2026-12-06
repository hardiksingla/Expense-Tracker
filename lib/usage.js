// AI usage tracking: token counts and cost per user, per model, split by free (primary keys) and
// paid (fallback keys) usage.
//
// Flow
//  - server.js runs each Telegram update inside runWithUsageContext({ chatId, requestId }) so code
//    deep in the receipt flow does not have to pass the chat id around.
//  - lib/gemini.js opens a collector per AI task (one chat message, one receipt read, ...), records
//    every HTTP attempt into it, and awaits collector.flush() before returning. Flushing before the
//    reply is sent matters on Vercel: work left running after the response may be frozen.
//  - flush() writes one document per call to llm_calls and $inc's the running totals in
//    usage_daily and users.usage.{free,paid}. Failures are logged, never thrown: usage tracking
//    must never break a user's message.

const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const mongoose = require('mongoose');
const { formatISTDate } = require('./time');
const { DEFAULT_MODEL_PRICES, pickPrices } = require('./modelPrices');

const als = new AsyncLocalStorage();

/** Runs fn with { chatId, requestId } available to every AI call made inside it. */
function runWithUsageContext(ctx, fn) {
    return als.run({ chatId: ctx?.chatId ?? null, requestId: ctx?.requestId ? String(ctx.requestId) : crypto.randomUUID() }, fn);
}

function getUsageContext() {
    return als.getStore() || null;
}

const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);

/**
 * Provider usage -> one shape. Both input counts include the cached tokens; both output counts
 * include the reasoning ("thinking") tokens, because providers bill reasoning as output.
 *  Gemini:  promptTokenCount (+toolUsePromptTokenCount), cachedContentTokenCount,
 *           candidatesTokenCount (excludes thoughts), thoughtsTokenCount
 *  OpenAI:  prompt_tokens, prompt_tokens_details.cached_tokens,
 *           completion_tokens (includes reasoning), completion_tokens_details.reasoning_tokens
 */
function normalizeUsage(raw) {
    if (!raw || typeof raw !== 'object') return null;
    let u;
    if ('promptTokenCount' in raw || 'candidatesTokenCount' in raw || 'totalTokenCount' in raw) {
        const reasoning = num(raw.thoughtsTokenCount);
        u = {
            inputTokens: num(raw.promptTokenCount) + num(raw.toolUsePromptTokenCount),
            cachedInputTokens: num(raw.cachedContentTokenCount),
            outputTokens: num(raw.candidatesTokenCount) + reasoning,
            reasoningTokens: reasoning,
            totalTokens: num(raw.totalTokenCount)
        };
    } else if ('prompt_tokens' in raw || 'completion_tokens' in raw || 'total_tokens' in raw) {
        u = {
            inputTokens: num(raw.prompt_tokens),
            // some OpenAI-compatible hosts report cache hits as prompt_cache_hit_tokens (DeepSeek style)
            cachedInputTokens: num(raw.prompt_tokens_details?.cached_tokens) || num(raw.prompt_cache_hit_tokens),
            outputTokens: num(raw.completion_tokens),
            reasoningTokens: num(raw.completion_tokens_details?.reasoning_tokens),
            totalTokens: num(raw.total_tokens)
        };
    } else {
        return null;
    }
    u.cachedInputTokens = Math.min(u.cachedInputTokens, u.inputTokens);
    u.reasoningTokens = Math.min(u.reasoningTokens, u.outputTokens);
    if (!u.totalTokens) u.totalTokens = u.inputTokens + u.outputTokens;
    return u;
}

/** Cost in USD at a model_prices entry (per million tokens). null when there is no price. */
function computeCost(tokens, price) {
    if (!price || !tokens) return null;
    const cachedRate = price.cachedInputPerM ?? price.inputPerM;
    const uncached = tokens.inputTokens - tokens.cachedInputTokens;
    const usd = (uncached * price.inputPerM + tokens.cachedInputTokens * cachedRate + tokens.outputTokens * price.outputPerM) / 1e6;
    return Math.round(usd * 1e8) / 1e8;
}

// ---------------------------------------------------------------------------
// Prices: defaults in lib/modelPrices.js, overridden by the model_prices collection.
// Database rows are cached in memory for 5 minutes.

const PRICE_CACHE_MS = 5 * 60 * 1000;
let priceCache = { at: 0, rows: null };

async function loadPrices(now = new Date()) {
    if (!priceCache.rows || Date.now() - priceCache.at >= PRICE_CACHE_MS) {
        const { ModelPrice } = require('../models');
        const rows = await ModelPrice.find({}).lean();
        priceCache = { at: Date.now(), rows: rows.map(r => ({ ...r, _fromDb: true })) };
    }
    return pickPrices([...DEFAULT_MODEL_PRICES, ...priceCache.rows], now);
}

function _resetPriceCache() { priceCache = { at: 0, rows: null }; }

// ---------------------------------------------------------------------------
// Turning recorded calls into database writes (pure, so it is easy to test)

const TOTAL_FIELDS = ['requests', 'calls', 'failedCalls', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningTokens', 'costUsd', 'listCostUsd'];

/**
 * calls: recorded attempts of ONE AI task. Returns
 *  { callDocs, dailyOps, userInc } where dailyOps are bulkWrite updateOne ops for usage_daily and
 *  userInc is the $inc for users.usage (null when there is no chat id).
 */
function buildUsageWrites(calls, { chatId = null, requestId = null, feature = null, prices = new Map(), now = new Date() } = {}) {
    const day = formatISTDate(now);
    const callDocs = [];
    const daily = new Map();   // key -> totals
    const userInc = {};
    const tiersUsed = new Set();

    for (const c of calls) {
        const tokens = c.usage || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };
        const listCost = c.usage ? computeCost(tokens, prices.get(c.model)) : null;
        const billed = c.paid ? (listCost || 0) : 0;
        const ok = c.status === 'ok';
        callDocs.push({
            chatId, requestId, feature, turn: c.turn ?? 1,
            provider: c.provider, baseUrl: c.baseUrl, model: c.model, keyLabel: c.keyLabel,
            paid: !!c.paid, status: c.status, errorMsg: c.errorMsg ? String(c.errorMsg).slice(0, 300) : undefined,
            latencyMs: c.latencyMs, ...tokens, hasUsage: !!c.usage,
            costUsd: billed, listCostUsd: listCost, createdAt: c.at || now
        });

        const tier = c.paid ? 'paid' : 'free';
        const key = `${chatId ?? 'none'}|${day}|${c.model}|${tier}`;
        if (!daily.has(key)) daily.set(key, { model: c.model, paid: !!c.paid, inc: Object.fromEntries(TOTAL_FIELDS.map(f => [f, 0])) });
        const inc = daily.get(key).inc;
        inc.calls += ok ? 1 : 0;
        inc.failedCalls += ok ? 0 : 1;
        inc.inputTokens += tokens.inputTokens;
        inc.cachedInputTokens += tokens.cachedInputTokens;
        inc.outputTokens += tokens.outputTokens;
        inc.reasoningTokens += tokens.reasoningTokens;
        inc.costUsd += billed;
        inc.listCostUsd += listCost || 0;
    }

    // A task counts once, on the tier/model that finally answered it (or the last one tried).
    const answered = [...calls].reverse().find(c => c.status === 'ok') || calls[calls.length - 1];
    if (answered) daily.get(`${chatId ?? 'none'}|${day}|${answered.model}|${answered.paid ? 'paid' : 'free'}`).inc.requests += 1;

    const dailyOps = [];
    for (const [key, { model, paid, inc }] of daily) {
        const cleanInc = Object.fromEntries(Object.entries(inc).filter(([, v]) => v !== 0));
        dailyOps.push({
            updateOne: {
                filter: { _id: key },
                update: { $inc: cleanInc, $set: { updatedAt: now }, $setOnInsert: { chatId, day, model, paid } },
                upsert: true
            }
        });
        const tier = paid ? 'paid' : 'free';
        tiersUsed.add(tier);
        for (const [f, v] of Object.entries(cleanInc)) userInc[`usage.${tier}.${f}`] = (userInc[`usage.${tier}.${f}`] || 0) + v;
    }

    return { callDocs, dailyOps, userInc: chatId == null || !Object.keys(userInc).length ? null : userInc };
}

// ---------------------------------------------------------------------------
// Collector used by lib/gemini.js

let sink = null; // test hook: replaces the database write

/** Test hook: fn(writes, meta) receives what would be written; pass null to restore. */
function setUsageSink(fn) { sink = fn || null; }

async function writeUsage(calls, meta) {
    const { isDbConfigured, LlmCall, UsageDaily, User } = require('../models');
    if (sink) {
        const writes = buildUsageWrites(calls, { ...meta, prices: pickPrices(DEFAULT_MODEL_PRICES) });
        return sink(writes, meta);
    }
    if (!isDbConfigured() || mongoose.connection.readyState !== 1) return;
    let prices = pickPrices(DEFAULT_MODEL_PRICES);
    try { prices = await loadPrices(); } catch (e) { console.warn('[Usage] Could not load model prices, using defaults:', e.message); }
    const { callDocs, dailyOps, userInc } = buildUsageWrites(calls, { ...meta, prices });
    const ops = [
        LlmCall.insertMany(callDocs, { ordered: false, lean: true }),
        dailyOps.length ? UsageDaily.bulkWrite(dailyOps, { ordered: false }) : null
    ];
    // Only existing users are updated (no upsert): the middleware creates the user document.
    if (userInc) ops.push(User.updateOne({ chatId: meta.chatId }, { $inc: userInc, $set: { 'usage.lastUsedAt': new Date() } }));
    await Promise.all(ops.filter(Boolean));
}

/**
 * Starts recording one AI task. `chatId` falls back to the surrounding usage context.
 * record(attempt) takes { candidate, status, response?, error?, latencyMs, turn }.
 */
function createUsageCollector({ feature, chatId } = {}) {
    const ctx = getUsageContext();
    const meta = {
        feature,
        chatId: chatId ?? ctx?.chatId ?? null,
        requestId: ctx?.requestId || crypto.randomUUID()
    };
    const calls = [];
    return {
        meta,
        calls,
        record({ candidate: c, status, response, error, latencyMs, turn }) {
            calls.push({
                provider: c.provider, baseUrl: c.baseUrl, model: c.model, keyLabel: c.label, paid: !!c.paid,
                status, errorMsg: error ? String(error.message || error) : undefined,
                latencyMs, turn, usage: normalizeUsage(response?.usageMetadata), at: new Date()
            });
        },
        /** Writes everything recorded so far; never throws. */
        async flush() {
            if (!calls.length) return;
            const batch = calls.splice(0);
            try {
                await writeUsage(batch, meta);
            } catch (e) {
                console.error(`[Usage] Could not save usage for chat ${meta.chatId}:`, e.message);
            }
        }
    };
}

module.exports = {
    runWithUsageContext,
    getUsageContext,
    normalizeUsage,
    computeCost,
    buildUsageWrites,
    createUsageCollector,
    setUsageSink,
    loadPrices,
    _resetPriceCache
};
