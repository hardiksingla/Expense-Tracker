// Telegram API stub (intercepts global fetch) and a scripted fake Gemini client.

const realFetch = globalThis.fetch;

function installTelegramStub() {
    const sent = [];
    const state = { failNextWith400: 0, failAll: false, fileBytes: Buffer.from('fake-jpeg-bytes') };
    let nextMessageId = 1000;
    globalThis.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (!u.startsWith('https://api.telegram.org/')) return realFetch(url, opts);
        if (u.startsWith('https://api.telegram.org/file/')) {
            sent.push({ method: 'downloadFile', body: { url: u } });
            return new Response(state.fileBytes, { status: 200 });
        }
        const method = u.split('/').pop();
        const body = opts.body ? JSON.parse(opts.body) : {};
        sent.push({ method, body });
        if (state.failAll) {
            return new Response(JSON.stringify({ ok: false, description: 'Internal' }), { status: 500 });
        }
        if (method === 'sendMessage' && body.parse_mode && state.failNextWith400 > 0) {
            state.failNextWith400--;
            return new Response(JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }), { status: 400 });
        }
        const result = method === 'getFile' ? { file_id: body.file_id, file_path: `photos/${body.file_id}.jpg`, file_size: state.fileBytes.length }
            : method === 'sendMessage' ? { message_id: ++nextMessageId } : {};
        if (method === 'sendMessage') body._messageId = result.message_id;
        return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    return {
        sent,
        state,
        messages: () => sent.filter(s => s.method === 'sendMessage').map(s => s.body),
        texts: () => sent.filter(s => s.method === 'sendMessage').map(s => s.body.text),
        /** Latest content of every message that has buttons: sendMessage + later editMessageText. */
        cards: () => {
            const byId = new Map();
            for (const s of sent) {
                if (s.method === 'sendMessage' && s.body.reply_markup?.inline_keyboard) byId.set(s.body._messageId, { id: s.body._messageId, ...s.body });
                if (s.method === 'editMessageText') byId.set(s.body.message_id, { id: s.body.message_id, ...s.body });
                if (s.method === 'editMessageReplyMarkup' && byId.has(s.body.message_id)) byId.get(s.body.message_id).reply_markup = s.body.reply_markup;
            }
            return [...byId.values()];
        },
        /** Text + flat list of buttons ({text, data}) of the most recently sent/edited card. */
        lastCard: () => {
            const last = [...sent].reverse().find(s => (s.method === 'sendMessage' && s.body.reply_markup?.inline_keyboard) || s.method === 'editMessageText');
            if (!last) return null;
            const id = last.body._messageId ?? last.body.message_id;
            const buttons = (last.body.reply_markup?.inline_keyboard || []).flat().map(b => ({ text: b.text, data: b.callback_data }));
            return { id, text: last.body.text, buttons };
        },
        toasts: () => sent.filter(s => s.method === 'answerCallbackQuery').map(s => s.body.text),
        clear: () => { sent.length = 0; state.failNextWith400 = 0; state.failAll = false; },
        restore: () => { globalThis.fetch = realFetch; }
    };
}

/**
 * Fake @google/genai client. `script` is an array of steps; each step is either
 *  - an Error to throw,
 *  - { calls: [{name, args}], text, usage } for a model turn (usage = Gemini usageMetadata),
 *  - a function (request) => step.
 */
function createFakeGenAI() {
    const requests = [];
    let script = [];
    const factory = (apiKey, candidate) => ({
        models: {
            generateContent: async (req) => {
                requests.push({ apiKey, provider: candidate?.provider, model: req.model, config: req.config, contents: JSON.parse(JSON.stringify(req.contents)) });
                let step = script.shift();
                if (typeof step === 'function') step = step(req);
                if (step && typeof step.then === 'function') step = await step; // e.g. a request that hangs
                if (!step) step = { text: '' };
                if (step instanceof Error) throw step;
                const parts = [];
                if (step.text) parts.push({ text: step.text });
                (step.calls || []).forEach((c, i) => parts.push({ functionCall: { name: c.name, args: c.args, id: `call_${i}` } }));
                return {
                    candidates: [{ content: { role: 'model', parts } }],
                    functionCalls: (step.calls || []).map((c, i) => ({ name: c.name, args: c.args, id: `call_${i}` })),
                    text: step.text || undefined,
                    usageMetadata: step.usage
                };
            }
        }
    });
    return {
        factory,
        requests,
        setScript: (s) => { script = [...s]; requests.length = 0; },
        remaining: () => script.length
    };
}

module.exports = { installTelegramStub, createFakeGenAI };
