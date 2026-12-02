const { fakeSheets } = require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeGenAI, installTelegramStub } = require('./helpers/stubs');
const gemini = require('../lib/gemini');
const { setSheetsClient } = require('../lib/sheets');
const { EXPENSE_HEADERS } = require('../lib/expenses');
const { getMonthSheetName, formatISTDate } = require('../lib/time');
const { toOpenAIMessages } = require('../lib/openaiCompat');
const r = require('../lib/receipts');

const fake = createFakeGenAI();
gemini.setGenAIClientFactory(fake.factory);
const tg = installTelegramStub(); // no real Telegram calls (typing indicator)
test.after(() => tg.restore());

const RECEIPT = {
    merchant: 'Cafe Blue', date: '', total: 1100, category: 'Food & Dining', need_want: 'Want',
    items: [
        { name: 'Paneer Tikka', quantity: 1, amount: 300 },
        { name: 'Naan', quantity: 2, amount: 100 },
        { name: 'Pizza', quantity: 1, amount: 400 },
        { name: 'Coke', quantity: 3, amount: 150 },
        { name: 'Brownie', quantity: 1, amount: 50 }
    ]
};

const keysOf = (people) => people.map(p => p.key).sort();

function split(text, receipt = RECEIPT) {
    const parsed = r.parseSplitText(text, receipt.items.length);
    assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
    const resolved = r.resolveAssignments(parsed.assignments, receipt.items.length);
    assert.deepEqual(resolved.unassigned, []);
    const result = r.computeSplit(receipt, resolved.perItem);
    return Object.fromEntries(result.shares.map(s => [s.key, s.amount]));
}

test("parses the user's exact example message", () => {
    const parsed = r.parseSplitText('1 - me 2 - me and tarush 3- tarush and nimish 4 all 5 me', 5);
    assert.equal(parsed.ok, true);
    const { perItem, everyone, unassigned } = r.resolveAssignments(parsed.assignments, 5);
    assert.deepEqual(unassigned, []);
    assert.deepEqual(keysOf(perItem[0]), ['me']);
    assert.deepEqual(keysOf(perItem[1]), ['me', 'tarush']);
    assert.deepEqual(keysOf(perItem[2]), ['nimish', 'tarush']);
    assert.deepEqual(keysOf(perItem[3]), ['me', 'nimish', 'tarush'], '"all" = everyone named anywhere plus you');
    assert.deepEqual(keysOf(perItem[4]), ['me']);
    assert.deepEqual(everyone.map(p => p.name), ['You', 'Tarush', 'Nimish']);
});

test('split maths: items shared equally, tax shared in proportion, sums to the bill', () => {
    // items 1000, total 1100 -> every item costs 10% more
    assert.deepEqual(split('1 - me 2 - me and tarush 3- tarush and nimish 4 all 5 me'), { me: 495, tarush: 330, nimish: 275 });
});

test('other ways of writing the split', () => {
    const expected = { me: 495, tarush: 330, nimish: 275 };
    assert.deepEqual(split('1,5 me\n2 me & tarush\n3: Tarush, Nimish\n4 everyone'), expected);
    assert.deepEqual(split('item 1 me; item 2 me+tarush; item 3 tarush/nimish; item 4 all; rest me'), expected);
    assert.deepEqual(split('3 tarush nimish, 2 me tarush, 4 all, rest is mine'), expected);
    assert.deepEqual(split('1-5 me'), { me: 1100 });
    assert.deepEqual(split('1 to 5 all'), { me: 1100 }, '"all" with nobody else named is just you');
    assert.deepEqual(split('1 me 2 me 3 me 4 me 5 TARUSH'), { me: 1045, tarush: 55 });
});

test('the same item named twice is shared by both', () => {
    assert.deepEqual(split('1 me, 1 tarush, rest me'), { me: 935, tarush: 165 });
});

test('rounding never loses or invents a paisa', () => {
    const receipt = { total: 100, items: [{ name: 'a', amount: 33.33 }, { name: 'b', amount: 33.33 }, { name: 'c', amount: 33.34 }] };
    const parsed = r.parseSplitText('1 all 2 a b 3 c me', 3);
    const res = r.computeSplit(receipt, r.resolveAssignments(parsed.assignments, 3).perItem);
    assert.equal(res.shares.reduce((s, x) => s + x.paise, 0), 10000);
    const odd = r.computeSplit({ total: 10, items: [{ amount: 10 }] }, [[{ key: 'me' }, { key: 'x' }, { key: 'y' }]]);
    assert.deepEqual(odd.shares.map(s => s.paise).sort(), [333, 333, 334]);
});

