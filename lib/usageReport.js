// Read side of AI usage tracking, for the admin usage dashboard (public/usage.html).
// Reads usage_daily (running totals) and, for one user's recent activity, llm_calls.

const { UsageDaily, LlmCall, User } = require('../models');
const { isValidISODate, formatISTDate } = require('./time');

const FIELDS = ['requests', 'calls', 'failedCalls', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningTokens', 'costUsd', 'listCostUsd'];
const SUMS = Object.fromEntries(FIELDS.map(f => [f, { $sum: { $ifNull: [`$${f}`, 0] } }]));
const MAX_RANGE_DAYS = 400;

const emptyTotals = () => Object.fromEntries(FIELDS.map(f => [f, 0]));
const pick = (row) => Object.fromEntries(FIELDS.map(f => [f, row?.[f] || 0]));
function addInto(target, row) {
    for (const f of FIELDS) target[f] += row?.[f] || 0;
    return target;
}
const roundCost = (t) => ({ ...t, costUsd: Math.round(t.costUsd * 1e6) / 1e6, listCostUsd: Math.round(t.listCostUsd * 1e6) / 1e6 });

/** Validates ?from=&to= (IST YYYY-MM-DD). Defaults to the last 30 days. */
function parseRange(query = {}) {
    const today = formatISTDate();
    const to = query.to || today;
    let from = query.from;
    if (!from) {
        const d = new Date(`${to}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() - 29);
        from = d.toISOString().slice(0, 10);
    }
    if (!isValidISODate(from) || !isValidISODate(to)) return { error: 'from and to must be YYYY-MM-DD dates' };
    if (from > to) return { error: 'from must not be after to' };
    if ((Date.parse(to) - Date.parse(from)) / 86400000 > MAX_RANGE_DAYS) return { error: `Range is limited to ${MAX_RANGE_DAYS} days` };
    return { from, to };
}

/** "none" (or empty) means usage with no chat (the WhatsApp webhook). */
function parseChatId(raw) {
    if (raw === 'none' || raw === '' || raw == null) return { chatId: null };
    if (!/^-?\d{1,20}$/.test(String(raw))) return { error: 'Invalid chat id' };
    return { chatId: Number(raw) };
}

async function usernamesFor(chatIds) {
    const ids = chatIds.filter(id => id != null);
    if (!ids.length) return new Map();
    const users = await User.find({ chatId: { $in: ids } }, { chatId: 1, username: 1, _id: 0 }).lean();
    return new Map(users.map(u => [u.chatId, u.username || null]));
}

/** Everything the dashboard's overview needs for a date range, in one aggregation. */
async function getUsageSummary({ from, to }) {
    const [facets] = await UsageDaily.aggregate([
        { $match: { day: { $gte: from, $lte: to } } },
        {
            $facet: {
                users: [{ $group: { _id: { chatId: '$chatId', paid: '$paid' }, ...SUMS, lastDay: { $max: '$day' } } }],
                daily: [{ $group: { _id: { day: '$day', paid: '$paid' }, ...SUMS } }, { $sort: { '_id.day': 1 } }],
                models: [{ $group: { _id: { model: '$model', paid: '$paid' }, ...SUMS } }]
            }
        }
    ]);

    const totals = { free: emptyTotals(), paid: emptyTotals() };
    const users = new Map();
    for (const r of facets.users) {
        const tier = r._id.paid ? 'paid' : 'free';
        const chatId = r._id.chatId ?? null;
        const key = String(chatId);
        if (!users.has(key)) users.set(key, { chatId, free: emptyTotals(), paid: emptyTotals(), lastDay: null });
        const u = users.get(key);
        addInto(u[tier], r);
        if (!u.lastDay || r.lastDay > u.lastDay) u.lastDay = r.lastDay;
        addInto(totals[tier], r);
    }
    const names = await usernamesFor([...users.values()].map(u => u.chatId));

    const daily = new Map();
    for (const r of facets.daily) {
        if (!daily.has(r._id.day)) daily.set(r._id.day, { day: r._id.day, free: emptyTotals(), paid: emptyTotals() });
        addInto(daily.get(r._id.day)[r._id.paid ? 'paid' : 'free'], r);
    }

    return {
        range: { from, to },
        totals: { free: roundCost(totals.free), paid: roundCost(totals.paid) },
        users: [...users.values()].map(u => ({
            chatId: u.chatId,
            username: u.chatId == null ? null : (names.get(u.chatId) ?? null),
            free: roundCost(u.free), paid: roundCost(u.paid), lastDay: u.lastDay
        })),
        daily: [...daily.values()].map(d => ({ day: d.day, free: roundCost(d.free), paid: roundCost(d.paid) })),
        models: facets.models.map(r => ({ model: r._id.model, paid: !!r._id.paid, ...roundCost(pick(r)) }))
    };
}

const RECENT_CALLS = 100;

/** One user's usage in a range: per model, per day, and their latest model calls. */
async function getUserUsage(chatId, { from, to }) {
    const [facets] = await UsageDaily.aggregate([
        { $match: { chatId, day: { $gte: from, $lte: to } } },
        {
            $facet: {
                models: [{ $group: { _id: { model: '$model', paid: '$paid' }, ...SUMS } }],
                daily: [{ $group: { _id: { day: '$day', paid: '$paid' }, ...SUMS } }, { $sort: { '_id.day': 1 } }]
            }
        }
    ]);
    // IST day boundaries -> UTC instants for createdAt
    const start = new Date(`${from}T00:00:00+05:30`);
    const end = new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 86400000);
    const [recent, user] = await Promise.all([
        LlmCall.find({ chatId, createdAt: { $gte: start, $lt: end } }, {
            _id: 0, createdAt: 1, feature: 1, turn: 1, model: 1, paid: 1, status: 1, latencyMs: 1, keyLabel: 1,
            inputTokens: 1, cachedInputTokens: 1, outputTokens: 1, reasoningTokens: 1, costUsd: 1, listCostUsd: 1, errorMsg: 1, requestId: 1
        }).sort({ createdAt: -1 }).limit(RECENT_CALLS).lean(),
        chatId == null ? null : User.findOne({ chatId }, { _id: 0, chatId: 1, username: 1, createdAt: 1, messageCount: 1, usage: 1 }).lean()
    ]);

    const daily = new Map();
    for (const r of facets.daily) {
        if (!daily.has(r._id.day)) daily.set(r._id.day, { day: r._id.day, free: emptyTotals(), paid: emptyTotals() });
        addInto(daily.get(r._id.day)[r._id.paid ? 'paid' : 'free'], r);
    }
    const lifetime = user?.usage ? { free: roundCost(pick(user.usage.free)), paid: roundCost(pick(user.usage.paid)), lastUsedAt: user.usage.lastUsedAt || null } : null;

    return {
        range: { from, to },
        user: {
            chatId,
            username: user?.username ?? null,
            createdAt: user?.createdAt ?? null,
            messageCount: user?.messageCount ?? null,
            lifetime
        },
        models: facets.models.map(r => ({ model: r._id.model, paid: !!r._id.paid, ...roundCost(pick(r)) })),
        daily: [...daily.values()].map(d => ({ day: d.day, free: roundCost(d.free), paid: roundCost(d.paid) })),
        recent
    };
}

module.exports = { getUsageSummary, getUserUsage, parseRange, parseChatId, FIELDS };
