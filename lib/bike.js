const { getSheetsClient, getSheetTitles, rememberSheetTitle, forgetSheetTitles, getSheetMeta } = require('./sheets');
const { formatISTDate, formatISTDateTime, isValidISODate } = require('./time');
const { executeLogExpense } = require('./expenses');

const BIKE_CATEGORIES = [
    "petrol", "premium petrol", "XP95",
    "scheduled_service", "oil_change", "oil_filter", "air_filter", "spark_plug",
    "chain_lube", "chain_adjustment", "brake_pads", "brake_fluid", "coolant",
    "battery", "tyre", "puncture", "repair", "accessory", "riding_gear",
    "washing", "parking", "toll", "fine", "insurance", "registration",
    "loan_interest", "brake_issue", "engine_vibration", "tyre_wear", "observation", "other"
];

const BIKE_EXPENSE_HEADERS = [
    "id", "date_time", "type", "category", "odo", "money",
    "description", "fuel_name", "litres", "price_per_litre", "telegram_message_id"
];

const DEFAULT_FUELS = [
    ["petrol", 103.50, "TRUE", "TRUE"],
    ["premium petrol", 110.00, "FALSE", "TRUE"],
    ["XP95", 111.00, "FALSE", "TRUE"]
];

const FALLBACK_PRICES = [
    { fuel_name: 'petrol', original_name: 'petrol', price_per_litre: 103.50, is_default: true, active: true },
    { fuel_name: 'premium petrol', original_name: 'premium petrol', price_per_litre: 110.00, is_default: false, active: true },
    { fuel_name: 'xp95', original_name: 'XP95', price_per_litre: 111.00, is_default: false, active: true }
];

const logBikeEventDeclaration = {
    name: "logBikeEvent",
    description: "Logs an expense, maintenance event, or observation for a Triumph Speed 400 motorcycle into the dedicated bike spreadsheet. Supports 3 event types: 'fuel' for petrol/XP95 refills, 'service' for repairs/maintenance/servicing/accessories, and 'log' for observations/notes/issues without an expense. Only extract explicitly stated values; DO NOT calculate fuel conversions yourself.",
    parameters: {
        type: "OBJECT",
        properties: {
            event_type: {
                type: "STRING",
                enum: ["fuel", "service", "log"],
                description: "Type of event: 'fuel' for fuel refills, 'service' for maintenance/service/accessories, 'log' for notes/issues/observations without expense."
            },
            category: {
                type: "STRING",
                description: "Category of the event. For fuel: fuel type (e.g., 'petrol', 'XP95'). For service: e.g. 'scheduled_service', 'oil_change', 'oil_filter', 'chain_lube', 'brake_pads', 'washing', 'parking'. For log: e.g. 'brake_issue', 'engine_vibration', 'tyre_wear', 'observation'."
            },
            odo: { type: "NUMBER", description: "Motorcycle odometer reading in kilometres if mentioned (numeric, e.g. 1500). Leave null if omitted." },
            money: { type: "NUMBER", description: "Amount paid in INR if mentioned (numeric, e.g. 500). For 'log' type, leave null. For fuel or service, only provide if stated." },
            litres: { type: "NUMBER", description: "Litres of fuel purchased if stated (numeric, e.g. 4.5). Only applicable for fuel. Leave null if not mentioned." },
            fuel_name: { type: "STRING", description: "Fuel brand or type if mentioned (e.g. 'petrol', 'premium petrol', 'XP95'). Leave null if omitted." },
            description: { type: "STRING", description: "Clean, human-readable summary of the bike expense or observation." },
            merchant: { type: "STRING", description: "Workshop, petrol pump brand, or merchant if mentioned (e.g. 'IndianOil', 'Triumph Service Center')." },
            payment_method: { type: "STRING", description: "Payment method used (default 'UPI')." },
            date: { type: "STRING", description: "YYYY-MM-DD date if mentioned, otherwise leave null." }
        },
        required: ["event_type", "description"]
    }
};

const fuelPricesCache = new Map(); // bikeSpreadsheetId -> { prices: [...], lastFetched: number }
const BIKE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

