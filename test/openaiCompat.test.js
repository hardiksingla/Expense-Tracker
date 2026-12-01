require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createOpenAICompatClient, toOpenAIMessages, toJsonSchema } = require('../lib/openaiCompat');

test('Gemini schema types are converted to JSON Schema', () => {
    assert.deepEqual(
        toJsonSchema({ type: 'OBJECT', properties: { a: { type: 'NUMBER' }, b: { type: 'STRING', enum: ['X'] } }, required: ['a'] }),
        { type: 'object', properties: { a: { type: 'number' }, b: { type: 'string', enum: ['X'] } }, required: ['a'] }
    );
});

test('a multi-turn tool conversation keeps tool-call ids matched (even when Gemini omitted them)', () => {
    const contents = [
        { role: 'user', parts: [{ text: '25 tea and 45 samosa' }] },
        { role: 'model', parts: [{ functionCall: { name: 'logExpense', args: { amount: 25 } } }, { functionCall: { name: 'logExpense', args: { amount: 45 } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'logExpense', response: { success: true } } }, { functionResponse: { name: 'logExpense', response: { success: true } } }] }
    ];
    const msgs = toOpenAIMessages(contents, 'SYS');
    assert.deepEqual(msgs.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'tool']);
    assert.deepEqual(msgs[2].tool_calls.map(c => c.id), msgs.slice(3).map(m => m.tool_call_id));
    assert.equal(msgs[2].tool_calls[1].function.arguments, '{"amount":45}');
});

test('client sends an OpenAI request and returns a Gemini-shaped response', async () => {
    let sent;
    const fetchImpl = async (url, opts) => {
        sent = { url, headers: opts.headers, body: JSON.parse(opts.body) };
        return new Response(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'logExpense', arguments: '{"amount":150}' } }] } }] }), { status: 200 });
    };
    const client = createOpenAICompatClient({ baseUrl: 'https://example.test/v1/', apiKey: 'k', fetchImpl });
    const r = await client.models.generateContent({
        model: 'qwen/x',
        contents: [{ role: 'user', parts: [{ text: '150 lunch' }] }],
        config: { systemInstruction: 'SYS', tools: [{ functionDeclarations: [{ name: 'logExpense', description: 'd', parameters: { type: 'OBJECT', properties: {} } }] }] }
    });
    assert.equal(sent.url, 'https://example.test/v1/chat/completions');
    assert.equal(sent.headers.authorization, 'Bearer k');
    assert.equal(sent.body.tools[0].function.parameters.type, 'object');
    assert.deepEqual(r.functionCalls, [{ name: 'logExpense', args: { amount: 150 }, id: 'c1' }]);
    assert.equal(r.candidates[0].content.parts[0].functionCall.name, 'logExpense');
    assert.equal(r.text, undefined);
});

test('HTTP errors carry the status so the fallback logic can classify them', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ error: { message: 'Insufficient balance', code: 'insufficient_balance' } }), { status: 402 });
    const client = createOpenAICompatClient({ baseUrl: 'https://example.test/v1', apiKey: 'k', fetchImpl });
    await assert.rejects(client.models.generateContent({ model: 'm', contents: [] }), (e) => e.status === 402 && /Insufficient balance/.test(e.message));
});
