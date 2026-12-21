// /undo across both sheets: the personal expense sheet (month tabs + Misc) and the bike sheet.
// A bike expense is written to both (the personal row keeps the bike row's id in column K),
// so undoing it removes both rows. A bike-only entry (an observation) is undone when it is newer.
const { findLatestExpense, deleteExpenseRow, parseAddedAt } = require('./expenses');
const { findLatestBikeEntry, deleteBikeEntry } = require('./bike');

const LEGACY_PAIR_WINDOW_MS = 10 * 1000;

/** True when the personal row is the copy of this bike row. */
function isCopyOf(personal, bike) {
    const ref = String(personal.row[10] || '');
    if (ref) return ref === bike.id;
    // Rows written before column K existed: same amount, added within a few seconds of the bike row.
    const amount = Number(String(personal.row[1]).replace(/[,₹\s]/g, ''));
    return amount > 0 && amount === Number(bike.row[5])
        && Math.abs(parseAddedAt(personal.row[8]) - bike.ms) < LEGACY_PAIR_WINDOW_MS;
}

function bikeLabel(row) {
    return row[6] || row[3] || row[2] || 'bike entry';
}

/**
 * Removes the most recently added entry. Returns null when there is nothing to undo, else
 * { amount, sheetName, bike: 'removed' | 'failed' | null, bikeOnly, description }.
 */
async function undoLast({ spreadsheetId, bikeSpreadsheetId }) {
    const [personal, bike] = await Promise.all([
        spreadsheetId ? findLatestExpense(spreadsheetId).catch(() => null) : null,
        bikeSpreadsheetId ? findLatestBikeEntry(bikeSpreadsheetId).catch(() => null) : null
    ]);

    const paired = personal && bike && isCopyOf(personal, bike);
    const bikeIsNewer = bike && !paired && (!personal || bike.ms > parseAddedAt(personal.row[8]));

    if (bikeIsNewer) {
        if (!await deleteBikeEntry(bikeSpreadsheetId, bike.id)) return null;
        return { bikeOnly: true, amount: bike.row[5] || null, description: bikeLabel(bike.row), bike: 'removed', sheetName: 'BikeExpenses' };
    }
    if (!personal) return null;

    const removed = await deleteExpenseRow(spreadsheetId, personal);
    if (!removed) return null;
    // The linked bike row may not be the newest one on the bike sheet (e.g. a later observation), so look it up by id.
    const bikeId = String(personal.row[10] || '') || (paired ? bike.id : '');
    let bikeResult = null;
    if (bikeId) {
        bikeResult = bikeSpreadsheetId && await deleteBikeEntry(bikeSpreadsheetId, bikeId) ? 'removed' : 'failed';
    }
    return { ...removed, bikeOnly: false, bike: bikeResult };
}

module.exports = { undoLast, isCopyOf };
