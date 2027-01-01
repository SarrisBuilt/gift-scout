// The search that waits for its angles to be reviewed, the route a search is held to, the size of the gift, More like this and the quick reasons.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAi, readAiConfig } from '../src/ai.mjs';
import { addDays, today } from '../src/dates.mjs';
import { openDb } from '../src/db.mjs';
import { TIERS } from '../src/research.mjs';
import { stub } from './cli-stubs.mjs';
import { aiForm, fakeFetch, gemini, settled, start, tempDir, until } from './helpers.mjs';

const AI = { GEMINI_API_KEY: 'g-key-123' }, GONE = 'The AI provider or model this search started with is no longer configured. Start a new search.';
const using = async (options, fn) => { const a = await start(options); try { await fn(a); } finally { a.stop(); } };
const PEOPLE = "INSERT INTO person (id, name, budget_max) VALUES (1, 'Anna Example', 100), (2, 'Bob Sample', NULL); INSERT INTO occasion (id, person_id, kind) VALUES (1, 1, 'christmas'), (2, 1, 'valentines'), (3, 2, 'christmas');";
const people = (db) => db.exec(PEOPLE);
const angle = (n, o = {}) => ({ name: `Angle ${n}`, look_for: `thing ${n}`, where: `shops ${n}`, ...o }), FOUR = { angles: [1, 2, 3, 4].map((n) => angle(n)) };
const find = (n) => ({ title: `Thing number${n} alpha${n}`, url: `https://shop.com/p/${n}`, shop: 'Shop', price: 20, why: 'w', unusual: '', arrives_in_time: 'unknown', delivery_evidence: '' });
const PICKS = { picks: [{ id: 0, why: 'Fits', unusual: '', watch_out: '' }] };
const SAYS = [['You plan', FOUR], ['You are a gift scout', { finds: [find(1)] }], ['You choose', PICKS]];
const kindOf = (system) => ['plan', 'scout', 'pick'][SAYS.findIndex(([s]) => system.startsWith(s))];
/** A Gemini that plays all three parts. asked: { kind, system, user, url } of every call. o.gate holds the scouts back. */
function scoutApi(o = {}) {
  const asked = [], f = fakeFetch(async ({ url, body }) => { const system = body.systemInstruction.parts[0].text, kind = kindOf(system); asked.push({ kind, system, user: body.contents[0].parts[0].text, url }); if (o.gate?.[kind]) await o.gate[kind]; return gemini(o[kind] ?? SAYS.find(([s]) => system.startsWith(s))[1]); });
  return Object.assign(f, { asked, kinds: () => asked.map((q) => q.kind) });
}
const gate = () => { let open; return { shut: new Promise((r) => { open = r; }), open: () => open() }; };
const idOf = (r) => { assert.equal(r.s, 303, r.t); return Number(/\/run\/(\d+)$/.exec(r.to)[1]); };
const plan = async (a, occ = 1, x = {}) => idOf(await a.go(`/search/${occ}`, { action: 'plan', ...x }));
const run = (a, id) => a.row('SELECT * FROM run WHERE id = ?', id);
/** What the review form sends: one entry per angle, null for one that was left out. */
const form = (...angles) => Object.fromEntries(angles.flatMap((x, n) => [...(x?.off ? [] : [[`use_${n}`, 'on']]), ...['name', 'look_for', 'where'].map((k) => [`${k}_${n}`, x?.[k] ?? ''])]));

