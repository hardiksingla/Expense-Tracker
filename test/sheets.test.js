const { fakeSheets } = require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');

const expenses = require('../lib/expenses');
const bike = require('../lib/bike');
const { setSheetsClient } = require('../lib/sheets');
const { getMonthSheetName, previousMonthSheetName, formatISTDate, formatISTDateTime } = require('../lib/time');

const HEAD = expenses.EXPENSE_HEADERS;
const SHEET = 'sheet-personal';

function reset() {
    fakeSheets.reset();
    setSheetsClient(fakeSheets); // also clears the title cache
}

function collector() {
    const msgs = [];
    return { msgs, send: async (chatId, text) => { msgs.push({ chatId, text }); } };
}

const expense = (over = {}) => ({
    is_error: false, error_message: '', amount: 150, category: 'Food & Dining', subcategory: 'Lunch',
    description: 'lunch', merchant: 'Cafe', payment_method: 'UPI', need_want: 'Need', date: '2026-11-05', ...over
});

test('logExpense creates the month sheet with headers once, then appends rows (cached titles)', async () => {
    reset();
    fakeSheets.createBook(SHEET, { Sheet1: [] });
    const c = collector();
    let r = await expenses.executeLogExpense(expense(), SHEET, { chatId: 1, sendTelegramReply: c.send });
    assert.equal(r.success, true);
    r = await expenses.executeLogExpense(expense({ amount: 40 }), SHEET, { chatId: 1, sendTelegramReply: c.send });
    assert.equal(r.success, true);

    const rows = fakeSheets.rows(SHEET, 'November 2026');
    assert.deepEqual(rows[0], HEAD);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[1].slice(0, 8), ['2026-11-05', 150, 'Food & Dining', 'Lunch', 'Cafe', 'lunch', 'UPI', 'Need']);
    assert.equal(rows[1][9], '=SUM($B$2:INDIRECT("B"&ROW()))', 'cumulative formula unchanged for compatibility');
    assert.equal(c.msgs[0].text, '✅ Added Expense: ₹150 for Food & Dining (Need).');
    // second expense must not re-fetch spreadsheet metadata
    assert.equal(fakeSheets.countCalls('get'), 2, 'one cached lookup + one confirm-before-create');
});

test('income is logged as negative with the income message', async () => {
    reset();
    fakeSheets.createBook(SHEET, { 'November 2026': [HEAD] });
    const c = collector();
    await expenses.executeLogExpense(expense({ amount: -5000, category: 'Miscellaneous' }), SHEET, { chatId: 1, sendTelegramReply: c.send });
    assert.equal(c.msgs[0].text, '💰 Added Income: ₹5000 under Miscellaneous.');
});

