// Interactive bill splitting with Telegram inline buttons.
//
//   photo ──► choose  [🧮 Split by item] [➗ Split equally] [🙋 All mine] [✖ Cancel]
//               │
//               ▼
//             people  (✅/⬜ toggles, remembered friends, ➕ Add person)  ──► Continue
//               │                                   │ (equal)
//               ▼ (by item)                         ▼
//             items   one card per item: toggles, 👥 Everyone, 🙋 Only me,
//                     🔁 Same as previous, ◀ Back / Next ▶, ⏩ Rest: everyone
//               │
//               ▼
//             review  shares + breakdown  [✅ Log my share] [✏️ Change items] [👥 People] [✖ Cancel]
//               │
//               ▼
//             done    "✅ Logged ₹X"  [↩️ Undo]  (undo returns to review)
//
// A typed split ("1 me, 2 me and rahul, 3-12 all" or free-form text) jumps straight to review.
// Nothing is written to the sheet until "Log my share" is tapped.
//
// State is stored in receipt.session (MongoDB). Buttons carry the exact state they set (not
// "toggle"), and every write is guarded by a revision number, so double taps and taps landing on
// different serverless instances at the same time cannot corrupt it.

const crypto = require('crypto');
const R = require('./receipts');
const { executeLogExpense, getLastExpense, undoLastExpense } = require('./expenses');
const tg = require('./telegram');
const { isDbConfigured, User } = require('../models');

const { ME } = R;
const MAX_PEOPLE = 16;    // people per bill (bitmask size, button count)
const MAX_FRIENDS = 8;    // remembered friends offered as buttons
const PEOPLE_PER_ROW = 3;
const memoryFriends = new Map(); // local dev without MongoDB

const newSid = () => crypto.randomBytes(5).toString('hex').slice(0, 8);
const bit = (i) => 2 ** i; // safe for i < 31

// ---------------------------------------------------------------------------
// Friends ("people you split with") - remembered per user for quick buttons
// ---------------------------------------------------------------------------

async function loadFriends(ctx) {
    try {
        if (!isDbConfigured()) return memoryFriends.get(ctx.chatId) || [];
        if (Array.isArray(ctx.dbUser?.friends)) return ctx.dbUser.friends;
        const u = await User.findOne({ chatId: ctx.chatId }, { friends: 1 }).lean();
        return u?.friends || [];
    } catch (e) {
        console.warn('[Receipt] Could not load friends:', e.message);
        return [];
    }
}

async function rememberFriends(ctx, names, existing) {
    const merged = [];
    for (const n of [...names, ...(existing || [])]) {
        if (n && !merged.some(m => m.toLowerCase() === n.toLowerCase())) merged.push(n);
    }
    const friends = merged.slice(0, MAX_FRIENDS);
    try {
        if (isDbConfigured()) await User.updateOne({ chatId: ctx.chatId }, { $set: { friends } });
        else memoryFriends.set(ctx.chatId, friends);
    } catch (e) {
        console.warn('[Receipt] Could not save friends:', e.message);
    }
}

// ---------------------------------------------------------------------------
// Session helpers
// ---------------------------------------------------------------------------

function newSession(friends) {
    return {
        sid: newSid(),
        rev: 0,
        stage: 'choose',
        mode: null,
        people: [{ key: ME, name: 'You', on: true },
            ...friends.slice(0, MAX_FRIENDS).map(name => ({ key: name.toLowerCase(), name, on: false }))],
        assign: [],
        cursor: 0,
        cardId: null,
        awaitingName: false,
        logged: null
    };
}

const onMask = (s) => s.people.reduce((m, p, i) => (p.on ? m + bit(i) : m), 0);
const hasBit = (mask, i) => Math.floor(mask / bit(i)) % 2 === 1;
const withBit = (mask, i, on) => (hasBit(mask, i) === on ? mask : on ? mask + bit(i) : mask - bit(i));
const maskAnd = (a, b) => { let m = 0; for (let i = 0; i < MAX_PEOPLE; i++) if (hasBit(a, i) && hasBit(b, i)) m += bit(i); return m; };

