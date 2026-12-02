// Button-driven bill splitting (lib/receiptFlow.js), run without MongoDB (in-memory store),
// with fake Sheets, fake AI and a stubbed Telegram API.
const { fakeSheets } = require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeGenAI, installTelegramStub } = require('./helpers/stubs');
const gemini = require('../lib/gemini');
const { setSheetsClient } = require('../lib/sheets');
const { EXPENSE_HEADERS } = require('../lib/expenses');
const { getMonthSheetName } = require('../lib/time');
const r = require('../lib/receipts');
const flow = require('../lib/receiptFlow');

const fake = createFakeGenAI();
gemini.setGenAIClientFactory(fake.factory);
const tg = installTelegramStub();
test.after(() => tg.restore());

const CHAT = 55;
const SHEET = 'sheet-flow';
const RECEIPT_JSON = JSON.stringify({
    is_receipt: true, merchant: 'Cafe Blue', date: '', category: 'Food & Dining', need_want: 'Want',
    items: [{ name: 'Paneer Tikka', quantity: 1, amount: 300 }, { name: 'Naan', quantity: 2, amount: 100 },
        { name: 'Pizza', quantity: 1, amount: 400 }, { name: 'Coke', quantity: 3, amount: 150 }, { name: 'Brownie', quantity: 1, amount: 50 }],
    tax_and_charges: 100, discount: 0, total: 1100
});
const rows = () => fakeSheets.rows(SHEET, getMonthSheetName());
const replies = [];
let cqId = 0;

function ctxFor(extra = {}) {
    return { chatId: CHAT, spreadsheetId: SHEET, command: null, text: '', reply: async (m) => { replies.push(m); }, ...extra };
}

async function photo(caption) {
    fake.setScript([{ text: RECEIPT_JSON }, ...(caption ? [] : [])]);
    await flow.handleReceiptPhoto(ctxFor({ caption }), { fileId: 'f', mimeType: 'image/jpeg', fileSize: 10 });
}

function card() {
    const c = tg.lastCard();
    assert.ok(c, 'a card with buttons was shown');
    return c;
}

function findButton(label, c = card()) {
    const b = c.buttons.find(x => x.text === label || x.text.includes(label));
    assert.ok(b, `button "${label}" not in [${c.buttons.map(x => x.text).join(' | ')}]`);
    return b;
}

async function tap(label, c = card()) {
    const b = findButton(label, c);
    await flow.handleReceiptCallback(ctxFor({ callbackQuery: { id: `cq${++cqId}`, data: b.data, message: { message_id: c.id } } }));
}

async function type(text, extra = {}) {
    return flow.handleReceiptText(ctxFor({ text, ...extra }));
}

function reset() {
    fakeSheets.reset();
    setSheetsClient(fakeSheets);
    fakeSheets.createBook(SHEET, { [getMonthSheetName()]: [EXPENSE_HEADERS] });
    r._memoryStore.clear();
    flow._memoryFriends.clear();
    tg.clear();
    replies.length = 0;
}

test('photo -> choose card with the items and four choices', async () => {
    reset();
    await photo();
    const c = card();
    assert.match(c.text, /^🧾 <b>Receipt – Cafe Blue<\/b>/);
    assert.match(c.text, /5\. Brownie – ₹50\.00/);
    assert.match(c.text, /Tax &amp; charges: ₹100\.00/);
    assert.match(c.text, /<b>Total: ₹1100\.00<\/b>/);
    assert.deepEqual(c.buttons.map(b => b.text), ['🧮 Split by item', '➗ Split equally', '🙋 All mine', '✖ Cancel']);
    assert.ok(c.buttons.every(b => Buffer.byteLength(b.data) <= 64), 'Telegram limit: callback_data <= 64 bytes');
});