test('logExpense reports a failure instead of claiming success when the sheet write fails', async () => {
    reset();
    fakeSheets.createBook(SHEET, { 'November 2026': [HEAD] });
    fakeSheets.failures['values.append'] = 1;
    const c = collector();
    const r = await expenses.executeLogExpense(expense(), SHEET, { chatId: 1, sendTelegramReply: c.send });
    assert.equal(r.success, false);
    assert.match(c.msgs[0].text, /Couldn't save ₹150/);
    assert.ok(!c.msgs.some(m => m.text.includes('Added Expense')));
});

test('logExpense rejects non-numeric amounts and missing sheet', async () => {
    reset();
    fakeSheets.createBook(SHEET, { 'November 2026': [HEAD] });
    const c = collector();
    let r = await expenses.executeLogExpense(expense({ amount: 'lots' }), SHEET, { chatId: 1, sendTelegramReply: c.send });
    assert.equal(r.success, false);
    assert.equal(fakeSheets.rows(SHEET, 'November 2026').length, 1);
    r = await expenses.executeLogExpense(expense(), undefined, { chatId: 1, sendTelegramReply: c.send });
    assert.match(r.error, /haven't linked a personal expense sheet/);
    r = await expenses.executeLogExpense(expense({ is_error: true, error_message: 'How much?' }), SHEET, { chatId: 1, sendTelegramReply: c.send });
    assert.equal(r.error, 'How much?');
});

test('today / month / avg use the current IST month sheet', async () => {
    reset();
    const today = formatISTDate();
    fakeSheets.createBook(SHEET, {
        [getMonthSheetName()]: [HEAD,
            [today, '100', 'Food & Dining'], [today, '50.5', 'Shopping'], ['2000-01-01', '10', 'Shopping']]
    });
    assert.equal(await expenses.getTodayTotal(SHEET), 150.5);
    assert.equal(await expenses.getMonthTotal(SHEET), 160.5);
    const avg = await expenses.getAveragePerDayThisMonth(SHEET);
    assert.equal(avg.total, 160.5);
    assert.equal(avg.transactionCount, 3);
    assert.equal(`${avg.monthName} ${avg.year}`, getMonthSheetName());
});

test('overview for a named past month', async () => {
    reset();
    fakeSheets.createBook(SHEET, { 'October 2026': [HEAD, ['2026-10-02', '310', 'Food & Dining'], ['2026-10-03', '0', 'Food & Dining']] });
    const out = await expenses.getCategoryOverviewThisMonth(SHEET, 'October 2026');
    assert.match(out, /Category Overview for October 2026/);
    assert.match(out, /Food & Dining: ₹310.00 \(Avg: ₹10.00\/day\)/); // 31 days
    const missing = await expenses.getCategoryOverviewThisMonth(SHEET, 'March 2020');
    assert.deepEqual(missing, { error: 'Could not find data for March 2020.' });
});

test('queryExpenses spans months correctly (Jan 31 -> Mar does not skip February) and returns transactions', async () => {
    reset();
    fakeSheets.createBook(SHEET, {
        'January 2026': [HEAD, ['2026-01-31', '10', 'Food & Dining', '', 'A', 'jan']],
        'February 2026': [HEAD, ['2026-02-14', '20', 'Shopping', '', 'B', 'feb']],
        'March 2026': [HEAD, ['2026-03-01', '30', 'Food & Dining', '', 'C', 'mar'], ['2026-03-31', '99', 'Food & Dining']]
    });
    const r = await expenses.queryExpenses('2026-01-31', '2026-03-01', null, SHEET);
    assert.equal(r.totalAmount, 60);
    assert.equal(r.transactionCount, 3);
    assert.deepEqual(r.transactions.map(t => t.description), ['mar', 'feb', 'jan']);
    const food = await expenses.queryExpenses('2026-01-01', '2026-12-31', 'Food & Dining', SHEET);
    assert.equal(food.totalAmount, 139);
    assert.deepEqual(await expenses.queryExpenses('garbage', '2026-01-01', null, SHEET), { error: 'Invalid date format.' });
});

test('undo deletes the most recently ADDED row and verifies before deleting', async () => {
    reset();
    const m = getMonthSheetName();
    fakeSheets.createBook(SHEET, {
        [m]: [HEAD,
            ['2026-11-01', '10', 'A', '', '', '', '', '', '2026-11-01 10:00:00'],
            ['2026-11-01', '99', 'B', '', '', '', '', '', '2026-11-01 12:00:00'],
            ['2026-11-01', '20', 'C', '', '', '', '', '', '2026-11-01 11:00:00']]
    });
    assert.equal(await expenses.undoLastExpense(SHEET), '99');
    assert.deepEqual(fakeSheets.rows(SHEET, m).map(r => r[1]), ['Amount', '10', '20']);
});

test('undo and last fall back to the previous month when the current month is empty (e.g. on the 1st)', async () => {
    reset();
    const prev = previousMonthSheetName();
    fakeSheets.createBook(SHEET, {
        [getMonthSheetName()]: [HEAD],
        [prev]: [HEAD, ['2026-10-31', '75', 'Food & Dining', '', '', 'late snack', '', '', '2026-10-31 23:50:00']]
    });
    const last = await expenses.getLastExpense(SHEET);
    assert.equal(last.amount, '75');
    assert.equal(last.description, 'late snack');
    assert.equal(await expenses.undoLastExpense(SHEET), '75');
    assert.equal(fakeSheets.rows(SHEET, prev).length, 1);
    assert.equal(await expenses.undoLastExpense(SHEET), null);
});

test('getAllExpenses filters tabs and rows by range (dashboard data contract unchanged)', async () => {
    reset();
    fakeSheets.createBook(SHEET, {
        'October 2026': [HEAD, ['2026-10-30', '5', 'Shopping', 's', 'm', 'd', 'UPI', 'Want', 't']],
        'November 2026': [HEAD, ['2026-11-02', '7', 'Food & Dining']],
        Notes: [['random']]
    });
    const all = await expenses.getAllExpenses(SHEET);
    assert.equal(all.length, 2);
    assert.deepEqual(Object.keys(all[0]), ['Date', 'Amount', 'Category', 'Subcategory', 'Merchant', 'Description', 'Payment Method', 'Need/Want', 'AddedAt']);
    const nov = await expenses.getAllExpenses(SHEET, '2026-11-01', '2026-11-30');
    assert.deepEqual(nov.map(e => e.Amount), [7]);
});

// ---------------- Bike ----------------
const BIKE = 'sheet-bike';

test('bike: linking creates BikeExpenses + FuelPrices with defaults', async () => {
    reset();
    fakeSheets.createBook(BIKE, { Sheet1: [] });
    await bike.ensureBikeSheetsExist(BIKE);
    assert.equal(fakeSheets.rows(BIKE, 'BikeExpenses')[0][0], 'id');
    assert.equal(fakeSheets.rows(BIKE, 'FuelPrices').length, 4);
    const prices = await bike.refreshFuelPrices(BIKE);
    assert.equal(prices.prices.find(p => p.is_default).fuel_name, 'petrol');
});

test('bike: fuel event writes bike row, syncs to personal sheet, sends rich confirmation; duplicates detected', async () => {
    reset();
    fakeSheets.createBook(BIKE, {});
    fakeSheets.createBook(SHEET, {});
    const c = collector();
    const r = await bike.executeLogBikeEvent({ event_type: 'fuel', money: 800, fuel_name: 'petrol', odo: 1250, description: 'Filled petrol' },
        BIKE, SHEET, { chatId: 999, sendTelegramReply: c.send, messageId: 101 });
    assert.equal(r.success, true);
    assert.ok(r.id.startsWith('bike_'));
    const msg = c.msgs.at(-1).text;
    for (const s of ['⛽ Fuel expense saved', '• Type: petrol', '• Amount: ₹800.00', '• Litres: 7.729 L', '• Price: ₹103.50/L', '• Odometer: 1,250 km']) {
        assert.ok(msg.includes(s), `missing "${s}" in ${msg}`);
    }
    const bikeRows = fakeSheets.rows(BIKE, 'BikeExpenses');
    assert.equal(bikeRows.length, 2);
    assert.equal(bikeRows[1][10], '999_101');
    const personal = fakeSheets.rows(SHEET, getMonthSheetName(formatISTDate()));
    assert.equal(personal[1][1], 800);
    assert.equal(personal[1][2], 'Transportation');

    const dup = await bike.executeLogBikeEvent({ event_type: 'fuel', money: 800 }, BIKE, SHEET, { chatId: 999, sendTelegramReply: c.send, messageId: 101 });
    assert.equal(dup.isDuplicate, true);
    assert.equal(fakeSheets.rows(BIKE, 'BikeExpenses').length, 2);
});

test('bike: service + observation messages; observation not synced; odometer warnings', async () => {
    reset();
    fakeSheets.createBook(BIKE, {});
    fakeSheets.createBook(SHEET, {});
    const c = collector();
    await bike.executeLogBikeEvent({ event_type: 'service', category: 'chain_lube', money: 250, odo: 1300, description: 'Chain clean and lube' },
        BIKE, SHEET, { chatId: 1, sendTelegramReply: c.send, messageId: 1 });
    assert.match(c.msgs.at(-1).text, /🔧 Bike service expense saved\n• Category: chain_lube\n• Amount: ₹250.00\n• Description: Chain clean and lube/);

    await bike.executeLogBikeEvent({ event_type: 'log', category: 'brake_issue', odo: 1200, description: 'Rear brake clicking' },
        BIKE, SHEET, { chatId: 1, sendTelegramReply: c.send, messageId: 2 });
    const logMsg = c.msgs.at(-1).text;
    assert.match(logMsg, /📝 Bike observation logged/);
    assert.ok(!logMsg.includes('Amount'));
    assert.match(logMsg, /lower than last recorded reading \(1,300 km\)/);
    const personal = fakeSheets.rows(SHEET, getMonthSheetName(formatISTDate()));
    assert.equal(personal.length, 2, 'only the service expense is synced');
});

test('bike: a failed bike-sheet write is reported, not confirmed, and nothing is synced', async () => {
    reset();
    fakeSheets.createBook(BIKE, {});
    fakeSheets.createBook(SHEET, {});
    await bike.ensureBikeSheetsExist(BIKE);
    fakeSheets.failures['values.append'] = (p) => p.spreadsheetId === BIKE && p.range === 'BikeExpenses!A:K';
    const c = collector();
    const r = await bike.executeLogBikeEvent({ event_type: 'service', money: 100, description: 'wash' }, BIKE, SHEET, { chatId: 1, sendTelegramReply: c.send, messageId: 5 });
    assert.equal(r.success, false);
    assert.match(c.msgs.at(-1).text, /Couldn't save this bike entry/);
    assert.ok(!c.msgs.some(m => m.text.includes('saved')));
    assert.equal(fakeSheets.rows(SHEET, getMonthSheetName(formatISTDate())), undefined);
});

test('bike: personal-sheet sync failure is surfaced as a warning on the confirmation', async () => {
    reset();
    fakeSheets.createBook(BIKE, {});
    fakeSheets.createBook(SHEET, {});
    fakeSheets.failures['values.append'] = (p) => p.spreadsheetId === SHEET && p.range.endsWith('!A:K');
    const c = collector();
    const r = await bike.executeLogBikeEvent({ event_type: 'service', money: 100, description: 'wash' }, BIKE, SHEET, { chatId: 1, sendTelegramReply: c.send, messageId: 6 });
    assert.equal(r.success, true);
    assert.match(c.msgs.at(-1).text, /couldn't copy it to your personal expense sheet/);
});

test('bike: invalid FuelPrices configuration is reported', async () => {
    reset();
    fakeSheets.createBook(BIKE, {
        BikeExpenses: [['id']],
        FuelPrices: [['fuel_name', 'price_per_litre', 'is_default', 'active'], ['petrol', '100', 'TRUE', 'TRUE'], ['xp95', '110', 'TRUE', 'TRUE']]
    });
    const r = await bike.refreshFuelPrices(BIKE);
    assert.match(r.error, /Multiple active fuels/);
});

test('formatISTDateTime used for AddedAt has the legacy shape', () => {
    assert.match(formatISTDateTime(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test('bike: the date from the agent is used for the bike row and the personal sheet copy; bad dates fall back to today', async () => {
    reset();
    fakeSheets.createBook(BIKE, {});
    fakeSheets.createBook(SHEET, {});
    const c = collector();
    await bike.executeLogBikeEvent({ event_type: 'service', category: 'washing', money: 150, description: 'Wash', date: '2026-10-15' },
        BIKE, SHEET, { chatId: 1, sendTelegramReply: c.send, messageId: 31 });
    const row = fakeSheets.rows(BIKE, 'BikeExpenses')[1];
    assert.match(row[1], /^2026-10-15 \d{2}:\d{2}:\d{2}$/);
    assert.equal(fakeSheets.rows(SHEET, 'October 2026')[1][0], '2026-10-15');

    await bike.executeLogBikeEvent({ event_type: 'log', description: 'Chain noise', date: 'last week' },
        BIKE, SHEET, { chatId: 1, sendTelegramReply: c.send, messageId: 32 });
    assert.equal(fakeSheets.rows(BIKE, 'BikeExpenses')[2][1].slice(0, 10), formatISTDate());
});

test('undo and last include the Misc tab, picking the newest entry across tabs', async () => {
    reset();
    const m = getMonthSheetName();
    const prev = previousMonthSheetName();
    fakeSheets.createBook(SHEET, {
        [m]: [HEAD, ['2026-12-01', '10', 'A', '', '', 'month', '', '', '2026-12-01 10:00:00']],
        [prev]: [HEAD, ['2026-11-30', '30', 'C', '', '', 'backdated', '', '', '2026-12-01 09:00:00']],
        [expenses.MISC_SHEET_NAME]: [HEAD, ['2026-12-01', '500', 'Shopping', '', '', 'gift', '', '', '2026-12-01 11:00:00']]
    });
    const last = await expenses.getLastExpense(SHEET);
    assert.equal(last.amount, '500');
    assert.equal(last.sheetName, 'Misc');
    assert.deepEqual(await expenses.undoLastExpenseDetailed(SHEET), { amount: '500', sheetName: 'Misc' });
    assert.equal(fakeSheets.rows(SHEET, 'Misc').length, 1);
    assert.equal((await expenses.getLastExpense(SHEET)).amount, '10');
    assert.equal(await expenses.undoLastExpense(SHEET), '10');
    // A backdated entry added after the others sits in last month's tab and is still found
    assert.equal(await expenses.undoLastExpense(SHEET), '30');
    assert.equal(await expenses.undoLastExpense(SHEET), null);
});

test('undo: a bike expense is removed from the personal sheet AND the bike sheet', async () => {
    reset();
    fakeSheets.createBook(BIKE, {});
    fakeSheets.createBook(SHEET, {});
    const { undoLast } = require('../lib/undo');
    const c = collector();
    await bike.executeLogBikeEvent({ event_type: 'service', category: 'washing', money: 150, description: 'Wash' },
        BIKE, SHEET, { chatId: 1, sendTelegramReply: c.send, messageId: 41 });
    const month = getMonthSheetName(formatISTDate());
    const bikeId = fakeSheets.rows(BIKE, 'BikeExpenses')[1][0];
    assert.equal(fakeSheets.rows(SHEET, month)[1][10], bikeId);

    const r = await undoLast({ spreadsheetId: SHEET, bikeSpreadsheetId: BIKE });
    assert.equal(r.bike, 'removed');
    assert.equal(String(r.amount), '150');
    assert.equal(fakeSheets.rows(SHEET, month).length, 1);
    assert.equal(fakeSheets.rows(BIKE, 'BikeExpenses').length, 1);
    assert.equal(await undoLast({ spreadsheetId: SHEET, bikeSpreadsheetId: BIKE }), null);
});

test('undo: a newer bike-only observation is undone first; an older personal expense is left alone', async () => {
    reset();
    const month = getMonthSheetName();
    fakeSheets.createBook(SHEET, { [month]: [HEAD, ['2026-12-01', '40', 'Food & Dining', '', '', 'tea', '', '', '2000-01-01 10:00:00']] });
    fakeSheets.createBook(BIKE, {});
    const { undoLast } = require('../lib/undo');
    const c = collector();
    await bike.executeLogBikeEvent({ event_type: 'log', category: 'observation', description: 'Chain noise' },
        BIKE, SHEET, { chatId: 1, sendTelegramReply: c.send, messageId: 42 });

    const r = await undoLast({ spreadsheetId: SHEET, bikeSpreadsheetId: BIKE });
    assert.equal(r.bikeOnly, true);
    assert.equal(r.description, 'Chain noise');
    assert.equal(fakeSheets.rows(BIKE, 'BikeExpenses').length, 1);
    assert.equal(fakeSheets.rows(SHEET, month).length, 2);

    const r2 = await undoLast({ spreadsheetId: SHEET, bikeSpreadsheetId: BIKE });
    assert.equal(r2.amount, '40');
    assert.equal(r2.bike, null);
});

test('undo: a bike expense logged before the Bike Entry column existed is still paired by amount and time', async () => {
    reset();
    const month = getMonthSheetName();
    const ms = Date.parse('2026-12-10T10:00:00+05:30');
    const id = `bike_${ms}_abcde`;
    fakeSheets.createBook(SHEET, { [month]: [HEAD, ['2026-12-10', '800', 'Transportation', 'Petrol', '', 'Fuel', 'UPI', 'Need', '2026-12-10 10:00:01']] });
    fakeSheets.createBook(BIKE, { BikeExpenses: [['id'], [id, '2026-12-10 10:00:00', 'fuel', 'petrol', '', '800']] });
    const { undoLast } = require('../lib/undo');
    const r = await undoLast({ spreadsheetId: SHEET, bikeSpreadsheetId: BIKE });
    assert.equal(r.bike, 'removed');
    assert.equal(fakeSheets.rows(BIKE, 'BikeExpenses').length, 1);
    assert.equal(fakeSheets.rows(SHEET, month).length, 1);
});