/** Who shares item i: its own selection limited to people at the table, or everyone at the table. */
function effectiveMask(s, i) {
    const all = onMask(s);
    const m = s.assign[i];
    const eff = m === null || m === undefined ? all : maskAnd(m, all);
    return eff || all;
}
const peopleOf = (s, mask) => s.people.filter((p, i) => hasBit(mask, i)).map(({ key, name }) => ({ key, name }));
const perItemOf = (s, n) => Array.from({ length: n }, (_, i) => peopleOf(s, effectiveMask(s, i)));

function addPerson(s, key, name) {
    let i = s.people.findIndex(p => p.key === key);
    if (i === -1) {
        if (s.people.length >= MAX_PEOPLE) return -1;
        s.people.push({ key, name, on: true });
        i = s.people.length - 1;
    } else {
        s.people[i].on = true;
    }
    return i;
}

/** Turns a parsed typed split into session state (keeps sid/card); returns the unassigned items. */
function applyParsedSplit(receipt, parsed) {
    const s = receipt.session;
    const n = receipt.items.length;
    const { perItem, everyone, unassigned } = R.resolveAssignments(parsed.assignments, n);
    s.people.forEach(p => { p.on = false; });
    for (const p of everyone) addPerson(s, p.key, p.name);
    s.assign = perItem.map(people => {
        if (!people || !people.length) return null;
        const m = people.reduce((acc, p) => { const i = s.people.findIndex(x => x.key === p.key); return i === -1 ? acc : withBit(acc, i, true); }, 0);
        return m || null;
    });
    s.mode = 'item';
    s.awaitingName = false;
    if (unassigned.length) { s.stage = 'items'; s.cursor = unassigned[0] - 1; } else { s.stage = 'review'; }
    return unassigned;
}

// ---------------------------------------------------------------------------
// Cards (text + inline keyboard for each stage)
// ---------------------------------------------------------------------------

const btn = (text, s, data) => ({ text, callback_data: `r:${s.sid}:${data}` });
const chunk = (arr, size) => arr.reduce((rows, x, i) => (i % size ? rows[rows.length - 1].push(x) : rows.push([x]), rows), []);

function headline(receipt) {
    return `${receipt.merchant || 'Bill'} · ${receipt.items.length} items · ${R.money(receipt.total)}`;
}

function chooseCard(receipt) {
    const s = receipt.session;
    const text = `${R.formatReceiptSummary(receipt)}\n\nHow do you want to split it?\nTap below, or type it, e.g. \`${R.splitExample(receipt.items.length)}\``;
    return {
        text,
        keyboard: [
            [btn('🧮 Split by item', s, 'it'), btn('➗ Split equally', s, 'eq')],
            [btn('🙋 All mine', s, 'mine'), btn('✖ Cancel', s, 'x')]
        ]
    };
}

function peopleCard(receipt) {
    const s = receipt.session;
    const others = s.people.filter(p => p.key !== ME);
    const next = s.mode === 'equal' ? 'split the bill equally' : 'pick who had each item';
    const lines = [`👥 **Who shared this bill?**`, headline(receipt), '', `Tap names to select them, then Continue to ${next}.`];
    if (!others.length) lines.push(`Tap ➕ Add person to add the people you were with.`);
    const toggles = s.people.map((p, i) => btn(`${p.on ? '✅' : '⬜'} ${p.name}`, s, `p:${i}:${p.on ? 0 : 1}`));
    const keyboard = chunk(toggles, PEOPLE_PER_ROW);
    if (s.people.length < MAX_PEOPLE) keyboard.push([btn('➕ Add person', s, 'add')]);
    keyboard.push([btn('◀ Back', s, 'bp'), btn('Continue ▶', s, 'go')]);
    return { text: lines.join('\n'), keyboard };
}

