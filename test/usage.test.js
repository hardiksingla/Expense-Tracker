require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeGenAI } = require('./helpers/stubs');
const gemini = require('../lib/gemini');
const usage = require('../lib/usage');
const { toGeminiResponse } = require('../lib/openaiCompat');

const fake = createFakeGenAI();
gemini.setGenAIClientFactory(fake.factory);

const G_USAGE = { promptTokenCount: 1000, cachedContentTokenCount: 600, candidatesTokenCount: 50, thoughtsTokenCount: 20, totalTokenCount: 1070 };

function captureFlushes() {
    const flushes = [];
    usage.setUsageSink((writes, meta) => { flushes.push({ writes, meta }); });
    return flushes;
}

function withEnv(vars, fn) {
    const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
    Object.assign(process.env, vars);
    return Promise.resolve(fn()).finally(() => Object.assign(process.env, saved));
}

test.afterEach(() => usage.setUsageSink(null));

test('normalizeUsage: Gemini counts thoughts as output; cached is part of input', () => {
    assert.deepEqual(usage.normalizeUsage(G_USAGE), {
        inputTokens: 1000, cachedInputTokens: 600, outputTokens: 70, reasoningTokens: 20, totalTokens: 1070
    });
    assert.equal(usage.normalizeUsage({ promptTokenCount: 10, toolUsePromptTokenCount: 5, candidatesTokenCount: 2 }).inputTokens, 15);
});

test('normalizeUsage: OpenAI-compatible usage (as passed through by openaiCompat)', () => {
    const res = toGeminiResponse({
        choices: [{ message: { content: 'hi' } }],
        usage: { prompt_tokens: 800, completion_tokens: 120, total_tokens: 920, prompt_tokens_details: { cached_tokens: 512 }, completion_tokens_details: { reasoning_tokens: 100 } }
    });
    assert.deepEqual(usage.normalizeUsage(res.usageMetadata), {
        inputTokens: 800, cachedInputTokens: 512, outputTokens: 120, reasoningTokens: 100, totalTokens: 920
    });
    // DeepSeek-style cache field, no total
    assert.deepEqual(usage.normalizeUsage({ prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 40 }), {
        inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, reasoningTokens: 0, totalTokens: 110
    });
    assert.equal(usage.normalizeUsage(undefined), null);
    assert.equal(usage.normalizeUsage({ foo: 1 }), null);
});

test('computeCost: uncached, cached and output tokens at their own rates', () => {
    const tokens = { inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 100_000 };
    assert.equal(usage.computeCost(tokens, { inputPerM: 1, cachedInputPerM: 0.25, outputPerM: 4 }), 0.6 + 0.1 + 0.4);
    assert.equal(usage.computeCost(tokens, { inputPerM: 1, outputPerM: 4 }), 1 + 0.4, 'cached defaults to the input rate');
    assert.equal(usage.computeCost(tokens, undefined), null);
});

test('buildUsageWrites: free and paid usage go to separate rows; only paid usage is billed', () => {
    const tok = (i, c, o) => ({ inputTokens: i, cachedInputTokens: c, outputTokens: o, reasoningTokens: 0, totalTokens: i + o });
    const calls = [
        { model: 'free-m', paid: false, status: 'retry', errorMsg: '429', usage: null },
        { model: 'free-m', paid: false, status: 'ok', usage: tok(1000, 0, 100), turn: 1 },
        { model: 'paid-m', paid: true, status: 'ok', usage: tok(2000, 1000, 200), turn: 2 }
    ];
    const prices = new Map([
        ['free-m', { inputPerM: 1, outputPerM: 10 }],
        ['paid-m', { inputPerM: 2, cachedInputPerM: 1, outputPerM: 20 }]
    ]);
    const now = new Date('2026-12-06T20:00:00Z'); // 7 Dec in IST
    const { callDocs, dailyOps, userInc } = usage.buildUsageWrites(calls, { chatId: 42, requestId: 'tg:1', feature: 'chat', prices, now });

    assert.equal(callDocs.length, 3);
    assert.equal(callDocs[0].hasUsage, false);
    assert.equal(callDocs[0].listCostUsd, null);
    assert.equal(callDocs[1].costUsd, 0, 'free key: nothing billed');
    assert.equal(callDocs[1].listCostUsd, 0.002);
    assert.equal(callDocs[2].costUsd, 0.007, '1000 uncached*2 + 1000 cached*1 + 200 out*20, per million');
    assert.ok(callDocs.every(d => d.chatId === 42 && d.requestId === 'tg:1' && d.feature === 'chat'));

    const byId = Object.fromEntries(dailyOps.map(o => [o.updateOne.filter._id, o.updateOne.update]));
    assert.deepEqual(Object.keys(byId).sort(), ['42|2026-12-07|free-m|free', '42|2026-12-07|paid-m|paid']);
    assert.deepEqual(byId['42|2026-12-07|free-m|free'].$inc, { calls: 1, failedCalls: 1, inputTokens: 1000, outputTokens: 100, listCostUsd: 0.002 });
    assert.equal(byId['42|2026-12-07|paid-m|paid'].$inc.requests, 1, 'the task counts once, on the tier that answered it');
    assert.equal(byId['42|2026-12-07|free-m|free'].$inc.requests, undefined);
    assert.deepEqual(byId['42|2026-12-07|paid-m|paid'].$setOnInsert, { chatId: 42, day: '2026-12-07', model: 'paid-m', paid: true });

    assert.equal(userInc['usage.free.inputTokens'], 1000);
    assert.equal(userInc['usage.paid.cachedInputTokens'], 1000);
    assert.equal(userInc['usage.paid.costUsd'], 0.007);
    assert.equal(userInc['usage.free.costUsd'], undefined);

    assert.equal(usage.buildUsageWrites(calls, { chatId: null }).userInc, null, 'no user update without a chat');
});

