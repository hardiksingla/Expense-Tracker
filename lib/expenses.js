const { getSheetsClient, getSheetTitles, rememberSheetTitle, forgetSheetTitles, getSheetMeta } = require('./sheets');
const {
    istParts, formatISTDate, formatISTDateTime, isValidISODate,
    getMonthSheetName, previousMonthSheetName, MONTH_NAMES
} = require('./time');

const CATEGORIES = [
    "Food & Dining",
    "Transportation",
    "Shopping",
    "Entertainment",
    "Bills & Utilities",
    "Healthcare",
    "Housing",
    "Personal Care",
    "Education",
    "Miscellaneous"
];

const EXPENSE_HEADERS = ["Date", "Amount", "Category", "Subcategory", "Merchant", "Description", "Payment Method", "Need/Want", "AddedAt", "Cumulative Total", "Bike Entry"];
const QUERY_TRANSACTION_LIMIT = 50;
// Tab for expenses sent with the /misc prefix. Kept out of monthly totals, queries and the dashboard.
const MISC_SHEET_NAME = "Misc";

/** AddedAt is written as IST wall-clock time ("YYYY-MM-DD HH:MM:SS"); read it back as IST. */
function parseAddedAt(addedAtStr) {
    if (!addedAtStr) return NaN;
    const ist = String(addedAtStr).trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(:\d{2})?)$/);
    if (ist) return Date.parse(`${ist[1]}T${ist[2]}${ist[3] ? '' : ':00'}+05:30`);
    let ms = new Date(addedAtStr).getTime();
    if (isNaN(ms)) ms = new Date(String(addedAtStr).replace(' ', 'T')).getTime();
    return ms;
}

async function ensureMonthlySheetExists(sheetName, spreadsheetId) {
    const sheets = getSheetsClient();
    if (!sheets || !spreadsheetId) return;

    try {
        let titles = await getSheetTitles(spreadsheetId);
        if (titles.has(sheetName)) return;
        // Cache may be stale (sheet created elsewhere) - confirm with a fresh read before creating.
        titles = await getSheetTitles(spreadsheetId, { force: true });
        if (titles.has(sheetName)) return;

        console.log(`Creating new sheet for month: ${sheetName}...`);
        try {
            await sheets.spreadsheets.batchUpdate({
                spreadsheetId,
                requestBody: { requests: [{ addSheet: { properties: { title: sheetName } } }] }
            });
        } catch (createErr) {
            // A concurrent request may have created it already.
            if (/already exists/i.test(createErr.message || '')) {
                rememberSheetTitle(spreadsheetId, sheetName);
                return;
            }
            throw createErr;
        }
        rememberSheetTitle(spreadsheetId, sheetName);

        await sheets.spreadsheets.values.append({
            spreadsheetId,
            range: `${sheetName}!A1:K1`,
            valueInputOption: 'USER_ENTERED',
            requestBody: { values: [EXPENSE_HEADERS] }
        });
        console.log(`✅ Successfully initialized sheet: ${sheetName}`);
    } catch (error) {
        forgetSheetTitles(spreadsheetId);
        console.error(`❌ Error checking/creating monthly sheet:`, error.message);
    }
}

/** Cleans up model-provided expense fields so we never write garbage rows. */
function normalizeExpense(expenseData) {
    const data = { ...expenseData };
    const amount = typeof data.amount === 'string'
        ? Number(data.amount.replace(/[,₹\s]/g, ''))
        : Number(data.amount);
    if (!Number.isFinite(amount) || amount === 0) {
        return { error: "I couldn't figure out the amount for that expense. Please include a number, e.g. \"150 lunch\"." };
    }
    data.amount = Math.round(amount * 100) / 100;
    if (!isValidISODate(data.date)) data.date = formatISTDate();
    if (!CATEGORIES.includes(data.category)) data.category = "Miscellaneous";
    if (data.need_want !== 'Need' && data.need_want !== 'Want') data.need_want = 'Need';
    if (!data.payment_method) data.payment_method = 'UPI';
    for (const k of ['subcategory', 'merchant', 'description']) {
        if (data[k] === undefined || data[k] === null) data[k] = '';
    }
    return { data };
}