function itemCard(receipt, notice) {
    const s = receipt.session;
    const n = receipt.items.length;
    const k = Math.min(Math.max(s.cursor, 0), n - 1);
    const item = receipt.items[k];
    const mask = effectiveMask(s, k);
    const sharers = peopleOf(s, mask);
    const each = item.amount / sharers.length;
    const who = sharers.map(p => (p.key === ME ? 'You' : p.name)).join(', ');
    const qty = item.quantity && item.quantity !== 1 ? ` ×${item.quantity}` : '';
    const lines = [];
    if (notice) lines.push(notice, '');
    lines.push(`🧮 **Item ${k + 1} of ${n}**`, `${item.name}${qty} – ${R.money(item.amount)}`, '',
        sharers.length > 1 ? `Shared by: ${who} (${R.money(each)} each)` : `Only: ${who}`);

    const all = onMask(s);
    const toggles = [];
    s.people.forEach((p, i) => {
        if (!p.on) return;
        const selected = hasBit(mask, i);
        const nextMask = withBit(mask, i, !selected);
        // Deselecting the last person would leave the item with nobody: that button does nothing.
        toggles.push(btn(`${selected ? '✅' : '⬜'} ${p.name}`, s, nextMask ? `b:${k}:${i}:${selected ? 0 : 1}` : 'z'));
    });
    const keyboard = chunk(toggles, PEOPLE_PER_ROW);
    const quick = [btn('👥 Everyone', s, `a:${k}:${all}`)];
    const meIndex = s.people.findIndex(p => p.key === ME && p.on);
    if (meIndex !== -1) quick.push(btn('🙋 Only me', s, `a:${k}:${bit(meIndex)}`));
    if (k > 0) quick.push(btn('🔁 Same as previous', s, `a:${k}:${effectiveMask(s, k - 1)}`));
    keyboard.push(quick);
    keyboard.push([btn('◀ Back', s, `bk:${k}`), btn(k === n - 1 ? 'Review ▶' : 'Next ▶', s, `nx:${k}`)]);
    if (k < n - 1) keyboard.push([btn('⏩ Rest: everyone → Review', s, `rest:${k}`)]);
    return { text: lines.join('\n'), keyboard };
}

function reviewCard(receipt, notice) {
    const s = receipt.session;
    const perItem = perItemOf(s, receipt.items.length);
    const split = R.computeSplit(receipt, perItem);
    const lines = [];
    if (notice) lines.push(notice, '');
    lines.push(`🧾 **Bill split – ${receipt.merchant || 'Bill'}** (${R.rupees(split.totalPaise)})`, '', ...R.formatSplitLines(receipt, split, perItem));
    const me = split.shares.find(x => x.key === ME);
    const keyboard = [
        [me && me.paise > 0 ? btn(`✅ Log my share (${R.rupees(me.paise)})`, s, 'ok') : btn('✅ Done (nothing to log for you)', s, 'ok')],
        [btn('✏️ Change items', s, 'ch'), btn('👥 People', s, 'pp')],
        [btn('✖ Cancel', s, 'x')]
    ];
    return { text: lines.join('\n'), keyboard };
}

function doneCard(receipt) {
    const s = receipt.session;
    const perItem = perItemOf(s, receipt.items.length);
    const split = R.computeSplit(receipt, perItem);
    const status = s.logged?.amount ? `✅ Logged your share of ${R.rupees(Math.round(s.logged.amount * 100))} to your sheet.` : `✅ Done. Nothing was logged for you.`;
    const lines = [status, '', `🧾 **Bill split – ${receipt.merchant || 'Bill'}** (${R.rupees(split.totalPaise)})`, '', ...R.formatSplitLines(receipt, split, perItem)];
    const keyboard = s.logged?.amount ? [[btn('↩️ Undo', s, 'un')]] : [];
    return { text: lines.join('\n'), keyboard };
}

function cardFor(receipt, notice) {
    switch (receipt.session.stage) {
        case 'people': return peopleCard(receipt);
        case 'items': return itemCard(receipt, notice);
        case 'review': return reviewCard(receipt, notice);
        case 'done': return doneCard(receipt);
        default: return chooseCard(receipt);
    }
}

/** Shows the current stage: edits `messageId` in place, or sends a new card (and retires the old one). */
async function showCard(ctx, receipt, { messageId = null, notice = null } = {}) {
    const s = receipt.session;
    const card = cardFor(receipt, notice);
    if (messageId && await tg.editMessageWithButtons(ctx.chatId, messageId, card.text, card.keyboard)) return messageId;
    if (s.cardId && s.cardId !== messageId) await tg.clearButtons(ctx.chatId, s.cardId);
    const id = await tg.sendMessageWithButtons(ctx.chatId, card.text, card.keyboard);
    if (id) await R.updateReceipt(ctx.chatId, s.sid, r => { r.session.cardId = id; }).catch(() => {});
    return id;
}