test('split by item with buttons: add people, tap through items, review, log, undo', async () => {
    reset();
    await photo();
    await tap('Split by item');
    let c = card();
    assert.match(c.text, /^👥 <b>Who shared this bill\?<\/b>/);
    assert.match(c.text, /Add person/);

    // Continue with only "You" is refused
    await tap('Continue');
    assert.match(tg.toasts().at(-1), /Select at least one other person/);

    // ➕ Add person -> force-reply prompt -> typed names
    await tap('Add person');
    const prompt = tg.messages().at(-1);
    assert.match(prompt.text, /Type the name\(s\)/);
    assert.equal(prompt.reply_markup.force_reply, true);
    assert.equal(await type('rahul, Priya'), true);
    c = card();
    assert.deepEqual(c.buttons.slice(0, 3).map(b => b.text), ['✅ You', '✅ Rahul', '✅ Priya']);

    await tap('Continue');
    c = card();
    assert.match(c.text, /Item 1 of 5/);
    assert.match(c.text, /Shared by: You, Rahul, Priya \(₹100\.00 each\)/, 'everyone is preselected');

    await tap('Only me');                       // 1: me
    assert.match(card().text, /Only: You/);
    await tap('Next');
    await tap('✅ Priya');                       // 2: me + rahul
    assert.match(card().text, /Shared by: You, Rahul \(₹50\.00 each\)/);
    await tap('Next');
    await tap('✅ You');                         // 3: rahul + priya
    await tap('Next');
    await tap('Next');                          // 4: everyone (default)
    await tap('Only me');                       // 5: me
    await tap('Review');

    c = card();
    assert.match(c.text, /<b>Your share: ₹495\.00<\/b>/);
    assert.match(c.text, /Rahul: <b>₹330\.00<\/b>/);
    assert.match(c.text, /Priya: <b>₹275\.00<\/b>/);
    assert.equal(rows().length, 1, 'nothing written before confirming');

    const reviewCard = card();
    await tap('Log my share (₹495.00)');
    assert.equal(rows().length, 2);
    assert.deepEqual(rows()[1].slice(1, 6), [495, 'Food & Dining', 'Split bill', 'Cafe Blue', 'My share of Cafe Blue (bill ₹1100.00, split with Rahul, Priya)']);
    c = card();
    assert.match(c.text, /^✅ Logged your share of ₹495\.00/);
    assert.deepEqual(c.buttons.map(b => b.text), ['↩️ Undo']);

    // A second tap on the old "Log" button (double tap / slow network) does not log twice
    await tap('Log my share', reviewCard);
    assert.equal(rows().length, 2);

    // friends are remembered for the next bill
    assert.deepEqual(flow._memoryFriends.get(CHAT), ['Rahul', 'Priya']);

    // the receipt no longer captures typed text
    fake.setScript([]);
    assert.equal(await type('1 me 2 all'), false);

    await tap('Undo');
    assert.equal(rows().length, 1, 'row removed');
    c = card();
    assert.match(c.text, /^↩️ Removed your ₹495\.00 share/);
    assert.ok(findButton('Log my share', c));
});

test('split equally with remembered friends', async () => {
    reset();
    flow._memoryFriends.set(CHAT, ['Rahul', 'Priya']);
    await photo();
    await tap('Split equally');
    let c = card();
    assert.deepEqual(c.buttons.slice(0, 3).map(b => b.text), ['✅ You', '⬜ Rahul', '⬜ Priya']);
    await tap('⬜ Rahul');
    await tap('Continue');
    c = card();
    assert.match(c.text, /Your share: ₹550\.00/);
    assert.match(c.text, /Rahul: <b>₹550\.00<\/b>/);
    assert.doesNotMatch(c.text, /Priya/);
    await tap('Log my share');
    assert.equal(rows()[1][1], 550);
    assert.deepEqual(flow._memoryFriends.get(CHAT), ['Rahul', 'Priya'], 'most recent first, no duplicates');
});

test('All mine -> review of the whole bill -> log', async () => {
    reset();
    await photo();
    await tap('All mine');
    assert.match(card().text, /Your share: ₹1100\.00/);
    await tap('Log my share (₹1100.00)');
    assert.equal(rows()[1][1], 1100);
});

test('typing the split jumps straight to review (nothing logged until confirmed)', async () => {
    reset();
    await photo();
    fake.setScript([]);
    assert.equal(await type('1 - me 2 - me and rahul 3- rahul and priya 4 all 5 me'), true);
    assert.equal(fake.requests.length, 0, 'read by the parser, no AI call');
    const c = card();
    assert.match(c.text, /Your share: ₹495\.00/);
    assert.equal(rows().length, 1);
    await tap('Log my share');
    assert.equal(rows()[1][1], 495);
});

test('split as the photo caption -> review in one step', async () => {
    reset();
    await photo('1,5 me 2-4 all except rahul, 3 rahul');
    // "2-4 all except rahul" with only you + rahul named leaves 2 and 4 to you; 3 is then you + rahul
    const c = card();
    assert.match(c.text, /^🧾 <b>Bill split – Cafe Blue<\/b>/);
    assert.ok(findButton('Log my share', c));
});