test('a version 1 database is upgraded in place: every row stays, the new columns work', (t) => {
  const file = join(tempDir(t), 'old.db'), old = new DatabaseSync(file); old.exec(readFileSync(new URL('./fixtures/schema-v1.sql', import.meta.url), 'utf8')); old.exec('PRAGMA user_version = 1');
  old.exec(`${PEOPLE} INSERT INTO run (id, person_id, occasion_id, vibe, steer, provider, model, status, outbound_json, angles_json, log) VALUES (1, 1, 1, 'luxury', 'soft', 'gemini', 'm', 'done', '{"a":1}', '[{"name":"x"}]', 'Done'), (2, 1, 2, 'balanced', '', '', '', 'queued', '{}', '[]', '');
    INSERT INTO idea (id, run_id, person_id, occasion_id, title, price_state, stock, checked_at, status, reason) VALUES (1, 1, 1, 1, 'Lamp', 'none', 'in', 'now', 'no', 'too big')`);
  const read = (db) => Object.fromEntries(['person', 'occasion', 'run', 'idea'].map((x) => [x, db.prepare(`SELECT * FROM ${x} ORDER BY id`).all().map((r) => ({ ...r }))])), before = read(old); old.close();
  const db = openDb(file), after = read(db); assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.deepEqual({ ...after, run: after.run.map(({ tier, pause_after_plan, plan_angles_json, route_json, ...r }) => { assert.deepEqual([tier, pause_after_plan, plan_angles_json, route_json], ['any', 0, '[]', '']); return r; }) }, before);
  db.exec(`INSERT INTO run (person_id, occasion_id, tier, pause_after_plan, plan_angles_json, route_json) VALUES (1, 1, 'mid', 1, '[1]', '{}')`); assert.throws(() => db.exec("UPDATE run SET pause_after_plan = 'x'"), /cannot store TEXT/); assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  const tables = (d) => d.prepare('SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name').all().map((r) => ({ ...r })); assert.deepEqual(tables(db), tables(openDb(':memory:'))); // a new database ends up the same, so version 1 was not touched
  db.close(); const again = openDb(file); assert.equal(again.prepare('SELECT count(*) n FROM run').get().n, 3); again.close();
});

