import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { VIBES, makeResearch } from '../src/research.mjs';
import { AiError } from '../src/ai.mjs';
import { createSpend } from '../src/pricing.mjs';
import { addDays, today } from '../src/dates.mjs';
import { okLink, settled } from './helpers.mjs';

const link = async (url) => okLink({ url });
const angle = (n) => ({ name: `angle ${n}`, look_for: 'x', where: 'y' });
const find = (n, o = {}) => ({ title: `Thing number${n} alpha${n}`, url: `https://shop.com/p/${n}`, shop: 'Shop', price: 20, why: 'w', unusual: 'u', arrives_in_time: 'unknown', delivery_evidence: '', ...o });
const pick = (id, why = 'good') => ({ id, why, unusual: '', watch_out: '' });
/** answers: { plan, scout, pick }, each a value or a function of the question. */
function setup(answers, { web = true, ready = true, checkLink = link, budgetUsd = 10, ...rest } = {}) {
  const db = openDb(':memory:'), asked = [], spend = createSpend(db, { budgetUsd });
  const status = { mode: 'api', provider: 'gemini', planModel: 'gemini-3.5-flash-lite', scoutModel: 'gemini-3.5-flash-lite', models: ['gemini-3.5-flash-lite', 'gemini-3.8-flash'], web, error: '' }, ai = { ready, status, resolveRoute: (r) => ({ ...status, ...r }), ask: async (q) => { asked.push(q); const a = answers[q.kind]; return { sources: [], ...(typeof a === 'function' ? await a(q, asked.filter((x) => x.kind === q.kind).length) : { data: a }) }; } };
  db.exec("INSERT INTO person (id, name, interests, budget_max) VALUES (1, 'Testy McTest', 'axolotls, says Testy', 40); INSERT INTO occasion (id, person_id, kind) VALUES (1, 1, 'christmas')");
  const research = makeResearch(db, { ai, spend, checkLink, ...rest });
  return { db, asked, spend, research, run: async (o) => settled(db, research.start(1, 1, o)), ideas: () => db.prepare('SELECT * FROM idea ORDER BY rank').all() };
}