test('typed split missing items -> item card at the first missing one', async () => {
    reset();
    await photo();
    fake.setScript([{ text: JSON.stringify({ is_split: true, assignments: [{ item: 1, people: ['me'] }, { item: 2, people: ['me', 'rahul'] }] }) }]);
    assert.equal(await type('1 me 2 me and rahul'), true);
    const c = card();
    assert.match(c.text, /Who had these\?[\s\S]*3\. Pizza\n4\. Coke\n5\. Brownie/);
    assert.match(c.text, /Item 3 of 5/);
});

test('item card extras: Same as previous, Rest: everyone, deselecting the last person', async () => {
    reset();
    flow._memoryFriends.set(CHAT, ['Rahul']);
    await photo();
    await tap('Split by item');
    await tap('⬜ Rahul');
    await tap('Continue');
    await tap('✅ You');                         // 1: rahul only
    assert.match(card().text, /Only: Rahul/);
    const z = findButton('✅ Rahul');
    assert.equal(z.data.split(':')[2], 'z', 'last person cannot be removed');
    await tap('✅ Rahul');
    assert.match(tg.toasts().at(-1), /At least one person/);
    await tap('Next');
    await tap('Same as previous');              // 2: rahul only
    assert.match(card().text, /Only: Rahul/);
    await tap('Rest: everyone');                // 3-5: everyone
    const c = card();
    assert.match(c.text, /1\. Paneer Tikka ₹300\.00 → Rahul\n2\. Naan ₹100\.00 → Rahul\n3\. Pizza ₹400\.00 → you, Rahul/);
});

test('Back navigation and People from review', async () => {
    reset();
    flow._memoryFriends.set(CHAT, ['Rahul']);
    await photo();
    await tap('Split by item');
    await tap('Back');
    assert.match(card().text, /^🧾 <b>Receipt/, 'back to choose');
    await tap('Split by item');
    await tap('⬜ Rahul');
    await tap('Continue');
    await tap('Back');
    assert.match(card().text, /Who shared this bill/, 'back from item 1 to people');
    await tap('Continue');
    await tap('Rest: everyone');
    await tap('People');
    assert.match(card().text, /Who shared this bill/);
});

test('Cancel discards; old cards are retired; stale buttons say closed', async () => {
    reset();
    await photo();
    const first = card();
    await photo(); // a new bill replaces the open one
    assert.ok(tg.sent.some(s => s.method === 'editMessageReplyMarkup' && s.body.message_id === first.id), 'old card buttons removed');
    await tap('Split by item', first);
    assert.match(tg.toasts().at(-1), /This receipt is closed/);

    await tap('Cancel');
    assert.match(card().text, /Receipt discarded/);
    assert.equal(await r.getPendingReceipt(CHAT), null);
});

test('quick taps on a card that has not refreshed yet combine instead of undoing each other', async () => {
    reset();
    flow._memoryFriends.set(CHAT, ['Rahul', 'Priya', 'Aman']);
    await photo();
    await tap('Split by item');
    const people = card();
    // three taps on the same (stale) people card
    await tap('⬜ Rahul', people);
    await tap('⬜ Priya', people);
    await tap('⬜ Aman', people);
    assert.deepEqual(card().buttons.slice(0, 4).map(b => b.text), ['✅ You', '✅ Rahul', '✅ Priya', '✅ Aman']);
    await tap('Continue');
    const item = card();
    await tap('✅ Rahul', item);
    await tap('✅ Priya', item);
    await tap('✅ Aman', item);
    assert.match(card().text, /Only: You/, 'all three removals applied');
    // removing the last person from a stale card is refused at apply time
    await tap('✅ You', item);
    assert.match(card().text, /Only: You/);
});

test('parallel taps on different items both stick (optimistic concurrency)', async () => {
    reset();
    flow._memoryFriends.set(CHAT, ['Rahul']);
    await photo();
    await tap('Split by item');
    await tap('⬜ Rahul');
    await tap('Continue');
    const stored = await r.loadReceipt(CHAT);
    const sid = stored.session.sid;
    // Rahul is person 1 (bit 2): item 0 -> rahul only, item 1 -> me only, sent at the same time
    await Promise.all([
        flow.handleReceiptCallback(ctxFor({ callbackQuery: { id: 'p1', data: `r:${sid}:a:0:2`, message: { message_id: 1 } } })),
        flow.handleReceiptCallback(ctxFor({ callbackQuery: { id: 'p2', data: `r:${sid}:a:1:1`, message: { message_id: 1 } } }))
    ]);
    const after = await r.loadReceipt(CHAT);
    assert.deepEqual(after.session.assign.slice(0, 2), [2, 1]);
});