test('resolveRoute: the whole route as it was, or nothing', () => {
  const at = (env, saved) => createAi({ config: readAiConfig(env), savedMode: () => null }).resolveRoute(saved), route = { mode: 'api', provider: 'gemini', planModel: 'gemini-3.8-flash', scoutModel: 'gemini-3.5-flash-lite' };
  const r = at(AI, route); assert.deepEqual([r.state, r.mode, r.provider, r.label, r.web, r.planModel, r.scoutModel, r.models.length], ['ready', 'api', 'gemini', 'Gemini API', true, 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 2]); assert.ok(Object.isFrozen(r) && !JSON.stringify(r).includes('key-123'));
  assert.equal(at({ ...AI, AI_API_PROVIDERS: 'gemini', AI_SUB_PROVIDER: 'codex', AI_MODE: 'subscription' }, route).mode, 'api'); // the other way being the one in use changes nothing
  for (const [env, saved] of [[{ AI_SUB_PROVIDER: 'codex' }, route], [{ OPENAI_API_KEY: 'o' }, route], [{}, route], [{ ...AI, OPENAI_API_KEY: 'o' }, route], [AI, { ...route, planModel: 'gone' }], [AI, { ...route, scoutModel: undefined }], [AI, { ...route, mode: 'subscription' }], [AI, { ...route, mode: '__proto__' }], [AI, {}], [AI, null], [{ ...AI, AI_SUB_PROVIDER: 'codex', AI_MODE: 'subscription' }, route]]) assert.throws(() => at(env, saved), { code: 'not_configured', message: GONE }, JSON.stringify([Object.keys(env), saved]));
});
test('a search in review or in the queue stays on the way and the models it was started with', async (t) => {
  for (const [first, other] of [['api', 'subscription'], ['subscription', 'api']]) {
    const cli = stub(tempDir(t), 'claude', { answers: SAYS }), g = gate(), f = scoutApi({ gate: { scout: g.shut } });
    await using({ env: { ...AI, AI_SUB_PROVIDER: 'claude', CLAUDE_BIN: cli.bin }, fetchImpl: f, before: people }, async (a) => {
      const set = (mode) => a.go('/settings/ai-mode', { mode }), sub = first === 'subscription', seen = () => [f.calls.length, cli.runs().length, a.row('SELECT count(*) n FROM spend').n]; await set(first);
      const one = await plan(a), r = await settled(a.db, one); assert.equal(r.status, 'review', r.error); assert.deepEqual(JSON.parse(r.route_json), { route: sub ? 'subscription:claude' : 'api:gemini', mode: first, provider: sub ? 'claude' : 'gemini', planModel: sub ? 'sonnet' : 'gemini-3.5-flash-lite', planEffort: sub ? 'high' : 'default', scoutModel: sub ? 'sonnet' : 'gemini-3.5-flash-lite', scoutEffort: sub ? 'high' : 'default', web: true, endpoint: sub ? '' : 'https://generativelanguage.googleapis.com' }); assert.deepEqual([r.provider, r.model], sub ? ['claude', 'sonnet'] : ['gemini', 'gemini-3.5-flash-lite']);
      if (sub) cli.play({ wait: true }); const two = idOf(await a.go('/search/2', { action: 'run' })); await until(() => (sub ? cli.runs().length >= 2 : f.calls.length >= 3)); // one is in review, this one keeps the worker busy
      const three = idOf(await a.go('/search/3', { action: 'run' })); assert.equal(run(a, three).status, 'queued'); assert.deepEqual([run(a, three).provider, run(a, three).model], [r.provider, r.model]);
      await a.go('/settings/ai', aiForm(sub ? 'subscription:claude' : 'api:gemini', { plan_model: sub ? 'opus' : 'gemini-3.8-flash', scout_model: sub ? 'opus' : 'gemini-3.8-flash' })); await set(other);
      assert.equal((await a.go(`/run/${one}/scout`, form(angle(1), angle(2)))).s, 303); assert.equal(run(a, one).status, 'queued_scout'); cli.play({ wait: false }); g.open();
      for (const id of [two, three, one]) { const x = await settled(a.db, id); assert.deepEqual([x.status, x.provider, x.model], ['done', r.provider, r.model], x.error); }
      const n = 1 + 6 + 6 + 2; assert.deepEqual(seen(), sub ? [0, n, 0] : [n, 0, n]); if (sub) assert.ok(cli.runs().every((c) => c.args[c.args.indexOf('--model') + 1] === 'sonnet')); else assert.ok(f.calls.every((c) => /gemini-3\.5-flash-lite:/.test(c.url)));
    });
  }
});
test('a way or a model that is gone from .env ends the search, and nothing else is billed for it', async (t) => {
  const sub = { AI_SUB_PROVIDER: 'claude' }, api = { mode: 'api', provider: 'gemini', planModel: 'gemini-3.5-flash-lite', scoutModel: 'gemini-3.5-flash-lite', web: true };
  for (const [env, route] of [[sub, api], [AI, { ...api, mode: 'subscription', provider: 'claude', planModel: 'sonnet', scoutModel: 'sonnet' }], [{ ...AI, ...sub }, { ...api, provider: 'openai' }], [{ ...AI, ...sub }, { ...api, scoutModel: 'gone' }], [{ ...AI, ...sub }, 'broken']]) {
    const cli = stub(tempDir(t), 'claude', { answers: SAYS }), f = scoutApi(), text = typeof route === 'string' ? route : JSON.stringify(route);
    await using({ env: { ...env, CLAUDE_BIN: cli.bin }, fetchImpl: f, before: (db) => { people(db); const add = db.prepare("INSERT INTO run (id, person_id, occasion_id, status, plan_angles_json, route_json, pause_after_plan) VALUES (?, ?, ?, ?, ?, ?, 1)"); add.run(1, 1, 1, 'queued', '[]', text); add.run(2, 1, 2, 'review', JSON.stringify(FOUR.angles), text); } }, async (a) => {
      a.research.recover(); a.research.pump(); assert.equal((await a.go('/run/2/scout', form(angle(1)))).s, 303);
      for (const id of [1, 2]) { const r = await settled(a.db, id); assert.deepEqual([r.status, r.error], ['failed', GONE]); assert.ok(r.finished_at); } assert.match((await a.go('/run/2')).t, /no longer configured/);
      assert.deepEqual([f.calls.length, cli.log().length, a.row('SELECT count(*) n FROM spend').n], [0, 0, 0]);
      assert.equal((await settled(a.db, idOf(await a.go('/search/3', { action: 'run' })))).status, 'done'); assert.deepEqual([f.calls.length, cli.runs().length], env === sub ? [0, 6] : [6, 0]); // the queue goes on
    });
  }
});
test('a search queued by the version before takes the current way', async () => {
  const f = scoutApi(), before = (db) => { people(db); db.exec("INSERT INTO run (id, person_id, occasion_id, outbound_json) VALUES (1, 1, 1, '{}')"); };
  await using({ env: AI, fetchImpl: f, before }, async (a) => { a.research.recover(); a.research.pump(); const r = await settled(a.db, 1); assert.deepEqual([r.status, r.provider, r.model, r.route_json], ['done', 'gemini', 'gemini-3.5-flash-lite', ''], r.error); });
  await using({ before }, async (a) => { a.research.pump(); const r = await settled(a.db, 1); assert.equal(r.status, 'failed'); assert.match(r.error, /AI is not set up/); });
});
test('models for one search: offered when there is a choice, only from the list, and Settings stay as they are', async () => {
  const f = scoutApi(); await using({ env: AI, fetchImpl: f, before: people }, async (a) => {
    const page = (await a.go('/search/1')).t; assert.match(page, /Model for this search/); assert.equal(page.match(/value="gemini-3\.5-flash-lite" selected/g).length, 2);
    assert.match((await a.go('/search/1?exact=1&plan_model=gemini-3.8-flash&scout_model=nope')).t, /<details open data-routes="[^"]*" data-levels="[^"]*"><summary>Model for this search[\s\S]*value="gemini-3\.8-flash" selected[\s\S]*value="gemini-3\.5-flash-lite" selected/); // a look at the preview keeps the choice
    for (const bad of [{ plan_model: 'nope' }, { scout_model: 'sonnet' }]) assert.equal((await a.go('/search/1', { action: 'run', ...bad })).s, 400); assert.equal(a.row('SELECT count(*) n FROM run').n, 0);
    const r = await settled(a.db, await plan(a, 1, { plan_model: 'gemini-3.8-flash', scout_model: 'gemini-3.5-flash-lite' })); assert.equal(r.model, 'gemini-3.8-flash, gemini-3.5-flash-lite'); await a.go(`/run/${r.id}/scout`, form(angle(1))); await settled(a.db, r.id);
    assert.deepEqual(f.asked.map((q) => [q.kind, /models\/([^:]+):/.exec(q.url)[1]]), [['plan', 'gemini-3.8-flash'], ['scout', 'gemini-3.5-flash-lite'], ['pick', 'gemini-3.8-flash']]); assert.equal(a.ai.status.planModel, 'gemini-3.5-flash-lite');
  });
  await using({ env: { AI_BASE_URL: 'http://127.0.0.1:9/v1', AI_MODEL: 'one' }, before: people }, async (a) => assert.match((await a.go('/search/1')).t, /Model for this search[\s\S]*name="plan_effort"/)); // one model, but its effort can be picked
});