test('a search: one scout fails, repeats and strangers are refused, the log and prompts carry no name', async () => {
  const s = setup({ plan: { angles: [angle(1), angle(2)] }, scout: (_, n) => { if (n === 1) throw new AiError('boom for Testy'); return { data: { finds: [find(1), find(2), find(3), find(3), find(4, { url: 'http://127.0.0.1/x' })] } }; }, pick: { picks: [pick(1, 'good \u2014 really'), pick(99), pick(1, 'again')] } });
  s.db.exec("INSERT INTO past_gift (person_id, title) VALUES (1, 'Thing number2 alpha2')");
  const r = await s.run({ steer: 'for Testy', vibe: 'luxury' });
  assert.equal(r.status, 'done', r.error); assert.deepEqual([r.vibe, r.provider, r.model], ['luxury', 'gemini', 'gemini-3.5-flash-lite']);
  const [i, ...more] = s.ideas(); assert.equal(more.length, 0);
  assert.deepEqual([i.title, i.why, i.confirmed, i.source, i.occasion_date, i.price, i.currency], ['Thing number3 alpha3', 'good, really', 1, 'ai', r.occasion_date, 2000, 'USD']);
  assert.ok(!/Testy|McTest/.test(JSON.stringify(s.asked) + r.log + r.error + r.angles_json + r.outbound_json));
  assert.deepEqual(JSON.parse(r.angles_json).map((a) => a.state).sort(), ['done', 'failed']); assert.ok(s.asked.every((q) => q.runId === r.id));
});
test('the preview, the stored copy and every AI call hold the same text, even when the profile changes meanwhile', async () => {
  const s = setup({ plan: () => { s.db.exec("UPDATE person SET interests = 'changed'"); return { data: { angles: [angle(1)] } }; }, scout: { finds: [find(1)] }, pick: { picks: [pick(0)] } });
  s.db.exec("INSERT INTO clue (person_id, text) VALUES (1, 'old hint'), (1, 'Testy liked https://shop.com/x')");
  const choice = { vibe: 'sentimental', steer: 'for a rainy day' }, preview = s.research.preview(1, 1, choice), r = await s.run(choice);
  assert.deepEqual(JSON.parse(r.outbound_json), preview); assert.deepEqual(preview.recent_clues, ['them liked [link]', 'old hint']); assert.deepEqual([preview.gift_vibe, preview.request_for_this_search], ['sentimental', 'for a rainy day']);
  assert.deepEqual(s.asked.map((q) => q.kind), ['plan', 'scout', 'pick']);
  for (const q of s.asked) assert.deepEqual(JSON.parse(/<recipient>\n([\s\S]*?)\n<\/recipient>/.exec(q.user)[1]), preview, q.kind);
});
test('what one AI call wrote is cleaned before the next one reads it', async () => {
  const s = setup({ plan: { angles: [{ name: 'For Testy', look_for: 'see shop.xyz/private-secret', where: 'near 12 Old Oak Road' }] }, scout: { finds: [find(1, { title: 'Lamp for McTest', shop: 'shop.com?token=private-secret', why: 'Testy, 631-555-0100', unusual: 'a@b.co' })] }, pick: { picks: [pick(0)] } });
  assert.equal((await s.run()).status, 'done'); const [, scout, choose] = s.asked.map((q) => q.user);
  for (const text of [scout, choose]) for (const bad of ['Testy', 'McTest', 'private-secret', 'Oak', '555', 'a@b.co']) assert.ok(!text.includes(bad), `${bad} in ${text}`);
  assert.match(scout, /"name":"For them","look_for":"see \[link\]"/); assert.match(choose, /"title":"Lamp for them","shop":"\[link\]"/); assert.equal(s.ideas()[0].title, 'Lamp for McTest'); // what is kept here stays as it was
});
test('a name or an address that sits across a length limit is filtered before the cut', async () => {
  const at = (limit, secret) => 'x '.repeat((limit - 12) / 2) + secret; // starts 12 characters before the limit, so a cut would leave a piece of it
  for (const secret of ['private.person@example.com', '1234567 McTestyton']) {
    const long = (limit) => at(limit, secret), s = setup({ plan: { angles: [{ name: long(80), look_for: long(1000), where: long(1000) }] }, scout: { finds: [find(1, { title: long(160), shop: long(80), why: long(400), unusual: 'x '.repeat(194) + secret })] }, pick: { picks: [pick(0)] } });
    s.db.exec("INSERT INTO person (name) VALUES ('McTestyton')"); const r = await s.run(); assert.equal(r.status, 'done', r.error);
    const seen = [s.asked[1].user, s.asked[2].user, r.log, r.angles_json, s.ideas()[0].title, JSON.stringify(s.research.preview(1, 1))]; for (const text of seen) assert.ok(!/private|person@|McT/.test(text), text);
  }
  const s = setup({ plan: { angles: [angle(1)] }, scout: { finds: [find(1, { why: 'x '.repeat(194) + 'private.person@example.com' })] }, pick: { picks: [pick(0)] } }); await s.run(); assert.match(s.asked[2].user, /x x \[email\]"/);
  const down = setup({ plan: () => { throw new AiError(at(300, 'Testy McTest')); } }), r = await down.run(); assert.equal(r.status, 'failed'); assert.ok(!/Test|McT/.test(r.error), r.error);
});
test('the kind of gift steers the prompts, and only the wild one asks for odd things', async () => {
  const seen = {};
  for (const vibe of Object.keys(VIBES)) { const s = setup({ plan: { angles: [angle(1)] }, scout: { finds: [] } }); await s.run({ vibe }); seen[vibe] = s.asked.map((q) => q.system).join(); assert.ok(seen[vibe].includes(VIBES[vibe].plan) && seen[vibe].includes(VIBES[vibe].scout)); }
  assert.deepEqual(Object.keys(seen), ['balanced', 'luxury', 'sentimental', 'experience', 'wildcard']);
  assert.match(seen.balanced, /Do not mash unrelated hobbies/); assert.ok(!/surprising ways|two interests crossed/.test(seen.balanced)); assert.match(seen.wildcard, /two interests crossed/);
  assert.ok(Object.values(seen).every((t) => /no literal merchandise/.test(t)));
});
test('all scouts fail, ranking fails, nothing survives', async () => {
  const plan = { angles: [angle(1)] };
  const a = await setup({ plan, scout: () => { throw new AiError('limit'); } }).run(); assert.deepEqual([a.status, a.error], ['failed', 'limit']);
  const b = setup({ plan, scout: { finds: [find(7), find(8)] }, pick: () => { throw new AiError('x'); } }); assert.equal((await b.run()).status, 'done'); assert.deepEqual(b.ideas().map((i) => i.title), ['Thing number7 alpha7', 'Thing number8 alpha8']);
  const c = setup({ plan, scout: { finds: [find(1), find(2)] } }, { checkLink: async () => ({ state: 'gone', why: 'page not found' }) }), r = await c.run(); assert.equal(r.status, 'done'); assert.match(r.log, /Dropped 2: page not found/); assert.equal(c.ideas().length, 0);
});
test('a dead link is replaced by a cited page only when that page sells the same thing', async () => {
  const cited = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/a', plan = { angles: [angle(1)] }, scout = () => ({ data: { finds: [find(1)] }, sources: [{ url: cited, title: 'shop.com' }] });
  const at = (page) => async (url) => (url === cited ? page : { state: 'gone', why: 'page not found' });
  const s = setup({ plan, scout, pick: { picks: [pick(0)] } }, { checkLink: at(okLink({ url: 'https://shop.com/real' })) }); await s.run(); assert.equal(s.ideas()[0].url, 'https://shop.com/real');
  const t = setup({ plan, scout, pick: { picks: [pick(0)] } }, { checkLink: at(okLink({ matched: false })) }); await t.run(); assert.equal(t.ideas().length, 0);
});
test('a model that cannot browse keeps its ideas, without a link that does not work', async () => {
  const s = setup({ plan: { angles: [angle(1)] }, scout: { finds: [find(1, { url: '' }), find(2), find(3, { url: 'https://shop.com/ok' })] }, pick: { picks: [pick(0), pick(1), pick(2)] } }, { web: false, checkLink: async (u) => (u.endsWith('/ok') ? okLink({ url: u }) : { state: 'gone', why: 'page not found' }) });
  await s.run(); assert.deepEqual(s.ideas().map((i) => [i.url, i.confirmed, i.price_state]), [['', 0, 'claimed'], ['', 0, 'claimed'], ['https://shop.com/ok', 1, 'checked']]);
  assert.match(s.asked[1].system, /cannot browse/); assert.ok(!/Search the web for/.test(s.asked[1].system));
});
const refused = { state: 'unread', why: 'the shop does not allow automatic checks' };
/** Finds 1 to n, of which the pages in `live` open. */
const mixed = (n, live, pick, o) => setup({ plan: { angles: [angle(1), angle(2)] }, scout: (_, k) => ({ data: { finds: Array.from({ length: n }, (_, i) => i + 1).filter((i) => i % 2 === k % 2).map((i) => find(i)) } }), pick },
  { checkLink: async (url) => (live.includes(Number(url.split('/').pop())) ? okLink({ url }) : { ...refused, url }), ...o });
const menuOf = (s) => JSON.parse(/<list>\n([\s\S]*?)\n<\/list>/.exec(s.asked.at(-1).user)[1]);
test('a scout that browses copies links from its results and never makes one up', async () => {
  const s = mixed(1, [1], { picks: [] }); await s.run(); const { system } = s.asked[1];
  assert.match(system, /Copy the exact product URL verbatim/); assert.match(system, /Never guess, construct, or shorten a product URL/); assert.match(system, /copy that exact redirect link verbatim/); assert.doesNotMatch(system, /search engine redirect/);
});
test('with three pages that open, links that could not be verified are left out', async () => {
  const s = mixed(6, [2, 4, 6], { picks: [0, 1, 2, 3, 4, 5].map((i) => pick(i)) }), r = await s.run();
  assert.match(r.log, /Dropped 3: link could not be verified/); assert.deepEqual(menuOf(s).map((m) => m.page_opened), [true, true, true]);
  assert.deepEqual(s.ideas().map((i) => i.url).sort(), [2, 4, 6].map((n) => `https://shop.com/p/${n}`)); assert.ok(s.ideas().every((i) => i.watch_out === ''));
});
test('with fewer, they fill up the list: last, and with a warning', async () => {
  const s = mixed(4, [2, 4], (q) => ({ data: { picks: JSON.parse(/<list>\n([\s\S]*?)\n<\/list>/.exec(q.user)[1]).map((m) => ({ ...pick(m.id), watch_out: /number3/.test(m.title) ? 'Runs small.' : '' })).reverse() } })), r = await s.run();
  assert.doesNotMatch(r.log, /Dropped/); assert.deepEqual(menuOf(s).map((m) => m.page_opened), [true, true, false, false]); assert.match(s.asked.at(-1).system, /Always prefer items with page_opened true and price_confirmed true/);
  const ideas = s.ideas(), warn = 'Link could not be verified automatically; check that the page is still live.';
  assert.deepEqual(ideas.map((i) => i.confirmed), [1, 1, 0, 0]); // whatever order the model gave
  assert.deepEqual(Object.fromEntries(ideas.map((i) => [i.url.split('/').pop(), i.watch_out])), { 1: warn, 2: '', 3: 'Runs small.', 4: '' }); assert.ok(ideas.slice(2).every((i) => i.price_note === refused.why));
  const t = mixed(2, [], () => { throw new AiError('x'); }); await t.run(); assert.deepEqual(t.ideas().map((i) => i.watch_out), [warn, warn]); // also when the ranking fails
});
test('a link the shop refuses is replaced by a cited page that opens', async () => {
  const cited = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/a', opened = [], run = async (page) => {
    const s = setup({ plan: { angles: [angle(1)] }, scout: () => ({ data: { finds: [find(1)] }, sources: [{ url: 'https://shop.com/p/1', title: 'shop.com' }, { url: cited, title: 'shop.com' }] }), pick: { picks: [pick(0)] } }, { checkLink: async (url) => { opened.push(url); return url === cited ? page : { ...refused, url }; } });
    await s.run(); return s.ideas()[0];
  };
  const good = await run(okLink({ url: 'https://shop.com/real' })); assert.deepEqual([good.url, good.confirmed, good.watch_out], ['https://shop.com/real', 1, '']);
  assert.deepEqual(opened, ['https://shop.com/p/1', cited]); // a shop that said no is not asked for the same page again
  const kept = await run({ state: 'gone', why: 'page not found' }); assert.deepEqual([kept.url, kept.price_note], ['https://shop.com/p/1', refused.why]);
});
test('two links to one page: the one that opened counts, and a redirect to an earlier gift is no news', async () => {
  const s = setup({ plan: { angles: [angle(1)] }, scout: { finds: [find(1), find(2), find(3)] }, pick: { picks: [pick(0), pick(1)] } }, { checkLink: async (u) => (u.endsWith('/1') ? { ...refused, url: 'https://shop.com/same' } : okLink({ url: u.endsWith('/2') ? 'https://shop.com/same' : 'https://shop.com/old' })) });
  s.db.exec("INSERT INTO idea (source, person_id, title, url, price_state, stock, checked_at) VALUES ('manual', 1, 'Something else', 'https://shop.com/old', 'none', 'unknown', 'now')");
  const r = await s.run(); assert.match(r.log, /Dropped 1: the same page twice/); assert.match(r.log, /Dropped 1: already suggested before/);
  assert.deepEqual(s.ideas().filter((i) => i.source === 'ai').map((i) => [i.title, i.confirmed]), [['Thing number2 alpha2', 1]]);
});
test('two shops for the same gift: an earlier unread link never hides a later live page', async () => {
  const same = find(1, { url: 'https://shop-b.com/live' });
  const s = setup({ plan: { angles: [angle(1)] }, scout: { finds: [find(1, { url: 'https://shop-a.com/blocked' }), same] }, pick: { picks: [pick(0)] } }, { checkLink: async (u) => (u.includes('shop-a') ? { ...refused, url: u } : okLink({ url: u })) });
  const r = await s.run(); assert.match(r.log, /Dropped 1: the same gift twice/);
  assert.deepEqual(s.ideas().map((i) => [i.url, i.confirmed]), [['https://shop-b.com/live', 1]]);
});
test('a model that cannot browse loses no idea to pages that do not open', async () => {
  const s = mixed(6, [1, 2, 3], { picks: [0, 1, 2, 3, 4, 5].map((i) => pick(i)) }, { web: false }), r = await s.run();
  assert.equal(s.ideas().length, 6); assert.doesNotMatch(r.log, /Dropped/); assert.ok(s.ideas().every((i) => i.watch_out === '')); assert.doesNotMatch(s.asked.at(-1).system + s.asked.at(-1).user, /page_opened/);
});
test('stop, second tap, restart, and no AI', async () => {
  const s = setup({ plan: { angles: [angle(1)] }, scout: (q) => new Promise((_, no) => q.signal.addEventListener('abort', () => no(new Error('stopped')))) });
  const id = s.research.start(1, 1); assert.equal(s.research.start(1, 1), id); // a second tap does not start a second search
  s.db.exec("INSERT INTO occasion (id, person_id, kind) VALUES (2, 1, 'valentines')"); const waiting = s.research.start(1, 2);
  await new Promise((x) => setTimeout(x, 20)); s.research.stop(waiting); s.research.stop(id);
  assert.equal((await settled(s.db, id)).status, 'stopped'); assert.equal((await settled(s.db, waiting)).status, 'stopped');
  s.db.exec("INSERT INTO run (person_id, occasion_id, status) VALUES (1, 1, 'running')"); s.research.recover(); assert.match(s.db.prepare('SELECT error FROM run ORDER BY id DESC').get().error, /restarted/);
  assert.throws(() => setup({}, { ready: false }).research.start(1, 1), { code: 'not_configured' });
});
test('scheduled searches: due soon, once per date, not when a gift is there, inside the budget', async () => {
  const due = (s) => { s.db.exec('DELETE FROM occasion'); const add = (id, days, x = {}) => s.db.prepare("INSERT INTO occasion (id, person_id, kind, date, yearly, archived) VALUES (?, 1, 'other', ?, 0, ?)").run(id, addDays(today(), days), x.archived ?? 0);
    add(1, 5); add(2, 29); add(3, 31); add(4, 8, { archived: 1 }); add(5, 9); add(6, 12);
    s.db.prepare("INSERT INTO idea (source, person_id, occasion_id, occasion_date, title, price_state, stock, checked_at, status) VALUES ('manual', 1, 5, ?, 't', 'none', 'unknown', 'now', 'wrapped'), ('manual', 1, 6, ?, 't', 'none', 'unknown', 'now', 'love')").run(addDays(today(), 9), addDays(today(), 12)); };
  const quick = { plan: { angles: [angle(1)] }, scout: { finds: [] } }, s = setup(quick); due(s);
  const r = s.research.queueUpcoming(30); assert.equal(r.queued.length, 3); assert.deepEqual(r.queued.map((id) => s.db.prepare('SELECT occasion_id o FROM run WHERE id = ?').get(id).o), [1, 6, 2]);
  for (const id of r.queued) await settled(s.db, id);
  assert.deepEqual(s.research.queueUpcoming(30), { queued: [], skipped_for_budget: 0 });
  const poor = setup(quick, { budgetUsd: 0.75 }); due(poor); const p = poor.research.queueUpcoming(30); assert.ok(p.queued.length >= 1 && p.skipped_for_budget >= 1, JSON.stringify(p));
  const off = setup(quick, { ready: false }); due(off); assert.deepEqual(off.research.queueUpcoming(30).queued, []);
});
