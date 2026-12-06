const mongoose = require('mongoose');
const dns = require('dns');

// Fix for Node.js c-ares failing to resolve mongodb+srv SRV records on some Windows / ISP DNS setups.
// Only applied locally (Windows) or when explicitly requested - Vercel's resolver works fine.
if (process.platform === 'win32' || process.env.FORCE_PUBLIC_DNS === 'true') {
    try { dns.setServers(['8.8.8.8', '8.8.4.4']); } catch (_) {}
}

const STATES = { disconnected: 0, connected: 1, connecting: 2, disconnecting: 3 };
const CONNECT_TIMEOUT_MS = Number(process.env.MONGO_CONNECT_TIMEOUT_MS) || 8000;
const RECONNECT_WAIT_MS = Number(process.env.MONGO_RECONNECT_WAIT_MS) || 2500;

let dbPromise = null;

function isDbConfigured() {
    return !!process.env.MONGO_URI;
}

function waitForConnected(timeoutMs) {
    const conn = mongoose.connection;
    if (conn.readyState === STATES.connected) return Promise.resolve(true);
    return new Promise(resolve => {
        const done = (val) => {
            clearTimeout(timer);
            conn.off('connected', onUp);
            conn.off('reconnected', onUp);
            resolve(val);
        };
        const onUp = () => done(true);
        const timer = setTimeout(() => done(conn.readyState === STATES.connected), timeoutMs);
        conn.on('connected', onUp);
        conn.on('reconnected', onUp);
    });
}

async function openFreshConnection() {
    // Drop any half-dead client left over from a frozen serverless instance before reconnecting.
    if (mongoose.connection.readyState !== STATES.disconnected) {
        await mongoose.disconnect().catch(() => {});
    }
    await mongoose.connect(process.env.MONGO_URI, {
        serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS,
        maxPoolSize: 5
    });
    console.log("✅ MongoDB connected successfully");
    return mongoose.connection;
}

/**
 * Ensures a live MongoDB connection.
 * - Returns the connection when ready.
 * - Returns null only when MONGO_URI is not configured (local dev without a DB).
 * - THROWS when MongoDB is configured but unreachable, so callers never mistake
 *   "database down" for "user has no config".
 */
async function connectDB({ retries = 1 } = {}) {
    if (!isDbConfigured()) {
        console.warn("⚠️ MONGO_URI is missing from .env. MongoDB connection skipped.");
        return null;
    }
    if (mongoose.connection.readyState === STATES.connected) return mongoose.connection;

    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            if (dbPromise) {
                // A connect is in flight, or a previous connection exists but has dropped
                // (e.g. after a Vercel freeze). Give the driver a moment to recover on its own.
                await dbPromise.catch(() => {});
                if (await waitForConnected(RECONNECT_WAIT_MS)) return mongoose.connection;
                dbPromise = null; // stale - force a fresh connection below
            }
            dbPromise = openFreshConnection();
            await dbPromise;
            if (mongoose.connection.readyState === STATES.connected) return mongoose.connection;
            throw new Error(`MongoDB not ready (readyState=${mongoose.connection.readyState})`);
        } catch (err) {
            lastError = err;
            dbPromise = null;
            console.error(`❌ MongoDB connection attempt ${attempt + 1} failed:`, err.message);
        }
    }
    throw lastError || new Error('MongoDB connection failed');
}

const userSchema = new mongoose.Schema({
    username: { type: String, required: false },
    chatId: { type: Number, required: true, unique: true },
    spreadsheetId: { type: String, required: false }, // Not all users have a spreadsheet initially
    bikeSpreadsheetId: { type: String, required: false }, // Dedicated spreadsheet for Triumph Speed 400 tracker
    createdAt: { type: Date, default: Date.now },
    messageCount: { type: Number, default: 0 },
    tokenVersion: { type: Number, default: 0 }, // bump to invalidate all dashboard links
    friends: { type: [String], default: undefined } // people recently split bills with (quick buttons)
});

// Telegram update ids we've already handled - shared across all serverless instances.
// Documents expire automatically after 2 days.
const processedUpdateSchema = new mongoose.Schema({
    _id: { type: Number },
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 48 }
}, { versionKey: false });

// Receipt photo read by the AI and waiting for the user's "who had what" reply (one per chat).
const pendingReceiptSchema = new mongoose.Schema({
    _id: { type: Number }, // chatId
    receipt: { type: mongoose.Schema.Types.Mixed, required: true },
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 }
}, { versionKey: false });

// ---------------------------------------------------------------------------
// AI usage tracking (written by lib/usage.js). "free" = primary (free-tier) keys, "paid" = fallback keys.
// In every token field set, inputTokens includes cachedInputTokens and outputTokens includes reasoningTokens.

