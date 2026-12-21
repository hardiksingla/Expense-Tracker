require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const path = require('path');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const { connectDB, isDbConfigured, User } = require('./models');
// Warm up the DB connection on cold start; failures are handled per request.
connectDB().catch(() => {});
const { MISC_SHEET_NAME } = require('./lib/expenses');
const { undoLast } = require('./lib/undo');
const {
    processExpenseMessage, getTodayTotal, getMonthTotal, getAveragePerDayThisMonth, getCategoryOverviewThisMonth,
    getLastExpense, getAllExpenses, verifySpreadsheetAccess, refreshFuelPrices, ensureBikeSheetsExist
} = require('./expenseService');
const { telegramAuthMiddleware, verifyTelegramWebhook } = require('./telegramMiddleware');
const { sendTelegramReply, sendChatAction, registerBotCommands } = require('./lib/telegram');
const { isValidISODate } = require('./lib/time');
const { pickReceiptFile } = require('./lib/receipts');
const { handleReceiptPhoto, handleReceiptText, handleReceiptCallback, cancelPendingReceipt } = require('./lib/receiptFlow');
const { answerCallbackQuery } = require('./lib/telegram');
const { runWithUsageContext } = require('./lib/usage');
const usageReport = require('./lib/usageReport');
const { getUsdInrRate } = require('./lib/fxRate');

const app = express();
const PORT = process.env.PORT || 3000;
const SERVICE_ACCOUNT_EMAIL = process.env.SERVICE_ACCOUNT_EMAIL || 'sheet-bot@hazel-charter-505618-s2.iam.gserviceaccount.com';
const SHEET_URL_RE = /https:\/\/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/;

app.use(express.json());
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

/**
 * Secret used to sign dashboard links.
 * JWT_SECRET if set; otherwise derived from the bot token (secret, stable across deploys/instances).
 * Never a hardcoded value - that allowed anyone to forge dashboard tokens.
 */
let ephemeralSecret = null;
function getJwtSecret() {
    if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
    if (process.env.TELEGRAM_BOT_TOKEN) {
        return crypto.createHmac('sha256', process.env.TELEGRAM_BOT_TOKEN).update('expense-dashboard-jwt-v1').digest('hex');
    }
    if (!ephemeralSecret) {
        console.warn("⚠️ Neither JWT_SECRET nor TELEGRAM_BOT_TOKEN is set; dashboard links will only work until this instance restarts.");
        ephemeralSecret = crypto.randomBytes(32).toString('hex');
    }
    return ephemeralSecret;
}

// Health check endpoint
app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
});

