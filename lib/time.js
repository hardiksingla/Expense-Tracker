// All user-facing dates are Indian Standard Time, regardless of the server's timezone
// (Vercel runs in UTC, so anything based on local time is wrong between 00:00 and 05:30 IST).
const IST = 'Asia/Kolkata';

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function istParts(dateObj = new Date()) {
    const d = new Date(dateObj);
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: IST, year: 'numeric', month: 'numeric', day: 'numeric'
    }).formatToParts(d);
    const get = type => Number(parts.find(p => p.type === type).value);
    return { year: get('year'), month: get('month'), day: get('day') };
}

function formatISTDate(dateObj = new Date()) {
    return new Date(dateObj).toLocaleDateString('en-CA', { timeZone: IST });
}

function formatISTDateTime(dateObj = new Date()) {
    const d = new Date(dateObj);
    const datePart = d.toLocaleDateString('en-CA', { timeZone: IST });
    const timePart = d.toLocaleTimeString('en-GB', { timeZone: IST, hour12: false });
    return `${datePart} ${timePart}`;
}

function isValidISODate(str) {
    if (typeof str !== 'string') return false;
    const m = str.match(ISO_DATE_RE);
    if (!m) return false;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

function monthSheetNameFromParts(year, month) {
    return `${MONTH_NAMES[month - 1]} ${year}`;
}

/**
 * Sheet tab name for a month, e.g. "November 2026".
 * - "YYYY-MM-DD" strings are taken literally (no timezone shifting).
 * - Date objects / timestamps / no argument are interpreted in IST.
 */
function getMonthSheetName(dateInput = new Date()) {
    if (typeof dateInput === 'string') {
        const m = dateInput.match(/^(\d{4})-(\d{2})/);
        if (m && +m[2] >= 1 && +m[2] <= 12) return monthSheetNameFromParts(+m[1], +m[2]);
    }
    const { year, month } = istParts(dateInput);
    return monthSheetNameFromParts(year, month);
}

function previousMonthSheetName(dateInput = new Date()) {
    const { year, month } = istParts(dateInput);
    return month === 1 ? monthSheetNameFromParts(year - 1, 12) : monthSheetNameFromParts(year, month - 1);
}

module.exports = {
    IST,
    MONTH_NAMES,
    istParts,
    formatISTDate,
    formatISTDateTime,
    isValidISODate,
    getMonthSheetName,
    previousMonthSheetName,
    monthSheetNameFromParts
};
