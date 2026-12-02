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

test('"all except X" in the strict parser and from the AI', async () => {
    const parsed = r.parseSplitText('1 all except nimish, 2 tarush and nimish, 3-5 me', 5);
    const { perItem } = r.resolveAssignments(parsed.assignments, 5);
    assert.deepEqual(keysOf(perItem[0]), ['me', 'tarush']);
    fake.setScript([{ text: JSON.stringify({ is_split: true, assignments: [{ item: 1, people: ['all'], exclude: ['Tarush'] }, { item: 2, people: ['Tarush', 'Nimish'] }] }) }]);
    const ai = await r.parseSplitWithAI('x', RECEIPT.items.slice(0, 2));
    assert.deepEqual(keysOf(r.resolveAssignments(ai.assignments, 2).perItem[0]), ['me', 'nimish']);
});

