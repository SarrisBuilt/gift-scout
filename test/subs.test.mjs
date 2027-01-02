// Subscriptions found on this machine and switched on or off in Settings, and every model at every effort it has: what is offered, what is sent, and what is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAi, readAiConfig } from '../src/ai.mjs';
import { CliError } from '../src/cli-exec.mjs';
import { createDetector } from '../src/cli-providers.mjs';
import { openDb } from '../src/db.mjs';
import { createSpend } from '../src/pricing.mjs';
import { PICKS as SCHEMA } from '../src/validate.mjs';
import { LINKS, SLOW, SYSTEM, WINDOWS, codexSignIn, jobDirs, stub, usage } from './cli-stubs.mjs';
import { aiForm, fakeFetch, gemini, reply, settled, start, tempDir, until } from './helpers.mjs';

const CLIS = ['agy', 'claude', 'codex'], G = { GEMINI_API_KEY: 'g-key-123' }, LOW_MAX = ['low', 'medium', 'high', 'xhigh', 'max'], TO_MAX = ['default', ...LOW_MAX];
const FOUR = { angles: [1, 2, 3, 4].map((n) => ({ name: `Angle ${n}`, look_for: `thing ${n}`, where: '' })) }, CHAT = { message: 'And sizes?', done: false, updates: {}, suggested_past_gifts: [] };
const SAYS = [['You plan', FOUR], ['You are a gift scout', { finds: [] }], ['You help', CHAT], ['SYS', { picks: [] }]], answer = (system) => SAYS.find(([s]) => system.startsWith(s))[1];
/** What agy lists on a real plan, next to two that may not be used. */
const LISTED = [...['Neon', 'Helium', 'Hydrogen'].flatMap((n) => ['Low', 'Medium', 'High', 'XHigh'].map((e) => [n, e])), ...['Low', 'Medium', 'High'].map((e) => ['Carbon', e])].map(([n, e]) => ({ name: `Gemini ${n} (${e})`, modelId: `gemini-${n}-${e}`.toLowerCase() }));
const MIXED = [...LISTED, { name: 'Gemini Orchestrator (High)', modelId: 'gemini-orchestrator-high' }, { name: 'Plain name', modelId: 'gemini-orchestrator-x' }, { name: 'Other Maker (High)', modelId: 'other-1' }, null, { modelId: 'gemini-nameless' }, { name: '-flag', modelId: 'gemini-flag' }];
const web = () => fakeFetch(({ body }) => gemini(answer(body.systemInstruction.parts[0].text)));
const people = (db) => db.exec("INSERT INTO person (id, name, budget_max) VALUES (1, 'Anna Example', 100); INSERT INTO occasion (id, person_id, kind) VALUES (1, 1, 'christmas'), (2, 1, 'valentines'), (3, 1, 'mothers')");
const using = async (options, fn) => { const a = await start({ before: people, ...options }); try { return await fn(a); } finally { a.stop(); } };
/** A stand-in for each CLI. asked(): the questions that got through, for each of them. */
function programs(t, plays = {}) {
  const at = Object.fromEntries(CLIS.map((p) => [p, stub(tempDir(t), p, { answers: SAYS, ...(p === 'agy' && { models: MIXED }), ...plays[p] })]));
  return { ...at, env: Object.fromEntries(CLIS.map((p) => [`${p.toUpperCase()}_BIN`, at[p].bin])), asked: () => CLIS.map((p) => at[p].runs().filter((r) => !r.acp).length + at[p].got().filter((m) => m.method === 'session/prompt').length) };
}
const rows = (a) => a.rows("SELECT key, value FROM setting WHERE key LIKE 'ai_%' ORDER BY key").map((r) => [r.key, r.value]), sets = (list) => (db) => { people(db); for (const [k, v] of list) db.prepare('INSERT INTO setting (key, value) VALUES (?, ?)').run(k, v); };
const turn = (a, provider, enabled) => a.go('/settings/ai-subs', { provider, enabled }), idOf = (r) => { assert.equal(r.s, 303, r.t); return Number(/\/run\/(\d+)$/.exec(r.to)[1]); };
/** The values a page offers in a list, and the one that is picked. */
const offered = (page, name) => { const list = page.split(`name="${name}"`)[1].split('</select>')[0]; return { all: [...list.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]), now: /<option value="([^"]*)" selected/.exec(list)?.[1] }; };
const known = (page) => JSON.parse(/data-routes="([^"]*)"/.exec(page)[1].replaceAll('&quot;', '"'));
/** Every provider a page lists: { key: what it says }, with a dash in front of one that cannot be picked and a star in front of the one that is. */
const listed = (page) => Object.fromEntries([...page.split('name="route"')[1].split('</select>')[0].matchAll(/<option value="([^"]+)" (selected)? (disabled)?>([^<]*)</g)].map(([, key, now, off, text]) => [key, `${now ? '*' : ''}${off ? '-' : ''}${text}`]));
const switchOf = (page, provider) => page.split(`name="provider" value="${provider}"`)[1].split('</form>')[0];
/** createAi on its own, on stand-ins, with what Settings would have saved. */
function alone(t, env, saved = {}, f = web()) {
  const home = tempDir(t), dataDir = tempDir(t), db = openDb(':memory:'), logged = []; codexSignIn(home);
  const ai = createAi({ config: readAiConfig(env), spend: createSpend(db, { budgetUsd: 100 }), dataDir, env: { ...SYSTEM, HOME: home, CODEX_HOME: home }, fetchImpl: f, log: (l) => logged.push(l),
    savedRoute: () => saved.route ?? null, savedMode: () => saved.mode ?? null, savedModel: (kind, mode, p) => saved[`${kind}_model:${mode}:${p}`] ?? null, savedEffort: (kind, key) => saved[`${kind}_effort:${key}`] ?? null, savedSub: (p) => saved[p] ?? null });
  return { ai, saved, home, dataDir, logged, f, ask: (o = {}) => ai.ask({ kind: 'plan', name: 'x', system: 'SYS', user: 'U', schema: SCHEMA, maxTokens: 1000, timeoutMs: 5000, ...o }) };
}
const on = (ai) => ai.subscriptions.filter((c) => c.on).map((c) => c.provider);

test('on or off: what Settings saved counts, .env only while nothing was saved, and else it is off', async (t) => {
  for (const [env, asks] of [[{}, []], [G, []], [{ AI_PROVIDER: 'claude' }, ['claude']], [{ ...G, AI_SUB_PROVIDER: 'codex' }, ['codex']], [{ AI_SUB_PROVIDERS: 'agy,codex' }, ['agy', 'codex']], [{ CLAUDE_CLI_ENABLED: '1' }, ['claude']], [{ CLAUDE_CLI_ENABLED: '1', ANTHROPIC_API_KEY: 'a', AI_MODE: 'subscription' }, ['claude']]])
    for (const p of CLIS) for (const [saved, want] of [[null, asks.includes(p)], ['1', true], ['0', false], ['', false], ['yes', false]]) {
      const { ai } = alone(t, env, { [p]: saved }); assert.equal(on(ai).includes(p), want, JSON.stringify([env, p, saved])); assert.equal(ai.route(`subscription:${p}`)?.key ?? '', want ? `subscription:${p}` : ''); for (const other of CLIS) if (other !== p) assert.equal(on(ai).includes(other), asks.includes(other));
    }
  // A mode saved by an earlier version means what .env named then, never what was turned on since.
  const old = { mode: 'subscription', codex: '1' }, was = { ...G, CLAUDE_CLI_ENABLED: '1' }; assert.equal(alone(t, was, old).ai.status.key, 'subscription:claude'); for (const [env, saved] of [[was, { ...old, claude: '0' }], [G, old], [{}, old]]) assert.deepEqual([alone(t, env, saved).ai.status.state, alone(t, env, saved).ai.status.key], ['unavailable', '']);
  // The same over restarts, each with another .env.
  const p = programs(t); let kept = [];
  const boot = (env, fn) => using({ env: { ...p.env, ...env }, before: sets(kept) }, async (a) => { await fn?.(a); kept = rows(a); return [on(a.ai), a.ai.status.key || a.ai.status.state]; });
  const chosen = [['ai_mode', 'subscription'], ['ai_route', 'subscription:claude']]; assert.deepEqual(await boot({ AI_PROVIDER: 'claude' }), [['claude'], 'subscription:claude']); assert.deepEqual(kept, chosen); // running on it is a choice already
  assert.deepEqual(await boot({ AI_PROVIDER: 'claude' }, (a) => turn(a, 'claude', '0')), [[], 'unavailable']); assert.deepEqual(kept, [...chosen, ['ai_sub_enabled:claude', '0']]);
  assert.deepEqual(await boot({ AI_PROVIDER: 'claude' }), [[], 'unavailable']); // .env still asks for it, and stays unheard
  assert.deepEqual(await boot({ AI_PROVIDER: 'claude' }, (a) => turn(a, 'claude', '1')), [['claude'], 'subscription:claude']);
  assert.deepEqual(await boot(G), [['claude'], 'subscription:claude']); assert.deepEqual(await boot({}), [['claude'], 'subscription:claude']); // no longer in .env: still on, and still the one
  assert.deepEqual(await boot(G, (a) => a.go('/settings/ai-mode', { route: 'api:gemini' })), [['claude'], 'api:gemini']); assert.deepEqual(await boot({ ...G, AI_API_PROVIDERS: 'gemini', AI_SUB_PROVIDER: 'claude', AI_MODE: 'subscription' }), [['claude'], 'api:gemini']); assert.deepEqual(await boot({ ...G, AI_SUB_PROVIDER: 'claude', AI_MODE: 'subscription' }), [['claude'], 'unavailable']); // AI_MODE leaves out a key that nothing names
});
test('a subscription that .env no longer names pauses the AI, and an API key that is still there is never billed for it', async (t) => {
  const named = [{ AI_PROVIDER: 'claude' }, { AI_SUB_PROVIDER: 'claude', AI_MODE: 'subscription' }, { AI_SUB_PROVIDERS: 'claude,codex', AI_DEFAULT_ROUTE: 'subscription:claude' }, { CLAUDE_CLI_ENABLED: '1', AI_MODE: 'subscription' }], off = (a) => turn(a, 'claude', '0');
  for (const env of named) for (const [visit, says] of [[off, /turned off in Settings/], [null, /no longer configured in \.env/]]) { // (a) turned off first, (b) Settings never opened
    const p = programs(t), f = web(); let kept; await using({ env: { ...p.env, ...G, ...env }, fetchImpl: f }, async (a) => { assert.equal(a.ai.status.key, 'subscription:claude'); await visit?.(a); kept = rows(a); });
    for (const left of [G, { ...G, AI_PROVIDER: 'gemini' }, { ...G, AI_MODE: 'api' }]) await using({ env: { ...p.env, ...left }, fetchImpl: f, before: sets(kept) }, async (a) => {
      assert.equal(a.ai.status.state, 'unavailable'); assert.match(a.ai.status.error, says); assert.equal((await a.go('/search/1', { action: 'run' })).s, 503); assert.equal((await a.go('/person/1/interview', { message: 'hi' })).s, 503); assert.deepEqual([f.calls.length, p.asked(), a.row('SELECT count(*) n FROM spend').n], [0, [0, 0, 0], 0]);
      assert.equal(a.research.queueUpcoming(400).queued.length, 0); await a.go('/settings/ai-mode', { route: 'api:gemini' }); assert.equal(a.ai.status.key, 'api:gemini'); // only a choice moves it
    });
  }
  // From a version that saved the mode only: the first start writes down which one that was, so naming another CLI later does not move it there either.
  const p = programs(t), f = web(); let kept = [['ai_mode', 'subscription']]; await using({ env: { ...p.env, AI_SUB_PROVIDER: 'claude' }, before: sets(kept) }, async (a) => { assert.equal(a.ai.status.key, 'subscription:claude'); kept = rows(a); assert.deepEqual(kept, [['ai_mode', 'subscription'], ['ai_route', 'subscription:claude']]); });
  for (const more of [{}, G]) await using({ env: { ...p.env, ...more, AI_SUB_PROVIDER: 'codex' }, fetchImpl: f, before: sets(kept) }, async (a) => {
    assert.equal(a.ai.status.state, 'unavailable'); assert.equal((await a.go('/search/1', { action: 'run' })).s, 503); assert.equal((await a.go('/person/1/interview', { message: 'hi' })).s, 503); assert.deepEqual([p.asked(), f.calls.length], [[0, 0, 0], 0]);
  });
  // A mode that could mean several, or an API, is left as it was.
  for (const [env, mode] of [[{ AI_SUB_PROVIDERS: 'claude,codex' }, 'subscription'], [{ ...G, AI_SUB_PROVIDER: 'claude' }, 'api'], [G, 'subscription']]) await using({ env: { ...p.env, ...env }, before: sets([['ai_mode', mode]]) }, async (a) => assert.deepEqual(rows(a), [['ai_mode', mode]]));
  // With an API as the one in use nothing is decided for anybody.
  await using({ env: { ...p.env, ...G, AI_SUB_PROVIDER: 'claude' } }, async (a) => { assert.equal(a.ai.status.key, 'api:gemini'); await off(a); assert.deepEqual([rows(a), a.ai.status.key], [[['ai_sub_enabled:claude', '0']], 'api:gemini']); });
});
test('AI_MODE=subscription without a CLI in .env: the one that is on in Settings, or nothing at all', async (t) => {
  const plain = { ...G, AI_MODE: 'subscription' }, ask = { ...plain, AI_API_PROVIDERS: 'gemini' }, now = (env, saved) => { const a = alone(t, env, saved); return a.ai.status.key || a.ai.status.state; };
  for (const [saved, want] of [[{}, 'unavailable'], [{ claude: '0' }, 'unavailable'], [{ claude: '1' }, 'subscription:claude'], [{ claude: '1', codex: '1' }, 'unavailable'], [{ claude: '1', codex: '1', route: 'subscription:codex' }, 'subscription:codex'], [{ claude: '0', codex: '1', route: 'subscription:claude' }, 'unavailable'], [{ route: 'subscription:claude' }, 'unavailable'], [{ mode: 'api' }, 'unavailable'], [{ mode: 'subscription' }, 'unavailable'], [{ claude: '0', mode: 'api' }, 'unavailable']])
    for (const env of [ask, plain, { AI_MODE: 'subscription' }, { ...plain, ANTHROPIC_API_KEY: 'k' }, { ...plain, AI_PROVIDER: 'gemini' }, { ...ask, ANTHROPIC_API_KEY: 'k', AI_API_PROVIDERS: 'gemini,anthropic' }]) assert.equal(now(env, saved), want, JSON.stringify([env, saved]));
  const none = alone(t, ask); assert.match(none.ai.status.error, /AI_MODE in \.env is subscription, but no subscription is turned on/); assert.deepEqual(none.ai.routes.map((r) => [r.key, r.state]), [['api:gemini', 'ready']]); // there to be picked
  await assert.rejects(none.ask(), { code: 'not_configured', message: none.ai.status.error }); assert.equal(none.f.calls.length, 0); for (const claude of [null, '1', '0']) assert.equal(now(ask, { claude, route: 'api:gemini' }), 'api:gemini'); // and one that was picked counts, whatever else is on
  for (const claude of [null, '1', '0']) { const out = alone(t, plain, { claude, route: 'api:gemini' }); assert.deepEqual([out.ai.status.state, out.ai.route('api:gemini')], ['unavailable', null]); assert.match(out.ai.status.error, /^Your saved AI provider is excluded by AI_MODE in \.env\./); await assert.rejects(out.ask(), { code: 'not_configured' }); assert.equal(out.f.calls.length, 0); } // a key that nothing names is left out, also for a choice from before
  // Through Settings, and then without AI_MODE: it stays where it was.
  const p = programs(t), f = web(); let kept; await using({ env: { ...p.env, ...ask }, fetchImpl: f }, async (a) => {
    const page = (await a.go('/settings')).t; assert.match(page, /AI is paused/); assert.match(page, /no subscription is turned on/); assert.equal(listed(page)['api:gemini'], 'Gemini API'); assert.equal((await a.go('/search/1', { action: 'run' })).s, 503); assert.equal(f.calls.length, 0);
    assert.equal((await settled(a.db, idOf(await a.go('/search/2', { action: 'run', route: 'api:gemini' })))).provider, 'gemini'); assert.deepEqual([f.calls.length, rows(a), a.ai.ready], [5, [], false]); // picked for one search by name, which makes it nobody's default
    assert.equal((await turn(a, 'claude', '1')).s, 303); assert.equal(a.ai.status.key, 'subscription:claude'); assert.equal((await settled(a.db, idOf(await a.go('/search/1', { action: 'run' })))).status, 'done'); kept = rows(a);
  });
  await using({ env: { ...p.env, ...ask }, fetchImpl: f, before: sets([['ai_sub_enabled:claude', '1']]) }, async (a) => { assert.equal(a.ai.status.key, 'subscription:claude'); assert.deepEqual(rows(a), kept); });
  for (const more of [[], [['ai_sub_enabled:claude', '0']]]) await using({ env: { ...p.env, ...G }, fetchImpl: f, before: sets([...kept.filter(([k]) => !more.some(([x]) => x === k)), ...more]) }, async (a) => assert.equal(a.ai.status.key || a.ai.status.state, more.length ? 'unavailable' : 'subscription:claude')); assert.deepEqual([f.calls.length, p.asked()], [5, [0, 5, 0]]);
});
test('AI_MODE=subscription decides only what nobody picked: an API saved in Settings outlasts the last subscription, and one that was not is never used by itself', async (t) => {
  const env = { ...G, AI_API_PROVIDERS: 'gemini', AI_MODE: 'subscription' }, run = async (a, n) => (await settled(a.db, idOf(await a.go(`/search/${n}`, { action: 'run' })))).status;
  const p = programs(t), f = web(); let kept; await using({ env: { ...p.env, ...env }, fetchImpl: f }, async (a) => {
    await turn(a, 'claude', '1'); assert.equal((await a.go('/settings/ai-mode', { route: 'api:gemini' })).s, 303); assert.equal(await run(a, 1), 'done'); await turn(a, 'claude', '0');
    assert.deepEqual([a.ai.status.state, a.ai.status.key, a.ai.routes.map((r) => r.key)], ['ready', 'api:gemini', ['api:gemini']]); assert.equal(await run(a, 2), 'done'); assert.equal((await a.go('/person/1/interview', { message: 'hi' })).s, 303); assert.ok(!(await a.go('/settings')).t.includes('AI is paused')); assert.deepEqual([f.calls.length, p.asked()], [11, [0, 0, 0]]); kept = rows(a);
  });
  await using({ env: { ...p.env, ...env }, fetchImpl: f, before: sets(kept) }, async (a) => assert.equal(a.ai.status.key, 'api:gemini')); // also after a restart
  const q = programs(t), g = web(); await using({ env: { ...q.env, ...env }, fetchImpl: g }, async (a) => {
    await turn(a, 'claude', '1'); a.db.exec("DELETE FROM setting WHERE key IN ('ai_route', 'ai_mode')"); await turn(a, 'claude', '0'); assert.equal(a.ai.status.state, 'unavailable'); a.db.exec("DELETE FROM setting WHERE key IN ('ai_route', 'ai_mode')"); assert.equal(a.ai.status.state, 'unavailable'); // with and without a trace of what was used
    assert.equal((await a.go('/search/1', { action: 'run' })).s, 503); assert.equal((await a.go('/person/1/interview', { message: 'hi' })).s, 503); assert.deepEqual([g.calls.length, q.asked()], [0, [0, 0, 0]]);
    assert.equal(listed((await a.go('/settings')).t)['api:gemini'], 'Gemini API'); assert.equal((await a.go('/settings/ai-mode', { route: 'api:gemini' })).s, 303); assert.equal(a.ai.status.key, 'api:gemini'); assert.equal(await run(a, 1), 'done'); assert.equal(g.calls.length, 5);
  });
});
test('without a CLI in .env the general settings are for the one that Settings turns on, as far as they fit', async (t) => {
  const p = programs(t); await using({ env: { ...p.env, AI_MODEL: 'opus', AI_MODELS: 'custom-claude' } }, async (a) => {
    for (const who of ['claude', 'agy', 'codex']) assert.equal((await turn(a, who, '1')).s, 303, who); const s = a.ai.status; assert.deepEqual([s.key, s.planModel, s.scoutModel, s.models.map((m) => m.id)], ['subscription:claude', 'opus', 'opus', ['opus', 'sonnet', 'haiku', 'custom-claude']]);
    assert.deepEqual([a.ai.route('subscription:codex').models.map((m) => m.id), a.ai.route('subscription:codex').planModel, a.ai.route('subscription:agy').models.length, a.ai.route('subscription:agy').planModel], [['gpt-6-astra', 'gpt-5.6-luna'], 'gpt-6-astra', 15, 'Gemini Helium (High)']);
    assert.equal((await settled(a.db, idOf(await a.go('/search/1', { action: 'run', plan_model: 'custom-claude' })))).status, 'done'); assert.match(p.claude.runs()[0].args.join(' '), /--model custom-claude$/);
  });
  const of = (env, who) => { const c = readAiConfig(env); assert.equal(c.state, 'GEMINI_API_KEY' in env ? 'ready' : 'disabled', c.error); return c.clis[who].error ?? [c.clis[who].planModel, c.clis[who].scoutModel, c.clis[who].effort]; }, astra = 'gpt-6-astra', helium = 'Gemini Helium (High)';
  assert.deepEqual(of({ AI_SUB_MODEL: 'opus', AI_MODEL: 'haiku', AI_SUB_EFFORT: 'max' }, 'claude'), ['opus', 'opus', 'max']); assert.deepEqual(of({ AI_SUB_MODEL: 'opus', CLAUDE_PLAN_MODEL: 'haiku', AI_EFFORT: 'low', CLAUDE_EFFORT: 'high' }, 'claude'), ['haiku', 'opus', 'high']); // its own settings first
  assert.deepEqual(of({ ...G, AI_MODEL: 'gemini-3.8-flash', AI_EFFORT: 'low', AI_SUB_SCOUT_MODEL: 'gpt-5.6-luna' }, 'codex'), [astra, 'gpt-5.6-luna', '']); assert.deepEqual(of({ ...G, AI_MODEL: 'gemini-3.8-flash', AI_SUB_MODEL: 'gpt-5.6-luna' }, 'claude'), ['sonnet', 'sonnet', '']); // next to an API, AI_... is for that
  for (const AI_EFFORT of ['', 'default']) assert.deepEqual(of({ AI_MODEL: 'Gemini Neon (High)', AI_EFFORT }, 'agy'), ['Gemini Neon (High)', 'Gemini Neon (High)', '']); assert.deepEqual(of({ AI_MODEL: 'Gemini Neon (High)', AI_EFFORT: 'ultra' }, 'codex'), [astra, astra, 'ultra']); assert.deepEqual(of({ AI_MODEL: 'gemini-3.8-flash', AI_EFFORT: 'ultra' }, 'claude'), ['sonnet', 'sonnet', '']); assert.deepEqual(of({ AI_MODEL: 'gemini-3.8-flash', AI_CUSTOM_EFFORTS: 'low' }, 'agy'), [helium, helium, '']); assert.deepEqual(of({ AI_MODEL: 'house-model' }, 'codex'), ['house-model', 'house-model', '']);
  for (const env of [{ AI_MODEL: '-pasted' }, { AI_SUB_EFFORT: 'sk-pasted' }]) { const said = of(env, 'claude'); assert.match(said, /^AI_(MODEL|SUB_EFFORT) in \.env/); assert.ok(!said.includes('pasted')); } // fits nobody, so it is said
  assert.deepEqual(of({ AI_SUB_PROVIDER: 'claude', AI_SUB_MODEL: 'opus', GEMINI_API_KEY: 'k' }, 'codex'), [astra, astra, '']); // one in .env: they are for that one
});
test('an effort in .env that does not fit stops a CLI from being turned on or made the default in Settings, and nothing of that is kept', async (t) => {
  const serving = (env, fn, before) => { const p = programs(t), f = web(); return using({ env: { ...p.env, ...env }, fetchImpl: f, ...(before && { before }) }, (a) => fn(a, async (path, body, words) => { await a.go('/settings'); const was = rows(a), r = await a.go(path, body); assert.equal(r.s, 400, r.t); assert.match(r.t.replaceAll('&quot;', '"'), words); assert.deepEqual([rows(a), p.asked(), f.calls.length], [was, [0, 0, 0], 0]); }, p)); };
  const NO = '/settings/ai-subs', up = (provider) => ({ provider, enabled: '1' }), NAME = /cannot be turned on[^<]*AI_EFFORT in \.env cannot be used: with Antigravity CLI the effort is part of the model name/;
  for (const [who, env, words] of [['agy', { AI_MODEL: 'Gemini Neon (High)', AI_EFFORT: 'not-a-level' }, NAME], ['agy', { AI_MODEL: 'Gemini Neon (High)', AI_EFFORT: 'high' }, NAME], ['agy', { AI_EFFORT: 'max' }, NAME], ['agy', { AI_EFFORT: 'max', AI_MODE: 'subscription' }, NAME],
    ['claude', { CLAUDE_MODEL: 'haiku', AI_EFFORT: 'high' }, /cannot be turned on[^<]*AI_EFFORT in \.env asks for the effort "high", which the model haiku \(Claude CLI\) does not have/], ['claude', { AI_MODEL: 'opus', AI_EFFORT: 'ultra' }, /cannot be turned on[^<]*AI_EFFORT in \.env is not valid/], ['claude', { AI_EFFORT: 'ultra' }, /cannot be turned on[^<]*AI_EFFORT/], ['claude', { ...G, AI_MODE: 'subscription', AI_SUB_MODEL: 'haiku', AI_SUB_EFFORT: 'high' }, /cannot be turned on[^<]*AI_SUB_EFFORT/], ['codex', { AI_MODEL: 'house-model', AI_EFFORT: 'high' }, /cannot be turned on[^<]*the configured model \(Codex CLI\)/]]) {
    await serving(env, async (a, refused) => { await refused(NO, up(who), words); assert.deepEqual([on(a.ai), a.ai.routes.length], [[], 0]); }); const { AI_EFFORT, AI_SUB_EFFORT, ...rest } = env;
    await serving(rest, async (a) => { assert.equal((await turn(a, who, '1')).s, 303, who); assert.equal(a.ai.ready, true); }); // the effort was the only thing wrong
  }
  // It is about the default, or about the one whose model is named. Another one that is on next to it has its own settings, until it is made the default itself.
  await serving({ AI_EFFORT: 'max', CLAUDE_MODEL: 'haiku' }, async (a, refused) => {
    for (const who of CLIS.toReversed()) assert.equal((await turn(a, who, '1')).s, 303, who); assert.deepEqual([a.ai.status.key, a.ai.status.planEffort, on(a.ai).length], ['subscription:codex', 'max', 3]);
    for (const who of ['claude', 'agy']) for (const path of ['/settings/ai', '/settings/ai-mode']) await refused(path, aiForm(`subscription:${who}`), /AI_EFFORT in [^<]*Nothing was saved\./); assert.equal(a.ai.status.key, 'subscription:codex');
    assert.equal(a.ai.route('subscription:claude').planEffort, '');
  });
  const other = readAiConfig({ AI_MODEL: 'gpt-6-astra', AI_EFFORT: 'ultra', CLAUDE_MODEL: 'haiku' }).clis; assert.deepEqual(CLIS.map((p) => [other[p].error, other[p].misfit, other[p].effort]), [[undefined, undefined, ''], [undefined, undefined, ''], [undefined, undefined, 'ultra']]);
  assert.equal(readAiConfig({ CLAUDE_EFFORT: 'low', AI_EFFORT: 'ultra' }).clis.claude.misfit, undefined); // its own setting is the one that counts
  // Kept by an earlier version: paused now, and it says why. Another one can still be picked, and this one turned off.
  await serving({ CLAUDE_MODEL: 'haiku', AI_EFFORT: 'high' }, async (a, _, p) => {
    const page = (await a.go('/settings')).t; assert.equal(a.ai.status.state, 'unavailable'); assert.match(a.ai.status.error, /^AI_EFFORT in .* the model haiku /); assert.match(listed(page)['subscription:claude'], /^-.*needs a fix in \.env/); assert.equal(a.ai.route('subscription:claude'), null);
    assert.equal((await a.go('/search/1', { action: 'run' })).s, 503); assert.equal((await a.go('/search/1', { action: 'run', route: 'subscription:claude' })).s, 400); assert.equal((await a.go('/person/1/interview', { message: 'hi' })).s, 503); assert.deepEqual(p.asked(), [0, 0, 0]);
    assert.equal((await turn(a, 'codex', '1')).s, 303); assert.equal((await a.go('/settings/ai', aiForm('subscription:codex'))).s, 303); assert.equal(a.ai.ready, true); assert.equal((await turn(a, 'claude', '0')).s, 303);
  }, sets([['ai_route', 'subscription:claude'], ['ai_sub_enabled:claude', '1']]));
});
test('a key that was pasted into a model setting never reaches a page or a message', async (t) => {
  const PASTED = 'sk-synthetic-pasted-0123456789', ODD = 'pasted-of-no-known-form', clean = async (env, subs = []) => {
    const p = programs(t), f = web(); await using({ env: { ...p.env, ...env }, fetchImpl: f }, async (a) => {
      const pages = []; for (const who of subs) pages.push(await turn(a, who, '1')); for (const path of ['/', '/settings', '/search/1', '/person/new?mode=chat', '/person/1/interview']) pages.push(await a.go(path)); pages.push(await a.go('/search/1', { action: 'run' }), await a.go('/person/1/interview', { message: 'hi' }, { accept: 'application/json' }), await a.go('/settings/ai', aiForm('api:gemini')));
      for (const r of pages) assert.doesNotMatch(r.t, /pasted/i); assert.doesNotMatch(JSON.stringify([a.ai.status, a.ai.routes, a.ai.providers, a.ai.subscriptions]), /pasted/i); if (!subs.length) assert.equal(a.ai.status.state, 'invalid'); assert.deepEqual([f.calls.length, p.asked()], [0, [0, 0, 0]]);
    });
  };
  for (const AI_EFFORT of ['high', '']) {
    for (const env of [{ GEMINI_API_KEY: PASTED }, { OPENAI_API_KEY: ODD, AI_MODEL: ODD }, { ANTHROPIC_API_KEY: 'k' }, { AI_BASE_URL: 'http://127.0.0.1:9/v1', AI_API_KEY: ODD, AI_MODEL: ODD }, { AI_PROVIDER: 'claude' }, { AI_PROVIDER: 'codex' }]) await clean({ AI_MODEL: PASTED, AI_EFFORT, ...env });
    await clean({ ...G, AI_MODELS: `fine,${PASTED}`, AI_EFFORT }); await clean({ AI_PROVIDER: 'agy', AI_MODEL: PASTED }); for (const env of [{ AI_MODEL: PASTED }, { CLAUDE_MODEL: PASTED, CODEX_SCOUT_MODEL: PASTED, AGY_PLAN_MODEL: PASTED }]) for (const who of ['claude', 'codex']) await clean({ ...env, AI_EFFORT }, [who]);
  }
  await clean({ ...G, AI_MODEL: ODD, AI_EFFORT: 'high' }); for (const who of ['claude', 'codex']) await clean({ AI_MODEL: ODD, AI_EFFORT: 'high' }, [who]); // not seen to be a key, and still not repeated
  for (const AI_MODEL of ['task-sk-1', 'provider/sk-model']) assert.equal(readAiConfig({ OPENAI_API_KEY: 'k', AI_MODEL }).state, 'ready');
});
test('a key that an earlier version saved as a model stays saved and is never shown, whatever became of its provider', async (t) => {
  const PASTED = 'sk-synthetic-pasted-0123456789', ODD = 'unheard-of-pasted';
  for (const [key, model, env] of [['api:gemini', PASTED, { ...G, AI_MODEL: PASTED }], ['api:gemini', PASTED, G], ['api:gemini', ODD, G], ['api:gemini', 'pasted-and-set-as-key', { GEMINI_API_KEY: 'pasted-and-set-as-key' }], ['api:gemini', PASTED, {}], ['api:gemini', PASTED, { ...G, OPENAI_API_KEY: 'k', AI_PROVIDER: 'openai' }],
    ...CLIS.flatMap((who) => [[`subscription:${who}`, PASTED, { AI_SUB_PROVIDER: who }], [`subscription:${who}`, ODD, { AI_SUB_PROVIDER: who }], [`subscription:${who}`, PASTED, G]])]) {
    const [mode, provider] = key.split(':'), p = programs(t), f = web(), saved = [['ai_route', key], ...['plan', 'scout'].map((kind) => [`ai_${kind}_model:${mode}:${provider}`, model]), ['ai_api_models:gemini', JSON.stringify([PASTED, 'mine'])]];
    await using({ env: { ...p.env, ...env }, fetchImpl: f, before: sets(saved) }, async (a) => {
      const early = JSON.stringify([a.ai.status, a.ai.routes]); if (model !== ODD) assert.doesNotMatch(early, /pasted/, key); // also before anybody looked at the program
      const pages = []; for (const path of ['/', '/settings', '/settings?route=api%3Agemini', '/search/1', `/search/1?route=${key}&plan_model=${model}`, '/person/1/interview']) pages.push(await a.go(path)); pages.push(await a.go('/search/1', { action: 'run' }), await a.go('/search/1', { action: 'run', route: key }), await a.go('/person/1/interview', { message: 'hi' }));
      for (const r of pages) assert.doesNotMatch(r.t, /pasted/, `${key} ${model}`); assert.doesNotMatch(JSON.stringify([a.ai.status, a.ai.routes]), /pasted/); assert.ok(['unavailable', 'invalid', 'disabled'].includes(a.ai.status.state)); assert.deepEqual([f.calls.length, p.asked()], [0, [0, 0, 0]]);
      for (const [k, v] of saved) assert.equal(rows(a).find(([x]) => x === k)[1], v); // the choice is kept, and nobody else is asked
    });
  }
  // A search from then is still in the history, without the key. And none gets in through Settings.
  await using({ env: G, fetchImpl: web() }, async (a) => {
    const id = idOf(await a.go('/search/1', { action: 'run' })); await settled(a.db, id); a.db.prepare('UPDATE run SET model = ? WHERE id = ?').run(`${PASTED}, gemini-3.8-flash`, id); const page = (await a.go(`/run/${id}`)).t; assert.doesNotMatch(page, /pasted/); assert.match(page, /gemini \[hidden\], gemini-3\.8-flash</);
    for (const model of [PASTED, G.GEMINI_API_KEY]) { const r = await a.go('/settings/ai-models', { action: 'add', provider: 'gemini', model }); assert.equal(r.s, 400); assert.ok(!r.t.includes(model)); } assert.deepEqual(rows(a), []);
  });
});
test('a model in .env that a connected CLI does not have: paused, not replaced, and its name is not repeated', async (t) => {
  for (const env of [{ AI_PROVIDER: 'agy', AI_MODEL: 'unheard-of-pasted' }, { AI_SUB_PROVIDERS: 'agy', AGY_MODEL: 'unheard-of-pasted', AI_EFFORT: '' }, { AI_PROVIDER: 'agy', AI_MODELS: 'unheard-of-pasted', AI_SCOUT_MODEL: 'another-pasted' }]) {
    const p = programs(t); await using({ env: { ...p.env, ...env } }, async (a) => {
      const chat = await a.go('/person/1/interview', { message: 'hi' }); assert.doesNotMatch(chat.t, /pasted/); // nobody has looked yet, so agy itself is the one to say no
      for (const path of ['/settings', '/search/1', '/']) { const r = await a.go(path); assert.doesNotMatch(r.t, /pasted/, path); } const s = a.ai.status; assert.deepEqual([s.state, s.provider, a.ai.subscriptions[0].connected], ['unavailable', 'agy', true]); assert.match(s.error, /^The model that \.env sets for (planning and )?searching is not on offer for Antigravity CLI, so nothing is sent\./); assert.doesNotMatch(JSON.stringify([s, a.ai.routes]), /pasted/); assert.equal(s.models.length, 15);
      assert.equal((await a.go('/search/1', { action: 'run' })).s, 503); const asked = p.asked(); assert.equal((await a.go('/settings/ai', aiForm('subscription:agy', { plan_model: 'Gemini Neon (Low)', scout_model: 'Gemini Neon (Low)' }))).s, 303); assert.equal(a.ai.ready, true); assert.deepEqual(p.asked(), asked); // one that it has, picked by somebody
    });
  }
  const p = programs(t); await using({ env: { ...p.env, AI_PROVIDER: 'agy', AI_MODEL: 'gemini-neon-low' } }, async (a) => { await a.go('/settings'); assert.deepEqual([a.ai.ready, a.ai.status.planModel], [true, 'gemini-neon-low']); assert.equal((await settled(a.db, idOf(await a.go('/search/1', { action: 'run' })))).status, 'done'); }); // by agy's other name for it
});

test('the new forms need a sign-in and our own pages, and a refused one changes and starts nothing', async (t) => {
  const p = programs(t), touched = () => CLIS.reduce((n, x) => n + p[x].log().length, 0);
  await using({ env: { ...p.env, ...G, APP_PASSWORD: 'correct horse', ALLOWED_HOSTS: 'gifts.example.com' } }, async (a) => {
    const forms = [['/settings/ai-subs', { provider: 'claude', enabled: '1' }], ['/settings/ai-subs', { provider: 'claude', enabled: '0' }], ['/settings/ai-refresh', { a: 1 }], ['/settings/ai', aiForm('api:gemini', { plan_model: 'gemini-3.8-flash', plan_effort: 'high' })], ['/settings/ai-mode', { route: 'api:gemini' }]];
    for (const [path, body] of forms) { const r = await a.go(path, body); assert.deepEqual([r.s, r.to], [303, '/login'], path); } assert.equal((await a.go('/settings')).to, '/login'); assert.equal((await a.go('/settings/ai-subs', '{"provider":"claude","enabled":"1"}', { 'content-type': 'application/json', accept: 'application/json' })).s, 401);
    a.jar.cookie = (await a.go('/login', { password: 'correct horse' })).set.split(';')[0];
    for (const [path, body] of forms) for (const [h, s] of [[{ origin: 'https://evil.com' }, 403], [{ origin: null }, 403], [{ origin: 'null' }, 403], [{ 'sec-fetch-site': 'cross-site' }, 403], [{ host: 'evil.com' }, 421]]) assert.equal((await a.go(path, body, h)).s, s, path);
    assert.deepEqual([touched(), rows(a)], [0, []]); assert.equal((await a.go('/settings/ai-refresh')).s, 404); // no link can do it
    for (const [path, body] of forms.slice(0, -1)) assert.match((await a.go(path, body)).to, /^\/settings\?m=/, path); assert.ok(touched() > 0);
  });
});

test('looking for subscriptions: connected or not, no question, nothing private, and only now and then', async (t) => {
  const p = programs(t, { claude: { auth: { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', email: 'someone@example.com', orgName: 'Private Org' } } });
  await using({ env: { ...p.env, ...G } }, async (a) => {
    const page = (await a.go('/settings')).t; assert.equal(page.match(/>Connected</g).length, 3); for (const who of CLIS) assert.match(switchOf(page, who), />Off<[\s\S]*role="switch" aria-checked="false"[^>]*value="1" >/); assert.deepEqual([p.asked(), a.ai.routes.map((r) => r.key)], [[0, 0, 0], ['api:gemini']]);
    // Each one is only asked about itself, shut in the same way as for a question.
    const args = (who) => p[who].log().filter((l) => l.args).map((l) => l.args.join(' ')); assert.deepEqual(args('claude'), ['--help', 'auth status']); assert.deepEqual(args('codex'), ['exec --help', 'features list', 'login status']); assert.deepEqual(args('agy'), ['acp --help', 'usage --json', 'acp --include-default-customizations=false']);
    assert.deepEqual(p.agy.got().map((m) => m.method), ['initialize', 'session/new']); assert.deepEqual(p.agy.got()[1].params.mcpServers, []); assert.ok(p.agy.runs()[0].files['.agents/hooks.json']); const [check] = p.codex.checks(); assert.equal(check.env.CODEX_HOME, join(check.cwd, 'codex-home')); assert.deepEqual(jobDirs(a.dataDir), []);
    const everything = page + JSON.stringify([a.ai.subscriptions, a.ai.routes, await a.ai.probeSubscriptions(), rows(a)]); assert.ok(!/someone@|Private Org|pretend|key-123/.test(everything)); for (const secret of [a.dataDir, p.agy.bin, p.claude.bin, p.codex.bin, check.cwd]) assert.ok(!everything.includes(secret));
    const looks = () => p.claude.checks().length; await a.go('/settings'); await a.go('/search/1'); assert.equal(looks(), 1); await Promise.all([1, 2, 3].map(() => a.go('/settings/ai-refresh', { a: 1 }))); assert.equal(looks(), 2); assert.equal(p.claude.probes().length, 2); // at the same time counts once, and an updated program is read again
    assert.deepEqual(p.asked(), [0, 0, 0]);
  });
});
test('a look has an end, is repeated after a while, and one that failed does not count for long', { timeout: 10_000 }, async (t) => {
  let time = 0, plays = [], looks = 0; const c = { provider: 'claude', label: 'Claude CLI' }, logged = [], ask = { detect: async (signal) => { looks++; const p = plays.shift(); if (p === 'hang') return new Promise((_, no) => signal.addEventListener('abort', () => no(new CliError('stopped')))); if (p === 'deaf') return new Promise(() => {}); if (p) throw new CliError(p, 'said someone'); return null; } };
  const d = createDetector(new Map([['claude', { c, ask }]]), { now: () => time, timeoutMs: 40, log: (l) => logged.push(l) }), look = async (o) => { const [r] = await d.probe(o); return [r.connected, r.code, looks]; }, keep = setInterval(() => {}, 20); t.after(() => clearInterval(keep));
  assert.equal(d.last('claude'), undefined); assert.deepEqual(await look(), [true, '', 1]); time = 14_999; assert.deepEqual(await look(), [true, '', 1]); time = 15_000; assert.deepEqual(await look({ maxAgeMs: Infinity }), [true, '', 1]);
  plays = ['hang']; assert.deepEqual(await look(), [false, 'timeout', 2]); assert.match(d.last('claude').error, /took too long/); time += 15_000; assert.equal(d.last('claude'), undefined); plays = ['deaf']; assert.deepEqual(await look({ maxAgeMs: Infinity }), [false, 'timeout', 3]);
  plays = ['auth_api']; assert.deepEqual(await look({ fresh: true }), [false, 'auth_api', 4]); assert.ok(!JSON.stringify(d.last('claude')).includes('someone')); plays = ['auth_api', '']; await look({ fresh: true }); assert.equal(logged.length, 1); assert.deepEqual(await look({ fresh: true }), [true, '', 6]); assert.deepEqual(await d.probe({ only: ['agy'] }), []);
});

const OUT = { claude: [[{ auth: { loggedIn: false } }, /is not signed in/], [{ auth: { loggedIn: true, authMethod: 'apiKey', email: 'someone@example.com' } }, /API account/], [{ help: 'nothing' }, /does not offer every option/]], codex: [[{ auth: 'Logged in using an API key' }, /API account/], [{ auth: 'Not logged in', authExit: 1 }, /is not signed in/], [{ features: '' }, /does not offer every option/]],
  agy: [[{ auth: 'no json' }, /Could not read how much/], [{ auth: usage() }, /Could not read/], [{ tier: { id: 'ws-paygo-standard-tier' } }, /does not know as a subscription/], [{ tier: undefined }, /did not confirm/], [{ models: [] }, /offers no Gemini model/], [{ models: MIXED.slice(15) }, /offers no Gemini model/], [{ models: 'x' }, /offers no Gemini model/], [{ help: '' }, /does not offer every option/]] };
test('one that is not connected cannot be turned on, and one that is on is not offered, not used and not replaced', async (t) => {
  await Promise.all(CLIS.flatMap((who) => OUT[who].map(async ([play, re]) => {
    const p = programs(t, { [who]: play }), key = `subscription:${who}`, f = web();
    await using({ env: { ...p.env, ...G }, fetchImpl: f }, async (a) => {
      const r = await turn(a, who, '1'); assert.equal(r.s, 400); assert.match(r.t, /cannot be turned on because it is not connected/); assert.match(r.t, re); assert.ok(!r.t.includes('someone@')); assert.deepEqual(rows(a), []);
      const page = (await a.go('/settings')).t; assert.match(switchOf(page, who), /<span class="badge ">Not connected<[\s\S]*>Off<[\s\S]*aria-checked="false"[^>]*disabled>/); assert.match(listed(page)[key], /^-.* CLI \(not connected\)$/); assert.equal((await turn(a, who, '0')).s, 303); // off always works
    });
    // It was on and picked, and stopped working since: an API key next to it changes nothing.
    const was = sets([[`ai_sub_enabled:${who}`, '1'], ['ai_route', key]]); await using({ env: { ...p.env, ...G }, before: was }, async (a) => { assert.equal((await turn(a, who, '0')).s, 303); assert.deepEqual([on(a.ai), a.ai.status.state, Object.fromEntries(rows(a))[`ai_sub_enabled:${who}`]], [[], 'unavailable', '0']); }); // it can still be turned off
    await using({ env: { ...p.env, ...G }, fetchImpl: f, before: was }, async (a) => {
      const page = (await a.go('/settings')).t; assert.match(page, /AI is paused/); assert.match(page, re); assert.match(listed(page)[key], /^-.* CLI \(not connected\)$/); assert.equal(offered(page, 'route').now, undefined); assert.match(switchOf(page, who), /<span class="badge warn">Not connected<[\s\S]*>On<[\s\S]*aria-checked="true"[^>]*value="0" >/); assert.deepEqual([a.ai.status.state, a.ai.route(key), a.ai.subscriptions.find((c) => c.provider === who).connected], ['unavailable', null, false]);
      assert.equal((await a.go('/search/1', { action: 'run' })).s, 503); assert.equal((await a.go('/search/1', { action: 'run', route: key })).s, 400); assert.equal((await a.go('/settings/ai-mode', { route: key })).s, 400); assert.equal((await a.go('/settings/ai', aiForm(key, { plan_model: 'opus' }))).s, 400);
      await a.go('/settings/ai-mode', { route: 'api:gemini' }); assert.equal((await a.go('/search/1', { action: 'run', route: key })).s, 400); assert.deepEqual([p.asked(), f.calls.length, a.row('SELECT count(*) n FROM run').n], [[0, 0, 0], 0, 0]);
    });
    await using({ env: { ...p.env, ...G }, fetchImpl: f, before: was }, async (a) => { // the API key does a search that asks for it by name, and only that one
      assert.equal((await settled(a.db, idOf(await a.go('/search/1', { action: 'run', route: 'api:gemini' })))).provider, 'gemini'); assert.equal((await a.go('/search/2', { action: 'run' })).s, 503); assert.deepEqual([p.asked(), f.calls.length, a.ai.wanted], [[0, 0, 0], 5, key]);
    });
  })));
  // Not even asked for by name does a list of our own stand in for the one agy did not give.
  const p = programs(t, { agy: { tier: {} } }), a = alone(t, { AI_PROVIDER: 'agy', ...p.env }); const [found] = await a.ai.probeSubscriptions({ only: ['agy'] }); assert.deepEqual([found.connected, found.models, a.ai.status.state, a.ai.status.models.length], [false, null, 'unavailable', 0]); await assert.rejects(a.ask(), { code: 'not_configured' });
});
test('a look proves nothing for later: every question goes through all checks again', async (t) => {
  for (const [who, play, re] of [['claude', { auth: { loggedIn: true, authMethod: 'apiKey' } }, /API account/], ['codex', { auth: 'Logged in using an API key' }, /API account/], ['agy', { tier: { id: 'paygo' } }, /does not know as a subscription/], ['agy', { models: LISTED.slice(0, 1) }, /does not offer the model/]]) {
    const p = programs(t), a = alone(t, { AI_PROVIDER: who, ...p.env }); await a.ai.probeSubscriptions(); assert.equal(a.ai.status.state, 'ready'); const checks = p[who].checks().length; await a.ask(); assert.equal(p[who].checks().length, checks + 1);
    p[who].play(play); const before = p.asked(); await assert.rejects(a.ask(), re); assert.deepEqual(p.asked(), before); assert.equal(a.f.calls.length, 0);
  }
});

test('nothing in .env: turned on in Settings, picked, searched and switched, all without a restart', async (t) => {
  const p = programs(t); await using({ env: p.env }, async (a) => {
    assert.match((await a.go('/settings')).t, /AI is not set up yet[\s\S]*turn on a connected subscription below/); assert.equal((await a.go('/search/1', { action: 'run' })).s, 503);
    assert.equal((await turn(a, 'codex', '1')).to, '/settings?m=ai_on#subs'); assert.deepEqual([a.ai.status.key, rows(a)], ['subscription:codex', [['ai_mode', 'subscription'], ['ai_route', 'subscription:codex'], ['ai_sub_enabled:codex', '1']]]); // the first one is also the one to use
    for (const who of ['agy', 'claude']) await turn(a, who, '1'); assert.equal(a.ai.status.key, 'subscription:codex'); // the ones after it wait to be picked
    const page = (await a.go('/settings')).t; for (const who of CLIS) { assert.match(switchOf(page, who), /aria-checked="true"/); assert.ok(!listed(page)[`subscription:${who}`].includes('-')); }
    const drawer = (await a.go('/search/1')).t; assert.deepEqual(offered(drawer, 'route'), { all: CLIS.map((x) => `subscription:${x}`), now: 'subscription:codex' }); const byKey = Object.fromEntries(known(drawer).map((r) => [r.key, r]));
    assert.deepEqual(byKey['subscription:agy'].models.map((m) => [m.id, m.efforts.length, m.source]), LISTED.map((m) => [m.name, 0, 'live'])); assert.deepEqual(byKey['subscription:claude'].models.map((m) => [m.id, m.efforts, m.defaultEffort]), [['sonnet', TO_MAX, 'high'], ['opus', TO_MAX, 'high'], ['haiku', [], '']]); assert.deepEqual(byKey['subscription:codex'].models.map((m) => [m.id, m.efforts, m.defaultEffort]), [['gpt-6-astra', [...TO_MAX, 'ultra'], 'medium'], ['gpt-5.6-luna', TO_MAX, 'medium']]);
    for (const [n, [route, model, effort]] of [['subscription:agy', 'Gemini Hydrogen (XHigh)', ''], ['subscription:claude', 'opus', 'max'], ['subscription:codex', 'gpt-6-astra', 'ultra']].entries()) {
      const r = await settled(a.db, idOf(await a.go(`/search/${n + 1}`, { action: 'run', route, plan_model: model, ...(effort && { plan_effort: effort }) }))), s = JSON.parse(r.route_json); assert.deepEqual([r.status, s.route, s.planModel, s.planEffort], ['done', route, model, effort], r.error);
    }
    assert.deepEqual(p.asked(), [5, 5, 5]); assert.deepEqual([...new Set(p.agy.got().filter((m) => m.method === 'session/set_model').map((m) => m.params.modelId))], ['gemini-hydrogen-xhigh', 'gemini-helium-high']);
    for (const who of CLIS) { await a.go('/settings/ai-mode', { route: `subscription:${who}` }); assert.equal((await a.go('/person/1/interview', { message: 'hi' })).s, 303); } assert.deepEqual(p.asked(), [6, 6, 6]); assert.equal(a.row('SELECT count(*) n FROM spend').n, 0);
    await turn(a, 'agy', '0'); const after = (await a.go('/search/1')).t; assert.ok(!after.includes('subscription:agy') && !after.includes('Hydrogen')); assert.equal((await a.go('/settings/ai-mode', { route: 'subscription:agy' })).s, 400);
  });
});
test('models: what codex has cached counts when the file can be trusted, a stored name from before a restart does until it is looked at', async (t) => {
  const level = (e) => ({ effort: e, description: 'd' }), cache = { models: [{ slug: 'gpt-7-new', display_name: 'GPT 7 New', visibility: 'list', default_reasoning_level: 'high', supported_reasoning_levels: ['low', 'high', 'nonsense', null].map((e) => (e ? level(e) : null)) }, { slug: 'gpt-hidden', visibility: 'hide' }, { slug: '-c', visibility: 'list' }, { slug: 7, visibility: 'list' }, null] };
  const look = async (change, env = {}) => { const p = programs(t), a = alone(t, { AI_PROVIDER: 'codex', ...p.env, ...env }), file = join(a.home, 'models_cache.json'); writeFileSync(file, JSON.stringify(cache), { mode: 0o600 }); change?.(file); await a.ai.probeSubscriptions({ only: ['codex'] }); assert.equal(a.ai.status.state, 'ready'); return a; };
  const good = await look(null, { CODEX_MODELS: 'mine' }); assert.deepEqual(good.ai.status.models.map((m) => ({ ...m, efforts: m.efforts.join() })), [{ id: 'gpt-7-new', label: 'GPT 7 New', efforts: 'default,low,high', defaultEffort: 'high', source: 'live' }, { id: 'mine', label: 'mine', efforts: 'default', defaultEffort: 'default', source: 'env' }]); assert.deepEqual([good.ai.status.planModel, good.ai.status.planEffort], ['gpt-7-new', 'high']);
  for (const change of [(f) => writeFileSync(f, 'not json'), (f) => writeFileSync(f, '{"models":{}}'), (f) => writeFileSync(f, '{"models":[]}'), ...(WINDOWS ? [] : [(f) => chmodSync(f, 0o644)]), ...(LINKS ? [(f) => { renameSync(f, `${f}.real`); symlinkSync(`${f}.real`, f); }] : [])]) assert.deepEqual((await look(change)).ai.status.models.map((m) => m.id), ['gpt-6-astra', 'gpt-5.6-luna']);
  // After a restart nobody has asked agy yet. A model from its list stays picked, and a search that waited goes on with it. A form cannot use that.
  const p = programs(t), saved = { 'plan_model:subscription:agy': 'Gemini Hydrogen (XHigh)' }, a = alone(t, { AI_PROVIDER: 'agy', ...p.env }, saved), stored = { mode: 'subscription', provider: 'agy', planModel: 'Gemini Neon (XHigh)', scoutModel: 'Gemini Carbon (Low)', endpoint: '' };
  assert.equal(a.ai.status.planModel, 'Gemini Hydrogen (XHigh)'); assert.equal(a.ai.resolveRoute(stored).planModel, 'Gemini Neon (XHigh)'); for (const planModel of ['Gemini Orchestrator (High)', '-x', 'a\u0007', '', undefined]) assert.throws(() => a.ai.resolveRoute({ ...stored, planModel })); assert.throws(() => a.ai.resolveRoute({ route: 'subscription:agy', planModel: 'Gemini Neon (XHigh)', scoutModel: 'Gemini Helium (High)' }));
  await a.ai.probeSubscriptions(); assert.equal(a.ai.status.models.length, 15); saved['plan_model:subscription:agy'] = 'Gemini Gone (High)'; assert.deepEqual([a.ai.status.state, a.ai.status.planModel], ['unavailable', '']); assert.throws(() => a.ai.resolveRoute({ ...stored, planModel: 'Gemini Gone (High)' }));
  const none = alone(t, { AI_PROVIDER: 'codex', ...p.env }); await none.ai.probeSubscriptions(); for (const m of ['opus', 'made-up']) assert.throws(() => none.ai.resolveRoute({ route: 'subscription:codex', planModel: m, scoutModel: 'gpt-6-astra' })); // connected without a list of its own: ours is the whole of it
});

/** Where each API puts the effort, and what each of its models takes. */
const XHIGH = ['low', 'medium', 'high', 'xhigh'], API = {
  gemini: [G, (b) => b.generationConfig.thinkingConfig?.thinkingLevel, { 'gemini-3.5-flash-lite': ['minimal', 'low', 'medium', 'high'], 'gemini-3.8-flash': ['low', 'medium', 'high'] }, (b) => b.generationConfig.maxOutputTokens],
  openai: [{ OPENAI_API_KEY: 'k' }, (b) => b.reasoning?.effort, { 'gpt-6-luna': XHIGH, 'gpt-6.1-terra': XHIGH, 'gpt-6.2-sol': XHIGH }, (b) => b.max_output_tokens],
  anthropic: [{ ANTHROPIC_API_KEY: 'k' }, (b) => b.output_config.effort, { 'claude-sonnet-4-6': ['low', 'medium', 'high', 'max'], 'claude-sonnet-5-5': LOW_MAX, 'claude-opus-5-5': LOW_MAX, 'claude-sonnet-5-6': LOW_MAX, 'claude-opus-5-6': LOW_MAX }, (b) => b.max_tokens],
  'openai-compatible': [{ AI_BASE_URL: 'http://127.0.0.1:9/v1', AI_MODEL: 'local-1' }, (b) => b.reasoning_effort, { 'local-1': XHIGH }, (b) => b.max_tokens],
};
test('effort, each API: every level of every model where that API wants it, and not a word of it on default', async (t) => {
  const TEXT = '{"picks":[]}', says = { gemini: gemini(TEXT), openai: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: TEXT }] }] }, anthropic: { stop_reason: 'end_turn', content: [{ type: 'text', text: TEXT }] }, 'openai-compatible': { choices: [{ finish_reason: 'stop', message: { content: TEXT } }] } };
  for (const [provider, [env, where, models, room]] of Object.entries(API)) {
    const f = fakeFetch(() => reply(says[provider])), a = alone(t, env, {}, f), route = `api:${provider}`, sent = () => f.calls.at(-1).body; assert.deepEqual(a.ai.status.models.filter((m) => m.efforts.length).map((m) => [m.id, m.efforts, m.defaultEffort]), Object.entries(models).map(([m, levels]) => [m, ['default', ...levels], 'default']));
    await a.ask(); assert.ok(!/effort|thinking|"reasoning"/i.test(JSON.stringify(sent())), provider); assert.equal(room(sent()), 1000);
    for (const [model, levels] of Object.entries(models)) for (const e of levels) for (const kind of ['plan', 'scout']) {
      const other = kind === 'plan' ? 'scout' : 'plan', r = a.ai.resolveRoute({ route, planModel: model, scoutModel: model, [`${kind}Effort`]: e, [`${other}Effort`]: 'default' }); assert.ok(Object.isFrozen(r));
      await a.ask({ route: r, kind }); assert.equal(where(sent()), provider === 'gemini' ? e.toUpperCase() : e); assert.equal(room(sent()), 1000 * ({ high: 2, xhigh: 4, max: 4 }[e] ?? 1)); await a.ask({ route: r, kind: other }); assert.equal(where(sent()), undefined);
    }
    for (const [m, levels] of Object.entries(models)) for (const bad of ['minimal', 'xhigh', 'max', 'ultra', 'HIGH', 'nonsense', '__proto__', 'high"'].filter((e) => !levels.includes(e))) assert.throws(() => a.ai.resolveRoute({ route, planModel: m, scoutModel: m, planEffort: bad }), undefined, `${m} ${bad}`);
  }
  const f = fakeFetch(() => reply(says.anthropic)), h = alone(t, { ANTHROPIC_API_KEY: 'k', AI_EFFORT: 'high' }, {}, f); assert.deepEqual([h.ai.status.planEffort, h.ai.status.scoutEffort], ['high', '']); await h.ask({ kind: 'scout' }); assert.deepEqual([f.calls[0].body.model, f.calls[0].body.output_config.effort, f.calls[0].body.max_tokens], ['claude-haiku-4-5', undefined, 1000]); // one without any
  assert.throws(() => h.ai.resolveRoute({ route: 'api:anthropic', planModel: 'claude-haiku-4-5', scoutModel: 'claude-haiku-4-5', planEffort: 'low' }));
});
test('effort, each CLI: every level as an argument, none for haiku, for default and for agy, and still shut in', async (t) => {
  const value = (args, who) => (who === 'claude' ? args[args.indexOf('--effort') + 1 || Infinity] : args.map((x) => /^model_reasoning_effort="(\w+)"$/.exec(x)?.[1]).find(Boolean));
  await Promise.all([['claude', 'opus', TO_MAX], ['claude', 'sonnet', TO_MAX], ['claude', 'haiku', []], ['claude', 'mine', ['default']], ['codex', 'gpt-6-astra', [...TO_MAX, 'ultra']], ['codex', 'gpt-5.6-luna', TO_MAX], ['codex', 'mine', ['default']], ['agy', 'Gemini Neon (XHigh)', []]].map(async ([who, model, levels]) => {
    const p = programs(t), a = alone(t, { AI_PROVIDER: who, [`${who.toUpperCase()}_MODELS`]: 'mine', ...p.env }), route = `subscription:${who}`, both = { route, planModel: model, scoutModel: model }; await a.ai.probeSubscriptions({ only: [who] });
    assert.deepEqual(a.ai.status.models.find((m) => m.id === model).efforts, levels);
    for (const e of levels.length ? levels : ['']) for (const kind of ['plan', 'scout']) {
      await a.ask({ kind, web: kind === 'scout', route: a.ai.resolveRoute({ ...both, planEffort: e, scoutEffort: e }) }); const { args } = p[who].runs().at(-1), line = args.join(' '); assert.equal(value(args, who), e && e !== 'default' ? e : undefined, `${model} ${e}`); assert.ok(e && e !== 'default' || !/effort/.test(line));
      if (who === 'claude') { assert.equal(args[args.indexOf('--tools') + 1], kind === 'scout' ? 'WebSearch' : ''); assert.ok(args.includes('--safe-mode') && args.includes('--strict-mcp-config')); } if (who === 'codex') assert.ok(line.includes(`web_search="${kind === 'scout' ? 'live' : 'disabled'}"`) && args.includes('--ignore-user-config') && args.includes('read-only'));
    }
    assert.ok(!JSON.stringify(p[who].log()).includes('WebFetch')); for (const bad of ['minimal', 'ultra', 'low', 'default', 'high" -c x="'].filter((e) => !levels.includes(e))) assert.throws(() => a.ai.resolveRoute({ ...both, planEffort: bad }), undefined, `${model} ${bad}`);
  }));
});
test('effort default, from .env or picked: the CLI is started without a word about it', async (t) => {
  for (const [who, models] of [['claude', ['opus', 'sonnet']], ['codex', ['gpt-6-astra', 'gpt-5.6-luna']]]) for (const set of ['AI_EFFORT', `${who.toUpperCase()}_EFFORT`, '']) for (const model of models) {
    const p = programs(t), a = alone(t, { AI_PROVIDER: who, AI_MODEL: model, ...(set && { [set]: 'default' }), ...p.env }), route = set ? a.ai.status : a.ai.resolveRoute({ route: `subscription:${who}`, planModel: model, scoutModel: model, planEffort: 'default', scoutEffort: 'default' });
    assert.deepEqual([route.planEffort, route.scoutEffort], ['default', 'default']); for (const kind of ['plan', 'scout']) await a.ask({ kind, route, web: kind === 'scout' }); assert.equal(p[who].runs().length, 2); for (const { args } of p[who].runs()) assert.ok(args.includes(model) && !args.some((x) => /effort/.test(x)), args.join(' '));
  }
  const p = programs(t), a = alone(t, { AI_PROVIDER: 'claude', ...p.env }); await a.ask(); assert.deepEqual(p.claude.runs()[0].args.slice(-2), ['--effort', 'high']); // nothing said at all: ours
});
test('models we do not know: default only, unless .env names their levels. The full Claude names are known to the CLI too', () => {
  const of = (env, key, id) => createAi({ config: readAiConfig(env) }).route(key).models.find((m) => m.id === id)?.efforts.join(), keys = { gemini: G, openai: { OPENAI_API_KEY: 'k' }, anthropic: { ANTHROPIC_API_KEY: 'k' } };
  for (const p of ['gemini', 'openai', 'anthropic', 'claude', 'codex']) {
    const env = keys[p] ?? { AI_PROVIDER: p }, key = `${keys[p] ? 'api' : 'subscription'}:${p}`, own = `${p.toUpperCase()}_CUSTOM_EFFORTS`, more = { ...env, AI_MODELS: 'mine' }; assert.equal(of(more, key, 'mine'), 'default'); assert.equal(of({ ...more, AI_CUSTOM_EFFORTS: 'High, low' }, key, 'mine'), 'default,low,high'); assert.equal(of({ ...more, AI_CUSTOM_EFFORTS: 'high', [own]: 'ultra,default' }, key, 'mine'), 'default,ultra');
    for (const bad of ['sk-pasted', 'low,sk-pasted']) for (const k of ['AI_CUSTOM_EFFORTS', own]) { const c = readAiConfig({ ...env, [k]: bad }); assert.equal(c.state, 'invalid'); assert.match(c.error, new RegExp(`^${k} in .*default, minimal, low`)); assert.ok(!c.error.includes('pasted')); }
    const known = createAi({ config: readAiConfig(env) }).route(key).models, same = createAi({ config: readAiConfig({ ...env, AI_CUSTOM_EFFORTS: 'ultra' }) }).route(key).models; assert.deepEqual(same, known); // the ones we know stay as they are
  }
  const local = { AI_BASE_URL: 'http://127.0.0.1:9/v1', AI_MODEL: 'm' }; assert.equal(of(local, 'api:openai-compatible', 'm'), ['default', ...XHIGH].join()); assert.equal(of({ ...local, AI_CUSTOM_EFFORTS: 'low' }, 'api:openai-compatible', 'm'), 'default,low'); assert.equal(of({ ...local, AI_CUSTOM_EFFORTS: 'low', COMPATIBLE_CUSTOM_EFFORTS: 'max' }, 'api:openai-compatible', 'm'), 'default,max');
  const custom = readAiConfig({ ...G, AI_MODEL: 'mine', AI_CUSTOM_EFFORTS: 'xhigh', AI_EFFORT: 'xhigh' }); assert.equal(createAi({ config: custom }).status.planEffort, 'xhigh'); assert.match(readAiConfig({ ...G, AI_MODEL: 'mine', AI_EFFORT: 'high' }).error, /^AI_EFFORT in .*"high", which the configured model \(Gemini API\) does not have\. Use one of: default, .*GEMINI_CUSTOM_EFFORTS\.$/); assert.equal(readAiConfig({ AI_PROVIDER: 'agy', AGY_CUSTOM_EFFORTS: 'low' }).state, 'invalid');
  const full = { 'claude-sonnet-4-6': 'default,low,medium,high,max', 'claude-haiku-4-5': '', ...Object.fromEntries(['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6'].map((m) => [m, TO_MAX.join()])) }, cli = { AI_PROVIDER: 'claude', AI_CUSTOM_EFFORTS: 'ultra', AI_MODELS: Object.keys(full).join() };
  for (const [m, levels] of Object.entries(full)) assert.equal(of(cli, 'subscription:claude', m), levels, m); assert.deepEqual(createAi({ config: readAiConfig({ AI_PROVIDER: 'claude' }) }).status.models.map((m) => m.id), ['sonnet', 'opus', 'haiku']);
});
test('effort from .env: the same rules as for models, and a level that cannot be used is said', () => {
  const effort = (env, kind = 'subscription') => { const c = readAiConfig(env); assert.equal(c.state, 'ready', c.error); return c[kind].effort; }, bad = (env, re) => { const c = readAiConfig(env); assert.equal(c.state, 'invalid', JSON.stringify(env)); assert.match(c.error, re); assert.ok(!c.error.includes('pasted')); };
  assert.deepEqual([effort({ ...G, AI_EFFORT: 'High' }, 'api'), effort({ ...G, AI_EFFORT: 'low', GEMINI_EFFORT: 'minimal' }, 'api'), effort({ AI_PROVIDER: 'codex', AI_EFFORT: 'ultra' }), effort({ ...G, AI_SUB_PROVIDER: 'claude', AI_EFFORT: 'low', CLAUDE_EFFORT: 'xhigh' }), effort({ AI_SUB_PROVIDERS: 'codex', AI_SUB_EFFORT: 'max' }), effort({ CLAUDE_CLI_ENABLED: '1', CLAUDE_EFFORT: 'default' })], ['high', 'minimal', 'ultra', 'xhigh', 'max', 'default']);
  bad({ ...G, AI_EFFORT: 'max' }, /^AI_EFFORT in .*minimal, low, medium, high, or/); bad({ ...G, AI_EFFORT: 'sk-pasted' }, /AI_EFFORT/); bad({ AI_PROVIDER: 'claude', CLAUDE_EFFORT: 'ultra' }, /CLAUDE_EFFORT/); bad({ AI_PROVIDER: 'agy', AGY_EFFORT: 'high' }, /AGY_EFFORT .*part of the model name/); bad({ AI_SUB_PROVIDERS: 'claude,codex', AI_SUB_EFFORT: 'high' }, /CLAUDE_EFFORT, CODEX_EFFORT instead/);
  // One that the provider has, and the model that is set does not.
  const A = { ANTHROPIC_API_KEY: 'k' }, HAIKU = 'claude-haiku-4-5';
  for (const [env, setting, level, model, end] of [[{ ...G, AI_MODEL: 'gemini-3.8-flash' }, 'AI_EFFORT', 'minimal', 'gemini-3.8-flash', /Use one of: default, low, medium, high, or leave it empty\.$/], [{ ...G, AI_SCOUT_MODEL: 'gemini-3.8-flash' }, 'GEMINI_EFFORT', 'minimal', 'gemini-3.8-flash', /Use one of/], [{ ...A, AI_MODEL: HAIKU }, 'AI_EFFORT', 'high', HAIKU, /Leave it empty\.$/], [{ ...A, AI_MODEL: HAIKU }, 'ANTHROPIC_EFFORT', 'low', HAIKU, /Leave it empty\.$/],
    [A, 'AI_EFFORT', 'xhigh', 'claude-sonnet-4-6', /Use one of: default, low, medium, high, max,/], [{ AI_SUB_PROVIDER: 'claude', AI_SUB_MODEL: 'haiku' }, 'AI_SUB_EFFORT', 'high', 'haiku', /Leave it empty\.$/], [{ AI_PROVIDER: 'claude', CLAUDE_MODEL: 'haiku' }, 'CLAUDE_EFFORT', 'max', 'haiku', /Leave it empty\.$/], [{ AI_PROVIDER: 'codex', CODEX_MODEL: 'gpt-5.6-luna' }, 'CODEX_EFFORT', 'ultra', 'gpt-5.6-luna', /xhigh, max, or/]]) {
    const c = readAiConfig({ ...env, [setting]: level }); assert.deepEqual([c.state, c.error.startsWith(`${setting} in .env asks for the effort "${level}", which the model ${model} (`)], ['invalid', true], c.error); assert.match(c.error, end);
    for (const fine of ['', 'default']) assert.equal(readAiConfig({ ...env, [setting]: fine }).state, 'ready');
  }
  const two = createAi({ config: readAiConfig({ ...A, AI_EFFORT: 'high' }) }).status; assert.deepEqual([two.planModel, two.planEffort, two.scoutModel, two.scoutEffort], ['claude-sonnet-4-6', 'high', HAIKU, '']); // the usual pair: one takes it, and the other has nothing to set
  const later = readAiConfig({ AI_MODEL: 'haiku', AI_EFFORT: 'high' }); assert.equal(later.state, 'disabled'); assert.match(later.clis.claude.error, /^AI_EFFORT in .* the model haiku /); assert.deepEqual([later.clis.codex.error, later.clis.agy.error], [undefined, undefined]); // about one that Settings may turn on
  // A mistake about a CLI nobody asked for turns off that one only.
  const c = readAiConfig({ ...G, CODEX_EFFORT: 'sk-pasted', AGY_BIN: './x' }); assert.deepEqual([c.state, Object.keys(c.subscriptions), Object.values(c.clis).filter((x) => x.error).map((x) => x.provider)], ['ready', [], ['agy', 'codex']]); assert.ok(!JSON.stringify(c.clis).includes('pasted'));
  const ai = createAi({ config: c, savedSub: (p) => (p === 'codex' ? '1' : null), savedRoute: () => 'subscription:codex' }); assert.deepEqual([on(ai), ai.route('subscription:codex'), ai.status.state], [['codex'], null, 'unavailable']); assert.match(ai.status.error, /CODEX_EFFORT/); // on, as it was left, and of no use
});

