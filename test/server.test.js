const { fakeSheets } = require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { installTelegramStub, createFakeGenAI } = require('./helpers/stubs');

// In-memory MongoDB (dev-only). Path can be supplied via MMS_MODULE_PATH.
let MongoMemoryServer = null;
try {
    ({ MongoMemoryServer } = require(process.env.MMS_MODULE_PATH || 'mongodb-memory-server-core'));
} catch (_) { /* skipped below */ }

const realFetch = globalThis.fetch;
const SHEET = 'sheet-server-personal';
const SHEET_URL = `https://docs.google.com/spreadsheets/d/${SHEET}/edit#gid=0`;

test('HTTP server end-to-end (requires mongodb-memory-server-core)', { skip: !MongoMemoryServer && 'mongodb-memory-server-core not installed' }, async (t) => {
    // Persistent dbPath so data survives the simulated outage/restart (like a real Atlas cluster)
    const dbPath = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'tracker-test-db-'));
    // launchTimeout: a cold mongod can take ~10s to open its storage on Windows (the library default is 10s)
    const mem = await MongoMemoryServer.create({ instance: { dbPath, storageEngine: 'wiredTiger', launchTimeout: 30000 } });
    process.env.MONGO_URI = mem.getUri() + 'tracker-test';

    const tg = installTelegramStub();
    const fakeAI = createFakeGenAI();
    const gemini = require('../lib/gemini');
    gemini.setGenAIClientFactory(fakeAI.factory);
    const { setSheetsClient } = require('../lib/sheets');
    const { getMonthSheetName, formatISTDate } = require('../lib/time');
    const { EXPENSE_HEADERS } = require('../lib/expenses');
    const mongoose = require('mongoose');
    const { User, ProcessedUpdate, connectDB } = require('../models');
    const middleware = require('../telegramMiddleware');
    const app = require('../server');

    const server = app.listen(0);
    await new Promise(r => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    let nextUpdate = 5000;
    async function sendUpdate(text, { chatId = 42, username = 'alice', secret = 'test-webhook-secret', updateId, message } = {}) {
        const uid = updateId ?? ++nextUpdate;
        const body = { update_id: uid, message: message ?? { message_id: uid, text, chat: { id: chatId }, from: { username } } };
        const headers = { 'content-type': 'application/json' };
        if (secret) headers['x-telegram-bot-api-secret-token'] = secret;
        const res = await realFetch(`${base}/telegram/webhook`, { method: 'POST', headers, body: JSON.stringify(body) });
        return { status: res.status, body: await res.text() };
    }
    const lastText = () => tg.texts().at(-1);

    function resetSheets() {
        fakeSheets.reset();
        setSheetsClient(fakeSheets);
        fakeSheets.createBook(SHEET, { [getMonthSheetName()]: [EXPENSE_HEADERS, [formatISTDate(), '120', 'Food & Dining', '', '', 'lunch', 'UPI', 'Need', '2026-01-01 10:00:00']] });
    }
    resetSheets();
    await connectDB();
    await User.deleteMany({});
    await ProcessedUpdate.deleteMany({});

    t.after(async () => {
        server.closeAllConnections();
        server.close();
        tg.restore();
        await mongoose.disconnect().catch(() => {});
        await mem.stop({ doCleanup: true, force: true }).catch(() => {});
        require('fs').rmSync(dbPath, { recursive: true, force: true });
    });

    await t.test('rejects requests without the Telegram secret', async () => {
        const r = await sendUpdate('/today', { secret: 'wrong' });
        assert.equal(r.status, 403);
    });

    await t.test('new user without a sheet is sent to setup', async () => {
        tg.clear();
        const r = await sendUpdate('hello', { chatId: 1 });
        assert.equal(r.status, 200);
        assert.equal(lastText(), "⚠️ You haven't set up your Google Sheet yet. Type /start for instructions.");
    });

    await t.test('/start replies with instructions (HTML formatted) and registers the command menu', async () => {
        tg.clear();
        await sendUpdate('/start', { chatId: 1 });
        const msg = tg.messages().at(-1);
        assert.equal(msg.parse_mode, 'HTML');
        assert.match(msg.text, /^Hello alice! Welcome/);
        assert.match(msg.text, /<b>Editor<\/b>/);
        assert.ok(tg.sent.some(s => s.method === 'setMyCommands'));
    });

    await t.test('pasting a sheet link the bot cannot access gives the sharing instructions', async () => {
        tg.clear();
        await sendUpdate('https://docs.google.com/spreadsheets/d/not-shared/edit', { chatId: 42 });
        assert.match(lastText(), /couldn't access that Google Sheet/);
        assert.equal((await User.findOne({ chatId: 42 })).spreadsheetId, undefined);
    });

    await t.test('pasting a shared sheet link links it; /status shows it', async () => {
        tg.clear();
        await sendUpdate(SHEET_URL, { chatId: 42 });
        assert.match(lastText(), /Success! Linked your Personal Expense Sheet/);
        const u = await User.findOne({ chatId: 42 });
        assert.equal(u.spreadsheetId, SHEET);
        assert.equal(u.username, 'alice');
        await sendUpdate('/status@MyExpenseBot', { chatId: 42 });
        assert.match(lastText(), new RegExp(`✅ Linked \\(<code>${SHEET}</code>\\)`));
    });

    await t.test('configured user: /today works', async () => {
        tg.clear();
        await sendUpdate('/today', { chatId: 42 });
        assert.equal(lastText(), "Today's Total Expenses: ₹120.00");
    });

    await t.test('AI token usage is saved per call, per day and on the user (free vs paid)', async () => {
        const { LlmCall, UsageDaily, ModelPrice } = require('../models');
        require('../lib/usage')._resetPriceCache();
        await ModelPrice.create({ model: 'test-model', inputPerM: 1, cachedInputPerM: 0.25, outputPerM: 4 });
        tg.clear();
        fakeAI.setScript([{ text: 'Hi!', usage: { promptTokenCount: 1000, cachedContentTokenCount: 400, candidatesTokenCount: 30, thoughtsTokenCount: 10 } }]);
        await sendUpdate('hello there', { chatId: 42, updateId: 77001 });
        assert.equal(lastText(), 'Hi!');

        const call = await LlmCall.findOne({ requestId: 'tg:77001' }).lean();
        assert.equal(call.chatId, 42);
        assert.equal(call.feature, 'chat');
        assert.equal(call.paid, false);
        assert.deepEqual([call.inputTokens, call.cachedInputTokens, call.outputTokens, call.reasoningTokens], [1000, 400, 40, 10]);
        assert.equal(call.costUsd, 0, 'free key: nothing billed');
        assert.equal(call.listCostUsd, (600 * 1 + 400 * 0.25 + 40 * 4) / 1e6);

        const day = await UsageDaily.findById(`42|${formatISTDate()}|test-model|free`).lean();
        assert.equal(day.requests, 1);
        assert.equal(day.inputTokens, 1000);
        const u = await User.findOne({ chatId: 42 }).lean();
        assert.equal(u.usage.free.outputTokens, 40);
        assert.equal(u.usage.paid, undefined);
        await ModelPrice.deleteMany({});
    });

    await t.test("usage dashboard API returns per-user totals and one user's recent calls", async () => {
        process.env.ADMIN_TOKEN = 'e2e-admin-token-0123456789';
        const auth = { headers: { Authorization: 'Bearer e2e-admin-token-0123456789' } };
        try {
            const today = formatISTDate();
            const sum = await (await realFetch(`${base}/api/admin/usage?from=${today}&to=${today}`, auth)).json();
            const me = sum.users.find(u => u.chatId === 42);
            assert.ok(me, 'chat 42 is listed');
            assert.equal(me.free.inputTokens, 1000);
            assert.equal(me.free.requests, 1);
            assert.equal(me.paid.requests, 0);
            assert.equal(sum.totals.free.outputTokens >= 40, true);
            assert.ok(sum.daily.some(d => d.day === today && d.free.inputTokens >= 1000));
            assert.ok(sum.models.some(m => m.model === 'test-model' && m.paid === false));

            const one = await (await realFetch(`${base}/api/admin/usage/users/42?from=${today}&to=${today}`, auth)).json();
            assert.equal(one.user.chatId, 42);
            assert.equal(one.user.lifetime.free.outputTokens, 40);
            assert.equal(one.recent[0].feature, 'chat');
            assert.equal(one.recent[0].inputTokens, 1000);

            assert.equal((await realFetch(`${base}/api/admin/usage`)).status, 401);
        } finally {
            delete process.env.ADMIN_TOKEN;
        }
    });

    await t.test('BUG FIX: after the Mongo connection drops (frozen serverless instance) the user is NOT sent to setup', async () => {
        // Simulate a Vercel freeze/thaw: the server goes away and comes back while our client is stale.
        // mongodb-memory-server may come back EMPTY after a restart; a real cluster keeps its data,
        // so snapshot the users and restore them after the restart.
        const snapshot = await User.find({}).lean();
        await mem.stop({ doCleanup: false, force: false });

        tg.clear();
        middleware._resetMiddlewareState();
        const during = await sendUpdate('/today', { chatId: 42 });
        assert.equal(during.status, 200, 'always 200 so Telegram does not re-deliver');
        assert.equal(lastText(), middleware.DB_UNAVAILABLE_MESSAGE, 'outage must not be reported as "no config"');
        assert.ok(!tg.texts().some(t => /haven't set up/.test(t)));

        await mem.start(true);
        {
            // restore through an independent client so the app's own (stale) connection is untouched
            const restore = await mongoose.createConnection(process.env.MONGO_URI).asPromise();
            // upsert: depending on the platform the memory server may or may not have kept the data
            for (const doc of snapshot) {
                await restore.collection('users').replaceOne({ _id: doc._id }, doc, { upsert: true });
            }
            await restore.close();
        }
        tg.clear();
        const after = await sendUpdate('/today', { chatId: 42 });
        assert.equal(after.status, 200);
        assert.equal(lastText(), "Today's Total Expenses: ₹120.00", 'reconnects and loads the config');
        assert.equal(mongoose.connection.readyState, 1);
    });

    await t.test('duplicate Telegram deliveries are ignored across instances (Mongo-backed idempotency)', async () => {
        fakeAI.setScript([{ calls: [{ name: 'logExpense', args: { is_error: false, error_message: '', amount: 30, category: 'Food & Dining', subcategory: '', description: 'tea', merchant: '', payment_method: 'UPI', need_want: 'Want', date: formatISTDate() } }] }, {}]);
        tg.clear();
        const before = fakeSheets.rows(SHEET, getMonthSheetName()).length;
        await sendUpdate('30 tea', { chatId: 42, updateId: 777001 });
        middleware._resetMiddlewareState(); // a different serverless instance has an empty memory cache
        const second = await sendUpdate('30 tea', { chatId: 42, updateId: 777001 });
        assert.equal(second.body, 'Ignored: Already processed');
        assert.equal(fakeSheets.rows(SHEET, getMonthSheetName()).length, before + 1, 'logged exactly once');
        assert.equal(tg.texts().filter(t => t.includes('Added Expense')).length, 1);
        assert.ok(tg.sent.some(s => s.method === 'sendChatAction'), 'typing indicator shown');
    });

    await t.test('legacy username-keyed users still resolve; regex metacharacters are escaped', async () => {
        await User.create({ chatId: 900, username: 'legacy.user', spreadsheetId: SHEET });
        tg.clear();
        await sendUpdate('/month', { chatId: 901, username: 'Legacy.User' });
        assert.equal(lastText(), "This Month's Total Expenses: ₹150.00");
        tg.clear();
        await sendUpdate('/month', { chatId: 902, username: 'legacyXuser' });
        assert.match(lastText(), /haven't set up/);
    });

    await t.test('unexpected handler errors still return 200 and tell the user', async () => {
        const orig = User.findOneAndUpdate;
        User.findOneAndUpdate = function (filter, update, opts) {
            if (update && update.spreadsheetId) throw new Error('boom');
            return orig.call(this, filter, update, opts);
        };
        try {
            tg.clear();
            const r = await sendUpdate(`/expensesheet ${SHEET_URL}`, { chatId: 43 });
            assert.equal(r.status, 200);
            assert.match(lastText(), /Something went wrong/);
        } finally {
            User.findOneAndUpdate = orig;
        }
    });

    await t.test('dashboard: link works, bad dates rejected, forged & revoked tokens rejected', async () => {
        tg.clear();
        await sendUpdate('/dashboard', { chatId: 42 });
        const link = lastText().match(/\?token=([^\s<]+)/);
        assert.ok(link, 'magic link sent');
        const token = link[1];
        const api = (tok, qs = '') => realFetch(`${base}/api/dashboard/data${qs}`, { headers: tok ? { Authorization: `Bearer ${tok}` } : {} });

        let res = await api(token);
        assert.equal(res.status, 200);
        assert.equal((await res.json())[0].Amount, 120);
        assert.equal((await api(token, '?start=2026-01-01&end=2026-12-31')).status, 200);
        assert.equal((await api(token, '?start=bad&end=2026-12-31')).status, 400);
        assert.equal((await api(null)).status, 401);

        const forged = jwt.sign({ spreadsheetId: 'someone-elses-sheet', username: 'x' }, 'super-secret-demo-key', { expiresIn: '7d' });
        assert.equal((await api(forged)).status, 403, 'old hardcoded default secret no longer accepted');

        const legacyShape = jwt.sign({ spreadsheetId: SHEET, username: 'alice' }, app.getJwtSecret(), { expiresIn: '7d' });
        assert.equal((await api(legacyShape)).status, 200, 'tokens without chatId (old format) still work with the real secret');

        await sendUpdate('/revoke', { chatId: 42 });
        assert.match(lastText(), /signed out/);
        assert.equal((await api(token)).status, 403, 'revoked');
    });

    await t.test('non-text and edited messages are ignored with 200', async () => {
        let r = await sendUpdate(null, { message: { message_id: 1, chat: { id: 42 }, from: { username: 'alice' }, sticker: {} } });
        assert.equal(r.status, 200);
        const res = await realFetch(`${base}/telegram/webhook`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'test-webhook-secret' },
            body: JSON.stringify({ update_id: 1, edited_message: { text: 'x', chat: { id: 1 } } })
        });
        assert.equal(res.status, 200);
    });

    await t.test('HTML rejected by Telegram falls back to plain text', async () => {
        tg.clear();
        tg.state.failNextWith400 = 1;
        await sendUpdate('/today', { chatId: 42 });
        const msgs = tg.messages();
        assert.equal(msgs.length, 2);
        assert.equal(msgs[1].parse_mode, undefined);
        assert.equal(msgs[1].text, "Today's Total Expenses: ₹150.00");
    });

    await t.test('WhatsApp webhook: open when no secret configured, enforced when configured', async () => {
        const post = (headers = {}) => realFetch(`${base}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ data: { type: 'image' } }) });
        assert.equal((await post()).status, 200);
        process.env.WHATSAPP_WEBHOOK_SECRET = 'wa-secret';
        try {
            assert.equal((await post()).status, 403);
            assert.equal((await post({ 'x-webhook-secret': 'wa-secret' })).status, 200);
        } finally {
            process.env.WHATSAPP_WEBHOOK_SECRET = '';
        }
    });

    await t.test('without MONGO_URI (local dev) the .env per-username fallback still works', async () => {
        const saved = process.env.MONGO_URI;
        process.env.MONGO_URI = '';
        process.env.Bob_SPREADSHEET_ID = SHEET;
        try {
            tg.clear();
            await sendUpdate('/today', { chatId: 77, username: 'bob' });
            assert.equal(lastText(), "Today's Total Expenses: ₹150.00");
        } finally {
            process.env.MONGO_URI = saved;
            delete process.env.Bob_SPREADSHEET_ID;
        }
    });

    await t.test('receipt: photo -> buttons (people, items, review) -> log my share, over HTTP + MongoDB', async () => {
        resetSheets();
        const monthRows = () => fakeSheets.rows(SHEET, getMonthSheetName());
        const receiptJson = JSON.stringify({
            is_receipt: true, merchant: 'Cafe Blue', date: '', category: 'Food & Dining', need_want: 'Want',
            items: [{ name: 'Paneer Tikka', quantity: 1, amount: 300 }, { name: 'Naan', quantity: 2, amount: 100 },
                { name: 'Pizza', quantity: 1, amount: 400 }, { name: 'Coke', quantity: 3, amount: 150 }, { name: 'Brownie', quantity: 1, amount: 50 }],
            tax_and_charges: 100, discount: 0, total: 1100
        });
        const photo = (caption) => ({ message_id: 1, chat: { id: 42 }, from: { username: 'alice' }, caption,
            photo: [{ file_id: 'small', file_size: 100 }, { file_id: 'big', file_size: 5000 }] });
        const pending = () => mongoose.connection.db.collection('pendingreceipts').findOne({ _id: 42 });
        async function tap(label) {
            const c = tg.lastCard();
            const b = c.buttons.find(x => x.text.includes(label));
            assert.ok(b, `button "${label}" not in [${c.buttons.map(x => x.text).join(' | ')}]`);
            const res = await realFetch(`${base}/telegram/webhook`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'test-webhook-secret' },
                body: JSON.stringify({ update_id: ++nextUpdate, callback_query: { id: `cq${nextUpdate}`, data: b.data,
                    from: { id: 42, username: 'alice' }, message: { message_id: c.id, chat: { id: 42 }, from: { is_bot: true } } } })
            });
            assert.equal(res.status, 200);
        }

        fakeAI.setScript([{ text: receiptJson }]);
        tg.clear();
        let r = await sendUpdate(null, { message: photo() });
        assert.equal(r.status, 200);
        assert.ok(tg.sent.some(s => s.method === 'getFile' && s.body.file_id === 'big'), 'downloads the largest photo');
        assert.match(fakeAI.requests[0].contents[0].parts[0].inlineData.data, /^[A-Za-z0-9+/=]+$/);
        assert.match(tg.lastCard().text, /^🧾 <b>Receipt – Cafe Blue<\/b>/);
        assert.ok(await pending(), 'stored in MongoDB');

        // a normal expense while the receipt is open: AI says "not a split", then the expense AI logs it
        fakeAI.setScript([{ text: JSON.stringify({ is_split: false, assignments: [] }) }, { calls: [{ name: 'logExpense', args: { is_error: false, error_message: '', amount: 50, category: 'Food & Dining', subcategory: '', description: 'tea', merchant: '', payment_method: 'UPI', need_want: 'Want', date: formatISTDate() } }] }]);
        await sendUpdate('50 tea', { chatId: 42 });
        assert.match(lastText(), /Added Expense: ₹50/);
        assert.equal(monthRows().length, 3);

        const db = mongoose.connection.db;
        const processedBefore = await db.collection('processedupdates').countDocuments();
        const userBefore = await User.findOne({ chatId: 42 }).lean();
        await tap('Split by item');
        assert.equal(await db.collection('processedupdates').countDocuments(), processedBefore, 'taps skip the dedupe write');
        assert.equal((await User.findOne({ chatId: 42 }).lean()).messageCount, userBefore.messageCount, 'taps skip the user update');
        await tap('Add person');
        middleware._resetMiddlewareState(); // later taps may land on another serverless instance
        await sendUpdate('Rahul, priya', { chatId: 42 });
        assert.match(tg.lastCard().text, /Who shared this bill/);
        await tap('Continue');
        // Another instance changes the receipt behind this instance's cache: the next tap must
        // notice (revision check), re-read MongoDB and apply on top of the newer version.
        await db.collection('pendingreceipts').updateOne({ _id: 42 }, { $set: { 'receipt.session.assign.4': 1 }, $inc: { 'receipt.session.rev': 1 } });
        await tap('Only me');      // 1
        assert.equal((await pending()).receipt.session.assign[4], 1, 'other instance\'s change kept');
        await tap('Next');
        await tap('✅ Priya');     // 2: me + rahul
        await tap('Next');
        await tap('✅ You');       // 3: rahul + priya
        await tap('Next');
        await tap('Next');         // 4: everyone
        await tap('Only me');      // 5
        await tap('Review');
        const review = tg.lastCard().text;
        assert.match(review, /Your share: ₹495\.00/);
        assert.match(review, /Rahul: <b>₹330\.00<\/b>/);
        assert.match(review, /Priya: <b>₹275\.00<\/b>/);
        assert.equal(monthRows().length, 3, 'not logged before confirming');

        await tap('Log my share');
        assert.equal(monthRows().length, 4);
        assert.equal(monthRows().at(-1)[1], 495);
        assert.match(tg.lastCard().text, /^✅ Logged your share of ₹495\.00/);
        assert.equal((await pending()).receipt.session.stage, 'done', 'kept (for Undo) but closed');
        assert.deepEqual((await User.findOne({ chatId: 42 })).friends, ['Rahul', 'Priya']);

        await tap('Undo');
        assert.equal(monthRows().length, 3);
        assert.match(tg.lastCard().text, /^↩️ Removed your ₹495\.00 share/);
        await tap('Cancel');
        assert.equal(await pending(), null);

        // next bill: remembered friends + typed split as the caption -> straight to review
        fakeAI.setScript([{ text: receiptJson }]);
        await sendUpdate(null, { message: photo('1-5 me and rahul') });
        assert.match(tg.lastCard().text, /Your share: ₹550\.00/);
        assert.ok(tg.lastCard().buttons.some(b => b.text.startsWith('👥 People')));
        await tap('Log my share');
        assert.equal(monthRows().at(-1)[1], 550);

        // /cancel with nothing open
        await sendUpdate('/cancel', { chatId: 42 });
        assert.match(lastText(), /no open receipt/);
    });

    await t.test('button taps are not rate limited and stale buttons are answered', async () => {
        const res = await realFetch(`${base}/telegram/webhook`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'test-webhook-secret' },
            body: JSON.stringify({ update_id: ++nextUpdate, callback_query: { id: 'old', data: 'r:deadbeef:nx:0', from: { id: 42 }, message: { message_id: 5, chat: { id: 42 } } } })
        });
        assert.equal(res.status, 200);
        assert.match(tg.toasts().at(-1), /This receipt is closed/);
    });

    await t.test('receipt photo from a user without an expense sheet is not processed', async () => {
        tg.clear();
        await sendUpdate(null, { message: { message_id: 3, chat: { id: 5 }, from: { username: 'nobody' }, photo: [{ file_id: 'p' }] } });
        assert.match(lastText(), /haven't set up/);
        assert.ok(!tg.sent.some(s => s.method === 'getFile'));
    });

    await t.test('health endpoint', async () => {
        const res = await realFetch(`${base}/health`);
        assert.equal((await res.json()).status, 'ok');
    });
});