// ---------------------------------------------------------------------------
// Logging / undo
// ---------------------------------------------------------------------------

async function logShare(ctx, receipt) {
    const s = receipt.session;
    const perItem = perItemOf(s, receipt.items.length);
    const split = R.computeSplit(receipt, perItem);
    const me = split.shares.find(x => x.key === ME);
    const others = split.shares.filter(x => x.key !== ME).map(x => x.name);
    if (!me || me.paise <= 0) return { success: true, amount: 0 };

    const description = `My share of ${receipt.merchant || 'bill'} (bill ${R.rupees(split.totalPaise)}${others.length ? `, split with ${others.join(', ')}` : ''})`.slice(0, 200);
    // No chatId: the card is updated instead of sending the usual "Added Expense" message.
    const result = await executeLogExpense({
        is_error: false,
        amount: me.amount,
        category: receipt.category || 'Food & Dining',
        subcategory: 'Split bill',
        description,
        merchant: receipt.merchant || '',
        payment_method: 'UPI',
        need_want: receipt.need_want || 'Want',
        date: R.logDate(receipt)
    }, ctx.spreadsheetId);
    return result.success ? { success: true, amount: me.amount, description } : { success: false, error: result.error };
}

async function confirmAndLog(ctx, sid, messageId) {
    // Only the tap that moves review -> logging writes to the sheet (no double logging on double taps).
    const claimed = await R.updateReceipt(ctx.chatId, sid, r => {
        if (r.session.stage !== 'review') return false;
        r.session.stage = 'logging';
    });
    if (!claimed || !claimed.changed) return 'Already being logged.';

    const receipt = claimed.receipt;
    const result = await logShare(ctx, receipt);
    if (!result.success) {
        const back = await R.updateReceipt(ctx.chatId, sid, r => { r.session.stage = 'review'; });
        await showCard(ctx, back.receipt, { messageId, notice: `⚠️ Not logged: ${result.error}` });
        return 'Could not save to your sheet.';
    }
    const done = await R.updateReceipt(ctx.chatId, sid, r => {
        r.session.stage = 'done';
        r.session.logged = result.amount ? { amount: result.amount, description: result.description } : null;
    });
    const s = done.receipt.session;
    const names = s.people.filter(p => p.on && p.key !== ME).map(p => p.name);
    if (names.length) await rememberFriends(ctx, names, await loadFriends(ctx));
    await showCard(ctx, done.receipt, { messageId });
    return result.amount ? 'Logged ✅' : 'Done ✅';
}

