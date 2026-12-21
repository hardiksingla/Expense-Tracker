// AI usage dashboard. Data: GET /api/admin/usage and /api/admin/usage/users/:chatId (Bearer ADMIN_TOKEN).
// Open with ?demo=1 to see it with sample data.
'use strict';

const $ = (id) => document.getElementById(id);
const DEMO = new URLSearchParams(location.search).has('demo');
const TOKEN_KEY = 'admin_token';

const state = {
    token: null,
    range: { days: 30 },
    metric: 'tokens',
    sort: { key: 'cost', dir: 'desc' },
    summary: null,
    selected: null,      // chatId (null = WhatsApp/no chat) or undefined when nothing selected
    hasSelection: false,
    detail: null
};
let trendChart = null;
let loadSeq = 0;

/* ---------- Formatting ---------- */
const nf = new Intl.NumberFormat('en-US');
const cf = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const fmtInt = (n) => nf.format(Math.round(n || 0));
const fmtTok = (n) => (Math.abs(n || 0) < 10000 ? fmtInt(n) : cf.format(n));
// Costs arrive in USD; the server sends the USD -> INR rate with them (state.summary.fx).
const inr = new Intl.NumberFormat('en-IN');
const usdInrRate = () => state.summary?.fx?.rate || 92.5;
function fmtInr(usd) {
    const v = (usd || 0) * usdInrRate();
    if (v === 0) return '₹0';
    const a = Math.abs(v);
    if (a >= 100) return '₹' + inr.format(Math.round(v));
    if (a >= 0.01) return '₹' + v.toFixed(2);
    return '₹' + v.toPrecision(2);
}
function fxLabel(fx) {
    if (!fx) return '';
    const rate = `$1 = ₹${fx.rate.toFixed(2)}`;
    if (fx.source === 'live') return ` · ${rate} (live rate${fx.asOf ? ', ' + new Date(fx.asOf).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : ''})`;
    if (fx.source === 'env') return ` · ${rate} (fixed rate)`;
    return ` · ${rate} (approximate rate; live rate unavailable)`;
}
const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
const tokens = (t) => (t?.inputTokens || 0) + (t?.outputTokens || 0);
function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtDay(day) {
    const d = new Date(day + 'T00:00:00Z');
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}
function fmtTime(iso) {
    return new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
const FEATURES = { chat: 'Chat message', receipt_extract: 'Receipt photo', receipt_split: 'Bill split', structured: 'Other' };

/* ---------- Dates (IST) ---------- */
const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
function addDays(day, n) {
    const d = new Date(day + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}
function currentRange() {
    if (state.range.days) {
        const to = istToday();
        return { from: addDays(to, -(state.range.days - 1)), to };
    }
    return { from: state.range.from, to: state.range.to };
}
function daysBetween(from, to) {
    const out = [];
    for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
    return out;
}

/* ---------- API ---------- */
async function api(path) {
    if (DEMO) return demoApi(path);
    const res = await fetch(path, { headers: { Authorization: `Bearer ${state.token}` } });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) { signOut('That admin token was not accepted.'); throw new Error('unauthorized'); }
    if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
    return body;
}

function notice(msg) {
    $('notice').textContent = msg || '';
    $('notice').hidden = !msg;
}

async function load() {
    const seq = ++loadSeq;
    const { from, to } = currentRange();
    $('rangeLabel').textContent = `${fmtDay(from)} – ${fmtDay(to)} ${to.slice(0, 4)} · India time`;
    try {
        const q = `from=${from}&to=${to}`;
        const summary = await api(`/api/admin/usage?${q}`);
        let detail = null;
        if (state.hasSelection) detail = await api(`/api/admin/usage/users/${state.selected ?? 'none'}?${q}`);
        if (seq !== loadSeq) return;
        state.summary = summary;
        state.detail = detail;
        notice('');
        $('rangeLabel').textContent = `${fmtDay(from)} – ${fmtDay(to)} ${to.slice(0, 4)} · India time${fxLabel(summary.fx)}`;
        render();
    } catch (e) {
        if (e.message !== 'unauthorized' && seq === loadSeq) notice(`Couldn't load usage: ${e.message}`);
    }
}

async function selectUser(chatId) {
    state.selected = chatId;
    state.hasSelection = true;
    const { from, to } = currentRange();
    try {
        state.detail = await api(`/api/admin/usage/users/${chatId ?? 'none'}?from=${from}&to=${to}`);
        render();
        $('detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) {
        if (e.message !== 'unauthorized') notice(`Couldn't load that user: ${e.message}`);
    }
}

function clearSelection() {
    state.hasSelection = false;
    state.selected = undefined;
    state.detail = null;
    render();
}

/* ---------- Rendering ---------- */
function userLabel(u) {
    if (u.chatId == null) return { name: 'WhatsApp', id: 'no Telegram chat' };
    return { name: u.username ? '@' + u.username : 'Unknown user', id: `chat ${u.chatId}` };
}

function render() {
    const s = state.summary;
    if (!s) return;
    renderHero(s);
    renderTrend();
    renderModels();
    renderUsers(s.users);
    renderDetail();
}

function renderHero(s) {
    const f = s.totals.free, p = s.totals.paid;
    const inTok = f.inputTokens + p.inputTokens;
    const cached = f.cachedInputTokens + p.cachedInputTokens;
    const requests = f.requests + p.requests;
    const failed = f.failedCalls + p.failedCalls;
    const calls = f.calls + p.calls + failed;
    const freeTok = tokens(f), paidTok = tokens(p);

    $('paidSpend').textContent = fmtInr(p.costUsd);
    $('paidNote').textContent = p.requests
        ? `${fmtInt(p.requests)} request${p.requests === 1 ? '' : 's'} needed the paid fallback (${pct(p.requests, requests)}%)`
        : 'Nothing went to the paid fallback';
    $('freeValue').textContent = fmtInr(f.listCostUsd);
    $('totalTokens').textContent = fmtTok(freeTok + paidTok);
    $('cachedNote').textContent = `${pct(cached, inTok)}% of input cached`;
    $('totalRequests').textContent = fmtInt(requests);
    $('failedNote').textContent = failed ? `${fmtInt(failed)} of ${fmtInt(calls)} calls failed` : 'no failed calls';
    $('activeUsers').textContent = fmtInt(s.users.length);

    const total = freeTok + paidTok;
    const bar = $('tierBar');
    bar.setAttribute('aria-label', `Free ${fmtTok(freeTok)} tokens, paid ${fmtTok(paidTok)} tokens`);
    bar.innerHTML = total
        ? [['free', freeTok], ['paid', paidTok]].filter(([, v]) => v > 0)
            .map(([k, v]) => `<span style="flex:${v};background:var(--${k})" title="${k === 'free' ? 'Free' : 'Paid'}: ${fmtTok(v)} tokens"></span>`).join('')
        : '<div class="empty-track"></div>';
    $('tierLegend').innerHTML = [['free', 'Free keys', freeTok, f], ['paid', 'Paid fallback', paidTok, p]].map(([k, name, v, t]) => `
        <div class="item"><span class="dot" style="background:var(--${k})"></span>
            <span class="name">${name}</span><span class="amt">${fmtTok(v)} tokens</span>
            <span class="pct">${pct(v, total)}% · ${fmtInt(t.requests)} requests${k === 'paid' ? ' · ' + fmtInr(t.costUsd) : ''}</span></div>`).join('');
}

function themeColors() {
    const cs = getComputedStyle(document.documentElement);
    const v = (n) => cs.getPropertyValue(n).trim();
    return { free: v('--free'), paid: v('--paid'), ink: v('--ink'), surface: v('--surface'), line: v('--line'), muted: v('--muted') };
}

function seriesFor(daily, metric, labels) {
    const byDay = new Map(daily.map(d => [d.day, d]));
    const get = (t) => (metric === 'tokens' ? tokens(t) : metric === 'cost' ? t.costUsd : t.requests);
    return {
        free: labels.map(day => (byDay.has(day) ? get(byDay.get(day).free) : 0)),
        paid: labels.map(day => (byDay.has(day) ? get(byDay.get(day).paid) : 0))
    };
}

function renderTrend() {
    const c = themeColors();
    const { from, to } = currentRange();
    const labels = daysBetween(from, to);
    const sel = state.hasSelection && state.detail;
    const daily = sel ? state.detail.daily : state.summary.daily;
    const metric = state.metric;
    const sets = seriesFor(daily, metric, labels);
    const fmt = metric === 'cost' ? fmtInr : metric === 'tokens' ? fmtTok : fmtInt;

    const who = sel ? userLabel(state.detail.user).name : null;
    $('trendTitle').textContent = sel ? `Usage over time: ${who}` : 'Usage over time';
    $('trendSub').textContent = metric === 'tokens' ? 'Input + output tokens per day, free and paid'
        : metric === 'cost' ? 'Paid fallback cost per day (free keys cost nothing)'
            : 'AI requests per day, by the tier that answered';
    const hasData = (metric === 'cost' ? sets.paid : [...sets.free, ...sets.paid]).some(v => v > 0);
    $('trendEmpty').hidden = hasData;

    // Daily numbers table (the accessible view of the chart)
    const all = seriesFor(daily, 'tokens', labels), req = seriesFor(daily, 'requests', labels), cost = seriesFor(daily, 'cost', labels);
    $('dailyTable').querySelector('tbody').innerHTML = labels.slice().reverse().map((day) => {
        const i = labels.indexOf(day);
        return `<tr><td>${fmtDay(day)}</td><td class="num">${fmtInt(all.free[i])}</td><td class="num">${fmtInt(all.paid[i])}</td>
            <td class="num">${fmtInt(req.free[i] + req.paid[i])}</td><td class="num">${fmtInr(cost.paid[i])}</td></tr>`;
    }).join('');

    Chart.defaults.color = c.muted;
    Chart.defaults.font.family = "'Instrument Sans', system-ui, sans-serif";
    if (trendChart) trendChart.destroy();

    const showFree = metric !== 'cost';
    // 4px rounded data end on whichever segment is on top; 2px surface gap between stacked segments.
    const datasets = [];
    if (showFree) datasets.push({
        label: 'Free keys', data: sets.free, backgroundColor: c.free, stack: 's', maxBarThickness: 24, borderSkipped: false,
        borderRadius: (ctx) => (sets.paid[ctx.dataIndex] > 0 ? 0 : { topLeft: 4, topRight: 4 })
    });
    datasets.push({
        label: 'Paid fallback', data: sets.paid, backgroundColor: c.paid, stack: 's', maxBarThickness: 24, borderSkipped: false,
        borderRadius: { topLeft: 4, topRight: 4 },
        borderColor: c.surface, borderWidth: showFree ? (ctx) => (sets.free[ctx.dataIndex] > 0 ? { bottom: 2 } : 0) : 0
    });

    trendChart = new Chart($('trendChart').getContext('2d'), {
        type: 'bar',
        data: { labels: labels.map(fmtDay), datasets },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: {
                    display: datasets.length > 1, align: 'end',
                    labels: { usePointStyle: true, boxWidth: 8, boxHeight: 8, padding: 16, color: c.muted }
                },
                tooltip: {
                    backgroundColor: c.ink, titleColor: c.surface, bodyColor: c.surface, footerColor: c.surface,
                    padding: 10, cornerRadius: 8, boxPadding: 4,
                    callbacks: {
                        label: (item) => ` ${item.dataset.label}: ${fmt(item.parsed.y)}`,
                        footer: (items) => (items.length > 1 ? 'Total ' + fmt(items.reduce((a, i) => a + i.parsed.y, 0)) : '')
                    }
                }
            },
            scales: {
                x: { stacked: true, grid: { display: false }, border: { display: false }, ticks: { maxTicksLimit: 10, maxRotation: 0 } },
                y: {
                    stacked: true, beginAtZero: true, border: { display: false }, grid: { color: c.line },
                    ticks: { maxTicksLimit: 5, callback: (v) => (metric === 'cost' ? fmtInr(v) : fmtTok(v)) }
                }
            }
        }
    });
}

