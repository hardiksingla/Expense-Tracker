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

/** A tiny one-page PDF receipt (Gemini reads PDFs natively), so no image files are needed. */
function makeReceiptPdf() {
    const lines = ['CAFE BLUE', 'Date: 2026-11-28', '', '1  Paneer Tikka      x1    300.00', '2  Butter Naan       x2    100.00',
        '3  Farmhouse Pizza   x1    400.00', '4  Coke              x3    150.00', '5  Brownie           x1     50.00', '',
        'Subtotal                  1000.00', 'CGST 5%                     50.00', 'SGST 5%                     50.00', 'GRAND TOTAL               1100.00'];
    const text = lines.map((l, i) => `BT /F1 12 Tf 50 ${780 - i * 18} Td (${l}) Tj ET`).join('\n');
    const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
        `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>'];
    let pdf = '%PDF-1.4\n';
    const offsets = objs.map((o, i) => { const at = pdf.length; pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
    const xref = pdf.length;
    pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}`;
    pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
    return Buffer.from(pdf, 'latin1');
}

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

    console.log('7. receipt (PDF) -> items -> split');
    const { extractReceipt, parseSplitText, resolveAssignments, computeSplit } = require('../lib/receipts');
    const out = await extractReceipt(makeReceiptPdf(), 'application/pdf');
    assert.ok(out.receipt, JSON.stringify(out));
    console.log(`  [receipt] ${JSON.stringify(out.receipt)}`);
    assert.equal(out.receipt.items.length, 5);
    assert.equal(out.receipt.total, 1100);
    const parsed = parseSplitText('1 - me 2 - me and tarush 3- tarush and nimish 4 all 5 me', 5);
    const shares = computeSplit(out.receipt, resolveAssignments(parsed.assignments, 5).perItem).shares;
    assert.deepEqual(shares.map(x => [x.key, x.amount]), [['me', 495], ['tarush', 330], ['nimish', 275]]);

    console.log('\n✅ Live Gemini smoke test passed');
})().catch(err => { console.error('❌ Live test failed:', err); process.exit(1); });