// One document per HTTP request to a model, successful or not.
const llmCallSchema = new mongoose.Schema({
    chatId: { type: Number, default: null },
    requestId: { type: String },          // groups every call made for one Telegram update
    feature: { type: String },            // 'chat' | 'receipt_extract' | 'receipt_split'
    turn: { type: Number },               // agent-loop turn (1..5); 1 for one-shot calls
    provider: { type: String },           // 'gemini' | 'openai'
    baseUrl: { type: String },
    model: { type: String },
    keyLabel: { type: String },           // 'primary key #2' - never the key itself
    paid: { type: Boolean, default: false },
    status: { type: String },             // 'ok' | 'retry' | 'skip' | 'fatal'
    errorMsg: { type: String },
    latencyMs: { type: Number },
    inputTokens: { type: Number, default: 0 },
    cachedInputTokens: { type: Number, default: 0 },
    outputTokens: { type: Number, default: 0 },
    reasoningTokens: { type: Number, default: 0 },
    totalTokens: { type: Number, default: 0 },
    hasUsage: { type: Boolean, default: false },  // false when the provider reported no token counts
    costUsd: { type: Number, default: 0 },        // billed: list cost on paid keys, 0 on free keys
    listCostUsd: { type: Number, default: null }, // at model_prices rates on any key (null = no price set)
    createdAt: { type: Date, default: Date.now }
}, { versionKey: false });
llmCallSchema.index({ chatId: 1, createdAt: -1 });
llmCallSchema.index({ requestId: 1 });
llmCallSchema.index({ paid: 1, createdAt: -1 });
// Optional retention: LLM_CALLS_TTL_DAYS=180 deletes raw call logs after 180 days (daily totals stay).
if (Number(process.env.LLM_CALLS_TTL_DAYS) > 0) {
    llmCallSchema.index({ createdAt: 1 }, { expireAfterSeconds: Number(process.env.LLM_CALLS_TTL_DAYS) * 86400 });
}

// Running totals per user, IST day, model and tier. _id = "<chatId|none>|<YYYY-MM-DD>|<model>|<free|paid>".
const usageDailySchema = new mongoose.Schema({
    _id: { type: String },
    chatId: { type: Number, default: null },
    day: { type: String },                // IST date, YYYY-MM-DD
    model: { type: String },
    paid: { type: Boolean },
    requests: { type: Number, default: 0 },    // AI tasks answered (a chat message, a receipt read, ...)
    calls: { type: Number, default: 0 },       // HTTP calls that succeeded
    failedCalls: { type: Number, default: 0 },
    inputTokens: { type: Number, default: 0 },
    cachedInputTokens: { type: Number, default: 0 },
    outputTokens: { type: Number, default: 0 },
    reasoningTokens: { type: Number, default: 0 },
    costUsd: { type: Number, default: 0 },
    listCostUsd: { type: Number, default: 0 },
    updatedAt: { type: Date }
}, { versionKey: false });
usageDailySchema.index({ chatId: 1, day: -1 });
usageDailySchema.index({ day: -1, paid: 1 });

// Price per million tokens in USD. For a model, the newest entry with effectiveFrom <= now applies.
const modelPriceSchema = new mongoose.Schema({
    model: { type: String, required: true },
    inputPerM: { type: Number, required: true },
    cachedInputPerM: { type: Number },    // defaults to inputPerM when missing
    outputPerM: { type: Number, required: true },
    effectiveFrom: { type: Date, default: () => new Date(0) },
    note: { type: String }
}, { versionKey: false });
modelPriceSchema.index({ model: 1, effectiveFrom: -1 });

// Lifetime totals per tier, kept on the user document.
const usageTotals = {
    requests: Number, calls: Number, failedCalls: Number,
    inputTokens: Number, cachedInputTokens: Number, outputTokens: Number, reasoningTokens: Number,
    costUsd: Number, listCostUsd: Number
};
userSchema.add({ usage: { free: usageTotals, paid: usageTotals, lastUsedAt: Date } });

const User = mongoose.models.User || mongoose.model('User', userSchema);
const LlmCall = mongoose.models.LlmCall || mongoose.model('LlmCall', llmCallSchema, 'llm_calls');
const UsageDaily = mongoose.models.UsageDaily || mongoose.model('UsageDaily', usageDailySchema, 'usage_daily');
const ModelPrice = mongoose.models.ModelPrice || mongoose.model('ModelPrice', modelPriceSchema, 'model_prices');
const ProcessedUpdate = mongoose.models.ProcessedUpdate || mongoose.model('ProcessedUpdate', processedUpdateSchema);
const PendingReceipt = mongoose.models.PendingReceipt || mongoose.model('PendingReceipt', pendingReceiptSchema);

/**
 * Records a Telegram update id. Returns true if this is the first time we see it,
 * false if it was already processed (Telegram re-delivery).
 */
async function markUpdateProcessed(updateId) {
    try {
        await ProcessedUpdate.create({ _id: updateId });
        return true;
    } catch (err) {
        if (err && err.code === 11000) return false;
        throw err;
    }
}

module.exports = {
    connectDB, isDbConfigured, markUpdateProcessed,
    User, ProcessedUpdate, PendingReceipt, LlmCall, UsageDaily, ModelPrice
};