async function executeLogExpense(expenseData, spreadsheetId, { chatId, sendTelegramReply, sheetName: sheetOverride, ref } = {}) {
    const notify = async (text) => {
        if (chatId && sendTelegramReply) await sendTelegramReply(chatId, text);
    };

    if (!spreadsheetId) {
        const errMsg = "You haven't linked a personal expense sheet yet. Send your Google Sheet link or /expensesheet <URL> to set it up.";
        await notify(`⚠️ ${errMsg}`);
        return { success: false, error: errMsg };
    }

    if (!expenseData || expenseData.is_error) {
        const errMsg = expenseData?.error_message || "Some information is missing for that expense.";
        console.log(`⚠️ Blocked invalid expense due to missing info: ${errMsg}`);
        await notify(`⚠️ ${errMsg}`);
        return { success: false, error: errMsg };
    }

    const normalized = normalizeExpense(expenseData);
    if (normalized.error) {
        await notify(`⚠️ ${normalized.error}`);
        return { success: false, error: normalized.error };
    }
    const data = normalized.data;
    const addedAtTime = formatISTDateTime();

    console.log("🧠 Parsed Expense Data from Gemini:", JSON.stringify(data));

    const sheets = getSheetsClient();
    if (sheets) {
        const sheetName = sheetOverride || getMonthSheetName(data.date);
        try {
            await ensureMonthlySheetExists(sheetName, spreadsheetId);
            await sheets.spreadsheets.values.append({
                spreadsheetId,
                range: `${sheetName}!A:K`,
                valueInputOption: 'USER_ENTERED',
                requestBody: {
                    values: [[
                        data.date,
                        data.amount,
                        data.category,
                        data.subcategory,
                        data.merchant,
                        data.description,
                        data.payment_method,
                        data.need_want,
                        addedAtTime,
                        `=SUM($B$2:INDIRECT("B"&ROW()))`,
                        ref || '' // id of the bike sheet row this expense was copied from, so /undo removes both
                    ]]
                }
            });
        } catch (err) {
            console.error("❌ Failed to append expense row:", err.message);
            const errMsg = `Couldn't save ₹${data.amount} for ${data.category} to your Google Sheet. Please check the sheet is still shared with the bot and try again.`;
            await notify(`⚠️ ${errMsg}`);
            return { success: false, error: errMsg };
        }
    }

    const isIncome = data.amount < 0;
    const where = sheetOverride ? ` to ${sheetOverride}` : '';
    await notify(isIncome
        ? `💰 Added Income${where}: ₹${Math.abs(data.amount)} under ${data.category}.`
        : `✅ Added Expense${where}: ₹${data.amount} for ${data.category} (${data.need_want}).`);

    return {
        success: true,
        message: `Expense of ₹${data.amount} for ${data.category} logged successfully in Google Sheets and confirmation sent to Telegram.`
    };
}

async function readSheet(spreadsheetId, sheetName) {
    const sheets = getSheetsClient();
    const response = await sheets.spreadsheets.values.get({ spreadsheetId, range: sheetName }).catch(() => null);
    return response?.data?.values || null;
}

async function getTodayTotal(spreadsheetId) {
    if (!getSheetsClient()) return 0;
    const rows = await readSheet(spreadsheetId, getMonthSheetName());
    if (!rows) return 0;

    const localToday = formatISTDate();
    let total = 0;
    for (let i = 1; i < rows.length; i++) {
        if (rows[i][0] === localToday) total += parseFloat(rows[i][1]) || 0;
    }
    return total;
}

async function getMonthTotal(spreadsheetId) {
    if (!getSheetsClient()) return 0;
    const rows = await readSheet(spreadsheetId, getMonthSheetName());
    if (!rows) return 0;

    let total = 0;
    for (let i = 1; i < rows.length; i++) total += parseFloat(rows[i][1]) || 0;
    return total;
}

async function getAveragePerDayThisMonth(spreadsheetId) {
    if (!getSheetsClient()) return null;
    const rows = await readSheet(spreadsheetId, getMonthSheetName());
    if (!rows) return null;

    let total = 0;
    const transactionCount = rows.length > 1 ? rows.length - 1 : 0;
    for (let i = 1; i < rows.length; i++) total += parseFloat(rows[i][1]) || 0;

    const { year, month, day } = istParts();
    const daysPast = day;
    const average = daysPast > 0 ? total / daysPast : 0;

    return {
        total,
        transactionCount,
        daysPast,
        average,
        monthName: MONTH_NAMES[month - 1],
        year
    };
}

