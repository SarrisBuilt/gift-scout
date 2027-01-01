// Several subscriptions and several APIs at once: what .env may say, which one is used, and that nothing ever goes to another one than was chosen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAi, readAiConfig } from '../src/ai.mjs';
import { addDays, today } from '../src/dates.mjs';
import { openDb } from '../src/db.mjs';
import { createSpend } from '../src/pricing.mjs';
import { PICKS as SCHEMA } from '../src/validate.mjs';
import { SYSTEM, codexSignIn, stub } from './cli-stubs.mjs';
import { aiForm, fakeFetch, gemini, reply, settled, start, tempDir, until } from './helpers.mjs';

const G = { GEMINI_API_KEY: 'g-key-123' }, O = { OPENAI_API_KEY: 'o-key-123' }, A = { ANTHROPIC_API_KEY: 'a-key-123' }, LOCAL = { AI_BASE_URL: 'http://127.0.0.1:11434/v1/', AI_API_KEY: 'c-key-123' };
const CLIS = ['agy', 'claude', 'codex'], SUBS = { AI_SUB_PROVIDERS: CLIS.join() }, APIS = { ...G, ...A, AI_API_PROVIDERS: 'gemini,anthropic' };
const GONE = { code: 'not_configured', message: 'The AI provider or model this search started with is no longer configured. Start a new search.' }, PICK = /Multiple AI providers are configured\. Pick a default provider in Settings, or set AI_PROVIDER in \.env\./;
const FOUR = { angles: [1, 2, 3, 4].map((n) => ({ name: `Angle ${n}`, look_for: `thing ${n}`, where: '' })) }, FINDS = { finds: [] }, CHAT = { message: 'And sizes?', done: false, updates: {}, suggested_past_gifts: [] }, GOOD = { picks: [] };
const SAYS = [['You plan', FOUR], ['You are a gift scout', FINDS], ['You help', CHAT], ['SYS', GOOD]], answer = (system) => SAYS.find(([s]) => system.startsWith(s))[1];
const anthropic = (data) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(data) }], usage: { input_tokens: 1000, output_tokens: 200, server_tool_use: { web_search_requests: 0 } } });
/** Gemini and Anthropic, each at its own address. */
const web = () => fakeFetch(({ url, body }) => (url.includes('anthropic') ? anthropic(answer(body.system)) : gemini(answer(body.systemInstruction.parts[0].text))));
const people = (db) => db.exec("INSERT INTO person (id, name, budget_max) VALUES (1, 'Anna Example', 100); INSERT INTO occasion (id, person_id, kind) VALUES (1, 1, 'christmas'), (2, 1, 'valentines'), (3, 1, 'mothers')");
const using = async (options, fn) => { const a = await start({ before: people, ...options }); try { await fn(a); } finally { a.stop(); } };
/** A stand-in for each CLI, and the settings that point to them. */
function programs(t, play = {}) { const at = Object.fromEntries(CLIS.map((p) => [p, stub(tempDir(t), p, { answers: SAYS, ...play })])); return { ...at, env: Object.fromEntries(CLIS.map((p) => [`${p.toUpperCase()}_BIN`, at[p].bin])), touched: () => CLIS.reduce((n, p) => n + at[p].log().length, 0),
  /** Questions that got through, for each of them. Starting a program to see who is signed in is not one. */
  ran: () => CLIS.map((p) => at[p].runs().filter((r) => !r.acp).length + at[p].got().filter((m) => m.method === 'session/prompt').length), asked() { return this.ran().reduce((a, b) => a + b); } }; }
const idOf = (r) => { assert.equal(r.s, 303, r.t); return Number(/\/run\/(\d+)$/.exec(r.to)[1]); };
const setting = (a, key) => a.row('SELECT value FROM setting WHERE key = ?', key)?.value, spent = (a) => a.row('SELECT count(*) n FROM spend').n;
/** The models a page offers in a list, and the one that is picked. */
const offered = (page, name) => { const list = page.split(`name="${name}"`)[1].split('</select>')[0]; return { all: [...list.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]), now: /<option value="([^"]*)" selected/.exec(list)?.[1] }; };
const invalid = (env, re) => { const c = readAiConfig(env); assert.equal(c.state, 'invalid', JSON.stringify(env)); assert.match(c.error, re); assert.ok(!/pasted|key-123/.test(c.error), c.error); assert.deepEqual([c.subscriptions, c.apis, c.defaultRoute], [{}, {}, '']); };
const at = (env, saved = {}) => createAi({ config: readAiConfig(env), savedRoute: () => saved.route ?? null, savedMode: () => saved.mode ?? null });
const now = (env, saved) => { const s = at(env, saved).status; return s.state === 'ready' ? s.key : s.state; };

