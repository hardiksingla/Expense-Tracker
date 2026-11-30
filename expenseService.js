// Backward-compatible facade. The implementation now lives in ./lib:
//   lib/sheets.js   - Google Sheets client + worksheet title cache
//   lib/time.js     - IST date helpers
//   lib/expenses.js - personal expense sheet operations
//   lib/bike.js     - Triumph Speed 400 bike tracker
//   lib/gemini.js   - Gemini agent loop
const { getSheetsClient, setSheetsClient } = require('./lib/sheets');
const { formatISTDate, formatISTDateTime, getMonthSheetName } = require('./lib/time');
const expenses = require('./lib/expenses');
const bike = require('./lib/bike');
const gemini = require('./lib/gemini');

module.exports = {
    processExpenseMessage: gemini.processExpenseMessage,
    getTodayTotal: expenses.getTodayTotal,
    getMonthTotal: expenses.getMonthTotal,
    getAveragePerDayThisMonth: expenses.getAveragePerDayThisMonth,
    getCategoryOverviewThisMonth: expenses.getCategoryOverviewThisMonth,
    undoLastExpense: expenses.undoLastExpense,
    getLastExpense: expenses.getLastExpense,
    getAllExpenses: expenses.getAllExpenses,
    verifySpreadsheetAccess: expenses.verifySpreadsheetAccess,
    queryExpenses: expenses.queryExpenses,
    isRetryableGeminiError: gemini.isRetryableGeminiError,
    sleep: gemini.sleep,
    // Bike service exports
    executeLogBikeEvent: bike.executeLogBikeEvent,
    ensureBikeSheetsExist: bike.ensureBikeSheetsExist,
    getFuelPrices: bike.getFuelPrices,
    refreshFuelPrices: bike.refreshFuelPrices,
    computeFuelDetails: bike.computeFuelDetails,
    getLatestOdometer: bike.getLatestOdometer,
    isDuplicateBikeEntry: bike.isDuplicateBikeEntry,
    logBikeEventDeclaration: bike.logBikeEventDeclaration,
    executeLogExpense: expenses.executeLogExpense,
    getSheetsClient,
    setSheetsClient,
    getMonthSheetName,
    formatISTDateTime,
    formatISTDate,
    BIKE_CATEGORIES: bike.BIKE_CATEGORIES
};