async function getCategoryOverviewThisMonth(spreadsheetId, targetMonthStr = null) {
    if (!getSheetsClient()) return null;

    const now = istParts();
    let sheetName = getMonthSheetName();
    let daysPast = now.day;
    let displayTitle = "this Month";

    if (targetMonthStr) {
        const parseStr = /\d/.test(targetMonthStr) ? targetMonthStr : `${targetMonthStr} 1, ${now.year}`;
        const ts = Date.parse(parseStr);
        if (!isNaN(ts)) {
            // Date.parse of free text uses server-local midnight; read the local calendar fields back.
            const targetDate = new Date(ts);
            const isISO = /^\d{4}-\d{2}/.test(targetMonthStr.trim());
            const y = isISO ? targetDate.getUTCFullYear() : targetDate.getFullYear();
            const m = isISO ? targetDate.getUTCMonth() : targetDate.getMonth();
            sheetName = `${MONTH_NAMES[m]} ${y}`;
            displayTitle = `for ${sheetName}`;
            if (sheetName !== getMonthSheetName()) {
                daysPast = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
            }
        }
    }

    const rows = await readSheet(spreadsheetId, sheetName);
    if (!rows) return { error: `Could not find data for ${sheetName}.` };

    const categoryTotals = {};
    let totalSpend = 0;
    for (let i = 1; i < rows.length; i++) {
        const amount = parseFloat(rows[i][1]) || 0;
        const category = rows[i][2] || "Uncategorized";
        categoryTotals[category] = (categoryTotals[category] || 0) + amount;
        totalSpend += amount;
    }

    let overviewString = `📊 Category Overview ${displayTitle}:\n`;
    for (const [cat, total] of Object.entries(categoryTotals)) {
        const avg = daysPast > 0 ? total / daysPast : 0;
        overviewString += `\n${cat}: ₹${total.toFixed(2)} (Avg: ₹${avg.toFixed(2)}/day)`;
    }
    const totalAvg = daysPast > 0 ? totalSpend / daysPast : 0;
    overviewString += `\n\n💰 **Total Spend: ₹${totalSpend.toFixed(2)}** (Avg: ₹${totalAvg.toFixed(2)}/day)`;
    return overviewString;
}

function monthsBetween(startISO, endISO) {
    const [sy, sm] = startISO.split('-').map(Number);
    const [ey, em] = endISO.split('-').map(Number);
    const names = [];
    let y = sy, m = sm;
    // Hard cap protects against hallucinated ranges like 1970..2100
    while ((y < ey || (y === ey && m <= em)) && names.length < 240) {
        names.push(`${MONTH_NAMES[m - 1]} ${y}`);
        m++;
        if (m > 12) { m = 1; y++; }
    }
    return names;
}

