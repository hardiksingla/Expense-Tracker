const TELEGRAM_MAX_LEN = 4096;
const CHUNK_LEN = 3800; // leave room for HTML tags added by formatting

const BOT_COMMANDS = [
    { command: 'start', description: 'Setup instructions' },
    { command: 'help', description: 'List all commands' },
    { command: 'today', description: "Today's total" },
    { command: 'month', description: "This month's total" },
    { command: 'avg', description: 'Average spend per day this month' },
    { command: 'overview', description: 'Category breakdown (optionally: /overview October)' },
    { command: 'misc', description: 'Log to the Misc tab (e.g. /misc 500 gift)' },
    { command: 'last', description: 'Show the last expense' },
    { command: 'undo', description: 'Delete the last entry (both sheets for bike expenses)' },
    { command: 'cancel', description: 'Discard the receipt waiting to be split' },
    { command: 'dashboard', description: 'Get a link to the web dashboard' },
    { command: 'status', description: 'Show linked spreadsheets' },
    { command: 'expensesheet', description: 'Link personal expense sheet' },
    { command: 'bikesheet', description: 'Link bike tracker sheet' },
    { command: 'refreshfuel', description: 'Reload fuel prices from the bike sheet' },
    { command: 'revoke', description: 'Sign out all dashboard links' }
];

function escapeHtml(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Converts the light Markdown used in bot replies (and typical Gemini output) to Telegram HTML:
 * ```code blocks```, `inline code`, **bold**. Everything else is escaped.
 */
function markdownToTelegramHtml(text) {
    const placeholders = [];
    const keep = (html) => { placeholders.push(html); return `\u0000${placeholders.length - 1}\u0000`; };

    let out = String(text);
    out = out.replace(/```(?:[a-zA-Z0-9_-]+\n)?([\s\S]*?)```/g, (_, code) => keep(`<pre>${escapeHtml(code)}</pre>`));
    out = out.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${escapeHtml(code)}</code>`));
    out = escapeHtml(out);
    out = out.replace(/\*\*([^*\n][\s\S]*?)\*\*/g, '<b>$1</b>');
    out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => placeholders[Number(i)]);
    return out;
}

function stripMarkdown(text) {
    return String(text).replace(/```(?:[a-zA-Z0-9_-]+\n)?([\s\S]*?)```/g, '$1').replace(/`([^`\n]+)`/g, '$1').replace(/\*\*([\s\S]*?)\*\*/g, '$1');
}

/** Splits long text into Telegram-sized chunks, preferring line boundaries. */
function splitMessage(text, limit = CHUNK_LEN) {
    const str = String(text);
    if (str.length <= limit) return [str];
    const chunks = [];
    let current = '';
    for (const line of str.split('\n')) {
        const piece = current ? `${current}\n${line}` : line;
        if (piece.length <= limit) { current = piece; continue; }
        if (current) chunks.push(current);
        if (line.length <= limit) { current = line; continue; }
        // single very long line
        let rest = line;
        while (rest.length > limit) { chunks.push(rest.slice(0, limit)); rest = rest.slice(limit); }
        current = rest;
    }
    if (current) chunks.push(current);
    return chunks;
}

async function callTelegram(method, body) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) {
        console.error("Missing TELEGRAM_BOT_TOKEN to call Telegram API");
        return { ok: false, description: 'missing token' };
    }
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    let data = null;
    try { data = await res.json(); } catch (_) { /* non-JSON */ }
    if (!res.ok || !data || data.ok === false) {
        return { ok: false, status: res.status, description: data?.description || `HTTP ${res.status}` };
    }
    return data;
}

async function sendTelegramReply(chatId, text) {
    if (text === undefined || text === null || String(text).trim() === '') return false;
    let allOk = true;
    for (const chunk of splitMessage(text)) {
        try {
            let result = await callTelegram('sendMessage', {
                chat_id: chatId,
                text: markdownToTelegramHtml(chunk),
                parse_mode: 'HTML',
                disable_web_page_preview: true
            });
            if (!result.ok && result.status === 400) {
                // Formatting rejected - resend as plain text so the user still gets the message
                console.warn(`Telegram rejected HTML (${result.description}); resending as plain text.`);
                result = await callTelegram('sendMessage', { chat_id: chatId, text: stripMarkdown(chunk).slice(0, TELEGRAM_MAX_LEN) });
            }
            if (!result.ok) {
                allOk = false;
                console.error(`Failed to send telegram message: ${result.description}`);
            }
        } catch (e) {
            allOk = false;
            console.error("Failed to send telegram message:", e);
        }
    }
    return allOk;
}

// ---- Messages with inline buttons (receipt splitting) ----

function fitText(text) {
    const str = String(text);
    return str.length > CHUNK_LEN ? `${str.slice(0, CHUNK_LEN - 1)}…` : str;
}