test('chat message: every model call is recorded with its turn, including failed attempts', async () => {
    const flushes = captureFlushes();
    const quota = Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 });
    fake.setScript([quota, { text: 'Hi there!', usage: G_USAGE }]);
    const r = await gemini.processExpenseMessage('hello', 'sheet', { chatId: 7, sendTelegramReply: async () => {} });
    assert.equal(r.success, true);
    assert.equal(flushes.length, 1, 'one write per message');
    const { writes, meta } = flushes[0];
    assert.equal(meta.chatId, 7);
    assert.equal(meta.feature, 'chat');
    assert.deepEqual(writes.callDocs.map(d => [d.status, d.paid, d.turn, d.inputTokens]), [['retry', false, 1, 0], ['ok', false, 1, 1000]]);
    assert.match(writes.callDocs[0].keyLabel, /^primary key #\d$/);
    assert.ok(!JSON.stringify(writes).includes('key-a') && !JSON.stringify(writes).includes('key-b'), 'API keys are never stored');
    assert.equal(writes.userInc['usage.free.requests'], 1);
    assert.equal(writes.userInc['usage.free.failedCalls'], 1);
});

test('paid fallback usage is recorded as paid', async () => {
    const flushes = captureFlushes();
    await withEnv({ FALLBACK_API_KEY: 'paid-key', FALLBACK_MODEL: 'paid-model', FALLBACK_BASE_URL: '' }, async () => {
        const down = Object.assign(new Error('API key not valid'), { status: 403 });
        fake.setScript([down, down, down, { text: 'Answer', usage: G_USAGE }]);
        const r = await gemini.processExpenseMessage('hello', 'sheet', { chatId: 8, sendTelegramReply: async () => {} });
        assert.equal(r.usedPaidKey, true);
    });
    const docs = flushes[0].writes.callDocs;
    assert.deepEqual(docs.map(d => [d.paid, d.status, d.model]), [[false, 'skip', 'test-model'], [false, 'skip', 'test-model'], [false, 'skip', 'test-model'], [true, 'ok', 'paid-model']]);
    assert.equal(flushes[0].writes.userInc['usage.paid.requests'], 1);
    assert.equal(flushes[0].writes.userInc['usage.paid.outputTokens'], 70);
    assert.equal(flushes[0].writes.userInc['usage.free.requests'], undefined);
});

test('one-shot AI tasks take the chat id from the surrounding context', async () => {
    const flushes = captureFlushes();
    fake.setScript([{ text: '{"ok":true}', usage: G_USAGE }]);
    const r = await usage.runWithUsageContext({ chatId: 99, requestId: 'tg:555' },
        () => gemini.generateStructured({ feature: 'receipt_extract', parts: [{ text: 'x' }], systemInstruction: 's' }));
    assert.deepEqual(r.data, { ok: true });
    assert.equal(flushes[0].meta.chatId, 99);
    assert.equal(flushes[0].meta.requestId, 'tg:555');
    assert.equal(flushes[0].writes.callDocs[0].feature, 'receipt_extract');
});

