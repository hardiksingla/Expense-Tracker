// Must be required FIRST by every test file: isolates tests from the real .env
// (dotenv never overrides variables that are already set) and from real services.
process.env.NODE_ENV = 'test';
process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
process.env.TELEGRAM_WEBHOOK_SECRET = 'test-webhook-secret';
process.env.GEMINI_API_KEY = 'key-a,key-b';
process.env.GEMINI_MODEL = 'test-model';
process.env.GEMINI_BASE_URL = '';
process.env.FALLBACK_API_KEY = '';
process.env.FALLBACK_BASE_URL = '';
process.env.FALLBACK_MODEL = '';
process.env.Hardiksingla07_SPREADSHEET_ID = '';
process.env.GOOGLE_CREDENTIALS = '';
process.env.MONGO_URI = process.env.TEST_MONGO_URI || '';
process.env.JWT_SECRET = '';
process.env.SPREADSHEET_ID = '';
process.env.BIKE_SPREADSHEET_ID = '';
process.env.WHATSAPP_WEBHOOK_SECRET = '';
process.env.MONGO_CONNECT_TIMEOUT_MS = process.env.MONGO_CONNECT_TIMEOUT_MS || '1500';
process.env.MONGO_RECONNECT_WAIT_MS = process.env.MONGO_RECONNECT_WAIT_MS || '1500';
process.env.DOTENV_CONFIG_QUIET = 'true';

const { setSheetsClient } = require('../../lib/sheets');
const { createFakeSheets } = require('./fakeSheets');

const fakeSheets = createFakeSheets();
setSheetsClient(fakeSheets);

module.exports = { fakeSheets };