test('discounts reduce everyone in proportion', () => {
    const receipt = { total: 450, items: [{ name: 'a', amount: 300 }, { name: 'b', amount: 200 }] };
    assert.deepEqual(split('1 me 2 tarush', receipt), { me: 270, tarush: 180 });
});

test('incomplete or invalid splits are reported, not guessed', () => {
    const partial = r.parseSplitText('1 me 2 tarush', 5);
    assert.equal(partial.ok, true);
    assert.deepEqual(r.resolveAssignments(partial.assignments, 5).unassigned, [3, 4, 5]);
    assert.match(r.parseSplitText('9 me', 5).errors[0], /no item 9/);
    assert.match(r.parseSplitText('1 me 2', 5).errors[0], /Who had item 2/);
    assert.equal(r.parseSplitText('me: 1, 2 tarush: 3', 5).ok, false, 'names-first goes to the AI fallback');
    assert.equal(r.parseSplitText('hello there', 5).ok, false);
});

test('normal expenses are not mistaken for a split', () => {
    assert.equal(r.parseSplitText('50 tea', 5).ok, false, 'item 50 does not exist');
    const p = r.parseSplitText('2 samosa 3 chai', 5);
    assert.ok(p.ok && !p.mentionsKeyword, 'parses but without me/all, so it is only taken as a reply');
});

test('normalizeReceipt validates and repairs the model output', () => {
    const { receipt } = r.normalizeReceipt({
        is_receipt: true, merchant: 'Cafe **Blue**', date: '2026-11-31',
        items: [{ name: 'Tea', quantity: 2, amount: '1,200.50' }, { name: 'Bad', amount: 'x' }, { name: 'Free', amount: 0 }],
        tax_and_charges: 60, discount: -10, total: 99999, category: 'Nope', need_want: 'Need'
    });
    assert.equal(receipt.items.length, 1);
    assert.equal(receipt.items[0].amount, 1200.5);
    assert.equal(receipt.total, 1250.5, 'misread total rebuilt from items + charges - discount');
    assert.equal(receipt.date, '', 'impossible date dropped');
    assert.equal(receipt.merchant, 'Cafe Blue');
    assert.equal(receipt.category, 'Food & Dining');
    assert.match(r.normalizeReceipt({ is_receipt: false, items: [] }).error, /doesn't look like a bill/);
});

test('extractReceipt sends the image to the model and parses JSON (even inside ``` fences)', async () => {
    fake.setScript([{ text: '```json\n' + JSON.stringify({ is_receipt: true, merchant: 'X', items: [{ name: 'Tea', amount: 20 }], total: 21 }) + '\n```' }]);
    const out = await r.extractReceipt(Buffer.from('img'), 'image/png');
    assert.equal(out.receipt.total, 21);
    const req = fake.requests[0];
    assert.equal(req.contents[0].parts[0].inlineData.mimeType, 'image/png');
    assert.equal(req.contents[0].parts[0].inlineData.data, Buffer.from('img').toString('base64'));
    assert.equal(req.config.responseMimeType, 'application/json');
    assert.ok(req.config.responseSchema.properties.items);
});

test('extractReceipt: unusable model output and outages give friendly errors', async () => {
    fake.setScript([{ text: 'sorry I cannot' }]);
    assert.match((await r.extractReceipt(Buffer.from('i'))).error, /couldn't read/i);
    const busy = Object.assign(new Error('UNAVAILABLE'), { status: 503 });
    fake.setScript([busy, busy, busy, busy, busy, busy]);
    assert.match((await r.extractReceipt(Buffer.from('i'))).error, /busy/);
});

test('AI fallback interprets free-form splits', async () => {
    fake.setScript([{ text: JSON.stringify({ assignments: [{ item: 1, people: ['me'] }, { item: 2, people: ['Tarush', 'me'] }, { item: 9, people: ['x'] }, { item: 3, people: ['all'] }] }) }]);
    const parsed = await r.parseSplitWithAI('paneer was mine, naan with tarush, pizza for everyone', RECEIPT.items.slice(0, 3));
    assert.equal(parsed.ok, true);
    const { perItem, unassigned } = r.resolveAssignments(parsed.assignments, 3);
    assert.deepEqual(unassigned, []);
    assert.deepEqual(keysOf(perItem[2]), ['me', 'tarush']);
    assert.match(fake.requests[0].contents[0].parts[0].text, /1\. Paneer Tikka – 300/);
});

test('OpenAI-compatible fallback providers receive the image as an image_url part', () => {
    const msgs = toOpenAIMessages([{ role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'QUJD' } }, { text: 'read it' }] }], 'sys');
    assert.deepEqual(msgs[1], { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } }, { type: 'text', text: 'read it' }] });
    assert.deepEqual(toOpenAIMessages([{ role: 'user', parts: [{ text: 'hi' }] }])[0], { role: 'user', content: 'hi' }, 'text-only unchanged');
});