test('a failing usage write never breaks the reply', async () => {
    usage.setUsageSink(() => { throw new Error('db down'); });
    fake.setScript([{ text: 'Still here', usage: G_USAGE }]);
    const r = await gemini.processExpenseMessage('hello', 'sheet', { chatId: 1, sendTelegramReply: async () => {} });
    assert.equal(r.finalReply, 'Still here');
});

test('default prices cover every model in use, and Gemini 3.6 Flash goes up on 2027-01-01', () => {
    const { DEFAULT_MODEL_PRICES, pickPrices } = require('../lib/modelPrices');
    const dec = pickPrices(DEFAULT_MODEL_PRICES, new Date('2026-12-31T23:00:00Z'));
    for (const m of ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'qwen/qwen3.8-flash']) assert.ok(dec.get(m), `price for ${m}`);
    assert.deepEqual([dec.get('gemini-3.6-flash').inputPerM, dec.get('gemini-3.6-flash').outputPerM], [0.75, 3.75]);
    const jan = pickPrices(DEFAULT_MODEL_PRICES, new Date('2027-01-01T00:00:01Z'));
    assert.deepEqual([jan.get('gemini-3.6-flash').inputPerM, jan.get('gemini-3.6-flash').cachedInputPerM, jan.get('gemini-3.6-flash').outputPerM], [1.5, 0.15, 7.5]);
    // Velona: Alibaba list price + 0.5% forex buffer + 7% platform fee
    assert.equal(dec.get('qwen/qwen3.8-flash').inputPerM, 0.161303);
});

test('a model_prices row overrides the default for the same model', () => {
    const { DEFAULT_MODEL_PRICES, pickPrices } = require('../lib/modelPrices');
    const dbRow = { model: 'qwen/qwen3.8-flash', inputPerM: 0.2, outputPerM: 0.6, effectiveFrom: new Date(0), _fromDb: true };
    assert.equal(pickPrices([...DEFAULT_MODEL_PRICES, dbRow]).get('qwen/qwen3.8-flash').inputPerM, 0.2);
    assert.equal(pickPrices([dbRow, ...DEFAULT_MODEL_PRICES]).get('qwen/qwen3.8-flash').inputPerM, 0.2, 'order does not matter');
});

test('paid fallback on a priced model is billed; free Gemini is not', async () => {
    const flushes = captureFlushes();
    await withEnv({ GEMINI_MODEL: 'gemini-3.6-flash', FALLBACK_API_KEY: 'paid-key', FALLBACK_MODEL: 'qwen/qwen3.8-flash', FALLBACK_BASE_URL: '' }, async () => {
        const down = Object.assign(new Error('API key not valid'), { status: 403 });
        fake.setScript([down, down, down, { text: 'ok', usage: { promptTokenCount: 1_000_000, candidatesTokenCount: 0 } }]);
        await gemini.processExpenseMessage('hello', 'sheet', { chatId: 5, sendTelegramReply: async () => {} });
    });
    const paid = flushes[0].writes.callDocs.find(d => d.paid);
    assert.equal(paid.costUsd, 0.161303);
    assert.ok(flushes[0].writes.callDocs.filter(d => !d.paid).every(d => d.costUsd === 0));
});

test('USD -> INR rate: env override, live rate cached, fallback when the live rate fails', async () => {
    const fx = require('../lib/fxRate');
    const saved = process.env.USD_INR_RATE;
    try {
        process.env.USD_INR_RATE = '90';
        assert.deepEqual(await fx.getUsdInrRate(), { rate: 90, source: 'env', asOf: null });
        delete process.env.USD_INR_RATE;

        let calls = 0;
        fx.setFetch(async () => { calls++; return { ok: true, json: async () => ({ rates: { INR: 92.58 }, time_last_update_unix: 1797811351 }) }; });
        const live = await fx.getUsdInrRate();
        assert.equal(live.rate, 92.58);
        assert.equal(live.source, 'live');
        await fx.getUsdInrRate();
        assert.equal(calls, 1, 'second call is served from the cache');

        fx.setFetch(async () => { throw new Error('offline'); });
        assert.deepEqual(await fx.getUsdInrRate(), { rate: fx.FALLBACK_RATE, source: 'fallback', asOf: null });
    } finally {
        fx.setFetch(null);
        if (saved === undefined) delete process.env.USD_INR_RATE; else process.env.USD_INR_RATE = saved;
    }
});
