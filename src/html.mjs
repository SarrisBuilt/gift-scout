// Escapes every value by default. Only html`...` output is trusted.
class Safe { constructor(s) { this.s = s; } toString() { return this.s; } }
const E = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const one = (v) => (v == null || v === false ? '' : v instanceof Safe ? v.s : Array.isArray(v) ? v.map(one).join('') : String(v).replace(/[&<>"']/g, (c) => E[c]));
export const html = (parts, ...vals) => new Safe(parts.reduce((a, p, i) => a + p + (i < vals.length ? one(vals[i]) : ''), ''));