function safeEqual(a, b) {
    const ba = Buffer.from(String(a));
    const bb = Buffer.from(String(b));
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// WhatsApp Webhook endpoint
app.post('/webhook', async (req, res) => {
    // Optional shared secret: set WHATSAPP_WEBHOOK_SECRET and send it as the
    // "x-webhook-secret" header or "?secret=" query parameter from the WhatsApp provider.
    const waSecret = process.env.WHATSAPP_WEBHOOK_SECRET;
    if (waSecret) {
        const provided = req.headers['x-webhook-secret'] || req.query.secret;
        if (!provided || !safeEqual(provided, waSecret)) {
            console.error('Unauthorized WhatsApp webhook request blocked');
            return res.status(403).send('Forbidden');
        }
    }

    const payload = req.body;
    try {
        const message = payload?.data?.body;
        const msgType = payload?.data?.type;

        if (message && msgType === 'text') {
            const spreadsheetId = process.env.Hardiksingla07_SPREADSHEET_ID;
            const result = await runWithUsageContext({ chatId: null, requestId: `wa:${payload?.data?.id || Date.now()}` },
                () => processExpenseMessage(message, spreadsheetId));
            if (result?.error) console.error("WA processing error:", result.error);
        }
        // ONLY send 200 AFTER processing is complete to keep Vercel alive
        res.status(200).send('Webhook processed');
    } catch (error) {
        console.error("❌ Error processing WA webhook logic:", error);
        res.status(500).send('Internal Error');
    }
});

// ---------------------------------------------------------------------------
// Telegram commands
// ---------------------------------------------------------------------------

const NO_EXPENSE_SHEET_MSG = `⚠️ You haven't linked a personal expense sheet yet. Send your Google Sheet link or /expensesheet <URL> to set it up.`;

function startMessage(username) {
    return `Hello ${username}! Welcome to your personal expense tracker. 📊\n\nTo get started with personal expenses:\n1. Create a new Google Sheet.\n2. Share it as an **Editor** with our service bot:\n${SERVICE_ACCOUNT_EMAIL}\n3. Copy the URL of the Google Sheet and send it to me here.\n\n🏍️ **Triumph Speed 400 Motorcycle Tracker**:\nTo track fuel, maintenance, and bike observations, share a dedicated Google Sheet with the bot and send:\n/bikesheet <Google Sheet URL>\n\nOnce done, you can start logging expenses immediately!`;
}

const HELP_MESSAGE = `🤖 **What I can do**

Just type an expense, e.g. "150 lunch" or "spent 25 on tea and 45 on samosa".
Ask questions, e.g. "how much did I spend on food this week?"
📸 Send a photo of a bill to split it with friends: tap who had what (or type "1 me, 2 me and rahul, 3 all"), and I log your share and tell you what the others owe.

**Commands**
/misc <expense> – log to a separate "Misc" tab (e.g. /misc 500 gift); not counted in /today, /month or the dashboard
/today – today's total
/month – this month's total
/avg – average spend per day this month
/overview [month] – category breakdown (e.g. /overview October)
/last – show the last expense
/undo – delete the last expense (also from the bike sheet for bike entries)
/cancel – discard a receipt waiting to be split
/dashboard – link to the web dashboard
/revoke – sign out all dashboard links
/status – show linked spreadsheets
/expensesheet <URL> – link personal expense sheet
/bikesheet <URL> – link bike tracker sheet
/refreshfuel – reload fuel prices from the bike sheet`;

function accessErrorMessage() {
    return `⚠️ I couldn't access that Google Sheet. Please make sure you have shared it with:\n${SERVICE_ACCOUNT_EMAIL}\nas an **Editor** and try sending the link again.`;
}

async function requireDbForLinking(ctx) {
    if (isDbConfigured()) return true;
    await ctx.reply(`⚠️ Linking sheets isn't available because the database isn't configured on this server.`);
    return false;
}

function linkUpdate(ctx, fields) {
    const update = { ...fields };
    if (ctx.rawUsername) update.username = ctx.rawUsername;
    return User.findOneAndUpdate({ chatId: ctx.chatId }, update, { upsert: true, returnDocument: 'after' });
}

/** Commands that work before any sheet is linked. */
const setupCommands = {
    '/start': async (ctx) => {
        await registerBotCommands();
        await ctx.reply(startMessage(ctx.username));
    },
    '/help': async (ctx) => {
        await registerBotCommands();
        await ctx.reply(HELP_MESSAGE);
    },
    '/bikesheet': async (ctx) => {
        const match = ctx.text.match(SHEET_URL_RE);
        if (!match) {
            return ctx.reply(`⚠️ Please provide a valid Google Sheet URL. Example:\n/bikesheet https://docs.google.com/spreadsheets/d/your-sheet-id`);
        }
        if (!await requireDbForLinking(ctx)) return;
        const newBikeSpreadsheetId = match[1];
        if (!await verifySpreadsheetAccess(newBikeSpreadsheetId)) return ctx.reply(accessErrorMessage());

        await linkUpdate(ctx, { bikeSpreadsheetId: newBikeSpreadsheetId });
        await ensureBikeSheetsExist(newBikeSpreadsheetId);
        await ctx.reply(`🏍️ Success! Linked your Triumph Speed 400 bike tracker.\nWorksheets 'BikeExpenses' and 'FuelPrices' are configured.\nYou can now log fuel refills (e.g., "500 petrol odo 1200"), service expenses, or observations!`);
    },
    '/status': async (ctx) => {
        const { spreadsheetId, bikeSpreadsheetId } = ctx;
        const expMsg = spreadsheetId ? `✅ Linked (\`${spreadsheetId}\`)` : `❌ Not linked (send sheet link or /expensesheet <URL>)`;
        const bikeMsg = bikeSpreadsheetId ? `✅ Linked (\`${bikeSpreadsheetId}\`)` : `❌ Not linked (send /bikesheet <URL>)`;
        await ctx.reply(`📊 **Your Configured Spreadsheets**:\n\n1️⃣ **Personal Expenses Sheet**:\n${expMsg}\n\n2️⃣ **Triumph Speed 400 Bike Sheet**:\n${bikeMsg}\n\n💡 **How to link or change**:\n• Personal expenses: \`/expensesheet <Google Sheet URL>\` (or paste link)\n• Bike tracker: \`/bikesheet <Google Sheet URL>\``);
    },
    '/expensesheet': async (ctx) => {
        const match = ctx.text.match(SHEET_URL_RE);
        if (!match) {
            return ctx.reply(`⚠️ Please provide a valid Google Sheet URL. Example:\n/expensesheet https://docs.google.com/spreadsheets/d/your-sheet-id`);
        }
        if (!await requireDbForLinking(ctx)) return;
        const newSpreadsheetId = match[1];
        if (!await verifySpreadsheetAccess(newSpreadsheetId)) return ctx.reply(accessErrorMessage());

        await linkUpdate(ctx, { spreadsheetId: newSpreadsheetId });
        await ctx.reply(`🎉 Success! Linked your Personal Expense Sheet.\nYou can now start logging expenses directly by typing them (e.g., "150 lunch").`);
    },
    '/revoke': async (ctx) => {
        if (!isDbConfigured()) return ctx.reply(`⚠️ Revoking links isn't available because the database isn't configured on this server.`);
        await User.updateOne({ chatId: ctx.chatId }, { $inc: { tokenVersion: 1 } });
        await ctx.reply(`🔒 All existing dashboard links have been signed out. Send /dashboard to get a new one.`);
    }
};
setupCommands['/bike_sheet'] = setupCommands['/bikesheet'];
setupCommands['/sheets'] = setupCommands['/status'];

function needsExpenseSheet(handler) {
    return async (ctx) => {
        if (!ctx.spreadsheetId) return ctx.reply(NO_EXPENSE_SHEET_MSG);
        return handler(ctx);
    };
}

/** Commands that need at least one linked sheet. */
const sheetCommands = {
    '/today': needsExpenseSheet(async (ctx) => {
        const total = await getTodayTotal(ctx.spreadsheetId);
        await ctx.reply(`Today's Total Expenses: ₹${total.toFixed(2)}`);
    }),
    '/month': needsExpenseSheet(async (ctx) => {
        const total = await getMonthTotal(ctx.spreadsheetId);
        await ctx.reply(`This Month's Total Expenses: ₹${total.toFixed(2)}`);
    }),
    '/avg': needsExpenseSheet(async (ctx) => {
        const stats = await getAveragePerDayThisMonth(ctx.spreadsheetId);
        if (!stats) return ctx.reply("⚠️ Could not fetch average. Ensure Google Sheets is configured.");
        const projected = stats.average * 30;
        await ctx.reply(`Your total expenses for this month (${stats.monthName} 1 to ${stats.monthName} ${stats.daysPast}, ${stats.year}) are **₹${stats.total.toFixed(2)}** across ${stats.transactionCount} transactions.\n\nOver the ${stats.daysPast} days so far, your average daily expense is **₹${stats.average.toFixed(2)} per day**.\n\nProjected Monthly Total: **₹${projected.toFixed(2)}**`);
    }),
    '/overview': needsExpenseSheet(async (ctx) => {
        const targetMonth = ctx.args.length > 0 ? ctx.args.join(' ') : null;
        const overview = await getCategoryOverviewThisMonth(ctx.spreadsheetId, targetMonth);
        if (!overview) return ctx.reply("⚠️ Could not fetch overview. Ensure Google Sheets is configured.");
        if (overview.error) return ctx.reply(`⚠️ ${overview.error}`);
        await ctx.reply(overview);
    }),
    // Works with either sheet linked: removes the newest entry, from both sheets for a bike expense.
    '/undo': async (ctx) => {
        const removed = await undoLast({ spreadsheetId: ctx.spreadsheetId, bikeSpreadsheetId: ctx.bikeSpreadsheetId });
        if (!removed) return ctx.reply(`⚠️ Could not find anything to undo.`);
        if (removed.bikeOnly) {
            const amount = removed.amount ? ` of ₹${removed.amount}` : '';
            return ctx.reply(`↩️ Removed the last bike entry${amount} from the bike sheet: ${removed.description}`);
        }
        const where = removed.sheetName === MISC_SHEET_NAME ? ` from ${MISC_SHEET_NAME}` : '';
        let msg = `↩️ Undid the last recorded expense${where} of ₹${removed.amount}.`;
        if (removed.bike === 'removed') msg += `\n🏍️ Also removed it from the bike sheet.`;
        if (removed.bike === 'failed') msg += `\n⚠️ Couldn't remove it from the bike sheet; please delete it there.`;
        await ctx.reply(msg);
    },
    '/last': needsExpenseSheet(async (ctx) => {
        const lastExp = await getLastExpense(ctx.spreadsheetId);
        if (!lastExp) return ctx.reply(`⚠️ No recent expenses found.`);
        await ctx.reply(`🕒 Last Expense:\n₹${lastExp.amount} for ${lastExp.category}\nDate: ${lastExp.date}${lastExp.sheetName === MISC_SHEET_NAME ? ` (${MISC_SHEET_NAME})` : ''}\nDescription: ${lastExp.description}\nAdded At: ${lastExp.addedAt}`);
    }),
    '/dashboard': needsExpenseSheet(async (ctx) => {
        const token = jwt.sign({
            spreadsheetId: ctx.spreadsheetId,
            username: ctx.username,
            chatId: ctx.chatId,
            tv: ctx.dbUser?.tokenVersion || 0
        }, getJwtSecret(), { expiresIn: '7d' });
        const req = ctx.req;
        const host = req.get('host');
        const protocol = req.protocol === 'https' || req.secure || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
        await ctx.reply(`🎨 Here is your magic link to the dashboard (valid for 7 days):\n${protocol}://${host}/?token=${token}`);
    }),
    '/refreshfuel': async (ctx) => {
        if (!ctx.bikeSpreadsheetId) {
            return ctx.reply(`⚠️ No bike spreadsheet configured. Link one with /bikesheet <Google Sheet URL>.`);
        }
        const result = await refreshFuelPrices(ctx.bikeSpreadsheetId);
        if (result.error) return ctx.reply(`⚠️ Error refreshing fuel prices: ${result.error}`);
        const lines = result.prices.map(p => `• ${p.original_name || p.fuel_name}: ₹${p.price_per_litre.toFixed(2)}/L${p.is_default ? ' (Default)' : ''}${p.active ? '' : ' [Inactive]'}`);
        await ctx.reply(`⛽ Fuel prices refreshed from sheet:\n${lines.join('\n')}`);
    }
};
sheetCommands['/refreshfuelprices'] = sheetCommands['/refreshfuel'];
// "/misc 500 gift" logs to the Misc tab of the expense sheet instead of the month tab.
sheetCommands['/misc'] = needsExpenseSheet(async (ctx) => {
    const text = ctx.text.trim().replace(/^\/misc(@\S+)?/i, '').trim();
    if (!text) return ctx.reply(`⚠️ Add the expense after /misc, e.g. "/misc 500 gift".`);
    return handleFreeText({ ...ctx, text }, { expenseSheetName: MISC_SHEET_NAME });
});
sheetCommands['/cancel'] = cancelPendingReceipt;

async function handleFreeText(ctx, { expenseSheetName } = {}) {
    await sendChatAction(ctx.chatId, 'typing');
    const aiResult = await processExpenseMessage(ctx.text, ctx.spreadsheetId, {
        chatId: ctx.chatId,
        sendTelegramReply,
        bikeSpreadsheetId: ctx.bikeSpreadsheetId,
        messageId: ctx.messageId,
        expenseSheetName
    });
    if (aiResult.error) {
        await ctx.reply(`⚠️ Oops! ${aiResult.error}`);
    } else if (aiResult.finalReply) {
        await ctx.reply(aiResult.finalReply);
    }
}

function parseCommand(text) {
    const trimmed = text.trim();
    if (!trimmed.startsWith('/')) return { command: null, args: [] };
    const [first, ...args] = trimmed.split(/\s+/);
    // "/today@MyBot" in group chats -> "/today"
    return { command: first.split('@')[0].toLowerCase(), args };
}

async function routeTelegramText(ctx) {
    const { command } = ctx;

    if (command && setupCommands[command]) return setupCommands[command](ctx);
    // Any other message containing a Google Sheet link links the personal expense sheet (as before)
    if (SHEET_URL_RE.test(ctx.text)) return setupCommands['/expensesheet'](ctx);

    if (!ctx.spreadsheetId && !ctx.bikeSpreadsheetId) {
        return ctx.reply(`⚠️ You haven't set up your Google Sheet yet. Type /start for instructions.`);
    }

    if (command && sheetCommands[command]) return sheetCommands[command](ctx);

    if (ctx.receiptFile) {
        if (!ctx.spreadsheetId) return ctx.reply(NO_EXPENSE_SHEET_MSG);
        return handleReceiptPhoto(ctx, ctx.receiptFile);
    }
    // "1 me, 2 me and rahul, 3 all" after a receipt photo
    if (ctx.spreadsheetId && await handleReceiptText(ctx)) return;
    return handleFreeText(ctx);
}

// Telegram Webhook endpoint
// Every AI call made while handling the update is tagged with this chat (lib/usage.js).
app.post('/telegram/webhook', verifyTelegramWebhook, telegramAuthMiddleware, (req, res) => runWithUsageContext(
    { chatId: req.chatId, requestId: `tg:${req.body?.update_id ?? Date.now()}` },
    () => handleTelegramUpdate(req, res)
));

async function handleTelegramUpdate(req, res) {
    const callbackQuery = req.body?.callback_query;
    if (callbackQuery) {
        const ctx = {
            req, chatId: req.chatId, callbackQuery, username: req.username,
            spreadsheetId: req.spreadsheetId, bikeSpreadsheetId: req.bikeSpreadsheetId, dbUser: req.dbUser,
            reply: (msg) => sendTelegramReply(req.chatId, msg)
        };
        const started = Date.now();
        try {
            await handleReceiptCallback(ctx);
            console.log(`[Telegram] update=${req.body?.update_id} chat=${req.chatId} button=${String(callbackQuery.data || '').split(':')[2] || '?'} ${Date.now() - started}ms`);
        } catch (error) {
            console.error("Error handling button tap:", error);
            await answerCallbackQuery(callbackQuery.id, 'Something went wrong. Please try again.');
        }
        return res.status(200).send('Telegram callback processed');
    }

    const msgObj = req.body?.message;
    const receiptFile = pickReceiptFile(msgObj);
    const caption = receiptFile ? (msgObj.caption || '') : '';
    const text = msgObj?.text || caption;
    const { chatId } = req;

    if (!text && !receiptFile) {
        return res.status(200).send('Ignored: No text');
    }

    console.log(`[Telegram] update=${req.body?.update_id} chat=${chatId} user=${req.username} len=${text.length}${receiptFile ? ' +receipt' : ''}`);

    // A photo caption is never treated as a command (it is the split, e.g. "1 me, 2 all")
    const { command, args } = receiptFile ? { command: null, args: [] } : parseCommand(text);
    const ctx = {
        req,
        text,
        caption,
        receiptFile,
        replyTo: msgObj.reply_to_message,
        command,
        args,
        chatId,
        messageId: msgObj.message_id,
        username: req.username,
        rawUsername: msgObj.from?.username,
        spreadsheetId: req.spreadsheetId,
        bikeSpreadsheetId: req.bikeSpreadsheetId,
        dbUser: req.dbUser,
        reply: (msg) => sendTelegramReply(chatId, msg)
    };

    try {
        await routeTelegramText(ctx);
    } catch (error) {
        console.error("Error processing telegram webhook:", error);
        await sendTelegramReply(chatId, "⚠️ Something went wrong while processing your message. Please try again.").catch(() => {});
    }

    // Always 200 so Telegram doesn't re-deliver (which would log expenses twice).
    // Sent only after all work is complete so Vercel does not terminate the process early.
    res.status(200).send('Telegram webhook processed');
}

// ---------------------------------------------------------------------------
// Dashboard API
// ---------------------------------------------------------------------------

async function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.sendStatus(401);

    let decoded;
    try {
        decoded = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
    } catch (_) {
        return res.sendStatus(403);
    }

    // Tokens issued with a chatId can be revoked (/revoke) and follow sheet re-links.
    if (decoded.chatId !== undefined && isDbConfigured()) {
        try {
            await connectDB();
            const user = await User.findOne({ chatId: decoded.chatId }).lean();
            if (!user || (user.tokenVersion || 0) !== (decoded.tv || 0)) return res.sendStatus(403);
            decoded.spreadsheetId = user.spreadsheetId || decoded.spreadsheetId;
        } catch (e) {
            console.error("Dashboard auth DB error:", e.message);
            return res.status(503).json({ error: "Database temporarily unavailable. Please retry." });
        }
    }

    if (!decoded.spreadsheetId) return res.sendStatus(403);
    req.user = decoded;
    next();
}

