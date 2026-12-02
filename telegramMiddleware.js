const crypto = require('crypto');
const { User, connectDB, isDbConfigured, markUpdateProcessed } = require('./models');
const { sendTelegramReply } = require('./lib/telegram');

const DB_UNAVAILABLE_MESSAGE = "⚠️ I'm having trouble reaching my database right now, so I can't load your settings. Please send your message again in a few seconds.";
const RATE_LIMIT_MESSAGE = "⏳ You're sending messages too quickly. Please wait a moment and try again.";

// Best-effort per-instance safety nets (the authoritative dedupe lives in MongoDB)
const recentUpdates = new Set();
const RECENT_UPDATES_MAX = 500;

const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_PER_MINUTE) || 30;
const rateBuckets = new Map(); // chatId -> { start, count, warned }

function rememberUpdate(updateId) {
    recentUpdates.add(updateId);
    if (recentUpdates.size > RECENT_UPDATES_MAX) {
        recentUpdates.delete(recentUpdates.values().next().value);
    }
}

function isRateLimited(chatId, now = Date.now()) {
    let bucket = rateBuckets.get(chatId);
    if (!bucket || now - bucket.start > RATE_LIMIT_WINDOW_MS) {
        bucket = { start: now, count: 0, warned: false };
        rateBuckets.set(chatId, bucket);
    }
    bucket.count++;
    if (rateBuckets.size > 5000) {
        for (const [id, b] of rateBuckets) {
            if (now - b.start > RATE_LIMIT_WINDOW_MS) rateBuckets.delete(id);
        }
    }
    return bucket.count > RATE_LIMIT_MAX ? bucket : null;
}

