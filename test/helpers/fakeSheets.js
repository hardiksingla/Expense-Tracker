// Minimal in-memory implementation of the parts of the Google Sheets v4 API the app uses.

function colToIndex(col) {
    let n = 0;
    for (const ch of col.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
}

function parseRange(range) {
    const bang = range.lastIndexOf('!');
    const title = bang === -1 ? range : range.slice(0, bang);
    const a1 = bang === -1 ? null : range.slice(bang + 1);
    const out = { title: title.replace(/^'(.*)'$/, '$1'), startRow: 0, endRow: Infinity, startCol: 0, endCol: Infinity };
    if (!a1) return out;
    const [from, to] = a1.split(':');
    const parse = (ref) => {
        const m = ref.match(/^([A-Z]*)(\d*)$/i);
        return { col: m[1] ? colToIndex(m[1]) : null, row: m[2] ? Number(m[2]) - 1 : null };
    };
    const f = parse(from);
    const t = to ? parse(to) : f;
    out.startCol = f.col ?? 0;
    out.endCol = t.col ?? Infinity;
    out.startRow = f.row ?? 0;
    out.endRow = t.row ?? (to ? Infinity : (f.row ?? Infinity));
    return out;
}

function apiError(message, code = 400) {
    const err = new Error(message);
    err.code = code;
    return err;
}

function createFakeSheets() {
    const books = new Map(); // spreadsheetId -> { sheets: Map<title, {sheetId, rows}> }
    const calls = [];
    const failures = {}; // method -> remaining failure count or predicate
    let nextSheetId = 100;

    const book = (id) => {
        if (!books.has(id)) throw apiError(`Requested entity was not found: ${id}`, 404);
        return books.get(id);
    };

    const maybeFail = (method, params) => {
        const f = failures[method];
        if (!f) return;
        if (typeof f === 'function') {
            if (f(params)) throw apiError(`Injected failure in ${method}`, 500);
            return;
        }
        if (f > 0) {
            failures[method] = f - 1;
            throw apiError(`Injected failure in ${method}`, 500);
        }
    };

    const record = (method, params) => { calls.push({ method, params }); maybeFail(method, params); };

    const getValues = (spreadsheetId, range) => {
        const r = parseRange(range);
        const sheet = book(spreadsheetId).sheets.get(r.title);
        if (!sheet) throw apiError(`Unable to parse range: ${range}`);
        const rows = [];
        const last = Math.min(r.endRow, sheet.rows.length - 1);
        for (let i = r.startRow; i <= last; i++) {
            const row = (sheet.rows[i] || []).slice(r.startCol, r.endCol === Infinity ? undefined : r.endCol + 1);
            rows.push(row.map(v => (v === undefined || v === null) ? '' : String(v)));
        }
        while (rows.length && rows[rows.length - 1].every(v => v === '')) rows.pop();
        return rows.length ? rows : undefined;
    };

    const api = {
        spreadsheets: {
            async get({ spreadsheetId }) {
                record('get', { spreadsheetId });
                const b = book(spreadsheetId);
                return { data: { sheets: [...b.sheets.entries()].map(([title, s]) => ({ properties: { title, sheetId: s.sheetId } })) } };
            },
            async batchUpdate({ spreadsheetId, requestBody }) {
                record('batchUpdate', { spreadsheetId, requestBody });
                const b = book(spreadsheetId);
                for (const req of requestBody.requests) {
                    if (req.addSheet) {
                        const title = req.addSheet.properties.title;
                        if (b.sheets.has(title)) throw apiError(`A sheet with the name "${title}" already exists.`);
                        b.sheets.set(title, { sheetId: nextSheetId++, rows: [] });
                    } else if (req.deleteDimension) {
                        const { sheetId, startIndex, endIndex } = req.deleteDimension.range;
                        const s = [...b.sheets.values()].find(x => x.sheetId === sheetId);
                        s.rows.splice(startIndex, endIndex - startIndex);
                    }
                }
                return { data: {} };
            },
            values: {
                async get({ spreadsheetId, range }) {
                    record('values.get', { spreadsheetId, range });
                    return { data: { values: getValues(spreadsheetId, range) } };
                },
                async batchGet({ spreadsheetId, ranges }) {
                    record('values.batchGet', { spreadsheetId, ranges });
                    return { data: { valueRanges: ranges.map(range => ({ range, values: getValues(spreadsheetId, range) })) } };
                },
                async append({ spreadsheetId, range, requestBody }) {
                    record('values.append', { spreadsheetId, range, requestBody });
                    const r = parseRange(range);
                    const sheet = book(spreadsheetId).sheets.get(r.title);
                    if (!sheet) throw apiError(`Unable to parse range: ${range}`);
                    for (const row of requestBody.values) sheet.rows.push([...row]);
                    return { data: {} };
                },
                async update({ spreadsheetId, range, requestBody }) {
                    record('values.update', { spreadsheetId, range, requestBody });
                    const r = parseRange(range);
                    const sheet = book(spreadsheetId).sheets.get(r.title);
                    if (!sheet) throw apiError(`Unable to parse range: ${range}`);
                    requestBody.values.forEach((row, i) => {
                        const target = sheet.rows[r.startRow + i] || (sheet.rows[r.startRow + i] = []);
                        row.forEach((v, j) => { target[r.startCol + j] = v; });
                    });
                    return { data: {} };
                }
            }
        }
    };

    return Object.assign(api, {
        calls,
        failures,
        createBook(spreadsheetId, sheetsByTitle = {}) {
            const b = { sheets: new Map() };
            for (const [title, rows] of Object.entries(sheetsByTitle)) b.sheets.set(title, { sheetId: nextSheetId++, rows: rows.map(r => [...r]) });
            books.set(spreadsheetId, b);
            return b;
        },
        rows(spreadsheetId, title) {
            return books.get(spreadsheetId)?.sheets.get(title)?.rows;
        },
        hasBook: (id) => books.has(id),
        reset() {
            books.clear();
            calls.length = 0;
            for (const k of Object.keys(failures)) delete failures[k];
        },
        countCalls(method) { return calls.filter(c => c.method === method).length; }
    });
}

module.exports = { createFakeSheets, parseRange };
