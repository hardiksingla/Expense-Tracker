// Live smoke test against the REAL Gemini API (uses GEMINI_API_KEY from .env).
// Google Sheets and Telegram are faked, so nothing is written to your real sheets.
//   npm run test:live
require('dotenv').config();
const assert = require('node:assert/strict');
const { setSheetsClient } = require('../lib/sheets');
const { createFakeSheets } = require('./helpers/fakeSheets');
const { EXPENSE_HEADERS } = require('../lib/expenses');
const { getMonthSheetName, formatISTDate } = require('../lib/time');
const { processExpenseMessage } = require('../lib/gemini');

const sheets = createFakeSheets();
setSheetsClient(sheets);
sheets.createBook('live-personal', { [getMonthSheetName()]: [EXPENSE_HEADERS, [formatISTDate(), '42', 'Food & Dining', 'Snacks', 'Stall', 'chai', 'UPI', 'Want', '2026-01-01 09:00:00']] });
sheets.createBook('live-bike', {});

const msgs = [];
const send = async (chatId, text) => { msgs.push(text); console.log(`  [telegram] ${text.replace(/\n/g, ' | ')}`); };
const run = (text, extra = {}) => processExpenseMessage(text, 'live-personal', { chatId: 1, sendTelegramReply: send, ...extra });

(async () => {
    console.log('1. chat (no tools)');
    let r = await run('Hi there, how are you?');
    assert.equal(r.success, true, JSON.stringify(r)); assert.ok(r.finalReply); assert.equal(r.executedToolsCount, 0);

    console.log('2. single expense');
    msgs.length = 0;
    r = await run('15 test_snack');
    assert.equal(r.success, true, JSON.stringify(r)); assert.equal(r.finalReply, null);
    assert.ok(msgs.some(m => m.includes('Added Expense: ₹15')), msgs.join('\n'));

    console.log('3. two expenses in one message');
    msgs.length = 0;
    r = await run('spent 25 on tea and 45 on samosa');
    assert.ok(r.executedToolsCount >= 2, JSON.stringify(r)); assert.equal(r.finalReply, null);

    console.log('4. income');
    msgs.length = 0;
    r = await run('got 5000 salary bonus');
    assert.ok(msgs.some(m => m.includes('Added Income')), msgs.join('\n'));

    console.log('5. query');
    r = await run('how much did I spend today?');
    assert.ok(r.finalReply, JSON.stringify(r)); console.log(`  [reply] ${r.finalReply}`);

    console.log('6. bike fuel');
    msgs.length = 0;
    r = await run('500 petrol odo 1200', { bikeSpreadsheetId: 'live-bike', messageId: 99 });
    assert.equal(r.finalReply, null, JSON.stringify(r));
    assert.ok(msgs.some(m => m.includes('Fuel expense saved') && m.includes('500')), msgs.join('\n'));

    console.log('\n✅ Live Gemini smoke test passed');
})().catch(err => { console.error('❌ Live test failed:', err); process.exit(1); });