test('settings: three subscriptions and two APIs at once, each with its own models', () => {
  const c = readAiConfig({ ...SUBS, ...APIS, ...O, AGY_MODEL: 'Gemini Neon (High)', CLAUDE_PLAN_MODEL: 'opus', CODEX_MODELS: 'x, y', GEMINI_MODEL: 'gemini-3.8-flash', ANTHROPIC_SCOUT_MODEL: 'claude-sonnet-5-5', OPENAI_MODEL: 'unused' });
  assert.equal(c.state, 'ready', c.error); assert.deepEqual([Object.keys(c.subscriptions), Object.keys(c.apis)], [CLIS, ['gemini', 'anthropic']]); assert.ok(c.secrets.includes('o-key-123'));
  const of = (x) => [x.planModel, x.scoutModel]; assert.deepEqual([...Object.values(c.subscriptions), ...Object.values(c.apis)].map(of), [['Gemini Neon (High)', 'Gemini Neon (High)'], ['opus', 'sonnet'], ['gpt-6-astra', 'gpt-6-astra'], ['gemini-3.8-flash', 'gemini-3.8-flash'], ['claude-sonnet-4-6', 'claude-sonnet-5-5']]);
  assert.deepEqual(c.subscriptions.codex.models, ['gpt-6-astra', 'gpt-5.6-luna', 'x', 'y']); assert.deepEqual([c.apis.gemini.apiKey, c.apis.anthropic.apiKey, c.apis.gemini.endpoint, c.apis.anthropic.endpoint], ['g-key-123', 'a-key-123', 'https://generativelanguage.googleapis.com', 'https://api.anthropic.com']);
  const ai = at({ ...SUBS, ...APIS }); assert.deepEqual(ai.routes.map((r) => r.key), ['subscription:agy', 'subscription:claude', 'subscription:codex', 'api:gemini', 'api:anthropic']); assert.ok(Object.isFrozen(ai.routes) && ai.routes.every(Object.isFrozen)); assert.ok(!JSON.stringify(ai.routes).includes('key-123'));
  assert.equal(ai.route('subscription:codex').label, 'Codex CLI'); for (const no of ['api:openai', 'api:claude', 'codex', '', '__proto__', undefined, null]) assert.equal(ai.route(no), null);
  assert.deepEqual(Object.keys(readAiConfig({ AI_SUB_PROVIDERS: ' Codex-CLI, antigravity,,codex ' }).subscriptions), ['codex', 'agy']); // aliases, order, no repeats
  const local = readAiConfig({ ...G, ...LOCAL, AI_API_PROVIDERS: 'local,gemini', COMPATIBLE_MODEL: 'local-1' }); assert.deepEqual([Object.keys(local.apis), local.apis['openai-compatible'].planModel, local.apis['openai-compatible'].endpoint], [['openai-compatible', 'gemini'], 'local-1', 'http://127.0.0.1:11434/v1']);
  assert.deepEqual(Object.keys(readAiConfig(SUBS).apis), []); assert.equal(readAiConfig({ AGY_MODEL: 'm', AGY_BIN: 'agy', CODEX_BIN: 'codex' }).state, 'disabled'); // installed is not asked for
});
test('settings: one of a kind also takes the general model settings, its own come first', () => {
  const c = readAiConfig({ AI_SUB_PROVIDERS: 'codex', AI_SUB_MODEL: 's', AI_SUB_MODELS: 'more', CODEX_PLAN_MODEL: 'p', ...G, AI_MODEL: 'general', GEMINI_SCOUT_MODEL: 'g' }); assert.deepEqual([c.subscription.planModel, c.subscription.scoutModel, c.api.planModel, c.api.scoutModel], ['p', 's', 'general', 'g']); assert.ok(c.subscription.models.includes('more'));
  assert.equal(readAiConfig({ AI_SUB_PROVIDERS: 'claude', CLAUDE_MODEL: 'opus', AI_SUB_MODEL: 'haiku' }).subscription.planModel, 'opus');
  const alone = readAiConfig({ AI_PROVIDER: 'agy', AI_MODEL: 'm', AGY_SCOUT_MODEL: 's' }).subscription; assert.deepEqual([alone.planModel, alone.scoutModel], ['m', 's']);
  invalid({ ...SUBS, CODEX_MODEL: '-pasted' }, /CODEX_MODEL in/); invalid({ ...SUBS, AGY_MODELS: 'Orchestrator (Neon)' }, /AGY_MODELS in .* Orchestrator/); invalid({ ...APIS, GEMINI_MODELS: Array.from({ length: 60 }, (_, i) => `m${i}`).join() }, /^GEMINI_MODELS in .*50 models/);
});
test('settings: whatever contradicts itself is refused, never guessed at', () => {
  invalid({ AI_SUB_PROVIDERS: 'agy,sk-pasted' }, /AI_SUB_PROVIDERS in \.env has a name/); invalid({ AI_SUB_PROVIDERS: 'agy,gemini', ...G }, /AI_SUB_PROVIDERS/); invalid({ ...G, AI_API_PROVIDERS: 'gemini,sk-pasted' }, /AI_API_PROVIDERS in \.env has a name/); invalid({ ...G, AI_API_PROVIDERS: 'claude' }, /AI_API_PROVIDERS/);
  invalid({ AI_SUB_PROVIDERS: 'agy', AI_SUB_PROVIDER: 'agy' }, /^Set AI_SUB_PROVIDERS or AI_SUB_PROVIDER, not both\.$/);
  invalid({ AI_SUB_PROVIDERS: 'agy,codex', CLAUDE_CLI_ENABLED: '1' }, /CLAUDE_CLI_ENABLED=1/); assert.equal(readAiConfig({ AI_SUB_PROVIDERS: 'agy,claude', CLAUDE_CLI_ENABLED: '1' }).state, 'ready');
  invalid({ AI_PROVIDER: 'claude', AI_SUB_PROVIDERS: 'agy,codex' }, /AI_PROVIDER is claude, but AI_SUB_PROVIDERS asks for agy, codex/); invalid({ AI_PROVIDER: 'claude', ...APIS }, /AI_PROVIDER is claude.*AI_API_PROVIDERS/);
  invalid({ ...G, AI_API_PROVIDERS: 'gemini,openai' }, /lists openai, but OPENAI_API_KEY is empty/); invalid({ ...G, AI_API_PROVIDERS: 'gemini,local' }, /AI_BASE_URL is empty/); invalid({ ...G, ...LOCAL, AI_API_PROVIDERS: 'gemini,local' }, /COMPATIBLE_MODEL/); invalid({ ...G, ...O }, /AI_API_PROVIDERS/); invalid({ ...APIS, AI_PROVIDER: 'openai', ...O }, /AI_API_PROVIDERS in \.env does not list it/);
  for (const k of ['MODEL', 'PLAN_MODEL', 'SCOUT_MODEL', 'MODELS']) { invalid({ AI_SUB_PROVIDERS: 'agy,claude', [`AI_SUB_${k}`]: 'm' }, new RegExp(`^AI_SUB_${k} in .*AGY_${k}, CLAUDE_${k} instead`)); invalid({ ...APIS, [`AI_${k}`]: 'm' }, new RegExp(`^AI_${k} in .*GEMINI_${k}, ANTHROPIC_${k} instead`)); }
  const all = { ...SUBS, ...APIS }; for (const [env, re] of [[{ AI_MODE: 'api', AI_PROVIDER: 'claude' }, /AI_MODE is api, but AI_PROVIDER is claude/], [{ AI_MODE: 'subscription', AI_PROVIDER: 'gemini' }, /AI_MODE is subscription, but AI_PROVIDER is gemini/], [{ AI_DEFAULT_ROUTE: 'api:gemini', AI_MODE: 'subscription' }, /AI_DEFAULT_ROUTE is api:gemini, but AI_MODE/],
    [{ AI_DEFAULT_ROUTE: 'api:gemini', AI_PROVIDER: 'anthropic' }, /AI_DEFAULT_ROUTE is api:gemini, but AI_PROVIDER/], ...['api:openai', 'api:claude', 'claude', 'sk-pasted', 'api:gemini:x'].map((r) => [{ AI_DEFAULT_ROUTE: r }, /AI_DEFAULT_ROUTE in \.env is not a provider that is set up/])]) invalid({ ...all, ...env }, re);
  invalid({ AI_SUB_PROVIDERS: 'agy,claude', AI_MODE: 'api' }, /AI_MODE is api/); assert.equal(now({ ...APIS, AI_MODE: 'subscription' }), 'unavailable'); assert.equal(now({ ...APIS, AI_MODE: 'subscription' }, { route: 'api:gemini' }), 'api:gemini'); invalid({ AI_DEFAULT_ROUTE: 'api:gemini' }, /AI_DEFAULT_ROUTE/);
});
test('which one is used: what .env says, and nothing at all when it could mean several', () => {
  const all = { ...SUBS, ...APIS }, two = { AI_SUB_PROVIDERS: 'agy,claude' };
  for (const [env, want] of [[{ ...all, AI_DEFAULT_ROUTE: 'Subscription:Antigravity' }, 'subscription:agy'], [{ ...all, AI_PROVIDER: 'anthropic' }, 'api:anthropic'], [{ ...all, AI_PROVIDER: 'codex' }, 'subscription:codex'], [{ ...two, AI_PROVIDER: 'claude' }, 'subscription:claude'], [{ ...two, AI_PROVIDER: 'claude', AI_MODE: 'subscription' }, 'subscription:claude'],
    [{ ...two, ...G, AI_MODE: 'api' }, 'api:gemini'], [{ ...APIS, AI_SUB_PROVIDER: 'codex', AI_MODE: 'subscription' }, 'subscription:codex'], [{ ...G, AI_SUB_PROVIDER: 'codex' }, 'api:gemini'], [{ AI_SUB_PROVIDERS: 'codex' }, 'subscription:codex'],
    ...[all, two, APIS, { ...two, ...G }, { ...APIS, AI_SUB_PROVIDER: 'codex' }, { ...two, AI_MODE: 'subscription' }, { ...two, ...G, AI_MODE: 'subscription' }, { ...all, AI_MODE: 'api' },
      { AI_SUB_PROVIDERS: 'claude', AI_API_PROVIDERS: 'gemini', ...G }, { AI_SUB_PROVIDERS: 'claude', ...G }, { AI_SUB_PROVIDER: 'claude', AI_API_PROVIDERS: 'gemini', ...G }].map((env) => [env, 'unavailable'])]) assert.equal(now(env), want, JSON.stringify(env));
  assert.match(at({ ...two, AI_MODE: 'subscription' }).status.error, PICK); assert.deepEqual(Object.keys(readAiConfig({ ...two, ...G, AI_PROVIDER: 'claude' }).apis), []); // a CLI in AI_PROVIDER: the key stays unused, as before
});
test('an ambiguous list setup refuses to send or bill anything until a default is picked', async (t) => {
  const p = programs(t), db = openDb(':memory:'), fetchImpl = web();
  const ai = createAi({ config: readAiConfig({ AI_SUB_PROVIDERS: 'claude', AI_API_PROVIDERS: 'gemini', ...G, ...p.env }), spend: createSpend(db), dataDir: tempDir(t), env: { ...SYSTEM, HOME: tempDir(t) }, fetchImpl });
  assert.equal(ai.status.state, 'unavailable'); assert.match(ai.status.error, PICK);
  await assert.rejects(ai.ask({ kind: 'plan', name: 'x', system: 'SYS', user: 'U', schema: SCHEMA, maxTokens: 1000, timeoutMs: 5000 }), { code: 'not_configured', message: PICK });
  assert.deepEqual([fetchImpl.calls.length, p.touched(), db.prepare('SELECT count(*) n FROM spend').get().n], [0, 0, 0]);
});
test('which one is used: a choice from Settings comes first, one from an earlier version counts while it is clear', () => {
  const all = { ...SUBS, ...APIS };
  assert.equal(now({ ...all, AI_PROVIDER: 'gemini' }, { route: 'subscription:codex', mode: 'api' }), 'subscription:codex');
  for (const route of ['api:openai', 'subscription:gemini', 'nonsense', '']) { const s = at({ ...all, AI_PROVIDER: 'gemini' }, { route, mode: 'subscription' }).status; assert.equal(s.state, 'unavailable'); assert.match(s.error, /Your saved AI provider is no longer configured in \.env\. Pick an available provider in Settings/); }
  const sub = { mode: 'subscription' }; assert.equal(now({ AI_SUB_PROVIDER: 'claude', ...G }, sub), 'subscription:claude'); assert.equal(now({ ...SUBS, AI_PROVIDER: 'claude' }, sub), 'subscription:claude'); assert.equal(now({ ...SUBS, ...G }, { mode: 'api' }), 'api:gemini');
  for (const env of [SUBS, { ...all, AI_PROVIDER: 'gemini' }]) { assert.equal(now(env, sub), 'unavailable'); assert.match(at(env, sub).status.error, PICK); } // a default of the other kind does not decide it either
});
test('resolveRoute: the same address too, and older searches without one', () => {
  const models = (m) => ({ planModel: m, scoutModel: m }), local = { ...LOCAL, AI_MODEL: 'local-1' }, own = { mode: 'api', provider: 'openai-compatible', ...models('local-1') }, there = 'http://127.0.0.1:11434/v1', g = { mode: 'api', provider: 'gemini', ...models('gemini-3.8-flash') };
  assert.equal(at(local).resolveRoute({ ...own, endpoint: there }).endpoint, there); assert.equal(at(local).resolveRoute({ ...own, baseUrl: there }).key, 'api:openai-compatible'); assert.equal(at(local).resolveRoute({ route: 'api:openai-compatible', ...models('local-1') }).endpoint, there);
  for (const saved of [{ ...own, endpoint: 'http://127.0.0.1:9/v1' }, own]) assert.throws(() => at(local).resolveRoute(saved), GONE); assert.throws(() => at({ ...local, AI_BASE_URL: 'http://10.0.0.9/v1' }).resolveRoute({ ...own, endpoint: there }), GONE);
  assert.equal(at(APIS).resolveRoute(g).key, 'api:gemini'); assert.equal(at(SUBS).resolveRoute({ mode: 'subscription', provider: 'claude', ...models('opus'), web: true }).key, 'subscription:claude'); // stored before there were addresses
  for (const saved of [{ ...g, endpoint: 'https://elsewhere.example' }, { ...g, ...models('claude-haiku-4-5') }, { route: 'api:openai', ...models('gpt-6-luna') }, { route: 'api:gemini' }]) assert.throws(() => at(APIS).resolveRoute(saved), GONE);
});