/** Bike row ids are "bike_<ms since epoch>_<random>": the time the row was added. */
function bikeEntryTime(id) {
    const m = String(id || '').match(/^bike_(\d{10,})_/);
    return m ? Number(m[1]) : NaN;
}

/** The most recently added BikeExpenses row (by its id). Returns { rowIndex, row, id, ms } or null. */
async function findLatestBikeEntry(bikeSpreadsheetId) {
    const sheets = getSheetsClient();
    if (!sheets || !bikeSpreadsheetId) return null;
    const response = await sheets.spreadsheets.values.get({ spreadsheetId: bikeSpreadsheetId, range: 'BikeExpenses!A:K' }).catch(() => null);
    const rows = response?.data?.values || [];
    let best = null;
    for (let i = 1; i < rows.length; i++) {
        const ms = bikeEntryTime(rows[i][0]);
        if (!isNaN(ms) && (!best || ms >= best.ms)) best = { rowIndex: i, row: rows[i], id: rows[i][0], ms };
    }
    return best;
}

/** Deletes the BikeExpenses row with this id. Returns true if a row was removed. */
async function deleteBikeEntry(bikeSpreadsheetId, id) {
    const sheets = getSheetsClient();
    if (!sheets || !bikeSpreadsheetId || !id) return false;
    try {
        const response = await sheets.spreadsheets.values.get({ spreadsheetId: bikeSpreadsheetId, range: 'BikeExpenses!A:A' });
        const rowIndex = (response.data.values || []).findIndex(r => String(r[0] || '') === id);
        if (rowIndex < 1) return false;
        const sheet = await getSheetMeta(bikeSpreadsheetId, 'BikeExpenses');
        if (!sheet) return false;
        await sheets.spreadsheets.batchUpdate({
            spreadsheetId: bikeSpreadsheetId,
            requestBody: {
                requests: [{
                    deleteDimension: {
                        range: { sheetId: sheet.properties.sheetId, dimension: "ROWS", startIndex: rowIndex, endIndex: rowIndex + 1 }
                    }
                }]
            }
        });
        return true;
    } catch (err) {
        console.error("❌ [BikeService] Error deleting bike entry:", err.message);
        return false;
    }
}