async function undoLogged(ctx, sid, messageId) {
    const claimed = await R.updateReceipt(ctx.chatId, sid, r => {
        if (r.session.stage !== 'done' || !r.session.logged) return false;
        r.session.stage = 'undoing';
    });
    if (!claimed || !claimed.changed) return 'Nothing to undo.';
    const logged = claimed.receipt.session.logged;

    // Only delete the row if it is still the latest one and is exactly what we logged.
    const last = await getLastExpense(ctx.spreadsheetId);
    const matches = last && Number(String(last.amount).replace(/[,₹\s]/g, '')) === logged.amount && last.description === logged.description;
    const removed = matches ? await undoLastExpense(ctx.spreadsheetId) : null;
    if (removed === null || removed === undefined) {
        const back = await R.updateReceipt(ctx.chatId, sid, r => { r.session.stage = 'done'; });
        await showCard(ctx, back.receipt, { messageId });
        return matches ? "Couldn't undo. Please delete it in the sheet." : "It's no longer your latest expense; delete it in the sheet.";
    }
    const reopened = await R.updateReceipt(ctx.chatId, sid, r => { r.session.stage = 'review'; r.session.logged = null; });
    await showCard(ctx, reopened.receipt, { messageId, notice: `↩️ Removed your ${R.rupees(Math.round(logged.amount * 100))} share from the sheet. Change the split and log it again, or cancel.` });
    return 'Undone';
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/** A photo/PDF of a bill: read it, open a session and show the choose card (or review, if the caption is the split). */
async function handleReceiptPhoto(ctx, file) {
    await tg.sendChatAction(ctx.chatId, 'typing');
    if (file.fileSize && file.fileSize > R.MAX_FILE_BYTES) {
        return ctx.reply(`⚠️ That file is too large. Please send a photo of the receipt instead.`);
    }
    let buffer;
    try {
        buffer = await tg.downloadTelegramFile(file.fileId, R.MAX_FILE_BYTES);
    } catch (e) {
        console.error('[Receipt] Download failed:', e.message);
        return ctx.reply(`⚠️ I couldn't download that photo from Telegram. Please send it again.`);
    }

    const [{ receipt, error }] = await Promise.all([R.extractReceipt(buffer, file.mimeType), tg.ensureCallbackUpdates()]);
    if (error) return ctx.reply(`⚠️ ${error}`);
    console.log(`[Receipt] chat=${ctx.chatId} items=${receipt.items.length} total=${receipt.total}`);

    // A new photo replaces any open receipt; retire the old card's buttons.
    const previous = await R.loadReceipt(ctx.chatId).catch(() => null);
    if (previous?.session?.cardId && !['done'].includes(previous.session.stage)) await tg.clearButtons(ctx.chatId, previous.session.cardId);

    receipt.session = newSession(await loadFriends(ctx));
    let notice = null;
    const caption = (ctx.caption || '').trim();
    if (caption) {
        let parsed = R.parseSplitText(caption, receipt.items.length);
        if (!(parsed.ok && !R.resolveAssignments(parsed.assignments, receipt.items.length).unassigned.length)) {
            parsed = await R.parseSplitWithAI(caption, receipt.items, { definitelySplit: true });
        }
        if (parsed.ok) notice = unassignedNotice(receipt, applyParsedSplit(receipt, parsed));
    }
    await R.savePendingReceipt(ctx.chatId, receipt);
    await showCard(ctx, receipt, { notice });
}

function unassignedNotice(receipt, unassigned) {
    if (!unassigned.length) return null;
    const list = unassigned.map(i => `${i}. ${receipt.items[i - 1].name}`).join('\n');
    return `🤔 Who had these? (Everyone is selected; change it if needed, then Next)\n${list}`;
}

const NAMES_RE = /^[\p{L}][\p{L}\s.'&,]*$/u;

/** Names typed after "➕ Add person". */
function parseNames(text) {
    return String(text).split(/,|&|\band\b|\n/i)
        .map(x => x.trim().replace(/\s+/g, ' '))
        .filter(x => x && !/^(me|i|myself|all|everyone)$/i.test(x))
        .map(x => x.slice(0, 20).replace(/^./u, c => c.toUpperCase()));
}

/**
 * Free text while a receipt may be open. Returns true when it was handled here (names for
 * "Add person", or the split itself), false to let the normal expense flow handle it.
 */
async function handleReceiptText(ctx) {
    if (ctx.command) return false;
    const isReply = R.isReplyToReceipt(ctx.replyTo);

    let receipt;
    try {
        receipt = await R.getPendingReceipt(ctx.chatId);
    } catch (e) {
        console.error('[Receipt] Could not load pending receipt:', e.message);
        if (!isReply) return false;
        throw e;
    }
    if (!receipt) {
        if (!isReply) return false;
        await ctx.reply(`⌛ That receipt is no longer open. Please send the photo again.`);
        return true;
    }
    const s = receipt.session;

    // Names for "➕ Add person"
    if (s?.awaitingName) {
        const names = NAMES_RE.test(ctx.text.trim()) ? parseNames(ctx.text) : [];
        const updated = await R.updateReceipt(ctx.chatId, s.sid, r => {
            r.session.awaitingName = false;
            for (const name of names) addPerson(r.session, name.toLowerCase(), name);
            if (names.length) r.session.stage = 'people';
        });
        if (names.length && updated) {
            await showCard(ctx, updated.receipt);
            return true;
        }
        // Not names (e.g. an expense typed instead): carry on below.
    }

    const n = receipt.items.length;
    const strict = R.parseSplitText(ctx.text, n);
    let parsed = null;
    if (strict.ok && !R.resolveAssignments(strict.assignments, n).unassigned.length) {
        console.log(`[Receipt] chat=${ctx.chatId} split read by the parser`);
        parsed = strict;
    } else {
        const recent = Date.now() - (receipt._savedAt || 0) < R.AI_SPLIT_WINDOW_MS;
        if (!isReply && !recent) return false;

        await tg.sendChatAction(ctx.chatId, 'typing');
        console.log(`[Receipt] chat=${ctx.chatId} split message: ${JSON.stringify(String(ctx.text).slice(0, 500))}`);
        parsed = await R.parseSplitWithAI(ctx.text, receipt.items);
        const looksLikeSplit = isReply || strict.mentionsKeyword || R.SPLIT_HINT_RE.test(ctx.text);
        if (!parsed.aiFailed && !parsed.ok && looksLikeSplit) {
            console.log(`[Receipt] chat=${ctx.chatId} retrying AI split (first answer: is_split=${parsed.isSplit})`);
            parsed = await R.parseSplitWithAI(ctx.text, receipt.items, { definitelySplit: true });
        }
        console.log(`[Receipt] chat=${ctx.chatId} AI split: is_split=${parsed.isSplit} ok=${parsed.ok} assigned=${parsed.assignments.length}/${n}${parsed.aiFailed ? ' (AI failed)' : ''}`);

        if (parsed.aiFailed) {
            if (!looksLikeSplit && !strict.ok) return false;
            await ctx.reply(`⚠️ ${parsed.errors[0]}\nYour receipt is still open: use the buttons, or send the split again.`);
            return true;
        }
        if (!parsed.isSplit && !looksLikeSplit) return false;
        if (!parsed.ok) {
            await ctx.reply(`⚠️ I couldn't work out who had which item. Use the buttons on the receipt, or reply like \`${R.splitExample(n)}\``);
            return true;
        }
    }

    let unassigned = [];
    const updated = await R.updateReceipt(ctx.chatId, s.sid, r => { unassigned = applyParsedSplit(r, parsed); });
    if (!updated) return false;
    await showCard(ctx, updated.receipt, { notice: unassignedNotice(updated.receipt, unassigned) });
    return true;
}

/** Applies one button tap to the session; returns the toast text (or null). */
function applyTap(r, op, a, b, n, c) {
    const s = r.session;
    const editable = ['choose', 'people', 'items', 'review'].includes(s.stage);
    switch (op) {
        case 'it':
        case 'eq':
            if (!editable) return false;
            s.mode = op === 'it' ? 'item' : 'equal';
            s.stage = 'people';
            return;
        case 'p': {
            const i = Number(a);
            if (s.stage !== 'people' || !s.people[i]) return false;
            s.people[i].on = b === '1';
            return;
        }
        case 'add':
            if (s.stage !== 'people') return false;
            s.awaitingName = true;
            return;
        case 'bp':
            if (s.stage !== 'people') return false;
            s.stage = 'choose';
            return;
        case 'go': {
            if (s.stage !== 'people') return false;
            if (!s.people.some(p => p.on && p.key !== ME)) return false;
            if (s.mode === 'equal') { s.assign = Array(n).fill(null); s.stage = 'review'; } else { s.stage = 'items'; s.cursor = 0; }
            return;
        }
        case 'a': {
            const k = Number(a);
            const mask = Number(b);
            if (s.stage !== 'items' || !(k >= 0 && k < n) || !(mask > 0)) return false;
            s.assign[k] = mask;
            s.cursor = k;
            return;
        }
        case 'b': {
            // One person on one item: "b:<item>:<person>:<0|1>"
            const [k, i] = [Number(a), Number(b)];
            if (s.stage !== 'items' || !(k >= 0 && k < n) || !s.people[i]) return false;
            const next = withBit(effectiveMask(s, k), i, String(c) === '1');
            if (!maskAnd(next, onMask(s))) return false; // would leave the item with nobody
            s.assign[k] = next;
            s.cursor = k;
            return;
        }
        case 'nx': {
            const k = Number(a);
            if (s.stage !== 'items') return false;
            if (k >= n - 1) s.stage = 'review'; else s.cursor = k + 1;
            return;
        }
        case 'bk': {
            const k = Number(a);
            if (s.stage !== 'items') return false;
            if (k <= 0) s.stage = 'people'; else s.cursor = k - 1;
            return;
        }
        case 'rest': {
            const k = Number(a);
            if (s.stage !== 'items') return false;
            for (let j = k + 1; j < n; j++) s.assign[j] = null;
            s.stage = 'review';
            return;
        }
        case 'ch':
            if (s.stage !== 'review') return false;
            s.mode = 'item'; s.stage = 'items'; s.cursor = 0;
            return;
        case 'pp':
            if (s.stage !== 'review') return false;
            s.stage = 'people';
            return;
        case 'mine':
            if (!editable) return false;
            s.people.forEach(p => { p.on = p.key === ME; });
            s.assign = Array(n).fill(null);
            s.stage = 'review';
            return;
        default:
            return false;
    }
}

/** A tap on one of the receipt buttons (callback_query). */
async function handleReceiptCallback(ctx) {
    const cq = ctx.callbackQuery;
    const messageId = cq.message?.message_id;
    const [prefix, sid, op, a, b, c] = String(cq.data || '').split(':');
    if (prefix !== 'r' || !sid) return tg.answerCallbackQuery(cq.id);
    if (op === 'z') return tg.answerCallbackQuery(cq.id, 'At least one person has to have this item.');

    // Telegram delivers taps one at a time, so every millisecond here delays the next tap:
    // read from this instance's cache when possible and run Telegram calls in parallel.
    const current = await R.loadReceipt(ctx.chatId, { sid });
    if (!current || current.session?.sid !== sid) {
        await Promise.all([
            tg.answerCallbackQuery(cq.id, 'This receipt is closed. Send the photo again to split it.'),
            messageId ? tg.clearButtons(ctx.chatId, messageId) : null
        ]);
        return;
    }
    if (!ctx.spreadsheetId && (op === 'ok' || op === 'mine')) {
        return tg.answerCallbackQuery(cq.id, 'Link your expense sheet first (/expensesheet).');
    }
    if (op === 'go' && current.session.stage === 'people' && !current.session.people.some(p => p.on && p.key !== ME)) {
        return tg.answerCallbackQuery(cq.id, 'Select at least one other person (or use 🙋 All mine).');
    }

    if (op === 'x') {
        await Promise.all([
            tg.answerCallbackQuery(cq.id, 'Discarded'),
            R.clearPendingReceipt(ctx.chatId).then(() => tg.editMessageWithButtons(ctx.chatId, messageId, `🗑️ Receipt discarded.`, []))
        ]);
        return;
    }
    if (op === 'ok') {
        await Promise.all([tg.answerCallbackQuery(cq.id, 'Saving…'), confirmAndLog(ctx, sid, messageId)]);
        return;
    }
    if (op === 'un') {
        await Promise.all([tg.answerCallbackQuery(cq.id, 'Undoing…'), undoLogged(ctx, sid, messageId)]);
        return;
    }

    const n = current.items.length;
    const work = (async () => {
        const result = await R.updateReceipt(ctx.chatId, sid, r => {
            const changed = applyTap(r, op, a, b, n, c);
            if (changed !== false) r.session.cardId = messageId;
            return changed;
        });
        if (!result) { if (messageId) await tg.clearButtons(ctx.chatId, messageId); return; }
        if (op === 'add' && result.changed) {
            await tg.sendMessageWithButtons(ctx.chatId, `✍️ Type the name(s) of who else was there, separated by commas (e.g. rahul, priya).`, null,
                { reply_markup: { force_reply: true, input_field_placeholder: 'rahul, priya' } });
            return;
        }
        // Re-render what is stored now (also repairs a card that missed an earlier edit).
        await showCard(ctx, result.receipt, { messageId });
    })();
    await Promise.all([tg.answerCallbackQuery(cq.id), work]);
}

/** /cancel */
async function cancelPendingReceipt(ctx) {
    const open = await R.getPendingReceipt(ctx.chatId);
    if (!open) return ctx.reply(`There's no open receipt to cancel.`);
    await R.clearPendingReceipt(ctx.chatId);
    if (open.session?.cardId) await tg.clearButtons(ctx.chatId, open.session.cardId);
    await ctx.reply(`🗑️ Receipt discarded.`);
}

module.exports = {
    handleReceiptPhoto,
    handleReceiptText,
    handleReceiptCallback,
    cancelPendingReceipt,
    // for tests
    applyTap,
    effectiveMask,
    perItemOf,
    newSession,
    parseNames,
    _memoryFriends: memoryFriends
};
