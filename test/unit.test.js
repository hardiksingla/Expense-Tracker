require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');

const time = require('../lib/time');
const { computeFuelDetails } = require('../lib/bike');
const { isRetryableGeminiError, isQuotaError } = require('../lib/gemini');
const { markdownToTelegramHtml, splitMessage, stripMarkdown } = require('../lib/telegram');
const { normalizeExpense } = require('../lib/expenses');
const { escapeRegex, isRateLimited } = require('../telegramMiddleware');
const expenseService = require('../expenseService');

test('IST month name: 1st of month 00:30 IST is the NEW month even though UTC is still the old month', () => {
    // 2026-11-30T19:00:00Z == 2026-12-01 00:30 IST
    const d = new Date('2026-11-30T19:00:00Z');
    assert.equal(time.getMonthSheetName(d), 'December 2026');
    assert.equal(time.formatISTDate(d), '2026-12-01');
    assert.equal(time.previousMonthSheetName(d), 'November 2026');
});

test('IST month name: YYYY-MM-DD strings are taken literally', () => {
    assert.equal(time.getMonthSheetName('2026-01-31'), 'January 2026');
    assert.equal(time.getMonthSheetName('2026-12-01'), 'December 2026');
    assert.equal(time.previousMonthSheetName(new Date('2026-01-10T10:00:00Z')), 'December 2025');
});

test('isValidISODate rejects impossible dates', () => {
    assert.equal(time.isValidISODate('2026-02-29'), false);
    assert.equal(time.isValidISODate('2028-02-29'), true);
    assert.equal(time.isValidISODate('2026-13-01'), false);
    assert.equal(time.isValidISODate('26-1-1'), false);
    assert.equal(time.isValidISODate(undefined), false);
});

test('formatISTDateTime is 24h IST', () => {
    assert.equal(time.formatISTDateTime(new Date('2026-06-15T18:45:10Z')), '2026-06-16 00:15:10');
});

const samplePrices = [
    { fuel_name: 'petrol', original_name: 'Petrol', price_per_litre: 103.50, is_default: true, active: true },
    { fuel_name: 'premium petrol', original_name: 'Premium Petrol', price_per_litre: 110.00, is_default: false, active: true },
    { fuel_name: 'xp95', original_name: 'XP95', price_per_litre: 111.00, is_default: false, active: true },
    { fuel_name: 'diesel', original_name: 'Diesel', price_per_litre: 90.00, is_default: false, active: false }
];

test('fuel: money only -> litres', () => {
    const r = computeFuelDetails({ money: 500, fuel_name: 'petrol', prices: samplePrices });
    assert.deepEqual([r.money, r.litres, r.price_per_litre, r.fuel_name], [500, 4.831, 103.5, 'Petrol']);
});

test('fuel: litres only -> money', () => {
    const r = computeFuelDetails({ litres: 5, fuel_name: 'XP95', prices: samplePrices });
    assert.deepEqual([r.money, r.litres, r.price_per_litre], [555, 5, 111]);
});

test('fuel: neither money nor litres -> clarification error', () => {
    const r = computeFuelDetails({ fuel_name: 'petrol', prices: samplePrices });
    assert.match(r.error, /Please specify either the amount paid/);
});

test('fuel: omitted fuel type uses the default', () => {
    const r = computeFuelDetails({ money: 800, prices: samplePrices });
    assert.equal(r.fuel_name, 'Petrol');
    assert.equal(r.litres, 7.729);
});

test('fuel: case-insensitive match, unknown & inactive rejected', () => {
    assert.equal(computeFuelDetails({ litres: 4, fuel_name: 'pReMiUm PeTrOl', prices: samplePrices }).money, 440);
    assert.match(computeFuelDetails({ money: 500, fuel_name: 'cng', prices: samplePrices }).error, /Unknown or inactive/);
    assert.match(computeFuelDetails({ money: 500, fuel_name: 'diesel', prices: samplePrices }).error, /Unknown or inactive/);
});

test('fuel: both money and litres -> implied price + discrepancy note', () => {
    const r = computeFuelDetails({ money: 500, litres: 5, fuel_name: 'petrol', prices: samplePrices });
    assert.equal(r.price_per_litre, 100);
    assert.match(r.discrepancyWarning, /Implied price ₹100.00\/L differs from configured price ₹103.50\/L/);
});