function renderModels() {
    const sel = state.hasSelection && state.detail;
    const models = (sel ? state.detail.models : state.summary.models).slice()
        .sort((a, b) => tokens(b) - tokens(a));
    $('modelsTitle').textContent = sel ? `By model: ${userLabel(state.detail.user).name}` : 'By model';
    const max = Math.max(1, ...models.map(tokens));
    $('modelList').innerHTML = models.length ? models.map(m => {
        const tier = m.paid ? 'paid' : 'free';
        const failed = m.failedCalls ? ` · ${fmtInt(m.failedCalls)} failed` : '';
        return `<li class="model-row">
            <div class="top"><span class="name">${esc(m.model)}</span>
                <span class="amt">${m.paid ? fmtInr(m.costUsd) : fmtInr(m.listCostUsd) + ' value'}</span></div>
            <div class="meta"><span class="tier"><span class="dot" style="background:var(--${tier})"></span>${m.paid ? 'Paid fallback' : 'Free keys'}</span>
                <span>${fmtTok(tokens(m))} tokens · ${fmtInt(m.requests)} req${failed}</span></div>
            <div class="track"><div class="fill" style="width:${(tokens(m) / max) * 100}%;background:var(--${tier})"></div></div>
        </li>`;
    }).join('') : '<li class="model-empty">No model calls in this range.</li>';
}