function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function safeEqual(a, b) {
    const ba = Buffer.from(String(a));
    const bb = Buffer.from(String(b));
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

const verifyTelegramWebhook = (req, res, next) => {
    const secretToken = process.env.TELEGRAM_WEBHOOK_SECRET;

    // If a secret token is configured in .env, enforce it
    if (secretToken) {
        const receivedToken = req.headers['x-telegram-bot-api-secret-token'];
        if (!receivedToken || !safeEqual(receivedToken, secretToken)) {
            console.error('Unauthorized request blocked: Invalid Telegram Secret Token');
            return res.status(403).send('Forbidden');
        }
    }
    next();
};

function findEnvValue(key) {
    const target = key.toLowerCase();
    const foundKey = Object.keys(process.env).find(k => k.toLowerCase() === target);
    return foundKey ? process.env[foundKey] : undefined;
}

const telegramAuthMiddleware = async (req, res, next) => {
    const payload = req.body;
    // Button taps (inline keyboards) arrive as callback_query; the tapping user is cq.from.
    const callbackQuery = payload?.callback_query;
    const msgObj = payload?.message || callbackQuery?.message;
    if (!msgObj) {
        return res.status(200).send('Ignored: No message object');
    }

    const from = callbackQuery ? callbackQuery.from : msgObj.from;
    const username = from?.username;
    const rawChatId = msgObj.chat?.id || from?.id;
    if (!rawChatId) {
        return res.status(200).send('Ignored: No chatId');
    }
    const chatId = Number(rawChatId);
    const updateId = payload?.update_id;

    // Fast in-memory dedupe for re-deliveries hitting the same warm instance
    if (updateId !== undefined && updateId !== null) {
        if (recentUpdates.has(updateId)) {
            console.log(`[Idempotency] Ignoring already processed update_id: ${updateId}`);
            return res.status(200).send('Ignored: Already processed');
        }
    }

    let spreadsheetId = undefined;
    let bikeSpreadsheetId = undefined;
    let user = null;

    if (isDbConfigured()) {
        // MongoDB is configured: it is the source of truth. If it can't be reached we must NOT
        // pretend the user has no configuration (that sent configured users to the setup flow).
        try {
            await connectDB();
        } catch (e) {
            console.error("⚠️ MongoDB unavailable in middleware:", e.message);
            await sendTelegramReply(chatId, DB_UNAVAILABLE_MESSAGE);
            return res.status(200).send('Deferred: database unavailable');
        }

        // Cross-instance dedupe of Telegram re-deliveries. Button taps skip it: every tap sets an
        // explicit state (re-applying one changes nothing) and the in-memory check above still applies.
        if (!callbackQuery && updateId !== undefined && updateId !== null) {
            try {
                const fresh = await markUpdateProcessed(updateId);
                if (!fresh) {
                    rememberUpdate(updateId);
                    console.log(`[Idempotency] Ignoring already processed update_id: ${updateId}`);
                    return res.status(200).send('Ignored: Already processed');
                }
            } catch (e) {
                console.warn("[Idempotency] Could not record update id (continuing):", e.message);
            }
        }

        // Button taps arrive in quick bursts and Telegram delivers them one at a time, so each DB
        // round trip is felt. Only the taps that write to the sheet (log / undo / all mine) need
        // the user's sheet settings; every other tap skips the lookup entirely.
        const tapNeedsUser = callbackQuery && /^r:[^:]+:(ok|un|mine)(:|$)/.test(String(callbackQuery.data || ''));
        if (!callbackQuery || tapNeedsUser) try {
            if (callbackQuery) {
                // A tap: read-only lookup (no message count / username update).
                user = await User.findOne({ chatId }).lean();
            } else {
                const update = { $inc: { messageCount: 1 }, $setOnInsert: { createdAt: new Date() } };
                if (username) update.$set = { username }; // keep username current
                user = await User.findOneAndUpdate({ chatId }, update, { upsert: true, returnDocument: 'after' });
            }
            if (user) {
                if (user.spreadsheetId) spreadsheetId = user.spreadsheetId;
                if (user.bikeSpreadsheetId) bikeSpreadsheetId = user.bikeSpreadsheetId;
            }

            // Legacy fallback: older documents were keyed by username rather than chatId
            if ((!spreadsheetId || !bikeSpreadsheetId) && username) {
                const legacyDoc = await User.findOne({
                    chatId: { $ne: chatId },
                    username: new RegExp(`^${escapeRegex(username)}$`, 'i'),
                    $or: [{ spreadsheetId: { $exists: true, $ne: null } }, { bikeSpreadsheetId: { $exists: true, $ne: null } }]
                });
                if (legacyDoc) {
                    if (!spreadsheetId && legacyDoc.spreadsheetId) spreadsheetId = legacyDoc.spreadsheetId;
                    if (!bikeSpreadsheetId && legacyDoc.bikeSpreadsheetId) bikeSpreadsheetId = legacyDoc.bikeSpreadsheetId;
                }
            }
        } catch (e) {
            console.error("DB Error finding user:", e.message);
            await sendTelegramReply(chatId, DB_UNAVAILABLE_MESSAGE);
            return res.status(200).send('Deferred: database error');
        }
    }

    if (updateId !== undefined && updateId !== null) rememberUpdate(updateId);

    // Fallback to .env for legacy users (only reached after a successful DB lookup, or when no DB is configured)
    if (!spreadsheetId && username) spreadsheetId = findEnvValue(`${username}_SPREADSHEET_ID`);
    if (!spreadsheetId && process.env.SPREADSHEET_ID) spreadsheetId = process.env.SPREADSHEET_ID;
    if (!bikeSpreadsheetId && username) bikeSpreadsheetId = findEnvValue(`${username}_BIKE_SPREADSHEET_ID`);
    if (!bikeSpreadsheetId && process.env.BIKE_SPREADSHEET_ID) bikeSpreadsheetId = process.env.BIKE_SPREADSHEET_ID;

    // Button taps are cheap (no AI) and come in quick bursts while splitting a bill: not rate limited.
    const limited = callbackQuery ? null : isRateLimited(chatId);
    if (limited) {
        if (!limited.warned) {
            limited.warned = true;
            await sendTelegramReply(chatId, RATE_LIMIT_MESSAGE);
        }
        return res.status(200).send('Ignored: Rate limited');
    }

    req.spreadsheetId = spreadsheetId;
    req.bikeSpreadsheetId = bikeSpreadsheetId;
    req.username = username || 'User';
    req.chatId = chatId;
    req.dbUser = user;
    next();
};

function _resetMiddlewareState() {
    recentUpdates.clear();
    rateBuckets.clear();
}

module.exports = {
    telegramAuthMiddleware,
    verifyTelegramWebhook,
    escapeRegex,
    isRateLimited,
    DB_UNAVAILABLE_MESSAGE,
    _resetMiddlewareState
};
