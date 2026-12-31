import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuth, hashPassword, isHttps, refuse, visitor } from '../src/auth.mjs';
import { openDb } from '../src/db.mjs';
import { addDays, nextDate, today } from '../src/dates.mjs';
import { stub } from './cli-stubs.mjs';
import { fakeFetch, gemini, okLink, settled, start, tempDir, until } from './helpers.mjs';

const PW = { APP_PASSWORD: 'correct horse', ALLOWED_HOSTS: 'gifts.example.com' }, AI = { GEMINI_API_KEY: 'g-key-123' };
const using = (options, fn) => async () => { const a = await start(options); try { await fn(a); } finally { a.stop(); } };
const anna = async (a, x = {}) => { const r = await a.go('/person/new', { name: 'Anna Example', budget_max: '100', occ_christmas: 'on', ...x }); assert.equal(r.s, 303, r.t); return Number(/\d+/.exec(r.to)[0]); };

test('no password on this computer: straight in, no sign out, safe headers', using({}, async (a) => {
  const r = await a.go('/'); assert.equal(r.s, 200); assert.ok(!r.t.includes('/logout')); assert.equal(r.set, undefined);
  assert.equal(r.h['content-security-policy'], "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' https: data:; manifest-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  assert.deepEqual([r.h['x-robots-tag'], r.h['cache-control'], r.h['strict-transport-security']], ['noindex', 'no-store, no-transform', undefined]);
  for (const p of ['/styles.css', '/app.js', '/icon.svg', '/manifest.webmanifest']) assert.equal((await a.go(p)).s, 200, p);
  for (const p of ['/nope', '/person/99', '/api/run/99', '/../package.json', '/run/1x']) assert.equal((await a.go(p)).s, 404, p);
  assert.ok(!/<script(?! src="\/app\.js")|style="|on(click|load)=/.test(r.t)); // nothing the policy would block
}));
test('password: sign in, forged cookies, sign out, lockout', using({ env: PW }, async (a) => {
  assert.equal((await a.go('/')).to, '/login'); assert.equal((await a.go('/person/new', { name: 'x' })).to, '/login'); assert.equal((await a.go('/api/run/1')).s, 401); assert.equal(a.row('SELECT count(*) n FROM person').n, 0);
  a.jar.cookie = 'giftscout=9999999999999.forged'; assert.equal((await a.go('/')).to, '/login'); a.jar.cookie = '';
  assert.equal((await a.go('/login', { password: 'wrong' })).s, 401);
  const ok = await a.go('/login', { password: 'correct horse' }); assert.equal(ok.s, 303); assert.match(ok.set, /^giftscout=.*HttpOnly; SameSite=Lax$/); // plain http: a Secure cookie would never come back
  a.jar.cookie = ok.set.split(';')[0]; assert.match((await a.go('/settings')).t, /Sign out/); assert.match((await a.go('/logout', { a: 1 })).set, /Max-Age=0/);
  a.jar.cookie = ''; for (let i = 0; i < 8; i++) assert.equal((await a.go('/login', { password: `wrong ${i}` })).s, 401); assert.equal((await a.go('/login', { password: 'correct horse' })).s, 429);
}));
test('only our own addresses and our own pages', using({ env: PW }, async (a) => {
  assert.equal((await a.go('/', null, { host: 'evil.com' })).s, 421); assert.equal((await a.go('/', null, { host: 'gifts.example.com' })).s, 303); assert.equal((await a.go('/calendar.ics', null, { host: 'evil.com' })).s, 421);
  for (const h of [{ origin: 'https://evil.com' }, { origin: 'null' }, { origin: '' }, { origin: null }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }]) assert.equal((await a.go('/login', { password: 'correct horse' }, h)).s, 403, JSON.stringify(h));
  assert.equal((await a.go('/login', { password: 'correct horse' }, { origin: null, 'sec-fetch-site': 'same-origin' })).s, 303);
  assert.equal((await a.go('/login', 'x'.repeat(70_000))).s, 413);
}));
test('https: a trusted proxy or APP_URL makes the cookie Secure', async () => {
  const https = { host: 'gifts.example.com', origin: 'https://gifts.example.com', 'x-forwarded-proto': 'https' }, sign = (a, h = https) => a.go('/login', { password: 'correct horse' }, h);
  await using({ env: { ...PW, TRUST_PROXY: 'xff' } }, async (a) => { const r = await sign(a); assert.match(r.set, /^__Host-giftscout=[^;]+; Path=\/; .*; Secure$/); assert.ok(!/Domain/i.test(r.set)); assert.ok(r.h['strict-transport-security']);
    a.jar.cookie = r.set.split(';')[0]; assert.equal((await a.go('/', null, https)).s, 200); assert.equal((await a.go('/')).to, '/login'); })();
  await using({ env: PW }, async (a) => { const r = await sign(a); assert.equal(r.s, 403); assert.match(r.t, /TRUST_PROXY/); })(); // an untrusted proxy cannot claim https
  await using({ env: { ...PW, APP_URL: 'https://gifts.example.com' } }, async (a) => { assert.match((await sign(a, { host: 'gifts.example.com', origin: 'https://gifts.example.com' })).set, /^__Host-.*Secure$/); })();
});
test('who is asking: only a proxy on this machine may say', () => {
  const v = (mode, headers, remoteAddress = '127.0.0.1') => visitor({ headers, socket: { remoteAddress } }, mode);
  assert.equal(v('0', { 'x-forwarded-for': '9.9.9.9', 'cf-connecting-ip': '9.9.9.9' }), '127.0.0.1');
  assert.equal(v('xff', { 'x-forwarded-for': '1.1.1.1, 9.9.9.9' }), '9.9.9.9'); assert.equal(v('xff', { 'cf-connecting-ip': '9.9.9.9' }), '127.0.0.1'); assert.equal(v('xff', { 'x-forwarded-for': 'junk' }), '127.0.0.1');
  assert.equal(v('cloudflare', { 'cf-connecting-ip': '9.9.9.9', 'x-forwarded-for': '1.1.1.1' }, '::ffff:127.0.0.1'), '9.9.9.9'); assert.equal(v('cloudflare', { 'cf-connecting-ip': '9.9.9.9' }, '192.168.1.9'), '192.168.1.9');
  assert.equal(v('cloudflare', { 'cf-connecting-ip': '2001:db8::1' }), v('cloudflare', { 'cf-connecting-ip': '2001:db8:0:0:ffff::2' })); assert.notEqual(v('cloudflare', { 'cf-connecting-ip': '2001:db8::1' }), v('cloudflare', { 'cf-connecting-ip': '2001:db8:0:1::1' }));
  const from = (remoteAddress) => ({ method: 'GET', headers: { host: 'h', 'x-forwarded-proto': 'https' }, socket: { remoteAddress } });
  assert.equal(isHttps(from('::1'), { trustProxy: 'xff', appUrl: '' }), true); assert.equal(isHttps(from('10.0.0.2'), { trustProxy: 'xff', appUrl: '' }), false); assert.equal(isHttps(from('::1'), { trustProxy: '0', appUrl: '' }), false);
  assert.equal(refuse(from('::1'), { hosts: new Set(['h']), trustProxy: '0', appUrl: '' }), null);
});
test('wrong passwords: 8 per visitor, 60 for everybody, and sessions that outlive a restart', () => {
  const db = openDb(':memory:'); let now = 1e12; const a = createAuth({ db, password: 'correct horse', now: () => now });
  for (let i = 0; i < 8; i++) assert.equal(a.login('bad', 'a'), 'no'); assert.equal(a.login('correct horse', 'a'), 'locked'); assert.equal(a.login('correct horse', 'b'), 'ok');
  now += 16 * 60_000; assert.equal(a.login('correct horse', 'a'), 'ok');
  for (let i = 0; i < 60; i++) a.login('bad', `x${i}`); assert.equal(a.login('correct horse', 'c'), 'locked'); now += 3601e3; assert.equal(a.login('correct horse', 'c'), 'ok');
  const req = { headers: { cookie: a.cookie(false).split(';')[0] } }, signedIn = (password) => createAuth({ db, password, now: () => now }).signedIn(req, false);
  assert.equal(signedIn('correct horse'), true); assert.equal(signedIn('another horse'), false); assert.equal(a.signedIn(req, true), false); now += 61 * 864e5; assert.equal(signedIn('correct horse'), false);
});

test('people: escaping, edit, undo, archive, dates', using({}, async (a) => {
  const id = await anna(a, { name: '<b>X</b>', interests: '"><script>1</script>', birthday: '2016-02-29', occ_birthday: 'on' }), page = (await a.go(`/person/${id}`)).t;
  assert.ok(!page.includes('<script>1') && !page.includes('<b>X') && page.includes('&lt;b&gt;X'));
  for (const bad of [{ name: '' }, { name: 'y', birthday: '2026-02-30' }, { name: 'y', birthday: '2999-01-01' }, { name: 'y', budget_max: '-4' }]) assert.equal((await a.go('/person/new', bad)).s, 400, JSON.stringify(bad));
  const bday = a.row("SELECT id FROM occasion WHERE kind = 'birthday'").id, old = nextDate({ kind: 'birthday' }, '2016-02-29');
  a.db.prepare("INSERT INTO idea (source, person_id, occasion_id, occasion_date, title, price_state, stock, checked_at, status, price) VALUES ('manual', ?, ?, ?, 'Kite', 'none', 'in', 'now', 'bought', 3000)").run(id, bday, old);
  await a.go(`/person/${id}/edit`, { name: 'Changed', birthday: '2016-05-09' }); assert.equal(a.row('SELECT occasion_date d FROM idea').d, nextDate({ kind: 'birthday' }, '2016-05-09')); // the gift follows the corrected birthday
  await a.go(`/person/${id}/undo`, { a: 1 }); assert.deepEqual({ ...a.row('SELECT name, birthday, budget_max, prev_json FROM person') }, { name: '<b>X</b>', birthday: '2016-02-29', budget_max: 100, prev_json: null }); assert.equal(a.row('SELECT occasion_date d FROM idea').d, old);
  assert.equal((await a.go(`/person/${id}/undo`, { a: 1 })).s, 400);
  for (const bad of [{ kind: 'anniversary' }, { kind: 'toString' }, { kind: 'christmas', budget_min: '500' }]) assert.equal((await a.go(`/person/${id}/occasion`, bad)).s, 400, JSON.stringify(bad));
  await a.go(`/person/${id}/occasion`, { kind: 'other', label: 'Recital', date: addDays(today(), 3), budget_max: '50' }); const o = a.row("SELECT * FROM occasion WHERE kind = 'other'"); assert.equal(o.yearly, 0);
  await a.go(`/occasion/${o.id}/edit`, { label: 'Big recital', date: o.date, yearly: 'on' }); assert.deepEqual({ ...a.row('SELECT label, yearly, budget_max FROM occasion WHERE id = ?', o.id) }, { label: 'Big recital', yearly: 1, budget_max: null });
  await a.go(`/person/${id}/archive`, { a: 1 }); assert.equal((await a.go(`/search/${o.id}`)).s, 400); assert.match((await a.go('/')).t, /Removed people \(1\)/); await a.go(`/person/${id}/restore`, { a: 1 }); assert.equal((await a.go(`/search/${o.id}`)).s, 200);
  for (const u of ['/', '/saved', '/settings', `/person/${id}/edit`, '/person/new?mode=form', '/person/new?mode=chat', `/person/${id}/interview`]) assert.equal((await a.go(u)).s, 200, u);
}));

test('drop a clue: words, a product, an article, a dead link', using({ checkLink: async (url) => (url.includes('dead') ? { state: 'gone', why: 'page not found' } : url.includes('blog') ? { state: 'unread', url, noProduct: true, title: 'Ten lamps', image: '', why: 'no price on the page we could read' } : url.includes('wall') ? { state: 'unread', url, why: 'the shop does not allow automatic checks' } : okLink({ url, title: 'Brass lamp', price: 4500, priceHigh: 4500 })) }, async (a) => {
  const id = await anna(a), occ = a.row('SELECT id FROM occasion').id, drop = (text, x = {}) => a.go('/clue', { person_id: id, text, ...x });
  assert.equal((await drop('likes brass')).to, '/?m=clue'); assert.deepEqual({ ...a.row('SELECT text, url FROM clue') }, { text: 'likes brass', url: '' });
  assert.equal((await drop('For her desk https://shop.com/p/lamp?utm_source=x.', { occasion_id: occ })).to, '/?m=gift');
  const i = a.row('SELECT * FROM idea'); assert.deepEqual([i.source, i.run_id, i.title, i.price, i.confirmed, i.status, i.why, i.url, i.shop, i.occasion_id, i.occasion_date], ['manual', null, 'Brass lamp', 4500, 1, 'love', 'For her desk', 'https://shop.com/p/lamp', 'shop.com', occ, nextDate({ kind: 'christmas' }, '')]);
  await drop('https://dead.com/p/1'); await drop('read https://blog.com/ten-lamps'); assert.deepEqual(a.rows('SELECT url FROM clue ORDER BY id').map((c) => c.url), ['', 'https://dead.com/p/1', 'https://blog.com/ten-lamps']);
  assert.equal((await drop('https://wall.com/listing/123456/hand-carved-lamp.html')).to, '/?m=unread'); const w = a.row('SELECT * FROM idea ORDER BY id DESC'); assert.deepEqual([w.title, w.price, w.confirmed, w.occasion_id], ['Hand carved lamp', null, 0, null]);
  assert.equal((await drop('http://127.0.0.1/admin')).to, '/?m=clue'); // not opened, kept as words
  const bob = await anna(a, { name: 'Bob' }); assert.equal((await a.go('/clue', { person_id: bob, text: 'x', occasion_id: occ })).s, 400); assert.equal((await a.go('/clue', { person_id: 999, text: 'x' })).s, 404); assert.equal((await drop(' ')).s, 400);
  await a.go('/clue/1/archive', { a: 1 }); assert.match((await a.go(`/person/${id}`)).t, /Removed clues \(1\)/); await a.go('/clue/1/restore', { a: 1 }); assert.equal(a.row('SELECT archived a FROM clue WHERE id = 1').a, 0);
}));

test('a manual gift, and the price check that spots a change', async () => {
  let page = okLink({ title: 'Wool scarf', price: 4500, priceHigh: 4500 });
  await using({ checkLink: async (url) => ({ url, ...page }) }, async (a) => {
    const id = await anna(a), add = (b) => a.go(`/person/${id}/idea`, b), row = () => a.row('SELECT * FROM idea WHERE id = 1'), check = () => a.go('/idea/1/recheck', { a: 1 });
    await add({ url: 'https://shop.com/p/scarf' }); assert.deepEqual([row().title, row().price, row().prev_price, row().confirmed], ['Wool scarf', 4500, null, 1]);
    assert.match((await check()).to, /m=same/); assert.equal(row().prev_price, null);
    page = { ...page, price: 3800, priceHigh: 3800, stock: 'out' }; assert.match((await check()).to, new RegExp(`^/person/${id}\\?m=down#i1$`));
    assert.deepEqual([row().price, row().prev_price, row().prev_price_high, row().stock, row().confirmed], [3800, 4500, 4500, 'out', 0]); assert.ok(row().price_changed_at); assert.match((await a.go('/saved')).t, /Price dropped \$45 to \$38/);
    page = { state: 'unread', why: 'the shop does not allow automatic checks' }; assert.match((await check()).to, /m=nocheck/); assert.deepEqual([row().price, row().confirmed, row().price_note], [3800, 0, 'the shop does not allow automatic checks']);
    page = okLink({ price: 5000, priceHigh: 6000 }); assert.match((await check()).to, /m=up/); assert.deepEqual([row().price, row().prev_price, row().confirmed], [5000, 3800, 1]); assert.match((await a.go(`/person/${id}`)).t, /Price rose \$38 to \$50/);
    page = okLink({ price: 5000, priceHigh: 5000, currency: 'CAD' }); assert.match((await check()).to, /m=nocheck/); assert.equal(row().price, 5000); assert.match(row().price_note, /not a price in USD/);
    assert.equal((await add({ title: 'Handmade card', shop: 'Market', price: '$12.50' })).s, 303); assert.deepEqual([a.row('SELECT price FROM idea WHERE id = 2').price, (await a.go('/idea/2/recheck', { a: 1 })).s], [1250, 400]);
    for (const bad of [{}, { url: 'https://10.0.0.1/' }, { title: 'x', price: 'a lot' }, { title: 'x', price: '-5' }]) assert.equal((await add({ a: 1, ...bad })).s, 400, JSON.stringify(bad));
    page = { state: 'gone', why: 'page not found' }; assert.equal((await add({ url: 'https://shop.com/dead' })).s, 400); assert.equal((await add({ url: 'https://shop.com/dead', title: 'Kept' })).s, 303); assert.equal(a.row("SELECT url FROM idea WHERE title = 'Kept'").url, '');
  })();
});

test('saved, bought, wrapped: every step, its undo, and the past gifts in step', using({}, async (a) => {
  const id = await anna(a), occ = a.row('SELECT id FROM occasion').id; await a.go(`/person/${id}/idea`, { url: 'https://shop.com/p/1', occasion_id: occ });
  const st = () => { const i = a.row('SELECT status s, paid_cents p, storage_note n FROM idea'), g = a.row('SELECT count(*) n, max(paid_cents) p FROM past_gift'); return [i.s, i.p, i.n, g.n, g.p]; }, to = (v, x = {}) => a.go('/idea/1', { to: v, ...x }), undo = () => to('undo');
  assert.equal((await undo()).s, 400); for (const v of ['new', 'nonsense', 'toString']) assert.equal((await to(v)).s, 400, v);
  await to('bought', { paid: '19.99', storage: 'attic' }); assert.deepEqual(st(), ['bought', 1999, 'attic', 1, 1999]); assert.deepEqual({ ...a.row('SELECT title, occasion, year FROM past_gift') }, { title: 'A real thing', occasion: 'Christmas', year: nextDate({ kind: 'christmas' }, '').slice(0, 4) });
  await a.go('/idea/1/details', { paid: '25', storage: 'closet' }); assert.deepEqual(st(), ['bought', 2500, 'closet', 1, 2500]); await undo(); assert.deepEqual(st(), ['bought', 1999, 'attic', 1, 1999]); assert.equal((await undo()).s, 400); // one step back, no more
  await to('wrapped'); assert.deepEqual(st(), ['wrapped', 1999, 'attic', 1, 1999]); assert.equal((await to('love')).s, 400); assert.equal((await to('no')).s, 400);
  await to('bought'); await to('love'); assert.deepEqual(st(), ['love', null, '', 0, null]); await undo(); assert.deepEqual(st(), ['bought', 1999, 'attic', 1, 1999]);
  await to('love'); assert.equal((await a.go('/idea/1/details', { paid: '5' })).s, 400); await to('no', { reason: 'too big' }); assert.equal(a.row('SELECT reason FROM idea').reason, 'too big'); assert.match((await a.go(`/person/${id}`)).t, /Ruled out \(1\)/); await undo(); assert.equal(st()[0], 'love'); assert.equal(a.row('SELECT reason FROM idea').reason, '');
  assert.equal((await to('wrapped', { paid: 'lots' })).s, 400); assert.equal(st()[0], 'love'); await to('wrapped', { paid: '0' }); assert.deepEqual(st(), ['wrapped', 0, '', 1, 0]); await to('wrapped'); assert.equal(a.row('SELECT prev_status p FROM idea').p, 'love'); // a second tap changes nothing
  assert.equal((await a.go('/idea/1', { to: 'bought' }, { referer: `${a.origin}/saved?show=wrapped` })).to, '/saved?m=saved&show=wrapped#i1'); assert.equal((await a.go('/idea/1', { to: 'undo' }, { referer: 'https://evil.com/saved' })).to, `/person/${id}?m=undone#i1`);
}));

test('what was spent stays what it was, whatever the shop asks later', async () => {
  let price = 8000; await using({ checkLink: async (url) => okLink({ url, price, priceHigh: price }) }, async (a) => {
    const id = await anna(a), to = (v, x = {}) => a.go('/idea/1', { to: v, ...x }), check = () => a.go('/idea/1/recheck', { a: 1 }), spent = () => a.ideas.upcoming().rows[0].spent, live = () => a.row('SELECT price FROM idea').price;
    await a.go(`/person/${id}/idea`, { url: 'https://shop.com/p/1', occasion_id: a.row('SELECT id FROM occasion').id }); await to('bought'); assert.equal(spent(), 8000);
    price = 5000; assert.match((await check()).to, /m=down/); assert.deepEqual([live(), spent()], [5000, 8000]); assert.match((await a.go('/saved')).t, /\$80<\/span><span class="muted">spent on 1 gift/);
    await to('wrapped'); assert.equal(spent(), 8000); await to('undo'); assert.equal(spent(), 8000);
    await to('love'); assert.equal(spent(), 0); await to('undo'); assert.deepEqual([live(), spent()], [5000, 8000]); // the day it was bought comes back, not today
    await a.go('/idea/1/details', { paid: '75' }); assert.equal(spent(), 7500); await to('undo'); assert.equal(spent(), 8000);
    await to('love'); await to('bought'); assert.equal(spent(), 5000); // bought again, at the new price
    await a.go(`/person/${id}/idea`, { title: 'No price yet', occasion_id: a.row('SELECT id FROM occasion').id }); await a.go('/idea/2', { to: 'bought' }); a.db.exec("UPDATE idea SET url = 'https://shop.com/p/2' WHERE id = 2"); await a.go('/idea/2/recheck', { a: 1 }); assert.equal(spent(), 5000);
  })();
});
test('Undo brings a past gift back exactly as it was', using({}, async (a) => {
  const id = await anna(a), to = (v) => a.go('/idea/1', { to: v }), past = () => { const g = a.row('SELECT archived, verdict, year FROM past_gift WHERE idea_id = 1'); return g && { ...g }; };
  await a.go(`/person/${id}/idea`, { url: 'https://shop.com/p/1' }); await to('bought'); a.db.exec("UPDATE past_gift SET verdict = 'cried', year = '1999'"); await a.go('/past/1/archive', { a: 1 }); const kept = { archived: 1, verdict: 'cried', year: '1999' };
  await to('love'); assert.equal(past(), undefined); await to('undo'); assert.deepEqual(past(), kept);
  await to('wrapped'); assert.deepEqual(past(), kept); await a.go(`/past/${a.row('SELECT id FROM past_gift').id}/restore`, { a: 1 }); await to('undo'); assert.deepEqual(past(), { ...kept, archived: 0 }); // a choice made since then is not undone with it
  await to('love'); await to('bought'); assert.deepEqual([past().archived, past().verdict], [0, '']); // bought again is a new gift
}));

test('budgets add up over typed and found gifts', using({}, async (a) => {
  const id = await anna(a), soon = addDays(today(), 10), later = addDays(today(), 90); a.db.exec('DELETE FROM occasion');
  const occ = async (label, date, x = {}) => { await a.go(`/person/${id}/occasion`, { kind: 'other', label, date, ...x }); return a.row('SELECT max(id) id FROM occasion').id; };
  const one = await occ('One', soon, { budget_max: '80' }), two = await occ('Two', soon), far = await occ('Far', later, { budget_max: '500' }); a.db.exec('UPDATE person SET budget_max = NULL'); // Two has no budget at all
  a.db.prepare("INSERT INTO run (id, person_id, occasion_id, occasion_date, status) VALUES (1, ?, ?, ?, 'done')").run(id, one, soon);
  const add = (source, o, date, status, price, paid = null, cur = 'USD') => a.db.prepare("INSERT INTO idea (run_id, source, person_id, occasion_id, occasion_date, title, price_state, stock, checked_at, status, bought_price, paid_cents, currency) VALUES (?, ?, ?, ?, ?, 't', 'checked', 'in', 'now', ?, ?, ?, ?)").run(source === 'ai' ? 1 : null, source, id, o, date, status, price, paid, cur);
  add('ai', one, soon, 'bought', 3000, 2500); add('manual', one, soon, 'wrapped', 1000); add('manual', one, soon, 'love', 9900); add('ai', one, soon, 'new', 9900); add('ai', one, '2020-01-01', 'bought', 7700); add('manual', two, soon, 'bought', 1500); add('manual', far, later, 'bought', 6000); add('manual', null, '', 'bought', 4000); add('manual', one, soon, 'bought', 5000, null, 'EUR');
  const { rows, near } = a.ideas.upcoming(), r = rows.find((x) => x.o.id === one);
  assert.deepEqual([r.spent, r.love, r.bought, r.wrapped, r.max], [3500, 1, 2, 1, 80]); assert.deepEqual(near, { count: 2, spent: 5000, budget: 8000, open: 1 });
  const home = (await a.go('/')).t; assert.match(home, /<progress max="8000" value="5000"/); assert.match(home, /\$50 of \$80/); assert.match(home, /\$35 of \$80/); assert.match((await a.go('/saved')).t, /\$227/);
}));

test('without AI: everything is said plainly, nothing breaks', using({}, async (a) => {
  const id = await anna(a), occ = a.row('SELECT id FROM occasion').id;
  assert.match((await a.go('/person/new')).t, /name="interests"/); // the form comes first
  for (const u of ['/person/new?mode=chat', `/person/${id}/interview`, `/search/${occ}`, '/settings']) assert.match((await a.go(u)).t, /AI is not set up/, u);
  assert.equal((await a.go(`/search/${occ}`, { vibe: 'luxury' })).s, 503); assert.equal((await a.go(`/person/${id}/interview`, { message: 'hi' })).s, 503);
  const j = await a.go(`/person/${id}/interview`, '{"message":"hi"}', { 'content-type': 'application/json', accept: 'application/json' }); assert.equal(j.s, 503); assert.match(j.json().error, /GEMINI_API_KEY/); assert.equal(a.row('SELECT count(*) n FROM run').n + a.row('SELECT count(*) n FROM spend').n, 0);
}));

test('the profile chat, by form and by script', async () => {
  const say = (o = {}) => gemini({ message: 'And <b>sizes</b>?', done: false, updates: { avoid: 'penguin statues' }, suggested_past_gifts: [{ title: 'Kite', verdict: 'loved it' }], ...o });
  const f = fakeFetch([say(), say({ done: true, message: 'All set.', updates: { sizes: 'M' }, suggested_past_gifts: [] }), new Response('{"error":{"message":"g-key-123 overloaded"}}', { status: 503 })]);
  await using({ env: AI, fetchImpl: f }, async (a) => {
    const made = await a.go('/person/new', { mode: 'chat', name: 'Anna Example', occ_christmas: 'on' }); const id = Number(/\d+/.exec(made.to)[0]); assert.equal(made.to, `/person/${id}/interview`); assert.match((await a.go(made.to)).t, /good Saturday/); assert.equal(f.calls.length, 0);
    assert.equal((await a.go(made.to, { message: 'Anna hates penguin statues' })).to, made.to); assert.ok(!JSON.stringify(f.calls[0].body).includes('Anna')); assert.equal(a.row('SELECT kind FROM spend').kind, 'profile');
    const page = (await a.go(made.to)).t; assert.match(page, /Updated:<\/strong> Never buy, Past gifts/); assert.match(page, /And &lt;b&gt;sizes/); assert.equal(a.row('SELECT avoid FROM person').avoid, 'penguin statues');
    assert.equal((await a.go(`/person/${id}/undo`, { back: 'interview' })).to, `/person/${id}/interview?m=undone`); assert.equal(a.row('SELECT avoid FROM person').avoid, ''); assert.equal(a.row('SELECT archived FROM past_gift').archived, 1);
    const j = await a.go(made.to, '{"message":"Medium"}', { 'content-type': 'application/json', accept: 'application/json' }), r = j.json(); assert.deepEqual([r.done, r.changes[0].field], [true, 'sizes']); assert.match(r.html, /Looks great, find gifts/); assert.match(r.html, /href="\/search\/1"/);
    const down = await a.go(made.to, { message: 'my <long> answer' }); assert.equal(down.s, 502); assert.match(down.t, /my &lt;long&gt; answer<\/textarea>/); assert.ok(!down.t.includes('key-123')); assert.equal(a.row('SELECT count(*) n FROM profile_chat').n, 5);
    await a.go(`${made.to}/reset`, { a: 1 }); assert.equal(a.row('SELECT count(*) n FROM profile_chat').n, 0); assert.equal(a.row('SELECT sizes FROM person').sizes, 'M');
  })();
});

test('a whole search over the web: preview, progress, result, budget stop', async () => {
  const find = { title: 'Brass lamp', url: 'https://shop.com/p/lamp', shop: 'Shop', price: 20, why: 'w', unusual: '', arrives_in_time: 'unknown', delivery_evidence: '' }; let hold; const gate = new Promise((r) => { hold = r; });
  const f = fakeFetch(async ({ body }) => { const s = body.systemInstruction.parts[0].text; if (s.startsWith('You plan')) return gemini({ angles: [{ name: 'Light', look_for: 'lamps', where: 'shops' }] }); if (s.startsWith('You are a gift scout')) { await gate; return gemini({ finds: [find] }); } return gemini({ picks: [{ id: 0, why: 'Fits', unusual: '', watch_out: '' }] }); });
  await using({ env: { ...AI, MONTHLY_BUDGET_USD: '0.5' }, fetchImpl: f }, async (a) => {
    await anna(a); await a.go('/clue', { person_id: 1, text: 'Anna wants a lamp' }); const shown = (await a.go('/search/1?exact=1&vibe=luxury&steer=for+Anna')).t; assert.match(shown, /them wants a lamp/); assert.match(shown, /&quot;gift_vibe&quot;: &quot;luxury&quot;/); assert.match(shown, /for them/);
    const { to } = await a.go('/search/1', { vibe: 'luxury', steer: 'for Anna' }), id = Number(/\d+/.exec(to)[0]);
    for (let i = 0; i < 100 && f.calls.length < 2; i++) await new Promise((x) => setTimeout(x, 5));
    const live = (await a.go(`/api/run/${id}`)).json(); assert.deepEqual([live.status, live.angles[0].name, live.angles[0].state], ['running', 'Light', 'searching']); assert.ok(live.log.includes('Searching: Light'));
    const busy = (await a.go(to)).t; assert.match(busy, /<noscript><meta http-equiv="refresh" content="6"><\/noscript>/); assert.match(busy, new RegExp(`data-run="${id}"`)); hold(); await settled(a.db, id);
    assert.equal((await a.go(`/api/run/${id}`)).json().ideas, 1); const done = (await a.go(to)).t; assert.match(done, /Price and stock verified/); assert.ok(!done.includes('http-equiv="refresh"')); assert.equal(a.rows('SELECT kind FROM spend WHERE run_id = ?', id).length, 3);
    for (const c of f.calls) assert.ok(!JSON.stringify(c.body).includes('Anna')); assert.ok(!(await a.go('/settings')).t.includes('g-key-123'));
    a.db.exec("INSERT INTO spend (call_id, month, provider, model, kind, est_usd) SELECT 'x', month, 'gemini', 'm', 'plan', 0.4 FROM spend LIMIT 1"); const before = f.calls.length; const again = await a.go('/search/1', { vibe: 'balanced' }); assert.match((await settled(a.db, Number(/\d+/.exec(again.to)[0]))).error, /monthly AI limit/); assert.ok(f.calls.length <= before + 1);
  })();
});

const ANGLE = { angles: [{ name: 'Light', look_for: 'lamps', where: 'shops' }] }, SAYS = [['You plan', ANGLE], ['You are a gift scout', { finds: [] }], ['You help', { message: 'And sizes?', done: false, updates: { avoid: 'mugs' }, suggested_past_gifts: [] }]];
const search = async (a) => Number(/\d+/.exec((await a.go('/search/1', { vibe: 'balanced' })).to)[0]);
test('subscription and API: Settings switches at once, a running search keeps the one it began with', async (t) => {
  const cli = stub(tempDir(t), 'claude', { answers: SAYS, wait: true }), f = fakeFetch(({ body }) => gemini(body.systemInstruction.parts[0].text.startsWith('You plan') ? ANGLE : { finds: [] }));
  await using({ env: { ...AI, CLAUDE_CLI_ENABLED: '1', CLAUDE_BIN: cli.bin, MONTHLY_BUDGET_USD: '0.5' }, fetchImpl: f }, async (a) => {
    const set = (mode) => a.go('/settings/ai-mode', { mode }), saved = () => a.row("SELECT value FROM setting WHERE key = 'ai_mode'")?.value, on = async () => /name="route" value="(\w+):\w+" required checked/.exec((await a.go('/settings')).t)[1], spent = () => a.row('SELECT count(*) n FROM spend').n;
    const page = (await a.go('/settings')).t; assert.match(page, /Subscription: Claude CLI/); assert.match(page, /API: Google Gemini/); assert.match(page, /finishes on what it started with/); assert.match(page, /What runs on your subscription is not counted here\./); assert.ok(!/\$0/.test(page.split('Estimated this month')[0])); assert.equal(await on(), 'api');
    for (const bad of ['', 'nonsense', 'toString', '__proto__']) assert.equal((await set(bad)).s, 400, bad); assert.equal((await a.go('/settings/ai-mode', { mode: 'subscription' }, { origin: 'https://evil.com' })).s, 403); assert.equal(saved(), undefined);
    assert.equal((await set('subscription')).to, '/settings?m=ai_mode'); assert.match((await a.go('/settings?m=ai_mode')).t, /AI mode updated\./); assert.deepEqual([saved(), await on(), a.ai.status.provider], ['subscription', 'subscription', 'claude']);
    await anna(a); a.db.exec("INSERT INTO spend (call_id, month, provider, model, kind, est_usd) VALUES ('x', strftime('%Y-%m', 'now'), 'gemini', 'm', 'plan', 0.5)"); // nothing left for an API
    const one = await search(a); await until(() => cli.runs().length); await set('api'); await a.go('/settings/ai', { mode: 'subscription', plan_model: 'opus', scout_model: 'opus' }); assert.equal(await on(), 'api'); cli.play({ wait: false });
    const r = await settled(a.db, one); assert.deepEqual([r.status, r.provider, r.model], ['done', 'claude', 'sonnet'], r.error); assert.deepEqual([f.calls.length, cli.runs().length, spent()], [0, 2, 1]); assert.ok(cli.runs().every((c) => c.args.join(' ').endsWith(' --model sonnet --effort high'))); // also the models it began with
    a.db.exec('DELETE FROM spend'); const two = await settled(a.db, await search(a)); assert.deepEqual([two.status, two.provider, two.model], ['done', 'gemini', 'gemini-3.5-flash-lite'], two.error); assert.deepEqual([f.calls.length, cli.runs().length, spent()], [2, 2, 2]);
    for (const c of cli.runs()) assert.ok(!JSON.stringify([c.args, c.stdin]).includes('Anna'));
  })();
  for (const [env, says] of [[AI, /Runs on your API key\. Turn on a subscription above/], [{ CLAUDE_CLI_ENABLED: '1' }, /while the Claude CLI is signed in to one\. Turn on another one above, or add an API key in \.env/], [{ AI_PROVIDER: 'codex' }, /while the Codex CLI/]]) await using({ env }, async (a) => {
    const t = (await a.go('/settings')).t; assert.match(t, says); assert.ok(!t.includes('action="/settings/ai-mode"')); for (const mode of ['api', 'subscription']) assert.equal((await a.go('/settings/ai-mode', { mode })).s, 400);
  })();
});
test('a saved AI mode that is gone from .env: said plainly, nothing runs, until another one is saved in Settings', async (t) => {
  const cli = stub(tempDir(t), 'claude', { answers: SAYS }), sub = { AI_SUB_PROVIDER: 'claude', CLAUDE_BIN: cli.bin }, secret = 'a-long-cron-secret';
  for (const [env, gone, left, says] of [[AI, 'subscription', 'api', /Your saved AI mode \(Subscription\) is no longer configured in \.env/], [sub, 'api', 'subscription', /Your saved AI mode \(API\) is no longer configured in \.env/]]) {
    const f = fakeFetch(({ body }) => gemini(body.systemInstruction.parts[0].text.startsWith('You plan') ? ANGLE : body.systemInstruction.parts[0].text.startsWith('You help') ? SAYS[2][1] : { finds: [] })), seen = () => f.calls.length + cli.runs().length, start = seen();
    // One search was already waiting when the server was restarted with the new settings.
    const before = (db) => db.exec(`INSERT INTO setting (key, value) VALUES ('ai_mode', '${gone}'); INSERT INTO person (id, name) VALUES (1, 'Anna Example'); INSERT INTO occasion (id, person_id, kind) VALUES (1, 1, 'christmas'), (2, 1, 'valentines'); INSERT INTO run (id, person_id, occasion_id) VALUES (1, 1, 2)`);
    await using({ env: { ...env, CRON_SECRET: secret }, fetchImpl: f, before }, async (a) => {
      const page = (await a.go('/settings')).t; assert.match(page, says); assert.match(page, /AI is paused/); assert.match(page, new RegExp(`name="route" value="${left}:\\w+" required >`)); assert.ok(!page.includes(`value="${gone}:`) && !page.includes(' checked') && !page.includes('action="/settings/ai"'));
      for (const u of ['/search/1', '/person/1/interview', '/person/new?mode=chat', '/']) { const r = await a.go(u); assert.equal(r.s, 200); if (u !== '/') assert.match(r.t, says, u); }
      const search_ = await a.go('/search/1', { vibe: 'balanced' }); assert.equal(search_.s, 503); assert.match(search_.t, says); const chat = await a.go('/person/1/interview', { message: 'hi' }); assert.equal(chat.s, 503); assert.match(chat.t, says);
      const cron = (await a.go('/api/cron/upcoming', '{}', { origin: null, 'content-type': 'application/json', 'x-cron-secret': secret })).json(); assert.deepEqual(cron.queued, []); assert.match(cron.note, says);
      a.research.pump(); const waiting = await settled(a.db, 1); assert.equal(waiting.status, 'failed'); assert.match(waiting.error, says); assert.deepEqual([seen(), a.row('SELECT count(*) n FROM spend').n], [start, 0]);
      for (const mode of [gone, '', 'nonsense']) assert.equal((await a.go('/settings/ai-mode', { mode })).s, 400); assert.equal(a.ai.status.state, 'unavailable');
      assert.equal((await a.go('/settings/ai-mode', { mode: left })).to, '/settings?m=ai_mode'); assert.equal(a.row("SELECT value FROM setting WHERE key = 'ai_mode'").value, left); assert.ok(!says.test((await a.go('/settings')).t));
      assert.equal((await a.go('/person/1/interview', { message: 'hi' })).s, 303); assert.equal((await settled(a.db, await search(a))).status, 'done'); assert.ok(seen() > start); assert.equal((await a.go('/settings/ai-mode', { mode: left })).s, 400); // back to one way, nothing to choose
    })();
  }
});
test('models saved while there is only one way hold on to that way, whatever .env gets later', async (t) => {
  const cli = stub(tempDir(t), 'claude', { answers: SAYS }), sub = { AI_SUB_PROVIDER: 'claude', CLAUDE_BIN: cli.bin }, chat = SAYS[2][1], used = (f) => [f.calls.length, cli.runs().length];
  const paused = /Your saved AI provider is no longer configured in \.env/;
  for (const [first, second, mode, model] of [[sub, AI, 'subscription', 'opus'], [AI, sub, 'api', 'gemini-3.8-flash']]) for (const post of [{ mode, plan_model: model }, { scout_model: model, plan_model: model }]) {
    let kept; const again = (db) => { for (const [k, v] of kept) db.prepare('INSERT INTO setting (key, value) VALUES (?, ?)').run(k, v); }, modeOf = (a) => a.row("SELECT value FROM setting WHERE key = 'ai_mode'")?.value;
    await using({ env: first }, async (a) => {
      assert.match((await a.go('/settings')).t, /Saving also keeps the AI on your (subscription|API key)/); assert.equal((await a.go('/settings/ai', { ...post, plan_model: 'nope' })).s, 400); assert.equal(modeOf(a), mode === 'api' ? undefined : mode); assert.equal(a.rows("SELECT 1 FROM setting WHERE key LIKE 'ai_%_model:%'").length, 0); // nothing is kept of a refused one, and a subscription counts as chosen from the start
      assert.equal((await a.go('/settings/ai', post)).to, '/settings?m=ai_models'); assert.equal(modeOf(a), mode); kept = a.rows("SELECT key, value FROM setting WHERE key LIKE 'ai_%'").map((r) => [r.key, r.value]);
    })();
    // The other way is added: it stays where it was, although .env alone would now start with the API, or is told to start with the other one.
    for (const AI_MODE of ['', mode === 'api' ? 'subscription' : 'api']) { const f = fakeFetch(() => gemini(chat)), [, runs] = used(f); await using({ env: { ...first, ...second, AI_MODE }, fetchImpl: f, before: again }, async (a) => {
      assert.deepEqual([a.ai.status.state, a.ai.status.mode, a.ai.status.planModel], ['ready', mode, model]); const id = await anna(a); assert.equal((await a.go(`/person/${id}/interview`, { message: 'hi' })).s, 303); assert.deepEqual(used(f), mode === 'api' ? [1, runs] : [0, runs + 1]);
    })(); }
    // Only the other way is left: it pauses. Models saved from a page that was still open do not end that, a choice does.
    const f = fakeFetch(() => gemini(chat)), start = used(f), other = mode === 'api' ? 'subscription' : 'api'; await using({ env: second, fetchImpl: f, before: again }, async (a) => {
      assert.equal(a.ai.status.state, 'unavailable'); assert.match((await a.go('/settings')).t, paused); const id = await anna(a); assert.equal((await a.go(`/person/${id}/interview`, { message: 'hi' })).s, 503); assert.equal((await a.go('/search/1', { vibe: 'balanced' })).s, 503);
      await a.go('/settings/ai', { mode: other, plan_model: other === 'api' ? 'gemini-3.8-flash' : 'opus' }); assert.deepEqual([modeOf(a), a.ai.status.state, ...used(f)], [mode, 'unavailable', ...start]); assert.equal(a.row('SELECT count(*) n FROM spend').n, 0);
      await a.go('/settings/ai-mode', { mode: other }); assert.deepEqual([modeOf(a), a.ai.status.state, a.ai.status.mode], [other, 'ready', other]);
    })();
  }
  // With two ways, the models of the one that is not in use change nothing about which one is.
  await using({ env: { ...AI, ...sub } }, async (a) => { const modeOf = () => a.row("SELECT value FROM setting WHERE key = 'ai_mode'")?.value; assert.ok(!(await a.go('/settings')).t.includes('Saving also keeps'));
    await a.go('/settings/ai', { mode: 'subscription', plan_model: 'opus' }); assert.deepEqual([modeOf(), a.ai.status.mode], [undefined, 'api']); await a.go('/settings/ai-mode', { mode: 'subscription' }); await a.go('/settings/ai', { mode: 'api', plan_model: 'gemini-3.8-flash' }); assert.deepEqual([modeOf(), a.ai.status.mode], ['subscription', 'subscription']); })();
});
test('Settings: a model per kind of work, kept apart per way and provider, and only from the list', async (t) => {
  const cli = stub(tempDir(t), 'agy', { answers: SAYS }), f = fakeFetch(() => gemini({ message: 'And sizes?', done: false, updates: {}, suggested_past_gifts: [] }));
  await using({ env: { ...AI, AI_MODELS: '<b>x</b>', AI_SUB_PROVIDER: 'agy', AGY_BIN: cli.bin }, fetchImpl: f }, async (a) => {
    const set = (b) => a.go('/settings/ai', b), rows = () => Object.fromEntries(a.rows("SELECT key, value FROM setting WHERE key LIKE 'ai_%'").map((r) => [r.key, r.value])), chosen = async () => { const p = (await a.go('/settings')).t; return ['plan_model', 'scout_model'].map((n) => /<option value="([^"]*)" selected/.exec(p.split(`name="${n}"`)[1].split('</select>')[0])[1]); };
    const page = (await a.go('/settings')).t; assert.match(page, /Planning, choosing, profile chat model<select/); assert.match(page, /Searching model<select/); assert.match(page, /&lt;b&gt;x/); assert.ok(!page.includes('<b>x') && !page.includes('Gemini Helium')); assert.deepEqual(await chosen(), ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite']);
    for (const bad of [{ a: 1 }, { plan_model: '' }, { plan_model: 'nope' }, { plan_model: 'Gemini Helium (High)' }, { plan_model: 'gemini-3.8-flash', scout_model: 'nope' }, { mode: 'nope', plan_model: 'gemini-3.8-flash' }, { mode: '__proto__', plan_model: 'gemini-3.8-flash' }]) assert.equal((await set(bad)).s, 400, JSON.stringify(bad)); assert.deepEqual(rows(), {});
    assert.equal((await a.go('/settings/ai', { plan_model: 'gemini-3.8-flash' }, { origin: 'https://evil.com' })).s, 403);
    assert.equal((await set({ mode: 'api', plan_model: 'gemini-3.8-flash', scout_model: 'gemini-3.5-flash-lite' })).to, '/settings?m=ai_models'); assert.match((await a.go('/settings?m=ai_models')).t, /AI models updated\./); assert.deepEqual(rows(), { 'ai_plan_model:api:gemini': 'gemini-3.8-flash', 'ai_scout_model:api:gemini': 'gemini-3.5-flash-lite' });
    const id = await anna(a); await a.go(`/person/${id}/interview`, { message: 'hi' }); assert.match(f.calls[0].url, /gemini-3\.8-flash:/); assert.equal(a.row('SELECT model FROM spend').model, 'gemini-3.8-flash');
    await a.go('/settings/ai-mode', { mode: 'subscription' }); assert.deepEqual(await chosen(), ['Gemini Helium (High)', 'Gemini Helium (High)']); await set({ mode: 'subscription', plan_model: 'Gemini Neon (High)' }); assert.deepEqual(await chosen(), ['Gemini Neon (High)', 'Gemini Helium (High)']); assert.equal(rows()['ai_plan_model:subscription:agy'], 'Gemini Neon (High)');
    await a.go(`/person/${id}/interview`, { message: 'hates mugs' }); assert.equal(cli.got().find((m) => m.method === 'session/set_model').params.modelId, 'gemini-neon-high'); assert.equal(f.calls.length, 1);
    a.db.exec("UPDATE setting SET value = 'gone' WHERE key = 'ai_plan_model:subscription:agy'"); assert.deepEqual(await chosen(), ['Gemini Helium (High)', 'Gemini Helium (High)']); assert.equal(a.ai.status.mode, 'subscription');
  })();
  await using({}, async (a) => { assert.ok(!(await a.go('/settings')).t.includes('action="/settings/ai"')); assert.equal((await a.go('/settings/ai', { plan_model: 'x' })).s, 400); })();
});
test('a CLI on an API account is refused, in the chat and in a search', async (t) => {
  for (const [who, auth] of [['claude', { loggedIn: true, authMethod: 'apiKey', email: 'someone@example.com' }], ['codex', 'Logged in using an API key']]) {
    const cli = stub(tempDir(t), who, { auth }); await using({ env: { ...AI, AI_PROVIDER: who, [`${who.toUpperCase()}_BIN`]: cli.bin } }, async (a) => {
      const id = await anna(a), r = await a.go(`/person/${id}/interview`, { message: 'likes tea' }); assert.equal(r.s, 502); assert.match(r.t, /not signed in to a subscription/); assert.match(r.t, /likes tea<\/textarea>/); assert.ok(!r.t.includes('someone@'));
      const no = await a.go('/search/1', { vibe: 'balanced' }); assert.equal(no.s, 503); assert.match(no.t, /not signed in to a subscription/); assert.deepEqual([a.row('SELECT count(*) n FROM run').n, cli.runs().length], [0, 0]); // said before a search is even made
    })();
  }
});
test('on a subscription the profile chat and the scheduled searches do not touch the monthly limit', async (t) => {
  const cli = stub(tempDir(t), 'codex', { answers: SAYS }), secret = 'a-long-cron-secret';
  await using({ env: { ...AI, AI_SUB_PROVIDER: 'codex', CODEX_BIN: cli.bin, AI_MODE: 'subscription', MONTHLY_BUDGET_USD: '0.01', CRON_SECRET: secret } }, async (a) => {
    const id = await anna(a); assert.equal((await a.go(`/person/${id}/interview`, { message: 'Anna hates mugs' })).s, 303); assert.equal(a.row('SELECT avoid FROM person').avoid, 'mugs');
    a.db.prepare("INSERT INTO occasion (person_id, kind, date) VALUES (?, 'other', ?)").run(id, addDays(today(), 4)); a.db.exec("DELETE FROM occasion WHERE kind = 'christmas'");
    const cron = async () => (await a.go('/api/cron/upcoming', '{}', { origin: null, 'content-type': 'application/json', 'x-cron-secret': secret })).json(), r = await cron(); assert.deepEqual([r.queued.length, r.skipped_for_budget], [1, 0]); assert.equal((await settled(a.db, r.queued[0])).status, 'done'); assert.equal(a.row('SELECT count(*) n FROM spend').n, 0);
    a.db.exec('DELETE FROM idea; DELETE FROM run'); await a.go('/settings/ai-mode', { mode: 'api' }); assert.deepEqual(await cron(), { queued: [], skipped_for_budget: 1 });
  })();
});

test('APP_PASSWORD_HASH: signs in like the password does, and a new hash signs everybody out', async () => {
  const line = (pw, salt = 'ab'.repeat(16)) => `${salt}:${hashPassword(pw, salt).toString('hex')}`, one = line('correct horse');
  await using({ env: { APP_PASSWORD_HASH: one, ALLOWED_HOSTS: 'gifts.example.com' } }, async (a) => {
    assert.equal((await a.go('/')).to, '/login'); for (const bad of ['wrong horse', '', one]) assert.equal((await a.go('/login', { password: bad })).s, 401, bad);
    const ok = await a.go('/login', { password: 'correct horse' }); assert.equal(ok.s, 303); a.jar.cookie = ok.set.split(';')[0]; const t = (await a.go('/settings')).t; assert.match(t, /Sign out/); assert.ok(!t.includes(one.split(':')[1]));
    const req = { headers: { cookie: a.jar.cookie } }, signedIn = (passwordHash) => createAuth({ db: a.db, passwordHash }).signedIn(req, false);
    assert.deepEqual([signedIn(one), signedIn(line('another horse')), signedIn(line('correct horse', 'cd'.repeat(16)))], [true, false, false]);
  })();
});

test('calendar link: works without signing in, only with its token, and says nothing about gifts', using({ env: PW }, async (a) => {
  a.db.exec("INSERT INTO person (id, name) VALUES (1, 'Anna'); INSERT INTO occasion (id, person_id, kind, notes) VALUES (1, 1, 'christmas', 'the necklace'); INSERT INTO idea (source, person_id, occasion_id, title, price_state, stock, checked_at) VALUES ('manual', 1, 1, 'Secret necklace', 'none', 'in', 'now')");
  a.jar.cookie = (await a.go('/login', { password: 'correct horse' })).set.split(';')[0]; const link = () => a.go('/settings').then((r) => /\/calendar\.ics\?token=[\w-]+/.exec(r.t)[0]), first = await link(); a.jar.cookie = '';
  const r = await a.go(first); assert.equal(r.s, 200); assert.match(r.h['content-type'], /^text\/calendar/); assert.match(r.t, /SUMMARY:Gift occasion: Anna \(Christmas\)/); assert.match(r.t, /BEGIN:VALARM/); assert.ok(!/necklace/i.test(r.t));
  for (const bad of ['/calendar.ics', '/calendar.ics?token=', `${first}x`, first.slice(0, -1)]) assert.equal((await a.go(bad)).s, 403, bad); assert.equal((await a.go('/settings/calendar-token', { a: 1 })).to, '/login'); assert.equal((await a.go(first)).s, 200);
  a.jar.cookie = (await a.go('/login', { password: 'correct horse' })).set.split(';')[0]; await a.go('/settings/calendar-token', { a: 1 }); const second = await link(); assert.notEqual(second, first); a.jar.cookie = ''; assert.equal((await a.go(first)).s, 403); assert.equal((await a.go(second)).s, 200);
}));

test('scheduled call: its own secret, no cookie or origin, once per date', async () => {
  const f = fakeFetch(() => gemini({ angles: [] })), secret = 'a-long-cron-secret', env = { ...PW, ...AI, CRON_SECRET: secret }, cron = (a, h = {}) => a.go('/api/cron/upcoming', '{}', { origin: null, 'content-type': 'application/json', 'x-cron-secret': secret, ...h });
  await using({ env, fetchImpl: f }, async (a) => {
    a.db.prepare("INSERT INTO person (id, name) VALUES (1, 'Anna')").run(); a.db.prepare("INSERT INTO occasion (person_id, kind, date) VALUES (1, 'other', ?)").run(addDays(today(), 4));
    for (const h of [{ 'x-cron-secret': null }, { 'x-cron-secret': 'wrong' }, { 'x-cron-secret': `${secret}x` }]) assert.equal((await cron(a, h)).s, 401); assert.equal(a.row('SELECT count(*) n FROM run').n, 0);
    assert.equal((await cron(a, { host: 'evil.com' })).s, 421); assert.equal((await a.go('/api/cron/upcoming')).s, 405);
    const r = await cron(a, { origin: 'https://scheduler.example', 'sec-fetch-site': 'cross-site' }); assert.equal(r.s, 200); assert.equal(r.json().queued.length, 1); assert.ok(!r.t.includes('Anna')); await settled(a.db, r.json().queued[0]); assert.deepEqual((await cron(a)).json().queued, []);
    assert.equal((await a.go('/clue', '{"person_id":1,"text":"x"}', { origin: null, 'content-type': 'application/json', 'x-cron-secret': secret })).s, 403); // the secret opens nothing else
  })();
  await using({ env: PW }, async (a) => { assert.equal((await cron(a)).s, 404); assert.equal((await cron(a, { 'x-cron-secret': '' })).s, 404); })();
});