test('double "Log my share" taps at the same moment log once', async () => {
    reset();
    await photo();
    await tap('All mine');
    const c = card();
    const b = findButton('Log my share', c);
    await Promise.all([1, 2].map(i => flow.handleReceiptCallback(ctxFor({ callbackQuery: { id: `d${i}`, data: b.data, message: { message_id: c.id } } }))));
    assert.equal(rows().length, 2);
});

test('a failed sheet write keeps the review open and says why', async () => {
    reset();
    await photo();
    await tap('All mine');
    fakeSheets.failures['values.append'] = 1;
    await tap('Log my share');
    const c = card();
    assert.match(c.text, /⚠️ Not logged: Couldn't save/);
    assert.ok(findButton('Log my share', c), 'can retry');
    await tap('Log my share');
    assert.equal(rows().length, 2);
});

// ---- typed text while a receipt is open: expenses vs splits ----

test('normal expenses while a receipt is open still go to the expense AI', async () => {
    reset();
    await photo();
    const notSplit = { text: JSON.stringify({ is_split: false, assignments: [] }) };
    fake.setScript([notSplit, notSplit]);
    assert.equal(await type('50 tea'), false);
    assert.equal(await type('spent 200 on lunch'), false);
    assert.ok(await r.getPendingReceipt(CHAT), 'still open');
});

test('AI says "not a split" for a message about splitting -> asks again explicitly', async () => {
    reset();
    await photo();
    fake.setScript([
        { text: JSON.stringify({ is_split: false, assignments: [] }) },
        { text: JSON.stringify({ is_split: true, assignments: [1, 2, 3, 4, 5].map(i => ({ item: i, people: ['me', 'Rahul'] })) }) }
    ]);
    assert.equal(await type('split the whole bill equally between me and rahul'), true);
    assert.match(fake.requests[1].contents[0].parts[0].text, /This message IS the user's split/);
    assert.match(card().text, /Your share: ₹550\.00/);
});

test('a split-sounding message the AI cannot map is never logged as an expense', async () => {
    reset();
    await photo();
    const no = { text: JSON.stringify({ is_split: false, assignments: [] }) };
    fake.setScript([no, no]);
    assert.equal(await type('we will share this bill later'), true);
    assert.match(replies.at(-1), /couldn't work out who had which item/);
});

test('an old receipt (over 6h) does not send every message to the AI', async () => {
    reset();
    await photo();
    const entry = r._memoryStore.get(CHAT);
    entry.at = Date.now() - 7 * 60 * 60 * 1000;
    fake.setScript([]);
    assert.equal(await type('here is the split: rahul had pizza'), false);
    assert.equal(fake.requests.length, 0);
});

test('AI outage: split-looking text gets an error, other text goes on', async () => {
    reset();
    await photo();
    const busy = Object.assign(new Error('UNAVAILABLE'), { status: 503 });
    fake.setScript(Array(12).fill(busy));
    assert.equal(await type('pizza for everyone'), true);
    assert.match(replies.at(-1), /busy[\s\S]*receipt is still open/);
    fake.setScript(Array(12).fill(busy));
    assert.equal(await type('spent 200 on lunch'), false);
});

test('no open receipt: typed text is not touched; replying to an old card says it is closed', async () => {
    reset();
    fake.setScript([]);
    assert.equal(await type('1 me 2 all'), false);
    assert.equal(await type('anything', { replyTo: { from: { is_bot: true }, text: '🧾 Receipt – X' } }), true);
    assert.match(replies.at(-1), /no longer open/);
});

test('/cancel', async () => {
    reset();
    await photo();
    await flow.cancelPendingReceipt(ctxFor());
    assert.match(replies.at(-1), /Receipt discarded/);
    await flow.cancelPendingReceipt(ctxFor());
    assert.match(replies.at(-1), /no open receipt/);
});

test('parseNames', () => {
    assert.deepEqual(flow.parseNames('rahul, priya and aman'), ['Rahul', 'Priya', 'Aman']);
    assert.deepEqual(flow.parseNames('me, Rahul Sharma'), ['Rahul Sharma']);
});