/** Coerces assorted date strings to YYYY-MM-DD (or null). */
function toISODate(value) {
    if (value === undefined || value === null || value === '') return null;
    const str = String(value).trim();
    if (isValidISODate(str)) return str;
    const ts = Date.parse(str);
    if (isNaN(ts)) return null;
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function queryExpenses(startDate, endDate, category, spreadsheetId) {
    const sheets = getSheetsClient();
    if (!sheets) return { error: "Google Sheets not configured." };
    startDate = toISODate(startDate);
    endDate = toISODate(endDate);
    if (!startDate || !endDate) return { error: "Invalid date format." };
    if (startDate > endDate) [startDate, endDate] = [endDate, startDate];

    const spreadsheetInfo = await sheets.spreadsheets.get({ spreadsheetId }).catch(() => null);
    if (!spreadsheetInfo) return { error: "Could not fetch spreadsheet data." };

    const availableSheets = new Set(spreadsheetInfo.data.sheets.map(s => s.properties.title));
    const sheetsToQuery = monthsBetween(startDate, endDate).filter(s => availableSheets.has(s));

    let totalAmount = 0;
    const transactions = [];
    for (const sheetName of sheetsToQuery) {
        const rows = await readSheet(spreadsheetId, sheetName);
        if (!rows) continue;
        for (let i = 1; i < rows.length; i++) {
            const dateStr = toISODate(rows[i][0]);
            if (!dateStr || dateStr < startDate || dateStr > endDate) continue;
            const rCategory = rows[i][2];
            if (category && rCategory !== category) continue;
            const amount = parseFloat(rows[i][1]) || 0;
            totalAmount += amount;
            transactions.push({
                date: dateStr,
                amount,
                category: rCategory,
                subcategory: rows[i][3],
                merchant: rows[i][4],
                description: rows[i][5],
            });
        }
    }

    totalAmount = Math.round(totalAmount * 100) / 100;
    return {
        totalAmount,
        transactionCount: transactions.length,
        timeframe: `${startDate} to ${endDate}`,
        // Most recent first, capped so the model prompt stays small
        transactions: transactions.slice(-QUERY_TRANSACTION_LIMIT).reverse(),
        transactionsTruncated: transactions.length > QUERY_TRANSACTION_LIMIT
    };
}

/** Finds the most recently added row (by AddedAt) in a month sheet. */
function findLatestRow(rows) {
    let maxRowIndex = -1;
    let maxDate = -Infinity;
    for (let i = 1; i < rows.length; i++) {
        const ms = parseAddedAt(rows[i][8]);
        if (!isNaN(ms) && ms >= maxDate) {
            maxDate = ms;
            maxRowIndex = i;
        }
    }
    return maxRowIndex;
}

/**
 * Finds the most recently added expense across the tabs /undo and /last look at: this month,
 * last month (an entry for a past date lands there, e.g. on the 1st) and the Misc tab.
 * The newest AddedAt wins. Returns { sheetName, rowIndex, row } or null.
 */
async function findLatestExpense(spreadsheetId) {
    const sheetNames = [getMonthSheetName(), previousMonthSheetName(), MISC_SHEET_NAME];
    const all = await Promise.all(sheetNames.map(name => readSheet(spreadsheetId, name)));
    let best = null;
    sheetNames.forEach((sheetName, i) => {
        const rows = all[i];
        if (!rows || rows.length <= 1) return;
        const rowIndex = findLatestRow(rows);
        if (rowIndex === -1) return;
        const ms = parseAddedAt(rows[rowIndex][8]);
        if (!best || ms > best.ms) best = { sheetName, rowIndex, row: rows[rowIndex], ms };
    });
    if (best) return best;
    // No readable AddedAt anywhere: fall back to the last row of the first tab that has data.
    for (let i = 0; i < sheetNames.length; i++) {
        const rows = all[i];
        if (rows && rows.length > 1) return { sheetName: sheetNames[i], rowIndex: rows.length - 1, row: rows[rows.length - 1] };
    }
    return null;
}

async function getLastExpense(spreadsheetId) {
    if (!getSheetsClient() || !spreadsheetId) return null;
    try {
        const latest = await findLatestExpense(spreadsheetId);
        if (!latest || isNaN(parseAddedAt(latest.row[8]))) return null;
        const lastRow = latest.row;
        return {
            date: lastRow[0],
            amount: lastRow[1],
            category: lastRow[2],
            description: lastRow[5],
            addedAt: lastRow[8],
            sheetName: latest.sheetName
        };
    } catch (e) {
        console.error(e);
        return null;
    }
}

/** Deletes the row findLatestExpense returned, after checking it is still there. Returns { amount, sheetName } or null. */
async function deleteExpenseRow(spreadsheetId, latest) {
    const sheets = getSheetsClient();
    if (!sheets || !spreadsheetId || !latest) return null;
    try {
        const { sheetName, rowIndex, row: target } = latest;
        const sheet = await getSheetMeta(spreadsheetId, sheetName);
        if (!sheet) return null;

        // Guard against the sheet changing between read and delete (another request / manual edit).
        const rowNumber = rowIndex + 1;
        const check = await sheets.spreadsheets.values.get({ spreadsheetId, range: `${sheetName}!A${rowNumber}:I${rowNumber}` });
        const current = check.data.values?.[0] || [];
        if (String(current[1]) !== String(target[1]) || String(current[8] || '') !== String(target[8] || '')) {
            console.warn("[Undo] Sheet changed during undo; aborting to avoid deleting the wrong row.");
            return null;
        }

        await sheets.spreadsheets.batchUpdate({
            spreadsheetId,
            requestBody: {
                requests: [{
                    deleteDimension: {
                        range: { sheetId: sheet.properties.sheetId, dimension: "ROWS", startIndex: rowIndex, endIndex: rowIndex + 1 }
                    }
                }]
            }
        });
        return { amount: target[1], sheetName };
    } catch (e) {
        console.error(e);
        return null;
    }
}

/** Deletes the most recently added expense. Returns { amount, sheetName } or null. */
async function undoLastExpenseDetailed(spreadsheetId) {
    if (!getSheetsClient() || !spreadsheetId) return null;
    try {
        return await deleteExpenseRow(spreadsheetId, await findLatestExpense(spreadsheetId));
    } catch (e) {
        console.error(e);
        return null;
    }
}

/** Deletes the most recently added expense and returns its amount (or null). */
async function undoLastExpense(spreadsheetId) {
    const removed = await undoLastExpenseDetailed(spreadsheetId);
    return removed ? removed.amount : null;
}

async function getAllExpenses(spreadsheetId, startDate = null, endDate = null) {
    const sheets = getSheetsClient();
    if (!sheets || !spreadsheetId) return [];

    try {
        const spreadsheetInfo = await sheets.spreadsheets.get({ spreadsheetId });
        if (!spreadsheetInfo || !spreadsheetInfo.data.sheets) return [];

        let sheetTitles = spreadsheetInfo.data.sheets.map(s => s.properties.title).filter(t => t !== MISC_SHEET_NAME);

        if (startDate || endDate) {
            const startStr = startDate ? startDate.slice(0, 7) : "1900-01";
            const endStr = endDate ? endDate.slice(0, 7) : "2100-12";

            sheetTitles = sheetTitles.filter(title => {
                const m = String(title).match(/^([A-Za-z]+)\s+(\d{4})$/);
                const monthIdx = m ? MONTH_NAMES.findIndex(n => n.toLowerCase() === m[1].toLowerCase()) : -1;
                if (monthIdx === -1) {
                    // Fallback to the original lenient parse for unusual tab names
                    const tsReal = Date.parse(title);
                    if (isNaN(tsReal)) return true;
                    const d = new Date(tsReal);
                    const sheetDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
                    return sheetDate >= startStr && sheetDate <= endStr;
                }
                const sheetDate = `${m[2]}-${String(monthIdx + 1).padStart(2, '0')}`;
                return sheetDate >= startStr && sheetDate <= endStr;
            });
        }

        if (sheetTitles.length === 0) return [];

        const batchResponse = await sheets.spreadsheets.values.batchGet({ spreadsheetId, ranges: sheetTitles });

        const expenses = [];
        (batchResponse.data?.valueRanges || []).forEach(rangeData => {
            const rows = rangeData.values;
            if (!rows || rows.length <= 1) return;
            for (let i = 1; i < rows.length; i++) {
                const dateVal = rows[i][0];
                if (!dateVal) continue;
                if (startDate && dateVal < startDate) continue;
                if (endDate && dateVal > endDate) continue;
                expenses.push({
                    Date: dateVal,
                    Amount: parseFloat(rows[i][1]) || 0,
                    Category: rows[i][2] || 'Uncategorized',
                    Subcategory: rows[i][3] || '',
                    Merchant: rows[i][4] || '',
                    Description: rows[i][5] || '',
                    'Payment Method': rows[i][6] || '',
                    'Need/Want': rows[i][7] || 'Need',
                    AddedAt: rows[i][8] || ''
                });
            }
        });
        return expenses;
    } catch (e) {
        console.error(e);
        return [];
    }
}

async function verifySpreadsheetAccess(spreadsheetId) {
    const sheets = getSheetsClient();
    if (!sheets || !spreadsheetId) return false;
    try {
        await getSheetTitles(spreadsheetId, { force: true });
        return true;
    } catch (e) {
        console.error("Spreadsheet access verification failed:", e.message);
        return false;
    }
}

module.exports = {
    CATEGORIES,
    EXPENSE_HEADERS,
    MISC_SHEET_NAME,
    getMonthSheetName,
    ensureMonthlySheetExists,
    normalizeExpense,
    executeLogExpense,
    queryExpenses,
    getTodayTotal,
    getMonthTotal,
    getAveragePerDayThisMonth,
    getCategoryOverviewThisMonth,
    getLastExpense,
    undoLastExpense,
    undoLastExpenseDetailed,
    findLatestExpense,
    deleteExpenseRow,
    parseAddedAt,
    getAllExpenses,
    verifySpreadsheetAccess
};