test('Settings: a model with its effort is saved per provider and used at once, and nothing that does not fit gets in', async (t) => {
  const p = programs(t), f = web(); await using({ env: { ...p.env, ...G }, fetchImpl: f }, async (a) => {
    await turn(a, 'claude', '1'); const set = ({ route, ...b }) => a.go('/settings/ai', aiForm(route ?? '', b)), route = 'subscription:claude', start = rows(a);
    for (const bad of [{ route, plan_effort: 'ultra' }, { route, plan_model: 'haiku', plan_effort: 'low' }, { route, plan_model: 'opus', plan_effort: 'minimal' }, { route: 'api:gemini', plan_model: 'gemini-3.8-flash', plan_effort: 'minimal' }, { route, scout_effort: 'nonsense' }, { route, plan_effort: '__proto__' }, { route, plan_effort: 'high ' }, { route, plan_model: 'opus', scout_model: 'nope', scout_effort: 'low' }, { route: 'api:gemini', plan_effort: 'max' }, { route: 'subscription:codex', plan_model: 'gpt-6-astra', plan_effort: 'low' }, { route: 'subscription:agy', plan_model: 'Gemini Neon (High)' }, { plan_model: 'opus' }]) assert.equal((await set(bad)).s, 400, JSON.stringify(bad)); assert.deepEqual(rows(a), start);
    for (const bad of [{ provider: 'gemini', enabled: '1' }, { provider: '__proto__', enabled: '1' }, { provider: 'claude' }, { provider: 'claude', enabled: 'true' }, { enabled: '1' }, { provider: '', enabled: '0' }]) assert.equal((await a.go('/settings/ai-subs', bad)).s, 400, JSON.stringify(bad)); assert.deepEqual(rows(a), start);
    assert.equal((await set({ route, plan_model: 'opus', plan_effort: 'xhigh', scout_model: 'haiku', scout_effort: '' })).s, 303); assert.equal((await set({ route: 'api:gemini', plan_effort: 'low' })).s, 303); assert.deepEqual(Object.fromEntries(rows(a)), { ...Object.fromEntries(start), ai_mode: 'api', ai_route: 'api:gemini', 'ai_plan_model:subscription:claude': 'opus', 'ai_plan_effort:subscription:claude': 'xhigh', 'ai_scout_model:subscription:claude': 'haiku', 'ai_scout_effort:subscription:claude': '', 'ai_plan_effort:api:gemini': 'low' });
    assert.equal((await a.go('/person/1/interview', { message: 'hi' })).s, 303); assert.equal(f.calls[0].body.generationConfig.thinkingConfig.thinkingLevel, 'LOW'); await a.go('/settings/ai-mode', { route });
    const page = (await a.go('/settings')).t; assert.deepEqual([offered(page, 'plan_model').now, offered(page, 'plan_effort'), offered(page, 'scout_model').now, offered(page, 'scout_effort').now], ['opus', { all: ['', ...TO_MAX], now: 'xhigh' }, 'haiku', '']); assert.deepEqual(known(page).map((r) => r.key), [route, 'api:gemini']);
    // One search with other ones. What it was started with is stored, and Settings do not move it.
    p.claude.play({ wait: true }); const id = idOf(await a.go('/search/1', { action: 'run', plan_model: 'sonnet', plan_effort: 'low', scout_model: 'opus', scout_effort: 'max' })); await until(() => p.claude.runs().length); await set({ route, plan_model: 'haiku', scout_model: 'sonnet', scout_effort: 'medium' }); p.claude.play({ wait: false }); const r = await settled(a.db, id);
    assert.deepEqual(JSON.parse(r.route_json), { route, mode: 'subscription', provider: 'claude', planModel: 'sonnet', planEffort: 'low', scoutModel: 'opus', scoutEffort: 'max', web: true, endpoint: '' }); assert.deepEqual(p.claude.runs().map((x) => x.args.slice(-4).join(' ')), ['--model sonnet --effort low', ...Array(4).fill('--model opus --effort max')]);
    for (const bad of [{ plan_effort: 'ultra' }, { plan_model: 'haiku', plan_effort: 'low' }, { route: 'api:gemini', scout_effort: 'xhigh' }, { route: 'subscription:codex' }, { route: 'subscription:codex', plan_effort: 'low' }]) assert.equal((await a.go('/search/2', { action: 'run', ...bad })).s, 400, JSON.stringify(bad)); assert.equal(a.row('SELECT count(*) n FROM run').n, 1);
    const kept = (await a.go('/search/2?plan_model=opus&plan_effort=max&scout_effort=nonsense&exact=1')).t; assert.deepEqual([offered(kept, 'plan_model').now, offered(kept, 'plan_effort').now, offered(kept, 'scout_effort').now], ['opus', 'max', 'medium']); assert.match(kept, /<details open data-routes/); assert.match(kept, />Planning effort<select[\s\S]*>Searching effort<select/);
    await turn(a, 'agy', '1'); const agy = (await a.go('/search/2?route=subscription:agy')).t; assert.match(agy, /<label hidden>Planning effort<select name="plan_effort" disabled>/); assert.equal((await a.go('/search/2', { action: 'run', route: 'subscription:agy', plan_effort: 'high' })).s, 400);
  });
});
test('saves at the same time: each one counts as a whole', async (t) => {
  const p = programs(t); await using({ env: { ...p.env, ...G } }, async (a) => {
    const route = 'subscription:claude', pairs = [['opus', 'max', 'sonnet', 'low'], ['sonnet', 'low', 'opus', 'xhigh'], ['opus', 'medium', 'opus', 'high']];
    await Promise.all(CLIS.map((who) => turn(a, who, '1'))); assert.deepEqual(on(a.ai), CLIS);
    const all = await Promise.all([...Array(24)].map((_, n) => { const [plan_model, plan_effort, scout_model, scout_effort] = pairs[n % pairs.length]; return n % 8 === 7 ? a.go('/settings/ai', aiForm(route, { plan_model: 'haiku', plan_effort: 'max' })) : a.go('/settings/ai', aiForm(route, { plan_model, plan_effort, scout_model, scout_effort })); })); assert.deepEqual([...new Set(all.map((r) => r.s))].sort(), [303, 400]);
    const s = a.ai.route(route); assert.ok(pairs.some((x) => x.join() === [s.planModel, s.planEffort, s.scoutModel, s.scoutEffort].join())); await Promise.all([turn(a, 'agy', '0'), turn(a, 'codex', '0'), a.go('/settings/ai-mode', { route })]); assert.deepEqual([on(a.ai), a.ai.status.key], [['claude'], route]);
  });
});

