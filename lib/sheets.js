const { google } = require('googleapis');
const fs = require('fs');
const path = require('path');

// Setup Google Sheets auth
let sheets = null;
try {
    let auth;
    const localKeyFile = path.join(__dirname, '..', 'credentials.json');
    if (process.env.GOOGLE_CREDENTIALS) {
        // For Vercel/serverless environments
        const credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS);
        auth = new google.auth.GoogleAuth({
            credentials,
            scopes: ['https://www.googleapis.com/auth/spreadsheets'],
        });
    } else if (fs.existsSync('credentials.json') || fs.existsSync(localKeyFile)) {
        // For local development
        auth = new google.auth.GoogleAuth({
            keyFile: fs.existsSync('credentials.json') ? 'credentials.json' : localKeyFile,
            scopes: ['https://www.googleapis.com/auth/spreadsheets'],
        });
    }

    if (auth) {
        sheets = google.sheets({ version: 'v4', auth });
        console.log("✅ Google Sheets auth configured successfully");
    } else {
        console.warn("⚠️ No GOOGLE_CREDENTIALS env var or credentials.json found. Proceeding without Google Sheets DB writing.");
    }
} catch (error) {
    console.error("❌ Error setting up Google Sheets auth:", error.message);
}

function getSheetsClient() {
    return sheets;
}

/** Test hook: swap the Sheets client (pass null to disable Sheets). */
function setSheetsClient(client) {
    sheets = client;
    titleCache.clear();
}

// Cache of worksheet titles per spreadsheet, so we don't call spreadsheets.get on every expense.
const TITLE_CACHE_TTL_MS = 5 * 60 * 1000;
const titleCache = new Map(); // spreadsheetId -> { titles: Set<string>, at: number }

async function getSheetTitles(spreadsheetId, { force = false } = {}) {
    const cached = titleCache.get(spreadsheetId);
    if (!force && cached && Date.now() - cached.at < TITLE_CACHE_TTL_MS) {
        return cached.titles;
    }
    const info = await sheets.spreadsheets.get({ spreadsheetId });
    const titles = new Set((info.data.sheets || []).map(s => s.properties.title));
    titleCache.set(spreadsheetId, { titles, at: Date.now(), sheets: info.data.sheets });
    return titles;
}

function rememberSheetTitle(spreadsheetId, title) {
    const cached = titleCache.get(spreadsheetId);
    if (cached) cached.titles.add(title);
}

function forgetSheetTitles(spreadsheetId) {
    titleCache.delete(spreadsheetId);
}

/** Returns the numeric sheetId of a worksheet tab (fresh lookup, never cached). */
async function getSheetMeta(spreadsheetId, title) {
    const info = await sheets.spreadsheets.get({ spreadsheetId });
    const all = info.data.sheets || [];
    titleCache.set(spreadsheetId, { titles: new Set(all.map(s => s.properties.title)), at: Date.now() });
    return all.find(s => s.properties.title === title) || null;
}

module.exports = {
    getSheetsClient,
    setSheetsClient,
    getSheetTitles,
    rememberSheetTitle,
    forgetSheetTitles,
    getSheetMeta
};