test('pickReceiptFile chooses the largest photo or an image/PDF document', () => {
    assert.equal(r.pickReceiptFile({ photo: [{ file_id: 's', file_size: 10 }, { file_id: 'l', file_size: 900 }, { file_id: 'm', file_size: 90 }] }).fileId, 'l');
    assert.equal(r.pickReceiptFile({ document: { file_id: 'd', mime_type: 'application/pdf' } }).mimeType, 'application/pdf');
    assert.equal(r.pickReceiptFile({ document: { file_id: 'z', mime_type: 'application/zip' } }), null);
    assert.equal(r.pickReceiptFile({ text: 'hi' }), null);
});

// ---- the whole flow without MongoDB (in-memory pending store) ----

const SHEET = 'sheet-receipt';
function flowCtx(text, extra = {}) {
    const replies = [];
    return { replies, ctx: { chatId: 55, text, command: null, spreadsheetId: SHEET, reply: async (m) => { replies.push(m); }, ...extra } };
}

test('flow: split reply logs only your share as one expense and reports the others', async () => {
    fakeSheets.reset();
    setSheetsClient(fakeSheets);
    fakeSheets.createBook(SHEET, { [getMonthSheetName()]: [EXPENSE_HEADERS] });
    await r.savePendingReceipt(55, RECEIPT);

    const { ctx, replies } = flowCtx('1 - me 2 - me and tarush 3- tarush and nimish 4 all 5 me');
    assert.equal(await r.maybeHandleSplitReply(ctx), true);

    const rows = fakeSheets.rows(SHEET, getMonthSheetName());
    assert.equal(rows.length, 2, 'exactly one expense row');
    assert.deepEqual(rows[1].slice(0, 8), [formatISTDate(), 495, 'Food & Dining', 'Split bill', 'Cafe Blue',
        'My share of Cafe Blue (bill ₹1100.00, split with Tarush, Nimish)', 'UPI', 'Want']);
    assert.equal(replies.length, 1);
    assert.match(replies[0], /Your share: ₹495\.00\*\* \(✅ logged to your sheet\)/);
    assert.match(replies[0], /Tarush: \*\*₹330\.00\*\*/);
    assert.match(replies[0], /Nimish: \*\*₹275\.00\*\*/);
    assert.match(replies[0], /Total to collect: \*\*₹605\.00\*\*/);
    assert.match(replies[0], /4\. Coke ₹150\.00 → you, Tarush, Nimish/);
    assert.equal(await r.getPendingReceipt(55), null, 'receipt closed after the split');
});

test('flow: without a pending receipt, or for normal expenses, the expense AI handles the message', async () => {
    fake.setScript([]);
    assert.equal(await r.maybeHandleSplitReply(flowCtx('1 me 2 all').ctx), false);
    assert.equal(fake.requests.length, 0, 'no AI call when no receipt is waiting');
    await r.savePendingReceipt(55, RECEIPT);
    const notSplit = { text: JSON.stringify({ is_split: false, assignments: [] }) };
    fake.setScript([notSplit, notSplit, notSplit]);
    assert.equal(await r.maybeHandleSplitReply(flowCtx('50 tea').ctx), false);
    assert.equal(await r.maybeHandleSplitReply(flowCtx('2 samosa 3 chai').ctx), false);
    assert.equal(await r.maybeHandleSplitReply(flowCtx('spent 200 on lunch').ctx), false);
    assert.equal(fake.requests.length, 3, 'the AI decided each one is not a split');
    assert.match(fake.requests[0].config.systemInstruction, /is_split/);
    assert.ok(await r.getPendingReceipt(55), 'still waiting for the split');
});

