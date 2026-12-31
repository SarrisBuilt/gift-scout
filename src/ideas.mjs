// Clues, gift ideas and what happens to them: saved, bought, wrapped, given. No AI in here.
import { budgetOf, tx } from './db.mjs';
import { checkLink as realCheck, cents, cleanUrl } from './shop.mjs';
import { clean, readLink } from './research.mjs';
import { daysBetween, nextDate, occName, today } from './dates.mjs';

/** A message for the person at the keyboard, with the status it is sent with. */
export class UserError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

export const BOUGHT = ['bought', 'wrapped'];
export const MOVES = { new: ['love', 'bought', 'no'], love: ['bought', 'wrapped', 'no'], bought: ['wrapped', 'love'], wrapped: ['bought'], no: [] };
/** What a bought gift cost: what was typed in, else its price on that day. Never the live price, which moves. upcoming() has the same rule in SQL. */
export const spentOn = (i) => i.paid_cents ?? i.bought_price ?? 0;
export const HORIZON = 60; // days the budget bar looks ahead

/** "45", "$45.50" or "1.234,50" as cents; empty is null. Anything else is refused, never guessed. */
export function money(v, what = 'That amount') {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const bare = s.replace(/^(?:[A-Za-z]{0,3}[$\u20ac\u00a3\u00a5]|[A-Za-z]{3})\s*|\s*(?:[\u20ac\u00a3\u00a5]|[A-Za-z]{3})$/g, '');
  if (!/^\d{1,3}(?:[., ]?\d{3})*(?:[.,]\d{1,2})?$/.test(bare)) throw new UserError(`${what} should be a number, like 45 or 45.50.`);
  const n = /^0+(?:[.,]0+)?$/.test(bare) ? 0 : cents(/^\d{1,3}(?:\.\d{3})+$/.test(bare) ? bare.replaceAll('.', '') : bare); // 1.234 is a thousand and something
  if (n == null || n > 1e8) throw new UserError(`${what} should be a number, like 45 or 45.50.`);
  return n;
}
/** ".../listing/123/hand-carved-lamp.html" reads as "Hand carved lamp". For pages that would not open. */
function titleFromUrl(url) {
  const u = new URL(url); let path = u.pathname; try { path = decodeURIComponent(path); } catch { /* keep it as it is */ }
  const slug = path.split('/').filter((s) => /\p{L}{3}/u.test(s) && s.includes('-')).at(-1) ?? '';
  const t = clean(slug.replace(/\.\w{2,5}$/, '').replace(/[-_+]+/g, ' ').replace(/\b[a-z]*\d{5,}\w*\b/gi, ''), 160);
  return t.length > 3 ? t[0].toUpperCase() + t.slice(1) : `Gift from ${u.hostname.replace(/^www\./, '')}`;
}