app.get('/api/dashboard/data', authenticateToken, async (req, res) => {
    try {
        const { spreadsheetId } = req.user;
        const start = req.query.start || null;
        const end = req.query.end || null;
        if ((start && !isValidISODate(start)) || (end && !isValidISODate(end))) {
            return res.status(400).json({ error: "start and end must be YYYY-MM-DD dates" });
        }
        const data = await getAllExpenses(spreadsheetId, start, end);
        res.json(data);
    } catch (err) {
        console.error("Dashboard data error:", err);
        res.status(500).json({ error: "Failed to fetch data" });
    }
});

// ---------------------------------------------------------------------------
// Admin: AI usage dashboard (public/usage.html)
// Enabled only when ADMIN_TOKEN is set (16+ characters). The page sends it as a Bearer token.
// ---------------------------------------------------------------------------

const ADMIN_MIN_TOKEN_LENGTH = 16;
const ADMIN_FAIL_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_FAIL_MAX = 10;
const adminFailures = new Map(); // ip -> { start, count } (per instance; slows down guessing)

function requireAdmin(req, res, next) {
    const expected = process.env.ADMIN_TOKEN || '';
    if (expected.length < ADMIN_MIN_TOKEN_LENGTH) {
        return res.status(503).json({ error: `Usage dashboard is disabled. Set ADMIN_TOKEN (at least ${ADMIN_MIN_TOKEN_LENGTH} characters) to enable it.` });
    }
    // Vercel puts the real client address in x-vercel-forwarded-for / x-real-ip (req.ip is the proxy).
    const ip = String(req.headers['x-vercel-forwarded-for'] || req.headers['x-real-ip'] || req.ip || 'unknown').split(',')[0].trim();
    const now = Date.now();
    let f = adminFailures.get(ip);
    if (f && now - f.start > ADMIN_FAIL_WINDOW_MS) { adminFailures.delete(ip); f = null; }
    if (f && f.count >= ADMIN_FAIL_MAX) return res.status(429).json({ error: 'Too many failed attempts. Try again later.' });

    const header = req.headers.authorization || '';
    const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!provided || !safeEqual(provided, expected)) {
        if (!f) adminFailures.set(ip, f = { start: now, count: 0 });
        f.count++;
        if (adminFailures.size > 5000) adminFailures.clear();
        return res.status(401).json({ error: 'Wrong admin token' });
    }
    adminFailures.delete(ip);
    res.set('Cache-Control', 'no-store');
    next();
}