test('turning one off stops what was going to use it, and neither an API key nor another CLI takes over', async (t) => {
  for (const env of [G, { ...G, AI_API_PROVIDERS: 'gemini', AI_SUB_PROVIDER: 'claude', AI_MODE: 'subscription' }, { ...G, CLAUDE_CLI_ENABLED: '1' }]) {
    const p = programs(t), f = web(), inEnv = env !== G; await using({ env: { ...p.env, ...env }, fetchImpl: f }, async (a) => {
      if (!inEnv) await turn(a, 'claude', '1'); await turn(a, 'codex', '1'); if (!env.AI_MODE) await a.go('/settings/ai-mode', { route: 'subscription:claude' }); assert.equal(a.ai.status.key, 'subscription:claude');
      const review = await settled(a.db, idOf(await a.go('/search/1', { action: 'plan' }))); assert.equal(review.status, 'review', review.error); p.claude.play({ wait: true });
      const busy = idOf(await a.go('/search/2', { action: 'run' })); await until(() => p.claude.runs().length === 2); const waiting = idOf(await a.go('/search/3', { action: 'run' })), off = /Claude CLI is turned off in Settings/;
      assert.equal((await turn(a, 'claude', '0')).to, '/settings?m=ai_off#subs'); assert.deepEqual([a.ai.status.state, a.ai.route('subscription:claude')], ['unavailable', null]); p.claude.play({ wait: false });
      for (const id of [busy, waiting]) { const r = await settled(a.db, id); assert.equal(r.status, 'failed'); assert.match(r.error, off); } assert.equal(p.claude.runs().length, 2);
      const page = (await a.go('/settings')).t; assert.match(page, /AI is paused/); assert.match(page, off); assert.deepEqual([listed(page)['subscription:claude'], listed(page)['subscription:codex'], offered(page, 'route').now], ['-Claude CLI (off)', 'Codex CLI', undefined]);
      const again = await a.go(`/run/${review.id}/scout`, { use_0: 'on', name_0: 'My own words', look_for_0: 'lamps' }); assert.equal(again.s, 400); assert.match(again.t, off); assert.match(again.t, /My own words/); assert.equal(a.row('SELECT status FROM run WHERE id = ?', review.id).status, 'review'); // it waits, with what was typed
      const start = await a.go('/search/2', { action: 'run' }), chat = await a.go('/person/1/interview', { message: 'hi' }); for (const r of [start, chat]) { assert.equal(r.s, 503); assert.match(r.t, off); } assert.equal((await a.go('/settings/ai-mode', { route: 'subscription:claude' })).s, 400);
      assert.deepEqual([f.calls.length, a.row('SELECT count(*) n FROM spend').n, p.asked()], [0, 0, [0, 2, 0]]);
      // A choice goes on, and for the search in review turning it on again.
      await a.go('/settings/ai-mode', { route: 'api:gemini' }); assert.equal((await a.go('/search/2', { action: 'run', route: 'subscription:claude' })).s, 400); await turn(a, 'claude', '1'); assert.equal(a.ai.status.key, 'api:gemini'); assert.equal((await a.go(`/run/${review.id}/scout`, { use_0: 'on', name_0: 'Light', look_for_0: 'lamps' })).s, 303); assert.equal((await settled(a.db, review.id)).status, 'done'); assert.deepEqual([f.calls.length, p.asked()], [0, [0, 3, 0]]);
    });
  }
});
test('a .env from before this: the same subscription, models and effort, with the API key left alone', async (t) => {
  const p = programs(t), f = web(), env = { CLAUDE_CLI_ENABLED: '1', CLAUDE_BIN: p.claude.bin, CLAUDE_PLAN_MODEL: 'opus', CLAUDE_SCOUT_MODEL: 'sonnet', CLAUDE_EFFORT: 'medium', ANTHROPIC_API_KEY: 'a-key-123', AI_MODE: 'subscription' };
  await using({ env, fetchImpl: f }, async (a) => { const { key, planModel, planEffort, scoutModel, scoutEffort } = a.ai.status; assert.deepEqual([key, planModel, planEffort, scoutModel, scoutEffort, on(a.ai)], ['subscription:claude', 'opus', 'medium', 'sonnet', 'medium', ['claude']]); assert.equal((await settled(a.db, idOf(await a.go('/search/1', { action: 'run' })))).status, 'done'); assert.deepEqual([p.asked(), f.calls.length], [[0, 5, 0], 0]); });
  // A search it had stored without an effort still runs, on the one it would have had.
  const before = (db) => { people(db); db.prepare("INSERT INTO run (id, person_id, occasion_id, route_json, outbound_json) VALUES (1, 1, 1, ?, '{}')").run(JSON.stringify({ mode: 'subscription', provider: 'claude', planModel: 'opus', scoutModel: 'haiku', web: true, endpoint: '' })); }, had = p.claude.runs().length;
  await using({ env, fetchImpl: f, before }, async (a) => { a.research.pump(); const r = await settled(a.db, 1); assert.equal(r.status, 'done', r.error); assert.deepEqual(p.claude.runs().slice(had).map((x) => x.args.join(' ').split('--model ')[1]), ['opus --effort medium', ...Array(4).fill('haiku')]); });
});

