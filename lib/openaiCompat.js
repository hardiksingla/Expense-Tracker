// Adapter that lets an OpenAI-compatible chat API (e.g. Velona's https://velona.in/v1, serving
// Qwen / DeepSeek) stand in for a @google/genai client. The agent loop keeps working in Gemini's
// format; requests are translated to /chat/completions and responses back to Gemini's shape.

/** Gemini schema types are upper-case ("OBJECT", "STRING"); JSON Schema wants lower-case. */
function toJsonSchema(schema) {
    if (Array.isArray(schema)) return schema.map(toJsonSchema);
    if (!schema || typeof schema !== 'object') return schema;
    return Object.fromEntries(Object.entries(schema).map(([k, v]) =>
        [k, k === 'type' && typeof v === 'string' ? v.toLowerCase() : toJsonSchema(v)]));
}

function toOpenAITools(config) {
    const decls = (config?.tools || []).flatMap(t => t.functionDeclarations || []);
    return decls.map(d => ({
        type: 'function',
        function: { name: d.name, description: d.description, parameters: toJsonSchema(d.parameters) }
    }));
}

/**
 * Gemini `contents` -> OpenAI `messages`. Tool calls need ids that match their results; Gemini
 * may omit them, so missing ids are derived from position (model turn k, call i).
 */
function toOpenAIMessages(contents, systemInstruction) {
    const messages = [];
    if (systemInstruction) messages.push({ role: 'system', content: String(systemInstruction) });
    let lastCallIds = [];
    contents.forEach((turn, k) => {
        const parts = turn.parts || [];
        if (turn.role === 'model') {
            const text = parts.filter(p => p.text && !p.thought).map(p => p.text).join('');
            const calls = parts.filter(p => p.functionCall).map((p, i) => ({
                id: p.functionCall.id || `call_${k}_${i}`,
                type: 'function',
                function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args || {}) }
            }));
            lastCallIds = calls.map(c => c.id);
            const msg = { role: 'assistant', content: text || null };
            if (calls.length) msg.tool_calls = calls;
            messages.push(msg);
            return;
        }
        const responses = parts.filter(p => p.functionResponse);
        if (responses.length) {
            responses.forEach((p, i) => messages.push({
                role: 'tool',
                tool_call_id: p.functionResponse.id || lastCallIds[i] || `call_${k - 1}_${i}`,
                content: JSON.stringify(p.functionResponse.response ?? {})
            }));
        }
        const text = parts.filter(p => p.text).map(p => p.text).join('');
        const images = parts.filter(p => p.inlineData?.data);
        if (images.length) {
            const content = images.map(p => ({
                type: 'image_url',
                image_url: { url: `data:${p.inlineData.mimeType || 'image/jpeg'};base64,${p.inlineData.data}` }
            }));
            if (text) content.push({ type: 'text', text });
            messages.push({ role: 'user', content });
        } else if (text) {
            messages.push({ role: 'user', content: text });
        }
    });
    return messages;
}

/** Tool-call arguments arrive as a JSON string; some models wrap it in ``` fences or add stray text. */
function parseArgs(raw) {
    if (raw && typeof raw === 'object') return raw;
    const text = String(raw || '').trim();
    if (!text) return {};
    try { return JSON.parse(text); } catch { /* try to repair below */ }
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) {
        try { return JSON.parse(text.slice(start, end + 1)); } catch { /* give up below */ }
    }
    console.warn(`[openaiCompat] Could not parse tool arguments: ${text.slice(0, 300)}`);
    return {};
}

/** OpenAI chat completion -> the subset of a Gemini response the agent loop reads. */
function toGeminiResponse(json) {
    const msg = json?.choices?.[0]?.message;
    if (!msg) return { candidates: [], functionCalls: [], text: undefined, usageMetadata: json?.usage };
    const functionCalls = (msg.tool_calls || []).map(c => ({ name: c.function?.name, args: parseArgs(c.function?.arguments), id: c.id }));
    const text = typeof msg.content === 'string' && msg.content.trim() ? msg.content : undefined;
    const parts = [];
    if (text) parts.push({ text });
    functionCalls.forEach(fc => parts.push({ functionCall: fc }));
    return { candidates: [{ content: { role: 'model', parts } }], functionCalls, text, usageMetadata: json.usage };
}

function createOpenAICompatClient({ baseUrl, apiKey, fetchImpl = (...a) => fetch(...a) }) {
    const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
    return {
        models: {
            async generateContent({ model, contents, config = {} }) {
                const body = { model, messages: toOpenAIMessages(contents, config.systemInstruction) };
                const tools = toOpenAITools(config);
                if (tools.length) body.tools = tools;
                const res = await fetchImpl(url, {
                    method: 'POST',
                    signal: config.abortSignal,
                    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
                    body: JSON.stringify(body)
                });
                const json = await res.json().catch(() => ({}));
                if (!res.ok || json.error) {
                    const e = json.error || json;
                    const message = typeof e === 'string' ? e : (e.message || `HTTP ${res.status}`);
                    // status lets the retry logic classify it (401/404 -> skip, 429/5xx -> retry)
                    throw Object.assign(new Error(`${message} (HTTP ${res.status}${e.code ? `, ${e.code}` : ''})`), { status: res.status });
                }
                return toGeminiResponse(json);
            }
        }
    };
}

module.exports = { createOpenAICompatClient, toOpenAIMessages, toOpenAITools, toGeminiResponse, toJsonSchema };