async function requireDb(res) {
    if (!isDbConfigured()) { res.status(503).json({ error: 'MongoDB is not configured (MONGO_URI).' }); return false; }
    try { await connectDB(); return true; } catch (e) {
        res.status(503).json({ error: 'Database unavailable, try again in a few seconds.' });
        return false;
    }
}

app.get('/api/admin/usage', requireAdmin, async (req, res) => {
    const range = usageReport.parseRange(req.query);
    if (range.error) return res.status(400).json({ error: range.error });
    if (!await requireDb(res)) return;
    try {
        const [summary, fx] = await Promise.all([usageReport.getUsageSummary(range), getUsdInrRate()]);
        res.json({ ...summary, fx });
    } catch (err) {
        console.error('Usage summary error:', err);
        res.status(500).json({ error: 'Failed to load usage' });
    }
});

app.get('/api/admin/usage/users/:chatId', requireAdmin, async (req, res) => {
    const range = usageReport.parseRange(req.query);
    if (range.error) return res.status(400).json({ error: range.error });
    const { chatId, error } = usageReport.parseChatId(req.params.chatId);
    if (error) return res.status(400).json({ error });
    if (!await requireDb(res)) return;
    try {
        const [detail, fx] = await Promise.all([usageReport.getUserUsage(chatId, range), getUsdInrRate()]);
        res.json({ ...detail, fx });
    } catch (err) {
        console.error('User usage error:', err);
        res.status(500).json({ error: 'Failed to load usage' });
    }
});

if (process.env.NODE_ENV !== 'test') {
    app.listen(PORT, () => {
        if (!process.env.Hardiksingla07_SPREADSHEET_ID) console.warn("⚠️ Hardiksingla07_SPREADSHEET_ID is missing from .env");
        if (!process.env.TELEGRAM_BOT_TOKEN) console.warn("⚠️ TELEGRAM_BOT_TOKEN is missing from .env");
        console.log(`🚀 Webhook server is running on port ${PORT}`);
    });
}

module.exports = app;
module.exports.getJwtSecret = getJwtSecret;
module.exports.parseCommand = parseCommand;