function generateBikeEntryId() {
    return `bike_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
}

async function ensureBikeSheetsExist(bikeSpreadsheetId) {
    const sheets = getSheetsClient();
    if (!sheets || !bikeSpreadsheetId) return;

    try {
        let existingTitles = await getSheetTitles(bikeSpreadsheetId);
        if (existingTitles.has('BikeExpenses') && existingTitles.has('FuelPrices')) return;
        existingTitles = await getSheetTitles(bikeSpreadsheetId, { force: true });

        const missing = ['BikeExpenses', 'FuelPrices'].filter(t => !existingTitles.has(t));
        if (missing.length === 0) return;

        console.log(`[BikeService] Creating missing sheets:`, missing);
        await sheets.spreadsheets.batchUpdate({
            spreadsheetId: bikeSpreadsheetId,
            requestBody: { requests: missing.map(title => ({ addSheet: { properties: { title } } })) }
        });
        missing.forEach(t => rememberSheetTitle(bikeSpreadsheetId, t));

        if (missing.includes('BikeExpenses')) {
            await sheets.spreadsheets.values.update({
                spreadsheetId: bikeSpreadsheetId,
                range: 'BikeExpenses!A1:K1',
                valueInputOption: 'USER_ENTERED',
                requestBody: { values: [BIKE_EXPENSE_HEADERS] }
            });
            console.log("✅ [BikeService] Initialized BikeExpenses headers");
        }

        if (missing.includes('FuelPrices')) {
            await sheets.spreadsheets.values.update({
                spreadsheetId: bikeSpreadsheetId,
                range: 'FuelPrices!A1:D4',
                valueInputOption: 'USER_ENTERED',
                requestBody: { values: [["fuel_name", "price_per_litre", "is_default", "active"], ...DEFAULT_FUELS] }
            });
            console.log("✅ [BikeService] Initialized FuelPrices with default values");
        }
    } catch (err) {
        forgetSheetTitles(bikeSpreadsheetId);
        console.error("❌ [BikeService] Error ensuring bike sheets exist:", err.message);
    }
}

async function getFuelPrices(bikeSpreadsheetId, forceRefresh = false) {
    if (!bikeSpreadsheetId) return { error: "No bike spreadsheet ID provided." };

    const cached = fuelPricesCache.get(bikeSpreadsheetId);
    if (!forceRefresh && cached && (Date.now() - cached.lastFetched < BIKE_CACHE_TTL_MS)) {
        return { prices: cached.prices };
    }

    const sheets = getSheetsClient();
    if (!sheets) return { prices: FALLBACK_PRICES.map(p => ({ ...p })) };

    try {
        await ensureBikeSheetsExist(bikeSpreadsheetId);

        const response = await sheets.spreadsheets.values.get({
            spreadsheetId: bikeSpreadsheetId,
            range: 'FuelPrices!A2:D'
        }).catch(() => null);

        let rows = response?.data?.values;
        if (!rows || rows.length === 0) {
            await sheets.spreadsheets.values.append({
                spreadsheetId: bikeSpreadsheetId,
                range: 'FuelPrices!A:D',
                valueInputOption: 'USER_ENTERED',
                requestBody: { values: DEFAULT_FUELS }
            });
            rows = DEFAULT_FUELS;
        }

        const prices = [];
        for (const row of rows) {
            const rawName = row[0]?.toString().trim();
            if (!rawName) continue;
            const price = parseFloat(String(row[1]).replace(/[,₹\s]/g, '')) || 0;
            prices.push({
                fuel_name: rawName.toLowerCase(),
                original_name: rawName,
                price_per_litre: Math.round(price * 100) / 100,
                is_default: String(row[2]).trim().toUpperCase() === 'TRUE',
                active: String(row[3]).trim().toUpperCase() === 'TRUE'
            });
        }

        const activeDefaults = prices.filter(p => p.active && p.is_default);
        if (activeDefaults.length === 0) {
            return { error: "Invalid FuelPrices configuration: No active default fuel marked as is_default = TRUE." };
        }
        if (activeDefaults.length > 1) {
            return { error: `Invalid FuelPrices configuration: Multiple active fuels marked as is_default = TRUE (${activeDefaults.map(p => p.original_name).join(', ')}).` };
        }

        fuelPricesCache.set(bikeSpreadsheetId, { prices, lastFetched: Date.now() });
        return { prices };
    } catch (err) {
        console.error("❌ [BikeService] Error fetching fuel prices:", err.message);
        if (bikeSpreadsheetId.includes('dummy') || bikeSpreadsheetId.includes('test')) {
            return { prices: FALLBACK_PRICES.map(p => ({ ...p })) };
        }
        return { error: `Failed to fetch fuel prices: ${err.message}` };
    }
}

async function refreshFuelPrices(bikeSpreadsheetId) {
    return await getFuelPrices(bikeSpreadsheetId, true);
}

async function getLatestOdometer(bikeSpreadsheetId) {
    const sheets = getSheetsClient();
    if (!sheets || !bikeSpreadsheetId) return null;

    try {
        const response = await sheets.spreadsheets.values.get({
            spreadsheetId: bikeSpreadsheetId,
            range: 'BikeExpenses!E2:E'
        }).catch(() => null);

        const rows = response?.data?.values;
        if (!rows || rows.length === 0) return null;

        for (let i = rows.length - 1; i >= 0; i--) {
            const val = rows[i]?.[0];
            if (val !== undefined && val !== null && val.toString().trim() !== '') {
                const num = parseFloat(val.toString().replace(/,/g, ''));
                if (!isNaN(num) && num >= 0) return num;
            }
        }
        return null;
    } catch (err) {
        console.error("❌ [BikeService] Error reading latest odometer:", err.message);
        return null;
    }
}

async function isDuplicateBikeEntry(bikeSpreadsheetId, telegramMessageId) {
    const sheets = getSheetsClient();
    if (!telegramMessageId || !sheets || !bikeSpreadsheetId) return false;

    try {
        const response = await sheets.spreadsheets.values.get({
            spreadsheetId: bikeSpreadsheetId,
            range: 'BikeExpenses!K2:K'
        }).catch(() => null);

        const rows = response?.data?.values;
        if (!rows || rows.length === 0) return false;
        return rows.some(r => r[0] && r[0].toString().trim() === telegramMessageId);
    } catch (err) {
        console.error("❌ [BikeService] Error checking duplicate entry:", err.message);
        return false;
    }
}

function computeFuelDetails({ money, litres, fuel_name, prices }) {
    let matchedFuel = null;
    if (!fuel_name || !fuel_name.trim()) {
        matchedFuel = prices.find(p => p.active && p.is_default);
        if (!matchedFuel) return { error: "No active default fuel configured in FuelPrices." };
    } else {
        const normInput = fuel_name.trim().toLowerCase();
        matchedFuel = prices.find(p => p.fuel_name === normInput);
        if (!matchedFuel || !matchedFuel.active) {
            const activeFuels = prices.filter(p => p.active).map(p => p.original_name || p.fuel_name);
            return { error: `Unknown or inactive fuel type "${fuel_name}". Active options: ${activeFuels.join(', ')}.` };
        }
    }

    const priceConfig = matchedFuel.price_per_litre;
    const resolvedFuelName = matchedFuel.original_name || matchedFuel.fuel_name;

    const hasMoney = money !== undefined && money !== null && !isNaN(parseFloat(money)) && parseFloat(money) > 0;
    const hasLitres = litres !== undefined && litres !== null && !isNaN(parseFloat(litres)) && parseFloat(litres) > 0;

    if (!hasMoney && !hasLitres) {
        return { error: "Please specify either the amount paid (e.g., ₹500) or litres purchased (e.g., 5L) to log your fuel refill." };
    }
    if ((hasMoney && !hasLitres) && !(priceConfig > 0)) {
        return { error: `Fuel price for ${resolvedFuelName} is not configured (must be greater than 0) in FuelPrices.` };
    }

    if (hasMoney && !hasLitres) {
        const m = Math.round(parseFloat(money) * 100) / 100;
        const l = Math.round((m / priceConfig) * 1000) / 1000; // 3 decimals
        return { money: m, litres: l, price_per_litre: priceConfig, fuel_name: resolvedFuelName };
    }

    if (!hasMoney && hasLitres) {
        const l = Math.round(parseFloat(litres) * 1000) / 1000;
        const m = Math.round((l * priceConfig) * 100) / 100; // 2 decimals
        return { money: m, litres: l, price_per_litre: priceConfig, fuel_name: resolvedFuelName };
    }

    const m = Math.round(parseFloat(money) * 100) / 100;
    const l = Math.round(parseFloat(litres) * 1000) / 1000;
    const impliedPrice = Math.round((m / l) * 100) / 100;
    let discrepancyWarning = null;
    if (Math.abs(impliedPrice - priceConfig) >= 0.01) {
        discrepancyWarning = `⚠️ Note: Implied price ₹${impliedPrice.toFixed(2)}/L differs from configured price ₹${priceConfig.toFixed(2)}/L.`;
    }
    return { money: m, litres: l, price_per_litre: impliedPrice, fuel_name: resolvedFuelName, discrepancyWarning };
}

async function executeLogBikeEvent(args, bikeSpreadsheetId, primarySpreadsheetId, { chatId, sendTelegramReply, messageId } = {}) {
    console.log("🏍️ [BikeService] Executing logBikeEvent with args:", JSON.stringify(args));
    const notify = async (text) => {
        if (chatId && sendTelegramReply) await sendTelegramReply(chatId, text);
    };

    if (!bikeSpreadsheetId) {
        const errMsg = "No bike spreadsheet configured. Please set your bike spreadsheet first.";
        await notify(`⚠️ ${errMsg}`);
        return { success: false, error: errMsg };
    }

    const { event_type, category, odo, money, litres, fuel_name, description, merchant, payment_method, date } = args || {};

    if (!['fuel', 'service', 'log'].includes(event_type)) {
        const errMsg = "I couldn't tell whether that was a fuel refill, a service or an observation. Please rephrase.";
        await notify(`⚠️ ${errMsg}`);
        return { success: false, error: errMsg };
    }

    const telegramMessageId = (chatId && messageId) ? `${chatId}_${messageId}` : "";

    // 1. Idempotency Check
    if (telegramMessageId && await isDuplicateBikeEntry(bikeSpreadsheetId, telegramMessageId)) {
        console.log(`[BikeService] Duplicate message detected: ${telegramMessageId}`);
        await notify(`ℹ️ This bike entry was already recorded.`);
        return { success: true, isDuplicate: true, message: "Duplicate entry already recorded." };
    }

    await ensureBikeSheetsExist(bikeSpreadsheetId);

    // 2. Fetch Fuel Prices if fuel event
    let computedFuel = null;
    if (event_type === 'fuel') {
        const pricesResult = await getFuelPrices(bikeSpreadsheetId);
        if (!pricesResult || pricesResult.error) {
            const errMsg = pricesResult?.error || "Failed to load fuel prices.";
            await notify(`⚠️ ${errMsg}`);
            return { success: false, error: errMsg };
        }
        computedFuel = computeFuelDetails({ money, litres, fuel_name, prices: pricesResult.prices });
        if (computedFuel.error) {
            await notify(`⚠️ ${computedFuel.error}`);
            return { success: false, error: computedFuel.error };
        }
    }

    // 3. Resolve Money & Litres & Category
    let finalMoney = null;
    let finalLitres = null;
    let finalPricePerLitre = null;
    let finalFuelName = "";
    let finalCategory = category || "";

    if (event_type === 'fuel') {
        finalMoney = computedFuel.money;
        finalLitres = computedFuel.litres;
        finalPricePerLitre = computedFuel.price_per_litre;
        finalFuelName = computedFuel.fuel_name;
        finalCategory = finalFuelName;
    } else if (event_type === 'service') {
        finalMoney = (money !== undefined && money !== null && !isNaN(parseFloat(money)) && parseFloat(money) > 0)
            ? Math.round(parseFloat(money) * 100) / 100
            : null;
        finalCategory = category || "service";
    } else {
        finalCategory = category || "observation";
    }

    // 4. Odometer handling & sanity checks
    const parsedOdo = (odo !== undefined && odo !== null && !isNaN(parseFloat(odo))) ? parseFloat(odo) : null;
    const warnings = [];
    if (parsedOdo !== null) {
        const lastOdo = await getLatestOdometer(bikeSpreadsheetId);
        if (lastOdo !== null) {
            if (parsedOdo < lastOdo) {
                warnings.push(`⚠️ Warning: Entered odometer (${parsedOdo.toLocaleString('en-IN')} km) is lower than last recorded reading (${lastOdo.toLocaleString('en-IN')} km).`);
            } else if (parsedOdo - lastOdo > 1500) {
                warnings.push(`⚠️ Note: Large odometer jump detected (+${(parsedOdo - lastOdo).toLocaleString('en-IN')} km).`);
            }
        }
    }
    if (computedFuel && computedFuel.discrepancyWarning) warnings.push(computedFuel.discrepancyWarning);

    // 5. Date & Time Formatting
    // The agent's date (e.g. "yesterday" -> 2026-12-20) wins; the time of day is the current IST time.
    const now = new Date();
    const givenDate = typeof date === 'string' ? date.trim().slice(0, 10) : '';
    const dateStr = isValidISODate(givenDate) ? givenDate : formatISTDate(now);
    const dateTimeStr = `${dateStr} ${formatISTDateTime(now).split(' ')[1]}`;
    const uniqueId = generateBikeEntryId();

    const finalDescription = description || (
        event_type === 'fuel' ? `Fuel refill (${finalFuelName})` :
        event_type === 'service' ? `Bike service (${finalCategory})` : `Bike log (${finalCategory})`
    );

    // 6. Record to Bike Spreadsheet: BikeExpenses
    const sheets = getSheetsClient();
    if (sheets) {
        try {
            await sheets.spreadsheets.values.append({
                spreadsheetId: bikeSpreadsheetId,
                range: 'BikeExpenses!A:K',
                valueInputOption: 'USER_ENTERED',
                requestBody: {
                    values: [[
                        uniqueId,
                        dateTimeStr,
                        event_type,
                        finalCategory,
                        parsedOdo !== null ? parsedOdo : "",
                        finalMoney !== null ? finalMoney : "",
                        finalDescription,
                        finalFuelName,
                        finalLitres !== null ? finalLitres : "",
                        finalPricePerLitre !== null ? finalPricePerLitre : "",
                        telegramMessageId
                    ]]
                }
            });
            console.log(`✅ [BikeService] Appended row to BikeExpenses (ID: ${uniqueId})`);
        } catch (appendErr) {
            console.error("❌ [BikeService] Error appending row to BikeExpenses:", appendErr.message);
            const errMsg = "Couldn't save this bike entry to your bike Google Sheet. Please check the sheet is still shared with the bot and try again.";
            await notify(`⚠️ ${errMsg}`);
            return { success: false, error: errMsg };
        }
    }

    // 7. Dual-Sheet Synchronization: If and only if money > 0
    if (finalMoney !== null && finalMoney > 0 && primarySpreadsheetId) {
        let subcategory = "Bike";
        if (event_type === 'fuel') subcategory = "Petrol";
        else if (event_type === 'service') subcategory = "Service";

        try {
            const syncResult = await executeLogExpense({
                is_error: false,
                amount: finalMoney,
                category: "Transportation",
                subcategory,
                merchant: merchant || (event_type === 'fuel' ? (finalFuelName || "Petrol Pump") : "Triumph Speed 400"),
                description: finalDescription,
                payment_method: payment_method || "UPI",
                need_want: "Need",
                date: dateStr
            }, primarySpreadsheetId, { ref: uniqueId });
            if (syncResult.success) {
                console.log(`✅ [BikeService] Synchronized ₹${finalMoney} bike expense to primary spreadsheet`);
            } else {
                warnings.push(`⚠️ Saved to the bike sheet, but couldn't copy it to your personal expense sheet.`);
            }
        } catch (dualErr) {
            console.error("❌ [BikeService] Dual-sheet sync error to primary spreadsheet:", dualErr.message);
            warnings.push(`⚠️ Saved to the bike sheet, but couldn't copy it to your personal expense sheet.`);
        }
    }

    // 8. Send Rich Confirmation Message to Telegram
    let msg;
    const odoLine = parsedOdo !== null ? `\n• Odometer: ${parsedOdo.toLocaleString('en-IN')} km` : "";
    if (event_type === 'fuel') {
        msg = `⛽ Fuel expense saved\n• Type: ${finalFuelName}\n• Amount: ₹${finalMoney.toFixed(2)}\n• Litres: ${finalLitres.toFixed(3)} L\n• Price: ₹${finalPricePerLitre.toFixed(2)}/L${odoLine}`;
    } else if (event_type === 'service') {
        const amountLine = finalMoney !== null ? `\n• Amount: ₹${finalMoney.toFixed(2)}` : "";
        msg = `🔧 Bike service expense saved\n• Category: ${finalCategory}${amountLine}\n• Description: ${finalDescription}${odoLine}`;
    } else {
        msg = `📝 Bike observation logged\n• Category: ${finalCategory}\n• Description: ${finalDescription}${odoLine}`;
    }
    if (warnings.length > 0) msg += `\n\n${warnings.join('\n')}`;
    await notify(msg);

    return { success: true, id: uniqueId, message: `Bike ${event_type} entry recorded successfully.` };
}

module.exports = {
    BIKE_CATEGORIES,
    findLatestBikeEntry,
    deleteBikeEntry,
    bikeEntryTime,
    logBikeEventDeclaration,
    ensureBikeSheetsExist,
    getFuelPrices,
    refreshFuelPrices,
    getLatestOdometer,
    isDuplicateBikeEntry,
    computeFuelDetails,
    executeLogBikeEvent,
    formatISTDate,
    formatISTDateTime
};