const JWT = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from('{"sub":"private-sub"}').toString('base64url')}.c2lnbmF0dXJl`, LEAK = /example-user|example\.com|eyJ|private|secret|\.auth|c2lnbmF0/i;
const WORDS = `cannot read /home/example-user/.auth for user@example.com access_token=${JWT} then ${JWT} {"refresh_token":"secret-refresh"}`;
test('what a CLI prints when it fails reaches no log, no page and no stored search', async (t) => {
  const looks = { claude: [{ auth: WORDS, authExit: 1 }, { help: WORDS, helpExit: 2 }], codex: [{ auth: WORDS, authExit: 1 }, { features: WORDS }], agy: [{ auth: WORDS, authExit: 1 }, { tier: { id: WORDS } }, { tier: { id: JWT } }, { tier: { id: 'user@example.com' } }, { models: [{ name: WORDS, modelId: WORDS }] }] };
  const claude = (o) => ({ lines: [{ type: 'result', is_error: true, result: WORDS, ...o }], stderr: WORDS, exit: 1 }), runs = { claude: [claude(), claude({ subtype: WORDS }), { lines: [{ type: 'assistant', message: { content: [{ type: 'tool_use', name: WORDS }] } }], stay: true }], codex: [{ lines: [{ type: 'turn.failed', error: { message: WORDS } }], stderr: WORDS, exit: 1 }, { lines: [{ type: 'item.started', item: { type: WORDS } }], stay: true }],
    agy: [{ exit: 3, stderr: WORDS }, { stopReason: WORDS, chunks: [['m', WORDS]] }, { stay: true, updates: [{ sessionUpdate: 'tool_call', toolCallId: 't', status: WORDS, name: WORDS, title: WORDS }] }, { models: [{ name: 'Gemini Helium (High)', modelId: WORDS }] }] };
  await Promise.all(CLIS.flatMap((who) => [...looks[who].map((play) => [play, true]), ...runs[who].map((play) => [play, false])].map(async ([play, look]) => {
    const p = programs(t, { [who]: play }), a = alone(t, { AI_PROVIDER: who, ...p.env }), found = look ? await a.ai.probeSubscriptions({ only: [who] }) : [], e = await a.ask({ signal: AbortSignal.timeout(8000 * SLOW) }).then(() => null, (x) => x);
    assert.ok(e, JSON.stringify([who, play])); if (look) assert.equal(found[0].connected, false); const said = [e.message, e.stack.split('\n')[0], JSON.stringify([found, a.ai.status, a.ai.subscriptions]), ...a.logged].join('\n'); assert.ok(!LEAK.test(said), said); if (!look) assert.match(a.logged.join(), /failed \(\w+\): [\w ,]+$/);
  })));
  // The same through the pages, and with an error of our own that names a folder.
  const p = programs(t, { claude: { auth: WORDS, authExit: 1 } }); await using({ env: { ...p.env, AI_PROVIDER: 'claude' } }, async (a) => { for (const r of [await a.go('/settings'), await turn(a, 'claude', '1'), await a.go('/person/1/interview', { message: 'hi' })]) assert.ok(!/example-user|example\.com|eyJ|private-sub|secret-refresh/.test(r.t)); });
  const logged = [], d = createDetector(new Map([['claude', { c: { provider: 'claude', label: 'Claude CLI' }, ask: { detect: async () => { throw Object.assign(new Error(WORDS), { code: 'EACCES' }); } } }]]), { log: (l) => logged.push(l) }), [r] = await d.probe(); assert.deepEqual([r.code, logged], ['crashed', ['Claude CLI is not connected (crashed): internal error EACCES']]); assert.ok(!LEAK.test(r.error));
});
test('what an API says is shown without tokens, email addresses and places on a disk, and its links stay readable', async (t) => {
  const show = async (message) => { const a = alone(t, G, {}, fakeFetch(() => reply({ error: { message } }, 500))), e = await a.ask().catch((x) => x); return e.message.replace('Gemini API returned an error (HTTP 500): ', ''); };
  assert.ok(!LEAK.test(await show(WORDS)));
  for (const [text, want] of [['open /home/example-user/.auth: denied', 'open [path]: denied'], ['error:/home/example-user/x', 'error:[path]'], ['cwd=/srv/app/data end', 'cwd=[path] end'], ['at "/home/example-user/My Files/x" now', 'at [path] now'], ['~/.auth gone', '[path] gone'], ['file:///home/example-user/x end', '[path] end'], ['C:\\Users\\Example User\\key.txt', '[path]'], ['in D:/work/key', 'in [path]'], ['\\\\server\\share\\x', '[path]'],
    ['mail user@example.com, please', 'mail [email], please'], [`bare ${JWT}.`, 'bare [hidden].'], [`token${JWT}`, 'token[hidden]'], ['ya29.a0Ab-c_d x', '[hidden] x'], ['access_token=abc123&x=1', 'access_token=[hidden]&x=1'], ['{"refresh_token":"a b"}', '{"refresh_token=[hidden]}'], ['{\\"id_token\\":\\"abc\\"}', '{\\"id_token=[hidden]\\"}'], ["id_token: 'abc'", 'id_token=[hidden]'], ['my_access_token = abc end', 'my_access_token=[hidden] end'], ['"accessToken":"abc"', '"access_token=[hidden]'],
    ['see https://example.com/docs/errors/limits#a', 'see https://example.com/docs/errors/limits#a'], ['http://127.0.0.1:9/v1/chat', 'http://127.0.0.1:9/v1/chat'], ['https://user:pw@example.com/a/b', 'https://[hidden]@example.com/a/b'], ['and/or models/gemini-x, 1/2', 'and/or models/gemini-x, 1/2'], ['wait 5m: quota', 'wait 5m: quota']]) assert.equal(await show(text), want);
  const long = await show(`${'x '.repeat(1990)}${JWT}${'y'.repeat(5000)}`); assert.ok(!LEAK.test(long)); const begun = Date.now(); await show('a'.repeat(200_000)); await show(`${'/a'.repeat(100_000)}`); assert.ok(Date.now() - begun < 1000 * SLOW);
});

test('no long dash, no home folder and no email address of anybody in what we publish', () => {
  const root = fileURLToPath(new URL('..', import.meta.url)), files = ['README.md', '.env.example', '.gitattributes', '.github/workflows/ci.yml', 'package.json', 'Dockerfile', 'docker-compose.yml', ...['src', 'public', 'bin', 'test'].flatMap((d) => readdirSync(join(root, d), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(d, e.name)))];
  assert.ok(files.length > 30); for (const f of files) { const text = readFileSync(join(root, f), 'utf8'); assert.ok(!text.includes('\u2014'), f); assert.ok(!/\/(?:home|Users|mnt)\/(?!example-user\b)\w/.test(text), f); for (const [mail] of text.matchAll(/[\w.+-]+@[\w-]+\.(?:com|net|org|io)\b/g)) assert.match(mail, /@(?:example|test|x|a)\.com$/, `${f}: ${mail}`); }
});