export function makeIdeas(db, { checkLink = realCheck, currency = 'USD', country = 'US' }) {
  const one = (sql, ...a) => db.prepare(sql).get(...a), all = (sql, ...a) => db.prepare(sql).all(...a), run = (sql, ...a) => db.prepare(sql).run(...a);
  const need = (row, what = 'page') => { if (!row) throw new UserError(`That ${what} does not exist.`, 404); return row; };
  const idea = (id) => need(one('SELECT * FROM idea WHERE id = ?', id), 'gift');
  const occasionOf = (person, id) => {
    if (!id) return null;
    const o = need(one('SELECT * FROM occasion WHERE id = ? AND archived = 0', id), 'occasion');
    if (o.person_id !== person.id) throw new UserError('That occasion belongs to someone else. Pick one of theirs, or leave it empty.');
    return o;
  };
  const activePerson = (id) => { const p = need(one('SELECT * FROM person WHERE id = ?', id), 'person'); if (p.archived) throw new UserError('That person was removed. Put them back first.'); return p; };

  const pastOf = (id) => one('SELECT * FROM past_gift WHERE idea_id = ?', id);
  /** A bought gift is also a past gift, so the next search knows. This keeps the two in step. `was`: the row an Undo brings back as it was. */
  function syncPast(id, was = null) {
    const i = idea(id), row = pastOf(id);
    if (!BOUGHT.includes(i.status)) { if (row) run('DELETE FROM past_gift WHERE id = ?', row.id); return; }
    if (row) return void run('UPDATE past_gift SET paid_cents = ? WHERE id = ?', i.paid_cents, row.id);
    const o = i.occasion_id ? one('SELECT * FROM occasion WHERE id = ?', i.occasion_id) : null;
    const g = was ?? { title: i.title, occasion: o ? occName(o) : '', year: (i.occasion_date || today()).slice(0, 4), verdict: '', archived: 0 };
    run('INSERT INTO past_gift (person_id, idea_id, title, occasion, year, verdict, paid_cents, archived) VALUES (?,?,?,?,?,?,?,?)', i.person_id, id, g.title, g.occasion, g.year, g.verdict, i.paid_cents, g.archived);
  }
  /** Every change keeps the state before it, so one tap takes it back. */
  const change = (i, next) => tx(db, () => {
    const v = { status: i.status, reason: i.reason, paid_cents: i.paid_cents, bought_price: i.bought_price, storage_note: i.storage_note, ...next }, past = pastOf(i.id);
    run(`UPDATE idea SET status = ?, reason = ?, paid_cents = ?, bought_price = ?, storage_note = ?,
      prev_status = ?, prev_reason = ?, prev_paid_cents = ?, prev_bought_price = ?, prev_storage_note = ?, prev_past_json = ? WHERE id = ?`,
      v.status, v.reason, v.paid_cents, v.bought_price, v.storage_note, i.status, i.reason, i.paid_cents, i.bought_price, i.storage_note, past ? JSON.stringify(past) : null, i.id);
    syncPast(i.id);
  });

  async function look(url) {
    const usable = cleanUrl(url);
    if (!usable) throw new UserError('That link cannot be used. Paste the full https:// address of a shop page.');
    return { url: usable, link: await checkLink(usable, { currency, country }) };
  }
  function insertManual(p, o, { url = '', link = null, title = '', shop = '', price = null, why = '' }) {
    const { max } = o ? budgetOf(o, p) : { max: null };
    const r = link ? readLink(link, { claimed: price, maxCents: max ? max * 100 : null, currency }) : { price, price_high: price, shipping: null, image: '', stock: 'unknown', price_state: price ? 'claimed' : 'none', price_note: '', confirmed: 0 };
    const final = link?.url ?? url;
    return Number(run(`INSERT INTO idea (source, person_id, occasion_id, occasion_date, title, url, shop, price, price_high, shipping, currency, price_state, price_note, stock, image, why, confirmed, checked_at, status)
      VALUES ('manual',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'love')`, p.id, o?.id ?? null, (o && nextDate(o, p.birthday)) ?? '', clean(title, 160) || clean(link?.title, 160) || titleFromUrl(final), final,
      clean(shop, 80) || (final ? new URL(final).hostname.replace(/^www\./, '') : ''), r.price, r.price_high, r.shipping, currency, r.price_state, r.price_note, r.stock, r.image, clean(why), r.confirmed, new Date().toISOString()).lastInsertRowid);
  }

  return {
    /** A gift someone found themselves: from a link, from typed details, or both. It starts out as Saved. */
    async addManual(personId, { url = '', title = '', shop = '', price = '', occasionId = null }) {
      const p = activePerson(personId), o = occasionOf(p, occasionId), typed = money(price, 'The price') || null;
      if (!url && !clean(title)) throw new UserError('Paste a link or type a title.');
      if (!url) return { id: insertManual(p, o, { title, shop, price: typed }), read: true };
      const { url: u, link } = await look(url);
      if (link.state === 'gone' && !clean(title)) throw new UserError(`That link did not work (${link.why}). Check it, or type a title and leave the link out.`);
      return { id: insertManual(p, o, { url: link.state === 'gone' ? '' : u, link: link.state === 'gone' ? { ...link, url: '' } : link, title, shop, price: typed }), read: link.state === 'ok' };
    },
    /** The quick box: words become a clue, a product link becomes a saved gift. Nothing typed here is ever lost. */
    async capture(personId, text, occasionId = null) {
      const p = activePerson(personId), o = occasionOf(p, occasionId);
      const said = String(text).trim();
      if (!said) throw new UserError('Type a hint or paste a link first.');
      const raw = /https?:\/\/[^\s<>"]+/i.exec(said)?.[0].replace(/[),.;!?]+$/, '') ?? (/^(?:[a-z0-9-]+\.)+[a-z]{2,}\/\S+$/i.test(said) ? `https://${said}` : null);
      const url = raw && cleanUrl(raw), rest = clean(raw ? said.replace(raw, '') : '', 400).replace(/^[\s.,;:!?)-]+|[\s.,;:(-]+$/g, '');
      const clue = () => ({ kind: 'clue', id: Number(run('INSERT INTO clue (person_id, text, url) VALUES (?,?,?)', p.id, said, url ?? '').lastInsertRowid) });
      if (!url) return clue();
      const link = await checkLink(url, { currency, country });
      // A dead link, or a page that is an article rather than a product, is still a hint.
      if (link.state === 'gone' || (link.noProduct && !o)) return clue();
      return { kind: 'idea', id: insertManual(p, o, { url, link, why: rest }), read: link.state === 'ok' };
    },

    move(id, to, { reason = '', paid = '', storage = '' } = {}) {
      const i = idea(id);
      if (!Object.hasOwn(MOVES, to)) throw new UserError('Unknown choice.');
      if (to === i.status) return i; // a second tap
      if (!MOVES[i.status].includes(to)) throw new UserError('That step does not follow from where this gift is now.');
      const buying = BOUGHT.includes(to);
      change(i, { status: to, reason: to === 'no' ? clean(reason, 200) : '', paid_cents: buying ? money(paid, 'The amount paid') ?? i.paid_cents : null,
        bought_price: !buying ? null : BOUGHT.includes(i.status) ? i.bought_price : i.price, storage_note: buying ? clean(storage, 200) || i.storage_note : '' });
      return i;
    },
    details(id, { paid = '', storage = '' }) {
      const i = idea(id);
      if (!BOUGHT.includes(i.status)) throw new UserError('Mark it as bought first.');
      change(i, { paid_cents: money(paid, 'The amount paid'), storage_note: clean(storage, 200) });
      return i;
    },
    undo(id) {
      const i = idea(id);
      if (!i.prev_status) throw new UserError('Nothing to undo.');
      tx(db, () => {
        run(`UPDATE idea SET status = prev_status, reason = COALESCE(prev_reason, ''), paid_cents = prev_paid_cents, bought_price = prev_bought_price, storage_note = COALESCE(prev_storage_note, ''),
          prev_status = NULL, prev_reason = NULL, prev_paid_cents = NULL, prev_bought_price = NULL, prev_storage_note = NULL, prev_past_json = NULL WHERE id = ?`, id);
        syncPast(id, i.prev_past_json ? JSON.parse(i.prev_past_json) : null);
      });
      return i;
    },

    /** Opens the shop page again. Returns { idea, link, moved }; moved is down, up or ''. */
    async recheck(id) {
      const i = idea(id);
      if (!i.url) throw new UserError('This gift has no link to check.');
      // Someone who pasted a link picked that page, whatever title they gave it.
      const link = await checkLink(i.url, { title: i.source === 'ai' ? i.title : '', currency, country });
      const p = one('SELECT * FROM person WHERE id = ?', i.person_id), o = i.occasion_id ? one('SELECT * FROM occasion WHERE id = ?', i.occasion_id) : null;
      const { max } = o ? budgetOf(o, p) : { max: null }, r = readLink(link, { maxCents: max ? max * 100 : null, arrival: i.arrival, currency }), now = new Date().toISOString();
      if (r.price_state !== 'checked' || i.currency !== currency) { // the last known price stays, marked as not confirmed
        run('UPDATE idea SET confirmed = 0, stock = ?, price_note = ?, checked_at = ? WHERE id = ?', r.stock, link.state === 'ok' && i.currency !== currency ? `saved in ${i.currency}, now checking in ${currency}` : r.price_note, now, id);
        return { idea: i, link, moved: '' };
      }
      // Only a price we read ourselves can be said to have changed; a guess was just wrong.
      const changed = i.price_state === 'checked' && i.price != null && (i.price !== r.price || (i.price_high ?? i.price) !== r.price_high);
      run(`UPDATE idea SET price = ?, price_high = ?, shipping = ?, price_state = 'checked', price_note = ?, stock = ?, confirmed = ?, checked_at = ?, image = CASE WHEN image = '' THEN ? ELSE image END WHERE id = ?`, r.price, r.price_high, r.shipping, r.price_note, r.stock, r.confirmed, now, r.image, id);
      if (changed) run('UPDATE idea SET prev_price = ?, prev_price_high = ?, price_changed_at = ? WHERE id = ?', i.price, i.price_high, now, id);
      return { idea: i, link, moved: changed ? priceMove({ ...i, prev_price: i.price, prev_price_high: i.price_high, price: r.price, price_high: r.price_high }) : '' };
    },

    /** When a birthday or an occasion's date is corrected, its gifts and searches move with it. `before` maps occasion id to the old date. */
    datesOf: (personId) => { const p = one('SELECT * FROM person WHERE id = ?', personId); return new Map(all('SELECT * FROM occasion WHERE person_id = ?', personId).map((o) => [o.id, nextDate(o, p.birthday) ?? ''])); },
    followDates(personId, before) {
      for (const [id, now] of this.datesOf(personId)) {
        const old = before.get(id);
        if (old === undefined || old === now || !now) continue;
        for (const t of ['idea', 'run']) run(`UPDATE ${t} SET occasion_date = ? WHERE occasion_id = ? AND occasion_date = ?`, now, id, old);
      }
    },

    /** Upcoming occasions with what is saved, bought and spent on each, soonest first, and the total for the next 60 days. */
    upcoming(personId = null) {
      const t = today(), who = personId ? ' AND o.person_id = ?' : '', args = personId ? [personId] : [];
      const tally = new Map();
      for (const c of all(`SELECT i.occasion_id o, i.occasion_date d, i.status s, count(*) n, SUM(CASE WHEN i.currency = ? THEN COALESCE(i.paid_cents, i.bought_price, 0) ELSE 0 END) cents
        FROM idea i JOIN occasion o ON o.id = i.occasion_id WHERE i.status IN ('love','bought','wrapped')${who} GROUP BY 1, 2, 3`, currency, ...args)) {
        const k = `${c.o}|${c.d}`, v = tally.get(k) ?? { love: 0, bought: 0, wrapped: 0, spent: 0 };
        v[c.s] = c.n; if (BOUGHT.includes(c.s)) v.spent += c.cents; tally.set(k, v);
      }
      const rows = all(`SELECT o.*, p.name person_name, p.birthday, p.budget_max person_budget FROM occasion o JOIN person p ON p.id = o.person_id WHERE o.archived = 0 AND p.archived = 0${who}`, ...args).map((o) => {
        const when = nextDate(o, o.birthday, t), { min, max } = budgetOf(o, { budget_max: o.person_budget });
        return { o, when, days: when ? daysBetween(t, when) : null, min, max, ...(tally.get(`${o.id}|${when ?? ''}`) ?? { love: 0, bought: 0, wrapped: 0, spent: 0 }) };
      }).sort((a, b) => (a.when ?? '9').localeCompare(b.when ?? '9') || a.o.id - b.o.id);
      const near = rows.filter((r) => r.when && r.days <= HORIZON);
      return { rows, near: { count: near.length, spent: near.reduce((s, r) => s + r.spent, 0), budget: near.reduce((s, r) => s + (r.max ?? 0) * 100, 0), open: near.filter((r) => !r.max).length } };
    },
  };
}
/** Which way a price went since the last time it was different: down, up or ''. */
export function priceMove(i) {
  if (i.prev_price == null || i.price == null) return '';
  const d = i.price - i.prev_price || (i.price_high ?? i.price) - (i.prev_price_high ?? i.prev_price);
  return d < 0 ? 'down' : d > 0 ? 'up' : '';
}