const userSorters = {
    name: (u) => userLabel(u).name.toLowerCase(),
    requests: (u) => u.free.requests + u.paid.requests,
    input: (u) => u.free.inputTokens + u.paid.inputTokens,
    cached: (u) => u.free.cachedInputTokens + u.paid.cachedInputTokens,
    output: (u) => u.free.outputTokens + u.paid.outputTokens,
    paidShare: (u) => tokens(u.paid) / Math.max(1, tokens(u.free) + tokens(u.paid)),
    cost: (u) => u.paid.costUsd,
    value: (u) => u.free.listCostUsd,
    last: (u) => u.lastDay || ''
};

function sortedUsers(users) {
    const { key, dir } = state.sort;
    const get = userSorters[key];
    const m = dir === 'asc' ? 1 : -1;
    return users.slice().sort((a, b) => {
        const x = get(a), y = get(b);
        const r = typeof x === 'string' ? x.localeCompare(y) : x - y;
        return r * m || (tokens(b.free) + tokens(b.paid)) - (tokens(a.free) + tokens(a.paid));
    });
}

function renderUsers(users) {
    document.querySelectorAll('#userTable th').forEach(th => {
        const k = th.querySelector('button').dataset.sort;
        th.setAttribute('aria-sort', k === state.sort.key ? (state.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
    });
    $('usersEmpty').hidden = users.length > 0;
    $('usersSub').textContent = users.length
        ? `${users.length} user${users.length === 1 ? '' : 's'} used the AI in this range. Select one for details.`
        : 'Select a user to see their models and recent calls.';
    $('userTable').querySelector('tbody').innerHTML = sortedUsers(users).map(u => {
        const { name, id } = userLabel(u);
        const all = tokens(u.free) + tokens(u.paid);
        const share = all ? tokens(u.paid) / all : 0;
        const selected = state.hasSelection && state.selected === u.chatId;
        return `<tr tabindex="0" data-chat="${u.chatId ?? 'none'}" aria-selected="${selected}">
            <td><span class="user-name">${esc(name)}</span><span class="user-id">${esc(id)}</span></td>
            <td class="num">${fmtInt(u.free.requests + u.paid.requests)}</td>
            <td class="num">${fmtTok(u.free.inputTokens + u.paid.inputTokens)}</td>
            <td class="num">${fmtTok(u.free.cachedInputTokens + u.paid.cachedInputTokens)}</td>
            <td class="num">${fmtTok(u.free.outputTokens + u.paid.outputTokens)}</td>
            <td class="num"><span class="share" title="${pct(tokens(u.paid), all)}% of tokens on the paid fallback">
                <span class="mini" aria-hidden="true"><i style="width:${share ? Math.max(share * 100, 6) : 0}%${share ? '' : ';border:0'}"></i></span>${pct(tokens(u.paid), all)}%</span></td>
            <td class="num">${fmtInr(u.paid.costUsd)}</td>
            <td class="num">${fmtInr(u.free.listCostUsd)}</td>
            <td>${u.lastDay ? fmtDay(u.lastDay) : '–'}</td>
        </tr>`;
    }).join('');
}

function renderDetail() {
    const d = state.hasSelection ? state.detail : null;
    $('detail').hidden = !d;
    if (!d) return;
    const { name, id } = userLabel(d.user);
    $('detailTitle').textContent = name;
    const since = d.user.createdAt ? ` · user since ${new Date(d.user.createdAt).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' })}` : '';
    const msgs = d.user.messageCount != null ? ` · ${fmtInt(d.user.messageCount)} messages sent` : '';
    $('detailSub').textContent = `${id}${msgs}${since}. The charts above now show only this user.`;

    const lt = d.user.lifetime;
    const stat = (label, value, note = '') => `<div><dt>${label}</dt><dd>${value}${note ? `<div class="note">${note}</div>` : ''}</dd></div>`;
    $('lifetimeStats').innerHTML = lt ? [
        stat('All-time paid cost', fmtInr(lt.paid.costUsd), `${fmtInt(lt.paid.requests)} paid requests`),
        stat('All-time free value', fmtInr(lt.free.listCostUsd), `${fmtInt(lt.free.requests)} free requests`),
        stat('All-time input', fmtTok(lt.free.inputTokens + lt.paid.inputTokens) + ' tok',
            `${pct(lt.free.cachedInputTokens + lt.paid.cachedInputTokens, lt.free.inputTokens + lt.paid.inputTokens)}% cached`),
        stat('All-time output', fmtTok(lt.free.outputTokens + lt.paid.outputTokens) + ' tok',
            `${fmtTok(lt.free.reasoningTokens + lt.paid.reasoningTokens)} thinking`),
        stat('Last used', lt.lastUsedAt ? fmtTime(lt.lastUsedAt) : '–')
    ].join('') : stat('All-time totals', '–', 'Not kept for usage without a Telegram chat');

    $('recentSub').textContent = d.recent.length ? `(latest ${d.recent.length} in this range)` : '';
    $('recentEmpty').hidden = d.recent.length > 0;
    $('recentTable').querySelector('tbody').innerHTML = d.recent.map(r => {
        const ok = r.status === 'ok';
        const statusText = ok ? 'OK' : ({ retry: 'Busy / quota', skip: 'Key or model error', fatal: 'Failed' }[r.status] || r.status);
        const cost = r.paid ? fmtInr(r.costUsd) : (r.listCostUsd != null ? `<span class="muted">free (${fmtInr(r.listCostUsd)})</span>` : '<span class="muted">free</span>');
        return `<tr>
            <td>${fmtTime(r.createdAt)}</td>
            <td>${esc(FEATURES[r.feature] || r.feature || '–')}${r.turn > 1 ? ` <span class="muted">· turn ${r.turn}</span>` : ''}</td>
            <td>${esc(r.model)}</td>
            <td><span class="tier"><span class="dot" style="background:var(--${r.paid ? 'paid' : 'free'})"></span>${esc(r.keyLabel || (r.paid ? 'paid' : 'free'))}</span></td>
            <td><span class="status-pill ${ok ? 'ok' : 'fail'}" ${r.errorMsg ? `title="${esc(r.errorMsg)}"` : ''}>${ok ? '✓' : '✕'} ${statusText}</span></td>
            <td class="num">${ok ? fmtInt(r.inputTokens) : '–'}</td>
            <td class="num">${ok ? fmtInt(r.cachedInputTokens) : '–'}</td>
            <td class="num">${ok ? fmtInt(r.outputTokens) : '–'}</td>
            <td class="num">${r.latencyMs != null ? (r.latencyMs / 1000).toFixed(1) + 's' : '–'}</td>
            <td class="num">${cost}</td>
        </tr>`;
    }).join('');
}

/* ---------- CSV ---------- */
function exportCsv() {
    if (!state.summary) return;
    const { from, to } = state.summary.range;
    const head = ['chat_id', 'username', 'requests', 'input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_tokens',
        'free_tokens', 'paid_tokens', 'paid_cost_usd', 'free_value_usd', 'failed_calls', 'last_active'];
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = sortedUsers(state.summary.users).map(u => [
        u.chatId ?? '', u.username ?? (u.chatId == null ? 'WhatsApp' : ''),
        u.free.requests + u.paid.requests, u.free.inputTokens + u.paid.inputTokens,
        u.free.cachedInputTokens + u.paid.cachedInputTokens, u.free.outputTokens + u.paid.outputTokens,
        u.free.reasoningTokens + u.paid.reasoningTokens, tokens(u.free), tokens(u.paid),
        u.paid.costUsd, u.free.listCostUsd, u.free.failedCalls + u.paid.failedCalls, u.lastDay ?? ''
    ].map(q).join(','));
    const blob = new Blob([[head.join(','), ...rows].join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `ai-usage-${from}-to-${to}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------- Sign in ---------- */
function showApp(signedIn) {
    $('signin').hidden = signedIn;
    $('app').hidden = !signedIn;
    $('signOutBtn').hidden = !signedIn || DEMO;
    $('authStatus').textContent = DEMO ? 'Sample data' : signedIn ? 'Admin' : 'Not signed in';
    $('authStatus').className = 'status' + (DEMO ? ' demo' : signedIn ? ' ok' : '');
}

function signOut(message) {
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) { /* ignore */ }
    state.token = null;
    showApp(false);
    $('signinError').textContent = message || '';
    $('signinError').hidden = !message;
    $('tokenInput').focus();
}

/* ---------- Wiring ---------- */
function setSeg(segId, attr, value) {
    $(segId).querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset[attr] === String(value))));
}

function init() {
    let t = null;
    try { t = localStorage.getItem('theme'); } catch (_) { /* ignore */ }
    if (!t) t = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    document.documentElement.dataset.theme = t;

    $('themeBtn').addEventListener('click', () => {
        const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
        document.documentElement.dataset.theme = next;
        try { localStorage.setItem('theme', next); } catch (_) { /* ignore */ }
        if (state.summary) renderTrend();
    });

    setSeg('rangeSeg', 'range', 30);
    setSeg('metricSeg', 'metric', 'tokens');

    $('rangeSeg').addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        const v = b.dataset.range;
        setSeg('rangeSeg', 'range', v);
        $('customRange').hidden = v !== 'custom';
        if (v === 'custom') {
            const cur = currentRange();
            $('fromDate').value = cur.from;
            $('toDate').value = cur.to;
            state.range = { from: cur.from, to: cur.to };
            return;
        }
        state.range = { days: Number(v) };
        load();
    });
    const onCustom = () => {
        const from = $('fromDate').value, to = $('toDate').value;
        if (!from || !to || from > to) return;
        state.range = { from, to };
        load();
    };
    $('fromDate').addEventListener('change', onCustom);
    $('toDate').addEventListener('change', onCustom);

    $('metricSeg').addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        state.metric = b.dataset.metric;
        setSeg('metricSeg', 'metric', state.metric);
        renderTrend();
    });

    $('userTable').querySelector('thead').addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        const key = b.dataset.sort;
        state.sort = state.sort.key === key
            ? { key, dir: state.sort.dir === 'asc' ? 'desc' : 'asc' }
            : { key, dir: key === 'name' ? 'asc' : 'desc' };
        renderUsers(state.summary.users);
    });
    const pickRow = (tr) => {
        if (!tr) return;
        const chatId = tr.dataset.chat === 'none' ? null : Number(tr.dataset.chat);
        if (state.hasSelection && state.selected === chatId) clearSelection();
        else selectUser(chatId);
    };
    const tbody = $('userTable').querySelector('tbody');
    tbody.addEventListener('click', (e) => pickRow(e.target.closest('tr')));
    tbody.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickRow(e.target.closest('tr')); }
    });
    $('detailClose').addEventListener('click', () => { clearSelection(); $('users').scrollIntoView({ behavior: 'smooth' }); });
    $('exportBtn').addEventListener('click', exportCsv);
    $('signOutBtn').addEventListener('click', () => signOut());

    $('signinForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const token = $('tokenInput').value.trim();
        if (!token) return;
        state.token = token;
        try { sessionStorage.setItem(TOKEN_KEY, token); } catch (_) { /* ignore */ }
        $('tokenInput').value = '';
        $('signinError').hidden = true;
        showApp(true);
        load();
    });

    if (DEMO) {
        showApp(true);
        load();
        return;
    }
    try { state.token = sessionStorage.getItem(TOKEN_KEY); } catch (_) { /* ignore */ }
    if (state.token) { showApp(true); load(); } else signOut();
}

/* ---------- Sample data (?demo=1) ---------- */
function demoApi(path) {
    const url = new URL(path, location.origin);
    const from = url.searchParams.get('from'), to = url.searchParams.get('to');
    const users = [
        { chatId: 511873201, username: 'hardik', weight: 1, paidRate: 0.08 },
        { chatId: 733920144, username: 'priya_s', weight: 0.55, paidRate: 0.18 },
        { chatId: 902114577, username: 'rahul.k', weight: 0.3, paidRate: 0.04 },
        { chatId: 640001239, username: null, weight: 0.12, paidRate: 0.5 },
        { chatId: null, username: null, weight: 0.08, paidRate: 0 }
    ];
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const zero = () => ({ requests: 0, calls: 0, failedCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsd: 0, listCostUsd: 0 });
    const FIELDS = Object.keys(zero());
    const add = (a, b) => { for (const k of FIELDS) a[k] += b[k] || 0; return a; };
    const rows = [];
    for (const day of daysBetween(from, to)) {
        const dow = new Date(day + 'T00:00:00Z').getUTCDay();
        for (const u of users) {
            if (rnd() > 0.85 * u.weight + 0.1) continue;
            const req = Math.max(1, Math.round((dow === 0 || dow === 6 ? 9 : 5) * u.weight * (0.5 + rnd())));
            const paidReq = Math.round(req * u.paidRate * (rnd() * 1.6));
            const freeReq = req - paidReq;
            const mk = (n, model, paid) => {
                const t = zero();
                t.requests = n; t.calls = Math.round(n * 1.4); t.failedCalls = paid ? 0 : Math.round(n * rnd() * 0.6);
                t.inputTokens = n * Math.round(1900 + rnd() * 900); t.cachedInputTokens = Math.round(t.inputTokens * (0.3 + rnd() * 0.3));
                t.reasoningTokens = paid ? 0 : n * Math.round(rnd() * 60); t.outputTokens = n * Math.round(70 + rnd() * 60) + t.reasoningTokens;
                const price = paid ? [0.161303, 0.017205, 0.505413] : model.includes('lite') ? [0.3, 0.03, 2.5] : [0.75, 0.075, 3.75];
                const list = ((t.inputTokens - t.cachedInputTokens) * price[0] + t.cachedInputTokens * price[1] + t.outputTokens * price[2]) / 1e6;
                t.listCostUsd = list; t.costUsd = paid ? list : 0;
                return { day, chatId: u.chatId, model, paid, ...t };
            };
            if (freeReq > 0) {
                const lite = Math.round(freeReq * 0.15);
                rows.push(mk(freeReq - lite, 'gemini-3.6-flash', false));
                if (lite) rows.push(mk(lite, 'gemini-3.5-flash-lite', false));
            }
            if (paidReq > 0) rows.push(mk(paidReq, 'qwen/qwen3.8-flash', true));
        }
    }
    const group = (list, keyFn) => {
        const m = new Map();
        for (const r of list) {
            const k = keyFn(r);
            if (!m.has(k)) m.set(k, { ...r, ...zero(), free: zero(), paid: zero(), lastDay: r.day });
            const g = m.get(k);
            add(g[r.paid ? 'paid' : 'free'], r);
            add(g, r);
            if (r.day > g.lastDay) g.lastDay = r.day;
        }
        return [...m.values()];
    };
    const strip = (t) => Object.fromEntries(Object.keys(zero()).map(f => [f, t[f]]));
    const summarize = (list) => ({
        daily: group(list, r => r.day).map(g => ({ day: g.day, free: g.free, paid: g.paid })).sort((a, b) => a.day.localeCompare(b.day)),
        models: group(list, r => r.model + r.paid).map(g => ({ model: g.model, paid: g.paid.requests > 0 && g.free.requests === 0, ...strip(g) }))
    });

    const m = url.pathname.match(/\/users\/([^/]+)$/);
    if (!m) {
        const totals = { free: zero(), paid: zero() };
        rows.forEach(r => add(totals[r.paid ? 'paid' : 'free'], strip(r)));
        return Promise.resolve({
            range: { from, to }, totals,
            users: group(rows, r => String(r.chatId)).map(g => ({
                chatId: g.chatId, username: users.find(u => u.chatId === g.chatId).username, free: g.free, paid: g.paid, lastDay: g.lastDay
            })),
            ...summarize(rows)
        });
    }
    const chatId = m[1] === 'none' ? null : Number(m[1]);
    const mine = rows.filter(r => r.chatId === chatId);
    const u = users.find(x => x.chatId === chatId);
    const life = { free: zero(), paid: zero() };
    mine.forEach(r => add(life[r.paid ? 'paid' : 'free'], strip(r)));
    const recent = mine.slice(-12).reverse().flatMap((r, i) => {
        const at = new Date(r.day + 'T09:00:00+05:30').getTime() + i * 3600e3;
        const base = { createdAt: new Date(at).toISOString(), feature: ['chat', 'chat', 'receipt_extract', 'receipt_split'][i % 4], turn: 1, model: r.model, paid: r.paid,
            keyLabel: r.paid ? 'fallback (paid) key #1' : `primary key #${(i % 3) + 1}`, status: 'ok', latencyMs: 900 + Math.round(rnd() * 4000),
            inputTokens: Math.round(r.inputTokens / r.requests), cachedInputTokens: Math.round(r.cachedInputTokens / r.requests),
            outputTokens: Math.round(r.outputTokens / r.requests), costUsd: r.costUsd / r.requests, listCostUsd: r.listCostUsd / r.requests };
        return i === 2 ? [base, { ...base, createdAt: new Date(at - 4000).toISOString(), status: 'retry', errorMsg: 'RESOURCE_EXHAUSTED (429)', inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0, listCostUsd: null, latencyMs: 640 }] : [base];
    });
    return Promise.resolve({
        range: { from, to },
        user: { chatId, username: u?.username ?? null, createdAt: chatId ? '2026-08-14T10:00:00Z' : null, messageCount: chatId ? 412 : null,
            lifetime: chatId == null ? null : { ...life, lastUsedAt: recent[0]?.createdAt ?? null } },
        ...summarize(mine),
        recent
    });
}

init();