test('plan, review, edit, scout: the worker is free meanwhile, and only the approved angles are searched', async () => {
  const f = scoutApi({ plan: { angles: [angle(1, { look_for: `${'long '.repeat(60)}end` }), angle(2), angle(3)] } }); await using({ env: AI, fetchImpl: f, before: people }, async (a) => {
    const page = (await a.go('/search/1')).t; assert.match(page, /class="btn primary" name="action" value="plan" >Plan 4 angles first</); assert.match(page, /name="action" value="run" >Find gifts now</);
    const id = await plan(a), r = await settled(a.db, id); assert.deepEqual([r.status, r.pause_after_plan, r.finished_at], ['review', 1, null]); assert.deepEqual(f.kinds(), ['plan']); assert.match(r.log, /Angles ready for review\n$/);
    assert.equal(JSON.parse(r.plan_angles_json)[0].look_for.length, 303); assert.equal(JSON.parse(r.angles_json)[0].look_for.length, 200); // in full for the scouts, short for the list
    const review = (await a.go(`/run/${id}`)).t; assert.ok(!review.includes('data-run') && !review.includes('http-equiv="refresh"') && !review.includes('Search again')); assert.equal(review.match(/name="use_\d" checked/g).length, 4); assert.match(review, /name="name_2" value="Angle 3"/); assert.match(review, /name="name_3" value=""/); assert.match(review, /Scout these angles/); assert.match(review, /\/stop"/);
    const live = (await a.go(`/api/run/${id}`)).json(); assert.deepEqual([live.status, live.label], ['review', 'Review angles']); for (const u of ['/', '/person/1']) assert.match((await a.go(u)).t, new RegExp(`href="/run/${id}">Review angles<`), u);
    assert.equal(await plan(a), id); // the same occasion again leads back to it
    const second = idOf(await a.go('/search/2', { action: 'run' })); assert.equal((await settled(a.db, second)).status, 'done'); assert.equal(run(a, id).status, 'review'); const before = f.calls.length;
    assert.equal((await a.go(`/run/${id}/scout`, form(angle(1), { ...angle(2), off: true }, { name: 'My own', look_for: 'a brass lamp', where: '' }, null))).to, `/run/${id}`);
    const done = await settled(a.db, id); assert.equal(done.status, 'done', done.error); assert.deepEqual(f.kinds().slice(before), ['scout', 'scout']); // it found the same gift as the second search, so there was nothing to choose from
    assert.deepEqual(JSON.parse(done.plan_angles_json), [angle(1), { name: 'My own', look_for: 'a brass lamp', where: '' }]); assert.deepEqual(JSON.parse(done.angles_json).map((x) => [x.name, x.state, x.found]), [['Angle 1', 'done', 1], ['My own', 'done', 1]]); assert.match(f.asked[before + 1].user, /<angle>\n\{"name":"My own","look_for":"a brass lamp","where":""\}/); assert.match(done.log, /Angles approved, queued to scout/);
    for (const q of f.asked.filter((_, i) => i === 0 || i >= before)) assert.ok(q.user.includes(r.outbound_json)); // the text from the start, to the end
  });
});
test('a refused review form keeps what was typed, a second one is turned away, and an unknown search is not found', async () => {
  const g = gate(), f = scoutApi({ gate: { scout: g.shut } }); await using({ env: AI, fetchImpl: f, before: people }, async (a) => {
    const id = await plan(a); await settled(a.db, id); const send = (b) => a.go(`/run/${id}/scout`, b), kept = run(a, id);
    for (const [b, re] of [[{ a: 1 }, /Keep 1 to 4 angles/], [form(null, null, null, null), /Keep 1 to 4 angles/], [form({ ...angle(1), off: true }), /Keep 1 to 4/], [form(angle(1), angle(2, { name: ' ' })), /needs a name/], [form(angle(1, { look_for: '' })), /something to look for/], [form(angle(1, { where: 'x'.repeat(5000) })), /too long/]]) { const r = await send(b); assert.equal(r.s, 400); assert.match(r.t, re); }
    const again = (await send(form(angle(1, { name: 'Typed <by> hand', look_for: '' }), { ...angle(2), off: true }))).t; assert.match(again, /value="Typed &lt;by&gt; hand"/); assert.match(again, /name="use_0" checked/); assert.match(again, /name="use_1" >/); assert.deepEqual(run(a, id), kept);
    assert.throws(() => a.research.resume(id, [1, 2, 3, 4, 5].map((n) => angle(n))), { status: 400 });
    const two = await Promise.all([send(form(angle(1))), send(form(angle(2)))]); assert.deepEqual(two.map((r) => r.s).sort(), [303, 409]); const late = two.find((r) => r.s === 409); assert.match(late.t, /no longer waiting for angle review/);
    await until(() => run(a, id).status === 'running'); assert.equal((await send(form(angle(1)))).s, 409); g.open(); await settled(a.db, id); assert.equal((await send(form(angle(1)))).s, 409); assert.equal(f.kinds().filter((k) => k === 'scout').length, 1);
    assert.equal((await a.go('/run/99/scout', form(angle(1)))).s, 404); assert.equal((await a.go(`/run/${id}/scout`, form(angle(1)), { origin: 'https://evil.com' })).s, 403);
  });
});
test('what is typed into an angle is filtered first and cut second', async () => {
  const at = (limit, secret) => 'x '.repeat((limit - 12) / 2) + secret; // starts 12 characters before the limit, so a cut would leave a piece of it
  for (const secret of ['private.person@example.com', '1234567 Anna Example']) {
    const f = scoutApi({ plan: { angles: [angle(1, { name: 'For Anna', look_for: 'see shop.xyz/private' })] } }); await using({ env: AI, fetchImpl: f, before: people }, async (a) => {
      const id = await plan(a), planned = await settled(a.db, id); assert.ok(!/Anna|private/.test(planned.plan_angles_json + planned.angles_json + planned.log), planned.plan_angles_json);
      await a.go(`/run/${id}/scout`, form({ name: at(80, secret), look_for: at(1000, secret), where: at(1000, secret) }, angle(2, { look_for: `${'a.b@example.com '.repeat(140)}zz ${secret}` }))); const r = await settled(a.db, id); assert.equal(r.status, 'done', r.error);
      const [x] = JSON.parse(r.plan_angles_json); assert.ok(x.name.length <= 80 && x.look_for.length <= 1000 && x.where.length <= 1000);
      for (const text of [...f.asked.map((q) => q.user), r.plan_angles_json, r.angles_json, r.log]) assert.ok(!/private|person@|Anna|Example\b/.test(text), text);
    });
  }
});
test('stop and restart, in every state', async () => {
  const g = gate(), f = scoutApi({ gate: { plan: g.shut } }); await using({ env: AI, fetchImpl: f, before: people }, async (a) => {
    const busy = await plan(a); await until(() => f.calls.length); const p = (await a.go(`/run/${busy}`)).t; assert.equal(run(a, busy).status, 'planning'); assert.match(p, /data-status>Planning angles</); assert.match(p, /http-equiv="refresh"/);
    const add = (status) => Number(a.db.prepare("INSERT INTO run (person_id, occasion_id, status, plan_angles_json, pause_after_plan) VALUES (1, 2, ?, '[]', 1)").run(status).lastInsertRowid);
    for (const status of ['queued', 'review', 'queued_scout']) { const id = add(status); assert.equal((await a.go(`/run/${id}/stop`, { a: 1 })).s, 303); assert.equal(run(a, id).status, 'stopped', status); assert.ok(run(a, id).finished_at); assert.equal((await a.go(`/run/${id}/scout`, form(angle(1)))).s, 409); }
    const done = add('done'); a.research.stop(done); assert.equal(run(a, done).status, 'done');
    await a.go(`/run/${busy}/stop`, { a: 1 }); g.open(); const r = await settled(a.db, busy); assert.deepEqual([r.status, r.plan_angles_json, f.calls.length], ['stopped', '[]', 1]); // an answer that still comes in is not used
  });
  const all = ['queued', 'planning', 'review', 'queued_scout', 'running', 'done', 'failed', 'stopped'];
  await using({ env: AI, before: (d) => { people(d); for (const s of all) d.prepare('INSERT INTO run (person_id, occasion_id, status) VALUES (1, 1, ?)').run(s); } }, async (a) => {
    a.research.recover(); assert.deepEqual(a.rows('SELECT status FROM run ORDER BY id').map((r) => r.status), ['queued', 'failed', 'review', 'queued_scout', 'failed', 'done', 'failed', 'stopped']); assert.match(run(a, 2).error, /^The app restarted during this search\. Run it again\.$/);
  });
});
test('scheduled searches run in one go, count what is in review, and leave its occasion alone', async () => {
  const soon = (db) => { db.exec("INSERT INTO person (id, name) VALUES (1, 'Anna')"); for (const id of [1, 2]) db.prepare("INSERT INTO occasion (id, person_id, kind, date, yearly) VALUES (?, 1, 'other', ?, 0)").run(id, addDays(today(), id)); };
  await using({ env: AI, fetchImpl: scoutApi(), before: (db) => { soon(db); db.exec("INSERT INTO run (id, person_id, occasion_id, occasion_date, status) VALUES (1, 1, 1, '2020-01-01', 'review')"); } }, async (a) => {
    const r = a.research.queueUpcoming(30); assert.deepEqual([r.queued.length, r.skipped_for_budget], [1, 0]); const x = await settled(a.db, r.queued[0]); assert.deepEqual([x.occasion_id, x.pause_after_plan, x.status], [2, 0, 'done'], x.error); assert.equal(JSON.parse(x.plan_angles_json).length, 4);
  });
  const queued = async (status) => { let n; await using({ env: { ...AI, MONTHLY_BUDGET_USD: '1' }, fetchImpl: scoutApi(), before: (db) => { soon(db); db.exec("INSERT INTO occasion (id, person_id, kind) VALUES (9, 1, 'christmas')"); if (status) db.prepare('INSERT INTO run (person_id, occasion_id, status) VALUES (1, 9, ?)').run(status); db.exec("INSERT INTO spend (call_id, month, provider, model, kind, est_usd) VALUES ('x', '" + today().slice(0, 7) + "', 'gemini', 'm', 'plan', 0.2)"); } }, async (a) => { const r = a.research.queueUpcoming(30); n = r.queued.length; for (const id of r.queued) await settled(a.db, id); }); return n; };
  const free = await queued(null); assert.ok(free >= 1); for (const s of ['planning', 'review', 'queued_scout', 'running']) assert.equal(await queued(s), free - 1, s);
});

test('the size of the gift: in the preview, in the stored text and in every prompt', async () => {
  const find100 = { scout: { finds: [{ ...find(1), price: 60 }] } }, sent = {};
  for (const tier of Object.keys(TIERS)) { const f = scoutApi(find100); await using({ env: AI, fetchImpl: f, before: people }, async (a) => {
    const page = (await a.go(`/search/1?exact=1&tier=${tier}`)).t; assert.match(page, new RegExp(`&quot;gift_tier&quot;: &quot;${tier}&quot;`)); assert.match(page, new RegExp(`name="tier" value="${tier}" checked`));
    const r = await settled(a.db, idOf(await a.go('/search/1', { action: 'run', tier }))); assert.equal(r.status, 'done', r.error); assert.deepEqual([r.tier, JSON.parse(r.outbound_json).gift_tier], [tier, tier]); assert.deepEqual(new Set(f.kinds()), new Set(['plan', 'scout', 'pick'])); sent[tier] = f.asked; assert.equal((await a.go(`/run/${r.id}`)).t.includes(TIERS[tier].label), tier !== 'any');
  }); }
  for (const [tier, re] of [['centerpiece', /substantial main gift[^]*prices of roughly 40 to 100 USD/], ['mid', /solid everyday gift[^]*roughly 15 to 50 USD/], ['small', /smaller gift[^]*roughly up to 25 USD/]]) for (const q of sent[tier]) { assert.match(q.system, re, `${tier} ${q.kind}`); assert.match(q.system, /hard limits and come first/); assert.match(q.user, new RegExp(`"gift_tier": "${tier}"`)); }
  for (const q of sent.any) assert.ok(!/gift_tier|hard limits/.test(q.system));
  assert.match(sent.any.find((q) => q.kind === 'scout').system, /Prefer shops based in United States that price in USD/); const pick = sent.any.find((q) => q.kind === 'pick'); assert.match(pick.system, /only comes in another color/); assert.match(pick.system, /name the gap plainly in watch_out/); assert.match(pick.system, /belong together as one gift/); assert.match(pick.user, /"price":20,|"price":60,/);
  const f = scoutApi(); await using({ env: AI, fetchImpl: f, before: (db) => { people(db); db.exec('UPDATE occasion SET budget_min = 50 WHERE id = 1'); } }, async (a) => {
    for (const tier of ['nope', 'toString', '__proto__']) assert.match((await a.go(`/search/1?tier=${tier}`)).t, /name="tier" value="any" checked/); assert.match((await a.go('/search/1')).t, /name="tier" value="any" checked/);
    await settled(a.db, idOf(await a.go('/search/1', { tier: 'small' }))); assert.match(f.asked[0].system, /prices close to 50 USD/); // never below the lowest price
    await settled(a.db, idOf(await a.go('/search/3', { tier: 'centerpiece' }))); const open = f.asked.findLast((q) => q.kind === 'plan').system; assert.match(open, /substantial main gift/); assert.ok(!/Aim for prices/.test(open)); // no budget, no invented numbers
    await settled(a.db, idOf(await a.go('/search/2', { tier: 'toString' }))); assert.equal(a.row('SELECT tier FROM run ORDER BY id DESC').tier, 'any');
  });
});

test('More like this: fills in the hint for the same person, without names, and for nobody else', async () => {
  await using({ env: AI, before: people }, async (a) => {
    const add = (person, occ, title, shop, status = 'love') => Number(a.db.prepare("INSERT INTO idea (source, person_id, occasion_id, title, shop, price_state, stock, checked_at, status) VALUES ('manual', ?, ?, ?, ?, 'none', 'in', 'now', ?)").run(person, occ, title, shop, status).lastInsertRowid);
    const mug = add(1, 1, "Anna's \"brass\" mug \u2014 large", 'Shop for Bob'), loose = add(1, null, 'Scarf', 'shop.com'), bobs = add(2, 3, 'Secret drill', 'Tools'), out = add(1, 1, 'Ruled out', 'Shop', 'no'), long = add(1, 1, `${'x '.repeat(74)}private.person@example.com`, 'S');
    const hint = async (q) => /name="steer" value="([^"]*)"/.exec((await a.go(`/search/1?${q}`)).t)[1].replaceAll('&quot;', '"').replaceAll('&#39;', "'");
    assert.equal(await hint(`like=${mug}`), `More gifts in the spirit of "them's "brass" mug, large" (Shop for them): similar caliber and feel, different items`); assert.equal(await hint(`like=${loose}`), 'More gifts in the spirit of "Scarf": similar caliber and feel, different items');
    assert.ok(!/private|person@/.test(await hint(`like=${long}`))); assert.equal(await hint(`like=${mug}&steer=my+own`), 'my own'); assert.equal(await hint('exact=1&steer='), ''); for (const bad of [bobs, 999, 'x', '1x', '-1', '', '9'.repeat(30)]) assert.equal(await hint(`like=${bad}`), '', String(bad));
    assert.match((await a.go(`/search/1?like=${mug}`)).t, /request_for_this_search&quot;: &quot;More gifts in the spirit of/); // and in the preview at once
    const soonest = a.ideas.upcoming(1).rows[0].o.id, page = (await a.go('/person/1')).t; assert.match(page, new RegExp(`href="/search/1\\?like=${mug}">More like this<`)); assert.match(page, new RegExp(`href="/search/${soonest}\\?like=${loose}"`)); assert.ok(!page.includes(`like=${out}"`)); // a gift without an occasion takes the next one
    const saved = (await a.go('/saved')).t; assert.ok(saved.includes(`like=${mug}"`) && !saved.includes(`like=${loose}"`));
    a.db.exec('UPDATE occasion SET archived = 1 WHERE id = 1'); assert.match((await a.go('/person/1')).t, new RegExp(`href="/search/2\\?like=${mug}"`)); assert.ok(!(await a.go('/saved')).t.includes(`like=${mug}"`)); // never to an occasion that was removed
  });
});
test('Not for them: one tap gives the reason, and the next search hears it', async () => {
  await using({ env: AI, before: people }, async (a) => {
    a.db.exec("INSERT INTO idea (source, person_id, occasion_id, title, price_state, stock, checked_at, status) VALUES ('manual', 1, 1, 'Mug', 'none', 'in', 'now', 'love')");
    const page = (await a.go('/person/1')).t, chips = /<form method="post" action="\/idea\/1" class="chips"[^>]*>([\s\S]*?)<\/form>/.exec(page)[1]; assert.match(chips, /<input type="hidden" name="to" value="no">/); const reasons = [...chips.matchAll(/<button class="chip" name="reason" value="([^"]+)">\1<\/button>/g)].map((m) => m[1]);
    assert.deepEqual(reasons, ['Too cheap', 'Too generic', 'Wrong style', 'Already has similar', 'Too weird']); assert.match(page, /<input type="text" name="reason"/);
    for (const reason of reasons) { assert.equal((await a.go('/idea/1', { to: 'no', reason })).s, 303); assert.deepEqual({ ...a.row('SELECT status, reason FROM idea') }, { status: 'no', reason }); assert.deepEqual(a.research.preview(1, 1).rejected_ideas, [{ gift: 'Mug', reason }]); await a.go('/idea/1', { to: 'undo' }); }
    assert.equal(a.row('SELECT status FROM idea').status, 'love');
  });
});