test('fuel: zero configured price does not produce Infinity litres', () => {
    const prices = [{ fuel_name: 'petrol', original_name: 'petrol', price_per_litre: 0, is_default: true, active: true }];
    assert.match(computeFuelDetails({ money: 500, prices }).error, /not configured/);
});

test('Gemini error classification (unchanged behaviour)', () => {
    const e503 = new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}');
    assert.equal(isRetryableGeminiError(e503), true);
    assert.equal(isRetryableGeminiError({ status: 429, message: 'quota' }), true);
    assert.equal(isRetryableGeminiError({ status: 500, message: 'x' }), true);
    assert.equal(isRetryableGeminiError({ status: 400, message: 'Invalid argument' }), false);
    assert.equal(isRetryableGeminiError(new Error('Some random client validation error')), false);
    assert.equal(isQuotaError({ status: 429 }), true);
    assert.equal(isQuotaError({ status: 503, message: 'UNAVAILABLE' }), false);
});

test('Telegram HTML formatting converts bold/code and escapes HTML', () => {
    const html = markdownToTelegramHtml('**Total: ₹5** for <b>you</b> & `/bikesheet <URL>`');
    assert.equal(html, '<b>Total: ₹5</b> for &lt;b&gt;you&lt;/b&gt; &amp; <code>/bikesheet &lt;URL&gt;</code>');
    assert.equal(markdownToTelegramHtml('```js\nconst a = 1 < 2;\n```'), '<pre>const a = 1 &lt; 2;\n</pre>');
    assert.equal(stripMarkdown('**a** `b`'), 'a b');
    assert.equal(markdownToTelegramHtml('/bikesheet <Google Sheet URL>'), '/bikesheet &lt;Google Sheet URL&gt;');
});

test('splitMessage keeps chunks under the limit and loses nothing', () => {
    const long = Array.from({ length: 500 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
    const chunks = splitMessage(long, 1000);
    assert.ok(chunks.length > 1);
    assert.ok(chunks.every(c => c.length <= 1000));
    assert.equal(chunks.join('\n'), long);
    const oneLine = 'y'.repeat(2500);
    assert.equal(splitMessage(oneLine, 1000).join(''), oneLine);
});

test('normalizeExpense validates amount, date, category', () => {
    assert.ok(normalizeExpense({ amount: 'abc' }).error);
    assert.ok(normalizeExpense({ amount: 0 }).error);
    const { data } = normalizeExpense({ amount: '1,250.5', date: '2026-02-30', category: 'Nope', need_want: 'x' });
    assert.equal(data.amount, 1250.5);
    assert.equal(data.date, time.formatISTDate());
    assert.equal(data.category, 'Miscellaneous');
    assert.equal(data.need_want, 'Need');
    assert.equal(data.payment_method, 'UPI');
    assert.equal(normalizeExpense({ amount: -500, date: '2026-03-01', category: 'Shopping', need_want: 'Want' }).data.amount, -500);
});

test('escapeRegex neutralises regex metacharacters in usernames', () => {
    const re = new RegExp(`^${escapeRegex('a.b*c')}$`, 'i');
    assert.equal(re.test('a.b*c'), true);
    assert.equal(re.test('axbbbc'), false);
});

test('rate limiter allows a burst then blocks within the window', () => {
    const now = 1_000_000;
    let blocked = 0;
    for (let i = 0; i < 35; i++) if (isRateLimited(777, now)) blocked++;
    assert.equal(blocked, 5);
    assert.equal(isRateLimited(777, now + 61_000), null);
});

test('backward compatibility: expenseService facade keeps every export', () => {
    const expected = ['processExpenseMessage', 'getTodayTotal', 'getMonthTotal', 'getAveragePerDayThisMonth',
        'getCategoryOverviewThisMonth', 'undoLastExpense', 'getLastExpense', 'getAllExpenses', 'verifySpreadsheetAccess',
        'isRetryableGeminiError', 'sleep', 'executeLogBikeEvent', 'ensureBikeSheetsExist', 'getFuelPrices',
        'refreshFuelPrices', 'computeFuelDetails', 'getLatestOdometer', 'isDuplicateBikeEntry', 'logBikeEventDeclaration',
        'executeLogExpense', 'getSheetsClient', 'formatISTDateTime', 'formatISTDate', 'BIKE_CATEGORIES'];
    for (const k of expected) assert.ok(k in expenseService, `missing export ${k}`);
    assert.equal(typeof expenseService.computeFuelDetails, 'function');
    assert.equal(typeof expenseService.executeLogBikeEvent, 'function');
});
