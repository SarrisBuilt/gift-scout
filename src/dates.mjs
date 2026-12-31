// Occasion dates. Everything is a plain YYYY-MM-DD string in the time zone set by APP_TZ.
export const DEFAULT_TZ = 'America/New_York';
export const KINDS = {
  christmas: 'Christmas', birthday: 'Birthday', valentines: "Valentine's Day", mothers: "Mother's Day",
  fathers: "Father's Day", anniversary: 'Anniversary', other: 'Something else',
};
/** Shown next to the name where one is picked: these two fall on other days in some countries. */
export const KIND_HINT = { mothers: 'second Sunday of May', fathers: 'third Sunday of June' };
export const NEEDS_DATE = new Set(['anniversary', 'other']);

// Read on every call, so .env can be loaded after this file.
const zone = () => process.env.APP_TZ?.trim() || DEFAULT_TZ;
export const today = (now = new Date(), tz = zone()) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

export function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
export const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
export const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

// nth Sunday of a month (n = 2 for Mother's Day in May, 3 for Father's Day in June).
function nthSunday(y, m, n) {
  const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  return iso(y, m, 1 + ((7 - firstDow) % 7) + (n - 1) * 7);
}
function sameDay(y, date) {
  const [, m, d] = date.split('-').map(Number);
  return m === 2 && d === 29 && !leap(y) ? iso(y, 2, 28) : iso(y, m, d);
}
function inYear(o, birthday, y) {
  switch (o.kind) {
    case 'christmas': return iso(y, 12, 25);
    case 'valentines': return iso(y, 2, 14);
    case 'mothers': return nthSunday(y, 5, 2);
    case 'fathers': return nthSunday(y, 6, 3);
    case 'birthday': return birthday ? sameDay(y, birthday) : null;
    default: return o.date ? sameDay(y, o.date) : null;
  }
}
/** The next time this occasion happens, or null (no date, or a one-off already past). */
export function nextDate(o, birthday, from = today()) {
  if (NEEDS_DATE.has(o.kind)) {
    if (o.date && o.date >= from) return o.date; // the first one is still ahead
    if (!o.yearly) return null;
  }
  const y = Number(from.slice(0, 4));
  const d = inYear(o, birthday, y);
  if (!d) return null;
  return d >= from ? d : inYear(o, birthday, y + 1);
}
export function ageOn(birthday, on = today()) {
  if (!validDate(birthday) || birthday > on) return null;
  const a = Number(on.slice(0, 4)) - Number(birthday.slice(0, 4));
  return on.slice(5) < birthday.slice(5) ? a - 1 : a;
}
export const pretty = (d) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(`${d}T00:00:00Z`));
export const occName = (o) => (o.kind === 'other' ? o.label || 'Gift' : KINDS[o.kind] ?? 'Gift');