test('flow: a split in any wording is understood while the receipt is recent (the production bug)', async () => {
    fakeSheets.reset();
    fakeSheets.createBook(SHEET, { [getMonthSheetName()]: [EXPENSE_HEADERS] });
    await r.savePendingReceipt(55, RECEIPT);
    // lead-in text + names-first: the strict parser can't read it, and it is not a Telegram reply
    fake.setScript([{ text: JSON.stringify({ is_split: true, assignments: [
        { item: 1, people: ['me'] }, { item: 2, people: ['me', 'Tarush'] }, { item: 3, people: ['Tarush', 'Nimish'] },
        { item: 4, people: ['all'] }, { item: 5, people: ['me'] }] }) }]);
    const { ctx, replies } = flowCtx('ok so here is the split: me had paneer and brownie, naan me+tarush, pizza tarush nimish, coke everyone');
    assert.equal(await r.maybeHandleSplitReply(ctx), true);
    assert.match(replies[0], /Your share: ₹495\.00/);
    assert.equal(fakeSheets.rows(SHEET, getMonthSheetName()).length, 2);
});

test('flow: AI says "not a split" for a message about splitting -> asks again explicitly (2nd production bug)', async () => {
    fakeSheets.reset();
    fakeSheets.createBook(SHEET, { [getMonthSheetName()]: [EXPENSE_HEADERS] });
    await r.savePendingReceipt(55, RECEIPT);
    fake.setScript([
        { text: JSON.stringify({ is_split: false, assignments: [] }) },
        { text: JSON.stringify({ is_split: true, assignments: [1, 2, 3, 4, 5].map(i => ({ item: i, people: ['me', 'Tarush'] })) }) }
    ]);
    const { ctx, replies } = flowCtx('split the whole bill equally between me and tarush');
    assert.equal(await r.maybeHandleSplitReply(ctx), true);
    assert.equal(fake.requests.length, 2);
    assert.match(fake.requests[1].contents[0].parts[0].text, /This message IS the user's split/);
    assert.match(replies[0], /Your share: ₹550\.00/);
    assert.match(replies[0], /Tarush: \*\*₹550\.00\*\*/);
});

test('flow: a split-sounding message the AI still cannot map is never logged as an expense', async () => {
    await r.savePendingReceipt(55, RECEIPT);
    const no = { text: JSON.stringify({ is_split: false, assignments: [] }) };
    fake.setScript([no, no]);
    const { ctx, replies } = flowCtx('we will share this bill later');
    assert.equal(await r.maybeHandleSplitReply(ctx), true, 'handled here, not passed to the expense AI');
    assert.match(replies[0], /couldn't work out who had which item/);
    assert.ok(await r.getPendingReceipt(55));
});

test('flow: an old receipt (over 6h) does not send every message to the AI', async () => {
    r._memoryStore.set(55, { receipt: RECEIPT, at: Date.now() - 7 * 60 * 60 * 1000 });
    fake.setScript([]);
    assert.equal(await r.maybeHandleSplitReply(flowCtx('here is the split: tarush had pizza').ctx), false);
    assert.equal(fake.requests.length, 0);
    // ...but a complete numbered split, or a Telegram reply to the receipt, still works
    const replyTo = { from: { is_bot: true }, text: '🧾 Receipt – Cafe Blue' };
    fake.setScript([{ text: JSON.stringify({ is_split: true, assignments: [1, 2, 3, 4, 5].map(i => ({ item: i, people: ['me'] })) }) }]);
    const f = flowCtx('all mine', { replyTo });
    assert.equal(await r.maybeHandleSplitReply(f.ctx), true);
    assert.match(f.replies[0], /Your share: ₹1100\.00/);
});

test('flow: AI outage while a receipt waits: split-looking text gets an error, other text goes on', async () => {
    await r.savePendingReceipt(55, RECEIPT);
    const busy = Object.assign(new Error('UNAVAILABLE'), { status: 503 });
    fake.setScript(Array(12).fill(busy));
    let f = flowCtx('1 me 2 all');
    assert.equal(await r.maybeHandleSplitReply(f.ctx), true);
    assert.match(f.replies[0], /busy[\s\S]*receipt is still open/);
    fake.setScript(Array(12).fill(busy));
    assert.equal(await r.maybeHandleSplitReply(flowCtx('spent 200 on lunch').ctx), false);
});

test('"all except X" in the strict parser and from the AI', async () => {
    const parsed = r.parseSplitText('1 all except nimish, 2 tarush and nimish, 3-5 me', 5);
    const { perItem } = r.resolveAssignments(parsed.assignments, 5);
    assert.deepEqual(keysOf(perItem[0]), ['me', 'tarush']);
    fake.setScript([{ text: JSON.stringify({ is_split: true, assignments: [{ item: 1, people: ['all'], exclude: ['Tarush'] }, { item: 2, people: ['Tarush', 'Nimish'] }] }) }]);
    const ai = await r.parseSplitWithAI('x', RECEIPT.items.slice(0, 2));
    assert.deepEqual(keysOf(r.resolveAssignments(ai.assignments, 2).perItem[0]), ['me', 'nimish']);
});

test('flow: partial split asks for the missing items and keeps the receipt open', async () => {
    await r.savePendingReceipt(55, RECEIPT);
    fake.setScript([{ text: JSON.stringify({ is_split: true, assignments: [{ item: 1, people: ['me'] }, { item: 2, people: ['me', 'tarush'] }] }) }]);
    const { ctx, replies } = flowCtx('1 me 2 me and tarush');
    assert.equal(await r.maybeHandleSplitReply(ctx), true);
    assert.match(replies[0], /still need to know who had:\n3\. Pizza\n4\. Coke\n5\. Brownie/);
    assert.ok(await r.getPendingReceipt(55));
});

test('flow: replying to the receipt message uses the AI for free-form text', async () => {
    await r.savePendingReceipt(55, RECEIPT);
    fakeSheets.reset();
    fakeSheets.createBook(SHEET, { [getMonthSheetName()]: [EXPENSE_HEADERS] });
    fake.setScript([{ text: JSON.stringify({ assignments: [1, 2, 3, 4, 5].map(i => ({ item: i, people: i === 3 ? ['Tarush'] : ['me'] })) }) }]);
    const replyTo = { from: { is_bot: true }, text: '🧾 Receipt – Cafe Blue\n1. Paneer Tikka...' };
    const { ctx, replies } = flowCtx('tarush had the pizza, everything else was mine', { replyTo });
    assert.equal(await r.maybeHandleSplitReply(ctx), true);
    assert.match(replies[0], /Your share: ₹660\.00/);
    assert.match(replies[0], /Tarush: \*\*₹440\.00\*\*/);
});

test('flow: when nothing is yours nothing is logged; a failed log keeps the receipt open', async () => {
    fakeSheets.reset();
    fakeSheets.createBook(SHEET, { [getMonthSheetName()]: [EXPENSE_HEADERS] });
    await r.savePendingReceipt(55, RECEIPT);
    let f = flowCtx('1-5 tarush');
    await r.maybeHandleSplitReply(f.ctx);
    assert.match(f.replies[0], /nothing was logged/);
    assert.equal(fakeSheets.rows(SHEET, getMonthSheetName()).length, 1);

    await r.savePendingReceipt(55, RECEIPT);
    fakeSheets.failures['values.append'] = 1;
    f = flowCtx('1-5 me');
    await r.maybeHandleSplitReply(f.ctx);
    assert.match(f.replies[0], /not logged: Couldn't save/);
    assert.ok(await r.getPendingReceipt(55), 'can retry the split');
});

test('the receipt prompt lists items, charges, total and how to reply', () => {
    const msg = r.formatReceiptPrompt(RECEIPT);
    assert.ok(msg.startsWith('🧾 **Receipt – Cafe Blue**'));
    assert.match(msg, /2\. Naan ×2 – ₹100\.00/);
    assert.match(msg, /Tax & charges: ₹100\.00/);
    assert.match(msg, /\*\*Total: ₹1100\.00\*\*/);
    assert.match(msg, /`1 me, 2 me and rahul, 3-5 all`/);
    assert.equal(r.isReplyToReceipt({ from: { is_bot: true }, text: msg.replace(/\*\*/g, '') }), true);
});