/** Sends one message with an inline keyboard. Returns its message_id, or null on failure. */
async function sendMessageWithButtons(chatId, text, inlineKeyboard, extra = {}) {
    const markup = inlineKeyboard ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {};
    const base = { chat_id: chatId, disable_web_page_preview: true, ...markup, ...extra };
    try {
        let res = await callTelegram('sendMessage', { ...base, text: markdownToTelegramHtml(fitText(text)), parse_mode: 'HTML' });
        if (!res.ok && res.status === 400) {
            console.warn(`Telegram rejected HTML (${res.description}); resending as plain text.`);
            res = await callTelegram('sendMessage', { ...base, text: stripMarkdown(fitText(text)) });
        }
        if (!res.ok) { console.error(`Failed to send message: ${res.description}`); return null; }
        return res.result?.message_id ?? null;
    } catch (e) {
        console.error('Failed to send message:', e.message);
        return null;
    }
}

/** Replaces a message's text and buttons. Returns true if the message now shows this content. */
async function editMessageWithButtons(chatId, messageId, text, inlineKeyboard) {
    const base = { chat_id: chatId, message_id: messageId, disable_web_page_preview: true, reply_markup: { inline_keyboard: inlineKeyboard || [] } };
    try {
        let res = await callTelegram('editMessageText', { ...base, text: markdownToTelegramHtml(fitText(text)), parse_mode: 'HTML' });
        if (!res.ok && /not modified/i.test(res.description || '')) return true;
        if (!res.ok && res.status === 400 && /parse|entit/i.test(res.description || '')) {
            res = await callTelegram('editMessageText', { ...base, text: stripMarkdown(fitText(text)) });
            if (!res.ok && /not modified/i.test(res.description || '')) return true;
        }
        if (!res.ok) console.warn(`editMessageText failed: ${res.description}`);
        return !!res.ok;
    } catch (e) {
        console.error('editMessageText failed:', e.message);
        return false;
    }
}

/** Removes the buttons from an older message (best effort). */
async function clearButtons(chatId, messageId) {
    if (!messageId) return;
    try {
        await callTelegram('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
    } catch (_) { /* best effort */ }
}

/**
 * Button taps only reach the webhook if its allowed_updates includes callback_query. The default
 * (empty list) includes it; if the webhook was registered with an explicit list without it, add it,
 * keeping the same URL and secret. Checked once per instance.
 */
let callbackUpdatesChecked = false;
async function ensureCallbackUpdates() {
    if (callbackUpdatesChecked) return;
    callbackUpdatesChecked = true;
    try {
        const info = await callTelegram('getWebhookInfo', {});
        const allowed = info?.result?.allowed_updates;
        const url = info?.result?.url;
        if (!url || !Array.isArray(allowed) || !allowed.length || allowed.includes('callback_query')) return;
        const body = { url, allowed_updates: [...allowed, 'callback_query'] };
        if (process.env.TELEGRAM_WEBHOOK_SECRET) body.secret_token = process.env.TELEGRAM_WEBHOOK_SECRET;
        const res = await callTelegram('setWebhook', body);
        console.log(`[Telegram] Enabled button taps (callback_query) on the webhook: ${res.ok ? 'ok' : res.description}`);
    } catch (e) {
        console.warn('[Telegram] Could not check webhook allowed_updates:', e.message);
    }
}

/** Stops the loading spinner on a tapped button; optional short toast text. */
async function answerCallbackQuery(callbackQueryId, text) {
    try {
        await callTelegram('answerCallbackQuery', { callback_query_id: callbackQueryId, ...(text ? { text: String(text).slice(0, 190) } : {}) });
    } catch (_) { /* best effort */ }
}

async function sendChatAction(chatId, action = 'typing') {
    try {
        await callTelegram('sendChatAction', { chat_id: chatId, action });
    } catch (_) { /* best effort */ }
}

/** Downloads a file the user sent (photo/document) via getFile. Throws on failure. */
async function downloadTelegramFile(fileId, maxBytes = 20 * 1024 * 1024) {
    const info = await callTelegram('getFile', { file_id: fileId });
    const filePath = info?.result?.file_path;
    if (!info.ok || !filePath) throw new Error(`getFile failed: ${info.description || 'no file_path'}`);
    if (info.result.file_size && info.result.file_size > maxBytes) throw new Error('file too large');
    const res = await fetch(`https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${filePath}`);
    if (!res.ok) throw new Error(`file download failed: HTTP ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error('file too large');
    return buffer;
}

let commandsRegistered = false;
async function registerBotCommands() {
    if (commandsRegistered) return;
    try {
        const result = await callTelegram('setMyCommands', { commands: BOT_COMMANDS });
        if (result.ok) commandsRegistered = true;
    } catch (e) {
        console.warn("setMyCommands failed:", e.message);
    }
}

module.exports = {
    BOT_COMMANDS,
    escapeHtml,
    markdownToTelegramHtml,
    stripMarkdown,
    splitMessage,
    callTelegram,
    sendTelegramReply,
    sendChatAction,
    sendMessageWithButtons,
    editMessageWithButtons,
    clearButtons,
    answerCallbackQuery,
    ensureCallbackUpdates,
    downloadTelegramFile,
    registerBotCommands
};