test('a subscription that fails touches no API and no other CLI', async (t) => {
  for (const who of CLIS) {
    const p = programs(t), home = tempDir(t), db = openDb(':memory:'), fetchImpl = web(); codexSignIn(home); p[who].play({ exit: 1, stderr: 'usage limit', lines: [] });
    const ai = createAi({ config: readAiConfig({ ...SUBS, ...APIS, ...p.env, AI_PROVIDER: who }), spend: createSpend(db), dataDir: tempDir(t), env: { ...SYSTEM, HOME: home, CODEX_HOME: home }, fetchImpl, log: () => {} });
    for (const kind of ['plan', 'scout']) await assert.rejects(ai.ask({ kind, name: 'x', system: 'SYS', user: 'U', schema: SCHEMA, web: kind === 'scout', maxTokens: 1000, timeoutMs: 5000 }), /limit/);
    assert.equal(p[who].runs().length, 2); assert.deepEqual([p.ran().reduce((a, b) => a + b), fetchImpl.calls.length, db.prepare('SELECT count(*) n FROM spend').get().n, ai.status.key], [2, 0, 0, `subscription:${who}`]);
  }
});
test('two APIs in one app: each with its own key, address and prices, under one monthly limit', async () => {
  const f = web(); await using({ env: { ...APIS, AI_DEFAULT_ROUTE: 'api:gemini', MONTHLY_BUDGET_USD: '10' }, fetchImpl: f }, async (a) => {
    const one = await settled(a.db, idOf(await a.go('/search/1', { action: 'run' }))), two = await settled(a.db, idOf(await a.go('/search/2', { action: 'run', route: 'api:anthropic' }))); assert.deepEqual([one.status, one.provider, two.status, two.provider, two.model], ['done', 'gemini', 'done', 'anthropic', 'claude-sonnet-4-6, claude-haiku-4-5'], one.error + two.error);
    assert.equal(f.calls.length, 10); f.calls.forEach((c, n) => { const own = n < 5 ? ['https://generativelanguage.googleapis.com/', 'g-key-123', 'a-key-123'] : ['https://api.anthropic.com/', 'a-key-123', 'g-key-123'], sent = JSON.stringify([c.headers, c.body, c.url]); assert.ok(c.url.startsWith(own[0]) && sent.includes(own[1]) && !sent.includes(own[2])); });
    assert.deepEqual(a.rows('SELECT provider, count(*) n, count(actual_usd) settled FROM spend GROUP BY 1 ORDER BY 1').map((r) => ({ ...r })), [{ provider: 'anthropic', n: 5, settled: 5 }, { provider: 'gemini', n: 5, settled: 5 }]);
    // What one has used up is gone for the other as well.
    a.db.exec("UPDATE spend SET actual_usd = 5 WHERE id = (SELECT min(id) FROM spend WHERE provider = 'gemini') OR id = (SELECT min(id) FROM spend WHERE provider = 'anthropic')");
    for (const route of ['api:gemini', 'api:anthropic']) { const r = await settled(a.db, idOf(await a.go('/search/3', { action: 'run', route }))); assert.equal(r.status, 'failed'); assert.match(r.error, /monthly AI limit/); } assert.equal(f.calls.length, 10);
  });
  const down = fakeFetch(() => reply({ error: { message: 'quota' } }, 429)); await using({ env: { ...APIS, AI_PROVIDER: 'anthropic' }, fetchImpl: down }, async (a) => { const r = await settled(a.db, idOf(await a.go('/search/1', { action: 'run' }))); assert.match(r.error, /^Anthropic API returned an error/); assert.ok(down.calls.length > 0 && down.calls.every((c) => c.url.includes('anthropic'))); });
});
test('a stored route that is gone or changed sends nothing anywhere', async (t) => {
  const ok = { mode: 'api', provider: 'gemini', planModel: 'gemini-3.8-flash', scoutModel: 'gemini-3.8-flash', web: true, endpoint: 'https://generativelanguage.googleapis.com' };
  for (const route of [{ ...ok, provider: 'openai' }, { ...ok, endpoint: 'https://elsewhere.example' }, { ...ok, planModel: 'sonnet' }, { ...ok, mode: 'subscription' }, { mode: 'subscription', provider: 'claude', planModel: 'opus', scoutModel: 'gone' }, {}, 'broken']) {
    const p = programs(t), f = web(), before = (db) => { people(db); db.prepare("INSERT INTO run (id, person_id, occasion_id, route_json, outbound_json) VALUES (1, 1, 1, ?, '{}')").run(typeof route === 'string' ? route : JSON.stringify(route)); };
    await using({ env: { ...SUBS, ...APIS, ...p.env, AI_PROVIDER: 'claude' }, fetchImpl: f, before }, async (a) => { a.research.pump(); const r = await settled(a.db, 1); assert.deepEqual([r.status, r.error], ['failed', GONE.message]); assert.deepEqual([f.calls.length, p.touched(), spent(a)], [0, 0, 0]); });
  }
});

