require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('../server');
const { parseRange, parseChatId } = require('../lib/usageReport');

const realFetch = globalThis.fetch;
const TOKEN = 'test-admin-token-0123456789';

async function withServer(fn) {
    const server = app.listen(0);
    await new Promise(r => server.once('listening', r));
    try {
        return await fn(`http://127.0.0.1:${server.address().port}`);
    } finally {
        server.closeAllConnections();
        server.close();
    }
}

test('usage API is disabled until ADMIN_TOKEN is set (16+ chars)', async () => {
    const saved = process.env.ADMIN_TOKEN;
    try {
        for (const value of [undefined, 'short']) {
            if (value === undefined) delete process.env.ADMIN_TOKEN; else process.env.ADMIN_TOKEN = value;
            await withServer(async (base) => {
                const res = await realFetch(`${base}/api/admin/usage`, { headers: { Authorization: 'Bearer short' } });
                assert.equal(res.status, 503);
                assert.match((await res.json()).error, /ADMIN_TOKEN/);
            });
        }
    } finally {
        if (saved === undefined) delete process.env.ADMIN_TOKEN; else process.env.ADMIN_TOKEN = saved;
    }
});

test('usage API: wrong or missing token -> 401, repeated failures -> 429, right token passes auth', async () => {
    process.env.ADMIN_TOKEN = TOKEN;
    try {
        await withServer(async (base) => {
            const get = (auth, ip = '203.0.113.7', path = '/api/admin/usage') =>
                realFetch(base + path, { headers: { ...(auth ? { Authorization: auth } : {}), 'x-real-ip': ip } });
            assert.equal((await get(null)).status, 401);
            assert.equal((await get('Bearer nope')).status, 401);
            assert.equal((await get(TOKEN)).status, 401, 'needs the Bearer prefix');

            // right token: passes auth; no MongoDB in unit tests -> 503 from the database check
            const ok = await get(`Bearer ${TOKEN}`, '203.0.113.8');
            assert.equal(ok.status, 503);
            assert.match((await ok.json()).error, /MongoDB/);
            assert.equal(ok.headers.get('cache-control'), 'no-store');

            // bad input is rejected before touching the database
            assert.equal((await get(`Bearer ${TOKEN}`, '203.0.113.8', '/api/admin/usage?from=2026-13-01')).status, 400);
            assert.equal((await get(`Bearer ${TOKEN}`, '203.0.113.8', '/api/admin/usage/users/abc')).status, 400);

            // 10 failures from one address lock it out, even with the right token; others are unaffected
            for (let i = 0; i < 10; i++) await get('Bearer wrong', '198.51.100.1');
            assert.equal((await get(`Bearer ${TOKEN}`, '198.51.100.1')).status, 429);
            assert.equal((await get(`Bearer ${TOKEN}`, '198.51.100.2')).status, 503);
        });
    } finally {
        delete process.env.ADMIN_TOKEN;
    }
});

test('the dashboard page is served', async () => {
    await withServer(async (base) => {
        const res = await realFetch(`${base}/usage.html`);
        assert.equal(res.status, 200);
        assert.match(await res.text(), /<title>Expenso \| AI usage<\/title>/);
    });
});

test('parseRange / parseChatId validate input', () => {
    assert.deepEqual(parseRange({ from: '2026-11-01', to: '2026-11-30' }), { from: '2026-11-01', to: '2026-11-30' });
    const def = parseRange({ to: '2026-12-06' });
    assert.deepEqual(def, { from: '2026-11-07', to: '2026-12-06' }, '30 days by default');
    assert.ok(parseRange({ from: '2026-12-02', to: '2026-12-01' }).error);
    assert.ok(parseRange({ from: '2020-01-01', to: '2026-12-01' }).error, 'range is capped');
    assert.ok(parseRange({ from: "2026-01-01'; drop", to: '2026-12-01' }).error);
    assert.deepEqual(parseChatId('none'), { chatId: null });
    assert.deepEqual(parseChatId('-100123'), { chatId: -100123 });
    assert.ok(parseChatId('{"$gt":0}').error);
});