test('Settings: several and no default means a choice, not a guess; the choice counts at once', async (t) => {
  const p = programs(t), f = web(); await using({ env: { ...SUBS, ...APIS, ...p.env, AI_MODE: 'subscription' }, fetchImpl: f }, async (a) => {
    const page = (await a.go('/settings')).t; assert.match(page, PICK); assert.deepEqual(offered(page, 'route'), { all: ['', ...CLIS.map((x) => `subscription:${x}`), 'api:anthropic', 'api:openai', 'api:gemini', 'api:openai-compatible'], now: undefined }); assert.match(page, /<option value="" disabled selected>Pick a provider</);
    assert.match(page, /Billing is not tracked here/); assert.match(page, /guarded by MONTHLY_BUDGET_USD/); assert.match(page, />Pick a provider<\/span>/); assert.match(page, /data-route-models hidden>/); assert.deepEqual(offered(page, 'plan_model'), { all: [], now: undefined }); assert.ok(!/key-123/.test(page));
    assert.equal((await a.go('/search/1', { action: 'run' })).s, 503); assert.equal((await a.go('/search/1', { action: 'run', route: 'subscription:agy' })).s, 503); assert.match((await a.go('/search/1')).t, PICK); assert.deepEqual([f.calls.length, p.asked()], [0, 0]);
    for (const bad of [{ route: 'api:openai' }, { route: 'nonsense' }, { route: '__proto__' }, { route: '' }, { mode: 'subscription' }, { mode: 'api' }, { x: 1 }]) assert.equal((await a.go('/settings/ai-mode', bad)).s, 400, JSON.stringify(bad)); assert.equal(setting(a, 'ai_route'), undefined); // a mode alone does not say which one
    assert.equal((await a.go('/settings/ai-mode', { route: 'subscription:codex' })).to, '/settings?m=ai_route#ai'); assert.deepEqual([a.ai.status.key, setting(a, 'ai_route'), setting(a, 'ai_mode')], ['subscription:codex', 'subscription:codex', 'subscription']);
    const after = (await a.go('/settings')).t; assert.equal(offered(after, 'route').now, 'subscription:codex'); assert.deepEqual(offered(after, 'plan_model'), { all: ['gpt-6-astra', 'gpt-5.6-luna'], now: 'gpt-6-astra' }); assert.match(after, /type="hidden" name="models_for" value="subscription:codex"/);
    // Models belong to one provider: those of another one are refused, and then the provider stays as it was too.
    for (const bad of [{ route: 'subscription:codex', plan_model: 'opus' }, { route: 'api:openai', plan_model: 'gpt-6-luna' }, { route: 'subscription:claude', plan_model: 'opus', scout_model: 'gpt-6-astra' }, { route: '', plan_model: 'opus' }]) assert.equal((await a.go('/settings/ai', { models_for: bad.route, ...bad })).s, 400, JSON.stringify(bad)); assert.deepEqual([a.ai.status.key, setting(a, 'ai_plan_model:subscription:claude')], ['subscription:codex', undefined]);
    assert.equal((await a.go('/settings/ai', aiForm('subscription:claude', { plan_model: 'opus' }))).s, 303); assert.deepEqual([setting(a, 'ai_plan_model:subscription:claude'), a.ai.status.planModel, a.ai.status.key], ['opus', 'opus', 'subscription:claude']); await a.go('/settings/ai', aiForm('subscription:codex')); assert.deepEqual([a.ai.status.key, a.ai.route('subscription:claude').planModel], ['subscription:codex', 'opus']);
    assert.equal((await settled(a.db, idOf(await a.go('/search/1', { action: 'run' })))).provider, 'codex'); assert.deepEqual([p.ran(), f.calls.length, spent(a)], [[0, 0, 5], 0, 0]);
  });
});
test('a database from before: the saved mode picks the provider only while it is clear', async (t) => {
  const before = (db) => { people(db); db.exec("INSERT INTO setting (key, value) VALUES ('ai_mode', 'subscription'), ('ai_plan_model:subscription:claude', 'opus')"); };
  for (const [env, want] of [[{ AI_SUB_PROVIDER: 'claude', ...G }, 'subscription:claude'], [{ ...SUBS, AI_PROVIDER: 'claude' }, 'subscription:claude'], [SUBS, '']]) { const p = programs(t); await using({ env: { ...env, ...p.env }, before }, async (a) => {
    assert.deepEqual([a.ai.status.key, a.ai.status.state], [want, want ? 'ready' : 'unavailable']); if (want) { assert.equal(a.ai.status.planModel, 'opus'); return; }
    assert.equal((await a.go('/person/1/interview', { message: 'hi' })).s, 503); await a.go('/settings/ai-mode', { route: 'subscription:claude' }); assert.equal(a.ai.status.planModel, 'opus'); assert.equal((await a.go('/person/1/interview', { message: 'hi' })).s, 303); assert.deepEqual(p.ran(), [0, 1, 0]);
  }); }
});
test('Settings changed while searches wait or are in review: each one ends where it began', async (t) => {
  const p = programs(t), f = web(); await using({ env: { ...SUBS, ...APIS, ...p.env, AI_PROVIDER: 'claude' }, fetchImpl: f }, async (a) => {
    const review = await settled(a.db, idOf(await a.go('/search/1', { action: 'plan' }))); assert.equal(review.status, 'review', review.error); p.claude.play({ wait: true });
    const busy = idOf(await a.go('/search/2', { action: 'run' })); await until(() => p.claude.runs().length === 2); const queued = idOf(await a.go('/search/3', { action: 'run' })), kept = [review.id, busy, queued].map((id) => a.row('SELECT route_json FROM run WHERE id = ?', id).route_json);
    await a.go('/settings/ai', aiForm('subscription:claude', { plan_model: 'opus', scout_model: 'haiku' })); for (const route of ['subscription:codex', 'api:anthropic', 'subscription:agy']) await a.go('/settings/ai', aiForm(route));
    await a.go(`/run/${review.id}/scout`, { use_0: 'on', name_0: 'Light', look_for_0: 'lamps' }); p.claude.play({ wait: false });
    for (const [n, id] of [review.id, busy, queued].entries()) { const r = await settled(a.db, id); assert.deepEqual([r.status, r.provider, r.model, r.route_json], ['done', 'claude', 'sonnet', kept[n]], r.error); }
    assert.deepEqual([p.ran(), f.calls.length, spent(a), a.ai.status.key], [[0, 12, 0], 0, 0, 'subscription:agy']); assert.ok(p.claude.runs().every((c) => c.args[c.args.indexOf('--model') + 1] === 'sonnet'));
  });
});
test('another provider for one search: without scripts, checked, and Settings stay as they are', async (t) => {
  const p = programs(t), f = web(); await using({ env: { ...SUBS, ...G, ...p.env, AI_DEFAULT_ROUTE: 'subscription:claude' }, fetchImpl: f }, async (a) => {
    const page = (await a.go('/search/1')).t; assert.deepEqual(offered(page, 'route'), { all: ['subscription:agy', 'subscription:claude', 'subscription:codex', 'api:gemini'], now: 'subscription:claude' }); assert.match(page, /<optgroup label="Subscription"><option [^>]*>Antigravity CLI<[\s\S]*<optgroup label="API key or own server"><option [^>]*>Gemini API</); assert.match(page, /formmethod="get" name="exact" value="1" formnovalidate data-route-load>Load models for this provider</); assert.deepEqual(offered(page, 'plan_model'), { all: ['sonnet', 'opus', 'haiku'], now: 'sonnet' });
    const data = JSON.parse(/data-routes="([^"]*)"/.exec(page)[1].replaceAll('&quot;', '"')); assert.deepEqual(data.map((r) => Object.keys(r).join()), Array(4).fill('key,label,note,planModel,planEffort,scoutModel,scoutEffort,models')); assert.ok(!/key-123|googleapis/.test(page));
    // What a browser sends for the button: the new provider, and the models of the old one.
    await a.go('/settings/ai', aiForm('subscription:codex', { scout_model: 'gpt-5.6-luna' })); await a.go('/settings/ai', aiForm('subscription:claude')); const codex = (await a.go('/search/1?route=subscription:codex&plan_model=sonnet&scout_model=sonnet&vibe=luxury&tier=small&steer=quiet&exact=1')).t;
    assert.equal(offered(codex, 'route').now, 'subscription:codex'); assert.deepEqual([offered(codex, 'plan_model'), offered(codex, 'scout_model').now], [{ all: ['gpt-6-astra', 'gpt-5.6-luna'], now: 'gpt-6-astra' }, 'gpt-5.6-luna']); assert.match(codex, /<details open data-routes=/); for (const kept of ['value="luxury" checked', 'value="small" checked', 'value="quiet"']) assert.ok(codex.includes(kept), kept);
    assert.equal(offered((await a.go('/search/1?route=api:openai')).t, 'route').now, 'subscription:claude');
    for (const bad of [{ route: 'subscription:agy', plan_model: 'sonnet' }, { route: 'subscription:agy', plan_model: 'Gemini Neon (High)', scout_model: 'gpt-6-astra' }, { route: 'api:openai' }, { route: 'nonsense' }, { route: '__proto__' }, { route: '' }, { plan_model: 'Gemini Neon (High)' }]) assert.equal((await a.go('/search/1', { action: 'run', ...bad })).s, 400, JSON.stringify(bad)); assert.deepEqual([a.row('SELECT count(*) n FROM run').n, p.asked(), f.calls.length], [0, 0, 0]);
    const r = await settled(a.db, idOf(await a.go('/search/1', { action: 'run', route: 'subscription:agy', plan_model: 'Gemini Neon (High)', scout_model: 'Gemini Helium (High)' }))); assert.deepEqual(JSON.parse(r.route_json), { route: 'subscription:agy', mode: 'subscription', provider: 'agy', planModel: 'Gemini Neon (High)', planEffort: '', scoutModel: 'Gemini Helium (High)', scoutEffort: '', web: true, endpoint: '' }); assert.deepEqual([r.status, r.provider], ['done', 'agy'], r.error);
    assert.deepEqual([p.ran(), f.calls.length, spent(a), a.ai.status.key, setting(a, 'ai_route')], [[5, 0, 0], 0, 0, 'subscription:claude', 'subscription:claude']);
  });
  await using({ env: { ...G, ...LOCAL, AI_API_PROVIDERS: 'gemini,local', COMPATIBLE_MODEL: 'local-1', AI_PROVIDER: 'gemini' } }, async (a) => { assert.ok(!(await a.go('/search/1')).t.includes('Brainstorm only')); const own = (await a.go('/search/1?route=api:openai-compatible&exact=1')).t; assert.match(own, /Brainstorm only[\s\S]*local-1/); assert.match(own, /selected >OpenAI-compatible \/ local server<[\s\S]*<p data-route-note[^>]*>[^<]*No web search/); assert.ok(!own.includes('127.0.0.1:11434')); });
});
test('scheduled searches count open ones at the price of the provider they were started with', async () => {
  const secret = 'a-long-cron-secret', open = (provider, model) => JSON.stringify({ mode: 'api', provider, planModel: model, scoutModel: model, web: true });
  for (const [route, queued] of [[open('gemini', 'gemini-3.5-flash-lite'), 1], [open('anthropic', 'claude-opus-5-5'), 0]]) {
    const before = (db) => { db.exec("INSERT INTO person (id, name) VALUES (1, 'Anna Example')"); db.prepare("INSERT INTO occasion (id, person_id, kind, date, yearly) VALUES (1, 1, 'other', ?, 0), (2, 1, 'other', ?, 0)").run(addDays(today(), 5), addDays(today(), 90)); db.prepare("INSERT INTO run (person_id, occasion_id, status, route_json) VALUES (1, 2, 'review', ?)").run(route); };
    await using({ env: { ...APIS, AI_PROVIDER: 'gemini', MONTHLY_BUDGET_USD: '2', CRON_SECRET: secret }, fetchImpl: web(), before }, async (a) => { const r = (await a.go('/api/cron/upcoming', '{}', { origin: null, 'content-type': 'application/json', 'x-cron-secret': secret })).json(); assert.deepEqual([r.queued.length, r.skipped_for_budget], [queued, 1 - queued]); for (const id of r.queued) await settled(a.db, id); });
  }
});
