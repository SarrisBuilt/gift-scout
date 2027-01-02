// The AI provider card in Settings: what it lists, what can be picked, and that one Save means everything or nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { badApiModelName, createAi, readAiConfig } from '../src/ai.mjs';
import { openDb } from '../src/db.mjs';
import { createSpend } from '../src/pricing.mjs';
import { PICKS } from '../src/validate.mjs';
import { stub } from './cli-stubs.mjs';
import { aiForm, fakeFetch, gemini, reply, settled, start, tempDir, until } from './helpers.mjs';

const CLIS = ['agy', 'claude', 'codex'], APIS = ['anthropic', 'openai', 'gemini', 'openai-compatible'], SEVEN = [...CLIS.map((p) => `subscription:${p}`), ...APIS.map((p) => `api:${p}`)];
const A = { ANTHROPIC_API_KEY: 'a-key-123' }, O = { OPENAI_API_KEY: 'o-key-123' }, G = { GEMINI_API_KEY: 'g-key-123' }, LOCAL = { AI_BASE_URL: 'http://127.0.0.1:9/v1', AI_API_KEY: 'c-key-123', AI_MODEL: 'local-1' };
const OUT = { agy: { auth: 'no json' }, claude: { auth: { loggedIn: false } }, codex: { auth: 'Not logged in', authExit: 1 } };
const sets = (list) => (db) => { for (const [k, v] of Object.entries(list)) db.prepare('INSERT INTO setting (key, value) VALUES (?, ?)').run(k, v); };
/** The app on stand-ins. out: the CLIs that are not signed in. nothing(): no question went anywhere. */
async function using(t, { env = {}, out = [], saved = {}, answers = [] }, fn) {
  const at = Object.fromEntries(CLIS.map((p) => [p, stub(tempDir(t), p, out.includes(p) ? OUT[p] : {})])), f = fakeFetch(answers);
  const a = await start({ env: { ...Object.fromEntries(CLIS.map((p) => [`${p.toUpperCase()}_BIN`, at[p].bin])), ...env }, fetchImpl: f, before: sets(saved) });
  const settings = () => Object.fromEntries(a.rows("SELECT key, value FROM setting WHERE key LIKE 'ai_%' ORDER BY key").map((r) => [r.key, r.value]));
  const nothing = () => assert.deepEqual([f.calls.length, ...CLIS.map((p) => at[p].runs().filter((r) => !r.acp).length + at[p].got().filter((m) => m.method === 'session/prompt').length)], [0, 0, 0, 0]);
  try { await fn({ ...a, f, settings, nothing, page: async (path = '/settings') => { const r = await a.go(path); assert.equal(r.s, 200); return r.t; }, save: (b) => a.go('/settings/ai', b) }); } finally { a.stop(); }
}
const list = (page, name) => page.split(`name="${name}"`)[1].split('</select>')[0];
/** [key, text, can it be picked, is it picked] of every provider in the list. */
const options = (page) => [...list(page, 'route').matchAll(/<option value="([^"]+)" (selected)? (disabled)?>([^<]*)</g)].map(([, key, now, off, text]) => [key, text, !off, !!now]);
const picked = (page, name) => /<option value="([^"]*)" selected/.exec(list(page, name))?.[1];
const headline = (page) => /<h2 id="ai-title">AI provider<\/h2><span class="badge (\w*)">([^<]+)</.exec(page).slice(1);
/** What the list of APIs says, by name: [status, note]. */
const apiRows = (page) => [...page.split('API keys &amp; local servers')[1].split('</ul>')[0].matchAll(/<strong class="(\w*)">([^<]+)<\/strong> <span class="badge (\w*)">([^<]+)<\/span><\/span>(?:<p class="fine">([^<]*)<)?/g)].map(([, faint, name, tone, status, note = '']) => [name, status, note, faint, tone]);

test('the four APIs are always listed, in one order, with what .env has for each and never the key', async (t) => {
  const state = (env) => Object.fromEntries(createAi({ config: readAiConfig(env) }).providers.filter((p) => p.mode === 'api').map((p) => [p.provider, p.state])), all = (x, o = {}) => ({ anthropic: x, openai: x, gemini: x, 'openai-compatible': x, ...o });
  const every = { ...A, ...O, ...G, ...LOCAL, COMPATIBLE_MODEL: 'local-1', AI_MODEL: '' };
  for (const [env, want] of [
    [{}, all('not_set')], [G, all('not_set', { gemini: 'configured' })], [LOCAL, all('not_set', { 'openai-compatible': 'configured' })], [{ ...every, AI_API_PROVIDERS: APIS.join() }, all('configured')],
    [{ ...every, AI_PROVIDER: 'claude' }, all('excluded')], [{ ...every, AI_PROVIDER: 'openai' }, all('excluded', { openai: 'configured' })], [{ ...every, AI_API_PROVIDERS: 'gemini,anthropic' }, all('configured', { openai: 'excluded', 'openai-compatible': 'excluded' })],
    [{ ...every, AI_MODE: 'subscription' }, all('excluded')], [{ ...G, ...O, AI_MODE: 'subscription', AI_SUB_PROVIDER: 'codex' }, all('not_set', { gemini: 'excluded', openai: 'excluded' })], [{ ...G, ...O, AI_MODE: 'subscription', AI_API_PROVIDERS: 'gemini' }, all('not_set', { gemini: 'configured', openai: 'excluded' })],
    [{ ...G, ...O }, all('not_set', { gemini: 'invalid', openai: 'invalid' })], [{ AI_BASE_URL: 'http://127.0.0.1:9/v1' }, all('not_set', { 'openai-compatible': 'invalid' })], [{ GEMINI_API_KEY: '  ', AI_API_KEY: 'x' }, all('not_set')],
  ]) {
    assert.deepEqual(state(env), want, JSON.stringify(Object.keys(env))); const ai = createAi({ config: readAiConfig(env) });
    assert.deepEqual(ai.providers.map((p) => p.key), SEVEN); for (const p of ai.providers) assert.equal(ai.route(p.key) !== null, p.reason === '', p.key); assert.ok(!JSON.stringify(ai.providers).includes('key-123')); // what the list says and what can be used are the same
  }
  await using(t, { env: { ...G, ...O, AI_PROVIDER: 'gemini' } }, async (a) => {
    const page = await a.page(); assert.deepEqual(apiRows(page), [['Anthropic API', 'Not set', 'Set ANTHROPIC_API_KEY in .env', 'faint', ''], ['OpenAI API', 'Excluded', 'OPENAI_API_KEY is set, but AI_PROVIDER leaves it out. List it in AI_API_PROVIDERS to offer it.', 'faint', ''], ['Gemini API', 'Configured', '', '', 'ok'], ['OpenAI-compatible / local server', 'Not set', 'Set AI_BASE_URL and AI_MODEL in .env', 'faint', '']]);
    assert.ok(!page.includes('key-123')); assert.deepEqual(headline(page), ['ok', 'Configured']);
  });
  await using(t, { env: A }, async (a) => assert.deepEqual(apiRows(await a.page())[2].slice(0, 3), ['Gemini API', 'Not set', 'Set GEMINI_API_KEY in .env'])); await using(t, { env: G }, async (a) => assert.equal(apiRows(await a.page())[1][2], 'Set OPENAI_API_KEY in .env'));
});
test('the provider list always has all seven, and one that cannot be used is greyed and says why', async (t) => {
  await using(t, { env: { ...A, ...G, AI_PROVIDER: 'gemini' }, out: ['codex'], saved: { 'ai_sub_enabled:agy': '1' } }, async (a) => {
    const page = await a.page(); assert.deepEqual(options(page), [['subscription:agy', 'Antigravity CLI', true, false], ['subscription:claude', 'Claude CLI (off)', false, false], ['subscription:codex', 'Codex CLI (not connected)', false, false],
      ['api:anthropic', 'Anthropic API (excluded by .env)', false, false], ['api:openai', 'OpenAI API (not set in .env)', false, false], ['api:gemini', 'Gemini API', true, true], ['api:openai-compatible', 'OpenAI-compatible / local server (not set in .env)', false, false]]);
    assert.match(page, /<optgroup label="Subscription">[\s\S]*<optgroup label="API key or own server">/); assert.match(page, /<p data-route-note[^>]*>Billed to your own API key, guarded by MONTHLY_BUDGET_USD\. Web search is built in\.</); assert.equal(page.match(/action="\/settings\/ai"/g).length, 1); assert.ok(!page.includes('type="radio"'));
    const sent = JSON.parse(/data-routes="([^"]*)"/.exec(page)[1].replaceAll('&quot;', '"')); assert.deepEqual(sent.map((r) => r.key), ['subscription:agy', 'api:gemini']); assert.match(sent[0].note, /^Uses your plan through the Antigravity CLI, never an API key\. Billing is not tracked here\./); // the browser only gets what can be picked
  });
  await using(t, { env: LOCAL }, async (a) => assert.match(await a.page(), /<p data-route-note[^>]*>Runs on the server in AI_BASE_URL, which may bill you for it\. No web search/));
  // The badge on top, and whether there is anything to save.
  for (const [o, badge, off] of [[{}, ['', 'Off (optional)'], true], [{ env: { ...G, ...O } }, ['warn', 'Needs a fix'], true], [{ env: G, saved: { ai_route: 'subscription:claude' } }, ['warn', 'Pick a provider'], false], [{ env: { AI_PROVIDER: 'claude' } }, ['ok', 'Configured'], false], [{ env: { AI_PROVIDER: 'claude' }, out: ['claude'] }, ['warn', 'Pick a provider'], true]])
    await using(t, o, async (a) => { const page = await a.page(); assert.deepEqual(headline(page), badge); assert.equal(/data-route-save disabled>Save</.test(page), off, badge[1]); assert.equal(options(page).length, 7); assert.equal(page.match(/role="switch"/g).length, 3); assert.equal(apiRows(page).length, 4); });
});
test('one Save: provider, models and efforts together, or none of it', async (t) => {
  await using(t, { env: { ...G, MONTHLY_BUDGET_USD: '0' }, saved: { 'ai_sub_enabled:claude': '1' } }, async (a) => {
    const before = a.settings(), route = 'subscription:claude', good = { route, models_for: route, plan_model: 'opus', plan_effort: 'max', scout_model: 'haiku' };
    for (const bad of [{ scout_model: 'gone' }, { plan_effort: 'ultra' }, { scout_effort: 'low' }, { plan_model: 'gemini-3.8-flash' }]) { const r = await a.save({ ...good, ...bad }); assert.equal(r.s, 400); assert.match(r.t, /class="err" role="alert">Nothing was saved\. Pick a model/); assert.deepEqual(a.settings(), before); assert.equal(a.ai.status.key, 'api:gemini'); }
    assert.equal((await a.save(good)).to, '/settings?m=ai_saved#ai'); assert.deepEqual(a.settings(), { ...before, ai_mode: 'subscription', ai_route: route, 'ai_plan_model:subscription:claude': 'opus', 'ai_plan_effort:subscription:claude': 'max', 'ai_scout_model:subscription:claude': 'haiku' });
    const s = a.ai.status; assert.deepEqual([s.key, s.planModel, s.planEffort, s.scoutModel, s.scoutEffort], [route, 'opus', 'max', 'haiku', '']); const page = await a.page(); assert.deepEqual(['route', 'plan_model', 'plan_effort', 'scout_model'].map((n) => picked(page, n)), [route, 'opus', 'max', 'haiku']);
    // Without scripts: a look at the models of another provider saves nothing, and saving without that look takes the provider alone, with its own models.
    const now = a.settings(), look = await a.page('/settings?route=api%3Agemini&models_for=subscription%3Aclaude&plan_model=opus'); assert.deepEqual(['route', 'plan_model'].map((n) => picked(look, n)), ['api:gemini', 'gemini-3.5-flash-lite']); assert.match(look, /name="models_for" value="api:gemini"/); assert.match(look, /with no monthly limit set/); assert.deepEqual([a.settings(), a.ai.status.key], [now, route]);
    assert.equal((await a.save({ ...good, route: 'api:gemini' })).to, '/settings?m=ai_route#ai'); assert.deepEqual(a.settings(), { ...now, ai_mode: 'api', ai_route: 'api:gemini' }); assert.equal(a.ai.status.planModel, 'gemini-3.5-flash-lite'); for (const odd of ['subscription:codex', 'api:openai', 'nonsense']) assert.equal(picked(await a.page(`/settings?route=${odd}`), 'route'), 'api:gemini'); a.nothing();
  });
});
test('a page from before the one form cannot move the bill: its models are refused, and the provider in use stays', async (t) => {
  await using(t, { env: G, saved: { 'ai_sub_enabled:claude': '1' } }, async (a) => {
    const old = { route: 'api:gemini', plan_model: 'gemini-3.8-flash', plan_effort: 'high', scout_model: 'gemini-3.8-flash' }, refused = async () => { // what "Save models" sent while the API was the one in use
      const before = a.settings(); for (const body of [old, { ...old, route: 'subscription:claude', plan_model: 'opus', plan_effort: 'max', scout_model: 'opus' }, { mode: 'api', plan_model: 'gemini-3.8-flash' }, { plan_model: 'opus' }, { route: 'api:gemini' }, { route: 'subscription:claude', unified: '1' }]) {
        const r = await a.save(body); assert.equal(r.s, 400); assert.match(r.t, /class="err" role="alert">The page is out of date\. Reload Settings and try again\./); assert.match(r.t, /name="models_for"/); assert.deepEqual(a.settings(), before); // and what it shows is the current form
      }
      const json = await a.go('/settings/ai', JSON.stringify(old), { 'content-type': 'application/json', accept: 'application/json' }); assert.equal(json.s, 400); assert.match(json.json().error, /out of date/); assert.deepEqual(a.settings(), before);
    };
    assert.equal(a.ai.status.key, 'api:gemini'); await refused(); assert.equal((await a.save(aiForm('subscription:claude'))).s, 303); assert.equal(a.ai.status.key, 'subscription:claude');
    await refused(); assert.deepEqual([a.ai.status.key, a.settings().ai_route, a.settings()['ai_plan_model:api:gemini']], ['subscription:claude', 'subscription:claude', undefined]);
    await a.go('/settings/ai-subs', { provider: 'claude', enabled: '0' }); await refused(); assert.deepEqual([a.ai.status.state, a.settings().ai_route], ['unavailable', 'subscription:claude']); // paused stays paused
    // The old form for the provider alone was a choice, and still is one. It brings no models, whatever is sent along.
    assert.equal((await a.go('/settings/ai-mode', old)).to, '/settings?m=ai_route#ai'); assert.deepEqual([a.ai.status.key, a.settings()['ai_plan_model:api:gemini']], ['api:gemini', undefined]); a.nothing();
  });
});
test('a provider that is off, gone, left out or unheard of is refused by name, and nothing takes its place', async (t) => {
  for (const active of ['api:gemini', 'subscription:agy']) await using(t, { env: { ...A, ...G, AI_PROVIDER: 'gemini' }, out: ['codex'], saved: { 'ai_sub_enabled:agy': '1', 'ai_sub_enabled:codex': '1', ai_route: active, ai_mode: active.split(':')[0] } }, async (a) => {
    await a.page(); const before = a.settings();
    for (const [route, why] of [['subscription:claude', 'Claude CLI cannot be used: off.'], ['subscription:codex', 'Codex CLI cannot be used: not connected.'], ['api:anthropic', 'Anthropic API cannot be used: excluded by .env.'], ['api:openai', 'OpenAI API cannot be used: not set in .env.'], ['api:openai-compatible', 'OpenAI-compatible / local server cannot be used: not set in .env.'],
      ...['', 'claude', 'api:claude', '__proto__', '<b>x</b>'].map((x) => [x, 'Pick an AI provider that is set up and connected.'])]) for (const more of [{ models_for: route }, { models_for: route, plan_model: 'opus', scout_model: 'opus' }, { models_for: active, plan_model: a.ai.status.planModel }]) for (const path of ['/settings/ai', '/settings/ai-mode']) {
      const r = await a.go(path, { route, ...more }); assert.equal(r.s, 400, route); assert.ok(r.t.includes(`class="err" role="alert">${why} Nothing was saved.`), why); assert.ok(!r.t.includes('<b>x')); assert.deepEqual([a.settings(), a.ai.status.key], [before, active]);
    }
    assert.equal((await a.save({ models_for: active, plan_model: 'opus' })).s, 400); const json = await a.go('/settings/ai', '{"route":"api:openai","models_for":"api:openai"}', { 'content-type': 'application/json', accept: 'application/json' }); assert.deepEqual([json.s, /not set in \.env/.test(json.json().error)], [400, true]);
    // A tab from before the switch was turned off.
    assert.equal((await a.go('/settings/ai-subs', { provider: 'agy', enabled: '0' })).s, 303); assert.equal((await a.save(aiForm('subscription:agy'))).s, 400); assert.deepEqual([a.ai.status.state, a.settings().ai_route], [active === 'api:gemini' ? 'ready' : 'unavailable', active]); a.nothing();
  });
});
test('a switch that is on can be turned off whatever became of its CLI, also while .env has a mistake, and only then', async (t) => {
  for (const [who, env] of [...CLIS.map((who) => [who, {}]), ['claude', { ...G, ...O }], ['codex', { CODEX_EFFORT: 'nonsense' }]]) await using(t, { env, out: CLIS, saved: { [`ai_sub_enabled:${who}`]: '1' } }, async (a) => {
    const row = (page) => page.split(`name="provider" value="${who}"`)[1].split('</li>')[0], page = await a.page(); assert.match(row(page), />Not connected<[\s\S]*aria-checked="true" aria-label="Use [^"]+" aria-describedby="why-\w+" name="enabled" value="0" >/); assert.match(row(page), new RegExp(`id="why-${who}">[^<]{20,}<`));
    assert.equal((await a.go('/settings/ai-subs', { provider: who, enabled: '0' })).s, 303); assert.equal(a.settings()[`ai_sub_enabled:${who}`], '0'); assert.match(row(await a.page()), /aria-checked="false"[^>]*disabled>/); const again = await a.go('/settings/ai-subs', { provider: who, enabled: '1' }); assert.equal(again.s, 400); assert.match(again.t, /cannot be turned on because it is not connected/); assert.equal(a.settings()[`ai_sub_enabled:${who}`], '0'); a.nothing();
  });
});
test('one look: sentence case, the shared tokens in both themes, and nothing loaded from elsewhere', () => {
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8'), [dark, light] = [':root,[data-theme="dark"]{', '\n[data-theme="light"]{'].map((s) => css.split(s)[1].split('\n}')[0]), names = (block) => [...block.matchAll(/(--[\w-]+):/g)].map((m) => m[1]);
  assert.ok(!/Bebas|uppercase|url\(["']?https?:|@import/i.test(css)); assert.match(dark, /--bg-0:oklch\(0\.145 0\.006 285\)/); assert.match(light, /--accent:oklch\(0\.50 0\.15 144\.5\)/); assert.deepEqual(names(dark).filter((n) => !['--sans', '--mono'].includes(n)), names(light));
  for (const [, used] of css.matchAll(/var\((--[\w-]+)\)/g)) assert.ok(names(dark).includes(used), used);
});

const OPEN = { ...G, ...O, ...A, ...LOCAL, AI_MODEL: '', COMPATIBLE_MODEL: 'local-1', AI_API_PROVIDERS: APIS.join(), AI_DEFAULT_ROUTE: 'api:gemini' };
const change = (a, action, provider, model, more = {}) => a.go('/settings/ai-models', { action, provider, model, ...more }), added = (a, provider) => JSON.parse(a.settings()[`ai_api_models:${provider}`] ?? '[]');
/** The block with the added models that the page shows, or null: [provider, models]. All the others are there for app.js, hidden. */
const shown = (page) => { const open = page.split('<section data-models-of="').slice(1).map((x) => x.split('</section>')[0]).filter((x) => !/^[^>]* hidden>/.test(x)); assert.ok(open.length < 2); return open.length ? [open[0].split('"')[0], [...open[0].matchAll(/aria-label="Remove ([^"]+)"/g)].map((m) => m[1])] : null; };
const ANSWERS = [['You plan', { angles: [1, 2, 3, 4].map((n) => ({ name: `Angle ${n}`, look_for: `thing ${n}`, where: '' })) }], ['You are a gift scout', { finds: [{ title: 'Brass lamp', url: 'https://shop.com/p/1', shop: 'Shop', price: 20, why: 'w', unusual: '', arrives_in_time: 'unknown', delivery_evidence: '' }] }], ['You choose', { picks: [{ id: 0, why: 'Fits', unusual: '', watch_out: '' }] }], ['You help', { message: 'And sizes?', done: false, updates: {}, suggested_past_gifts: [] }]];
const answer = (system) => ANSWERS.find(([s]) => system.startsWith(s))[1], PERSON = "INSERT INTO person (id, name, budget_max) VALUES (1, 'Anna Example', 100); INSERT INTO occasion (id, person_id, kind) VALUES (1, 1, 'christmas'), (2, 1, 'valentines')";
const asGemini = ({ body }) => gemini(answer(body.systemInstruction.parts[0].text)), modelIn = (c) => /\/v1beta\/models\/([^/:?#]+):generateContent$/.exec(c.url)[1];

test('model IDs from a form: what each API may get, and for Gemini one plain part of an address', async () => {
  for (const p of APIS) {
    for (const good of ['gemini-2.5-pro', 'gpt-5.4', 'a', 'A_b.c-1', 'x'.repeat(120)]) assert.equal(badApiModelName(p, good), false, `${p} ${good}`);
    for (const bad of ['', ' ', 'a b', ' a', 'a\n', 'a\tb', 'a\u00a0b', 'a\u0000b', 'a\u0007', 'a\u0085b', '-a', '--model', '..', 'a/../b', 'a..b', 'a?b', 'a#b', 'a%2Fb', 'a%3Ab', '%2e%2e', 'x'.repeat(121), null, undefined, 7, {}, ['a']]) assert.equal(badApiModelName(p, bad), true, `${p} ${JSON.stringify(bad)}`);
    for (const own of ['anthropic/claude-opus-4-6', 'llama3.2-vision:11b', 'meta/llama-3:free']) assert.equal(badApiModelName(p, own), p === 'gemini', `${p} ${own}`);
  }
  for (const bad of ['.', 'models/x', 'x:generateContent', 'a\\b', 'a@b', 'a&b', 'mod\u00e9l', '<b>']) assert.equal(badApiModelName('gemini', bad), true, bad);
  // .env takes more than a form does. What cannot be part of the address is still never sent.
  const q = { kind: 'plan', name: 'picks', system: 'SYS', user: 'USER', schema: PICKS, maxTokens: 1000, timeoutMs: 5000 };
  for (const [name, sent] of [['gemini-9.9_x', true], ['..', false], ['.', false], ['a/b', false], ['a%2Fb', false], ['a%3Ab', false], ['a:b', false], ['a\\b', false], ['a?b', false]]) {
    const db = openDb(':memory:'), f = fakeFetch(() => gemini({ picks: [] })), ai = createAi({ config: readAiConfig({ ...G, GEMINI_MODEL: name }), spend: createSpend(db), fetchImpl: f });
    if (sent) { await ai.ask(q); assert.equal(f.calls[0].url, `https://generativelanguage.googleapis.com/v1beta/models/${name}:generateContent`); } else await assert.rejects(ai.ask(q), { code: 'not_configured', message: /nothing was sent/ });
    assert.deepEqual([f.calls.length, db.prepare('SELECT count(*) n FROM spend').get().n], sent ? [1, 1] : [0, 0], name);
  }
});
test('a model added in Settings: kept, picked, used, and counted at the high price', async (t) => {
  let kept; const id = 'gemini-2.5-pro';
  await using(t, { env: G }, async (a) => {
    assert.deepEqual(shown(await a.page()), ['api:gemini', []]); const r = await change(a, 'add', 'gemini', `  ${id} `); assert.deepEqual([r.s, r.to], [303, '/settings?route=api%3Agemini&m=ai_model_added#models']);
    assert.match(await a.page(r.to.split('#')[0]), /role="status">Model added\./); assert.deepEqual(added(a, 'gemini'), [id]); assert.deepEqual(a.ai.status.models.at(-1), { id, label: id, efforts: ['default'], defaultEffort: 'default', source: 'settings' });
    assert.equal((await a.save(aiForm('api:gemini', { plan_model: id, plan_effort: 'high', scout_model: id }))).s, 400); // no effort that nobody vouched for
    assert.equal((await a.save(aiForm('api:gemini', { plan_model: id, plan_effort: 'default', scout_model: id, scout_effort: 'default' }))).s, 303); kept = a.settings(); a.nothing();
  });
  await using(t, { env: G, saved: kept, answers: asGemini }, async (a) => { // after a restart
    const page = await a.page(); assert.deepEqual([shown(page), picked(page, 'plan_model'), picked(page, 'scout_model')], [['api:gemini', [id]], id, id]); a.db.exec(PERSON);
    const r = await settled(a.db, Number(/\d+$/.exec((await a.go('/search/1', { action: 'run' })).to)[0])); assert.deepEqual([r.status, r.model], ['done', id], r.error); assert.equal((await a.go('/person/1/interview', { message: 'likes tea' })).s, 303);
    assert.equal(a.f.calls.length, 7); assert.ok(a.f.calls.every((c) => modelIn(c) === id && !('thinkingConfig' in c.body.generationConfig)));
    for (const s of a.rows("SELECT * FROM spend WHERE kind <> 'scout'")) { assert.equal(s.model, id); assert.ok(s.est_usd > (s.kind === 'profile' ? 0.15 : 0.3)); assert.ok(Math.abs(s.actual_usd - 0.02) < 1e-9); } // 1000 in at $10 and 200 out at $50 a million
  });
  // The guard: a high estimate stops it early, and 0 turns it off.
  for (const [MONTHLY_BUDGET_USD, s, n] of [['0.1', 429, 0], ['0', 303, 1]]) await using(t, { env: { ...G, MONTHLY_BUDGET_USD }, saved: kept, answers: asGemini }, async (a) => { a.db.exec(PERSON); assert.equal((await a.go('/person/1/interview', { message: 'hi' })).s, s); assert.equal(a.f.calls.length, n); });
  const chat = ({ body }) => reply({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(answer(body.messages[0].content)) } }], usage: { prompt_tokens: 1000, completion_tokens: 200 } });
  await using(t, { env: LOCAL, answers: chat }, async (a) => {
    a.db.exec(PERSON); for (const m of ['llama3.2-vision:11b', 'meta/llama-3:free']) assert.equal((await change(a, 'add', 'openai-compatible', m)).s, 303); const m = a.ai.status.models.find((x) => x.id === 'meta/llama-3:free'); assert.deepEqual([m.efforts, m.defaultEffort], [['default', 'low', 'medium', 'high', 'xhigh'], 'default']);
    await a.save(aiForm('api:openai-compatible', { plan_model: m.id, scout_model: 'llama3.2-vision:11b', plan_effort: 'default', scout_effort: 'low' })); await a.go('/person/1/interview', { message: 'hi' }); assert.deepEqual([a.f.calls[0].body.model, 'reasoning_effort' in a.f.calls[0].body], [m.id, false]); assert.match(await a.page(), /MONTHLY_BUDGET_USD=0<\/code> turns the guard off/);
  });
});
test('efforts of an added model: the ones we know, else those from .env, and never on a CLI', async (t) => {
  await using(t, { env: { ...OPEN, GEMINI_CUSTOM_EFFORTS: 'low,high' }, saved: { 'ai_sub_enabled:claude': '1', 'ai_api_models:claude': '["custom-x"]', 'ai_api_models:openai': '["gpt-5.4"]', 'ai_api_models:gemini': '["gemini-2.5-pro"]', 'ai_api_models:anthropic': '["claude-opus-4-6"]' } }, async (a) => {
    await a.page(); const of = (key) => a.ai.route(key).models.filter((m) => m.source === 'settings').map((m) => [m.id, m.efforts.join()]);
    assert.deepEqual(['api:gemini', 'api:openai', 'api:anthropic', 'api:openai-compatible', 'subscription:claude'].map(of), [[['gemini-2.5-pro', 'default,low,high']], [['gpt-5.4', 'default']], [['claude-opus-4-6', 'default']], [], []]); assert.ok(!JSON.stringify(a.ai.route('subscription:claude').models).includes('custom-x'));
  });
  // Only what is a model name counts, whatever else got in there.
  for (const [text, want] of [['not json', []], ['null', []], ['{"a":"b"}', []], ['"gemini-x"', []], ['[1,null,"","-x","a b","a/b","..",["y"],"ok","ok","gemini-3.8-flash"]', ['ok']]]) await using(t, { env: G, saved: { 'ai_api_models:gemini': text } }, async (a) => { assert.deepEqual(a.ai.status.models.filter((m) => m.source === 'settings').map((m) => m.id), want, text); assert.equal(a.ai.ready, true); assert.equal((await change(a, 'add', 'gemini', 'new-1')).s, 303); assert.ok(added(a, 'gemini').includes('new-1')); });
});
test('room for 50 models: one that is there already is fine, the next is not, and built-in and .env ones come first', async (t) => {
  const many = (n, x = 'm') => Array.from({ length: n }, (_, i) => `${x}${i}`);
  await using(t, { env: { ...G, GEMINI_MODELS: many(40).join() }, saved: { 'ai_api_models:gemini': JSON.stringify(many(7, 's')) } }, async (a) => {
    const n = () => a.ai.status.models.length; assert.equal(n(), 49); assert.equal((await change(a, 'add', 'gemini', 's7')).s, 303); assert.equal(n(), 50); const full = a.settings();
    for (const there of ['gemini-3.8-flash', 'm3', 's0', 's7']) { assert.equal((await change(a, 'add', 'gemini', there)).s, 303, there); assert.deepEqual(a.settings(), full); } const no = await change(a, 'add', 'gemini', 's8'); assert.equal(no.s, 400); assert.match(no.t, /role="alert">The list is full: 50 models/); assert.deepEqual(a.settings(), full);
    for (const fixed of ['gemini-3.8-flash', 'm3']) { const r = await change(a, 'remove', 'gemini', fixed); assert.equal(r.s, 400); assert.match(r.t, /built in or comes from \.env/); } assert.deepEqual(a.settings(), full); assert.equal((await change(a, 'remove', 'gemini', 's0')).s, 303); assert.equal((await change(a, 'add', 'gemini', 's8')).s, 303);
  });
  // .env has grown since: its models win the names and the room. A picked one that no longer fits pauses the AI.
  await using(t, { env: { ...G, GEMINI_MODELS: [...many(46), 's0'].join() }, saved: { 'ai_api_models:gemini': '["s0","s1","s2","gemini-3.8-flash"]', 'ai_plan_model:api:gemini': 's2' } }, async (a) => {
    const { models, state, error } = a.ai.status; assert.equal(models.length, 50); assert.deepEqual(models.filter((m) => m.source === 'settings').map((m) => m.id), ['s1']); assert.deepEqual(['s0', 'gemini-3.8-flash'].map((id) => models.find((m) => m.id === id).source), ['env', 'catalog']); assert.deepEqual([state, /saved for planning is no longer on offer/.test(error)], ['unavailable', true]);
    assert.equal((await change(a, 'remove', 'gemini', 's0')).s, 400); assert.equal((await change(a, 'add', 'gemini', 's2')).s, 400); assert.equal((await change(a, 'remove', 'gemini', 's2')).s, 303);
  });
});
test('an added model the limit leaves no room for is still listed, says why, and can be removed', async (t) => {
  const env = { ...OPEN, GEMINI_MODELS: [...Array.from({ length: 47 }, (_, i) => `m${i}`), 'now-env'].join() }, why = 'Currently unavailable: the 50-model limit is full.', saved = { ai_route: 'api:gemini', 'ai_api_models:gemini': '["now-env","gemini-3.8-flash","mine","other"]', 'ai_api_models:openai': '["gpt-5.4"]', 'ai_plan_model:api:gemini': 'mine', 'ai_scout_model:api:gemini': 'm1' };
  const inScript = (page, key) => JSON.parse(/data-routes="([^"]*)"/.exec(page)[1].replaceAll('&quot;', '"')).find((r) => r.key === key).removable, block = (page, key) => page.split(`<section data-models-of="${key}"`)[1].split('</section>')[0];
  await using(t, { env, saved }, async (a) => {
    const paused = (page) => { assert.deepEqual([a.ai.status.models.length, a.ai.status.state, a.ai.status.planModel, a.ai.status.scoutModel], [50, 'unavailable', '', 'm1']); assert.deepEqual(headline(page), ['warn', 'Pick a model']); assert.equal(picked(page, 'plan_model'), ''); assert.ok(!list(page, 'plan_model').includes('"mine"')); };
    const before = a.settings(), page = await a.page(); paused(page); assert.ok(a.ai.status.models.every((m) => m.source !== 'settings'));
    assert.deepEqual(shown(page), ['api:gemini', ['mine', 'other']]); assert.equal(block(page, 'api:gemini').split(why).length - 1, 2); assert.deepEqual(inScript(page, 'api:gemini'), [{ id: 'mine', fits: false }, { id: 'other', fits: false }]);
    assert.ok(!block(page, 'api:openai').includes(why)); assert.deepEqual(inScript(page, 'api:openai'), [{ id: 'gpt-5.4', fits: true }]); // there is room for this one
    const row = block(page, 'api:gemini').split('<li>').find((x) => x.includes('value="mine"')), fields = Object.fromEntries([...row.matchAll(/type="hidden" name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]])); assert.ok(row.includes('action="/settings/ai-models"') && row.includes(why)); assert.deepEqual(fields, { provider: 'gemini', action: 'remove', model: 'mine' });
    const r = await a.go('/settings/ai-models', fields); assert.deepEqual([r.s, r.to], [303, '/settings?route=api%3Agemini&m=ai_model_removed#models']); assert.deepEqual(a.settings(), { ...before, 'ai_api_models:gemini': '["now-env","gemini-3.8-flash","other"]' });
    const after = await a.page(r.to.split('#')[0]); paused(after); assert.deepEqual(shown(after), ['api:gemini', ['other']]); assert.deepEqual(inScript(after, 'api:gemini'), [{ id: 'other', fits: false }]); a.nothing();
  });
});
test('adding and removing: only for an API in use, only whole requests, and a refusal changes nothing', async (t) => {
  await using(t, { env: { ...G, ...O, AI_PROVIDER: 'gemini' }, saved: { 'ai_sub_enabled:claude': '1', 'ai_api_models:gemini': '["mine"]' } }, async (a) => {
    await a.page(); const before = a.settings(), ok = { provider: 'gemini', action: 'add', model: 'new-1' };
    for (const [body, why] of [...CLIS.map((provider) => [{ ...ok, provider }, /Pick an API provider/]), [{ ...ok, provider: 'openai' }, /OpenAI API cannot be used: excluded by \.env/], [{ ...ok, provider: 'anthropic' }, /Anthropic API cannot be used: not set in \.env/], [{ ...ok, provider: '__proto__' }, /Pick an API/], [{ ...ok, provider: '' }, /Pick an API/], [{ action: 'add', model: 'x' }, /Pick an API/], [{ ...ok, route: 'subscription:claude' }, /Pick an API/], [{ ...ok, route: 'api:openai' }, /Pick an API/],
      [{ ...ok, action: 'drop' }, /Pick an API/], [{ provider: 'gemini', model: 'x' }, /Pick an API/], [{ provider: 'gemini', action: 'add' }, /not a model ID/], ...['', ' ', '<b>x</b>', 'a/b', '..', 'a%2Fb', '-x', 'x'.repeat(121)].map((model) => [{ ...ok, model }, /not a model ID Gemini API can use/]), [{ ...ok, action: 'remove', model: 'never-there' }, /not in the list any more/], [{ ...ok, action: 'remove', model: 'gemini-3.8-flash' }, /built in/]]) {
      const r = await a.go('/settings/ai-models', body); assert.equal(r.s, 400, JSON.stringify(body)); assert.match(r.t, why); assert.match(r.t, /Nothing was changed\./); assert.ok(!r.t.includes('<b>x') && !r.t.includes('&lt;b&gt;x')); assert.deepEqual(a.settings(), before);
    }
    const json = { 'content-type': 'application/json', accept: 'application/json' }, no = await a.go('/settings/ai-models', '{"provider":"gemini","action":"add","model":["x"]}', json); assert.deepEqual([no.s, /not a model ID/.test(no.json().error)], [400, true]); assert.equal((await a.go('/settings/ai-models', ok, { origin: 'https://evil.com' })).s, 403); assert.equal((await a.go('/settings/ai-models')).s, 404); assert.deepEqual(a.settings(), before);
    assert.equal((await a.go('/settings/ai-models', { route: 'api:gemini', action: 'add', model: 'by-route' })).s, 303); assert.deepEqual(added(a, 'gemini'), ['mine', 'by-route']); a.nothing();
  });
  await using(t, { env: { ...G, ...O } }, async (a) => { assert.match((await change(a, 'add', 'gemini', 'x')).t, /Gemini API cannot be used: needs a fix in \.env/); assert.deepEqual(a.settings(), {}); });
  await using(t, { env: { ...G, APP_PASSWORD: 'long-enough-1' } }, async (a) => { assert.equal((await change(a, 'add', 'gemini', 'x')).to, '/login'); assert.deepEqual(a.settings(), {}); });
});
test('the block for added models goes with the provider on the page, and is not there for a CLI', async (t) => {
  await using(t, { env: OPEN, saved: { 'ai_sub_enabled:claude': '1', 'ai_api_models:openai': '["gpt-5.4"]' } }, async (a) => {
    const page = await a.page(), blocks = [...page.matchAll(/data-models-of="([^"]+)"/g)].map((m) => m[1]); assert.deepEqual(blocks, APIS.map((p) => `api:${p}`)); assert.deepEqual(shown(page), ['api:gemini', []]); assert.deepEqual(shown(await a.page('/settings?route=api%3Aopenai')), ['api:openai', ['gpt-5.4']]); assert.equal(shown(await a.page('/settings?route=subscription%3Aclaude')), null);
    for (const example of ['gemini-2.5-pro', 'gpt-5.4', 'claude-opus-4-6', 'llama3.2-vision:11b']) assert.ok(page.includes(`maxlength="120" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="${example}"`), example); assert.ok(page.indexOf('<div id="models">') > page.indexOf('data-route-save')); assert.match(page, /not your bill\./);
    const r = await change(a, 'add', 'openai', 'a b'); assert.equal(r.s, 400); assert.deepEqual(shown(r.t), ['api:openai', ['gpt-5.4']]); assert.equal(picked(r.t, 'route'), 'api:openai'); // a refusal stays with the provider it was about
    await a.save(aiForm('subscription:claude')); assert.equal(shown(await a.page()), null);
  });
  await using(t, {}, async (a) => assert.equal(shown(await a.page()), null));
});
test('a picked model that is removed stops everything that would use it, until another one is picked', async (t) => {
  const own = { 'ai_api_models:gemini': '["mine","other"]' }, pick = (plan, scout) => ({ ...own, 'ai_plan_model:api:gemini': plan, 'ai_scout_model:api:gemini': scout });
  for (const [plan, scout, what] of [['mine', 'gemini-3.8-flash', 'planning'], ['gemini-3.8-flash', 'mine', 'searching'], ['mine', 'mine', 'planning and searching']]) await using(t, { env: G, saved: pick(plan, scout), answers: asGemini }, async (a) => {
    a.db.exec(PERSON); assert.equal(a.ai.ready, true); const r = await change(a, 'remove', 'gemini', 'mine'); assert.equal(r.to, '/settings?route=api%3Agemini&m=ai_model_removed#models'); assert.deepEqual(a.settings(), { ...pick(plan, scout), 'ai_api_models:gemini': '["other"]' });
    const page = await a.page(); assert.ok(page.includes(`The model saved for ${what} is no longer on offer for Gemini API, so nothing is sent.`)); assert.deepEqual(headline(page), ['warn', 'Pick a model']); assert.deepEqual([picked(page, 'route'), picked(page, 'plan_model'), picked(page, 'scout_model')], ['api:gemini', plan === 'mine' ? '' : plan, scout === 'mine' ? '' : scout]); assert.match(page, /<option value="" selected disabled>Pick a model</);
    for (const [path, body] of [['/person/1/interview', { message: 'hi' }], ['/search/1', { action: 'run' }], ['/search/1', { action: 'plan', plan_model: 'other', scout_model: 'other' }]]) assert.equal((await a.go(path, body)).s, 503, path); assert.match((await a.go('/search/1')).t, /AI is paused/); assert.ok(a.research.queueUpcoming(365).note); assert.equal(a.row('SELECT count(*) n FROM run').n, 0); a.nothing();
    assert.equal((await a.save(aiForm('api:gemini', { plan_effort: 'default' }))).s, 400); assert.equal((await a.save(aiForm('api:gemini', { plan_model: 'mine', scout_model: 'other' }))).s, 400);
    assert.equal((await a.save(aiForm('api:gemini', { plan_model: 'other', scout_model: 'other' }))).s, 303); assert.equal((await a.go('/person/1/interview', { message: 'hi' })).s, 303); assert.equal(modelIn(a.f.calls[0]), 'other');
  });
  // Picked for another provider: that one cannot be used for a search, and its list says so.
  await using(t, { env: OPEN, saved: { 'ai_plan_model:api:openai': 'gone' } }, async (a) => { a.db.exec(PERSON); assert.equal(a.ai.ready, true); assert.equal((await a.go('/search/1', { action: 'run', route: 'api:openai' })).s, 400); const page = (await a.go('/search/1?route=api%3Aopenai')).t; assert.equal(picked(page, 'plan_model'), ''); assert.equal(picked((await a.go('/search/1?route=api%3Aopenai&plan_model=gpt-6.2-sol')).t, 'plan_model'), 'gpt-6.2-sol'); a.nothing(); });
});
test('a model that is removed while a search runs or waits: nothing more is sent to it, nor to another one', async (t) => {
  const saved = { 'ai_api_models:gemini': '["mine"]', 'ai_plan_model:api:gemini': 'mine', 'ai_scout_model:api:gemini': 'mine' }, good = { plan_model: 'gemini-3.8-flash', scout_model: 'gemini-3.8-flash' }, idOf = (r) => Number(/\d+$/.exec(r.to)[0]), sent = (a) => [a.f.calls.length, a.row('SELECT count(*) n FROM spend').n];
  let open; const shut = new Promise((r) => { open = r; });
  await using(t, { env: G, saved, answers: async (c) => { await shut; return asGemini(c); } }, async (a) => {
    a.db.exec(PERSON); const one = idOf(await a.go('/search/1', { action: 'run' })); await until(() => a.f.calls.length === 1); const two = idOf(await a.go('/search/2', { action: 'run' })); // the first waits for its plan, the second for its turn
    assert.equal((await change(a, 'remove', 'gemini', 'mine')).s, 303); assert.equal((await a.save(aiForm('api:gemini', good))).s, 303); assert.equal(a.ai.ready, true); open();
    const [x, y] = [await settled(a.db, one), await settled(a.db, two)]; assert.deepEqual([x.status, y.status], ['failed', 'failed']); assert.match(x.error, /no longer on offer for Gemini API, so nothing was sent/); assert.match(y.error, /no longer configured/); assert.deepEqual(sent(a), [1, 1]);
  });
  await using(t, { env: G, saved, answers: asGemini }, async (a) => { // approved after the removal
    a.db.exec(PERSON); const id = idOf(await a.go('/search/1', { action: 'plan' })); assert.equal((await settled(a.db, id)).status, 'review'); await change(a, 'remove', 'gemini', 'mine'); await a.save(aiForm('api:gemini', good));
    await a.go(`/run/${id}/scout`, { use_0: 'on', name_0: 'A', look_for_0: 'b' }); assert.equal((await settled(a.db, id)).status, 'failed'); assert.deepEqual(sent(a), [1, 1]);
    for (const bad of [{ plan_model: 'mine' }, { scout_model: 'never-added' }]) assert.equal((await a.go('/search/2', { action: 'run', ...bad })).s, 400); assert.equal((await a.save(aiForm('api:gemini', { plan_model: 'never-added' }))).s, 400); assert.deepEqual(sent(a), [1, 1]);
  });
  // Between two requests of one question, and with a route that was taken before the removal.
  const db = openDb(':memory:'); let list = '["mine"]'; const f = fakeFetch(() => { list = '[]'; return reply({ error: { message: 'response schema is unsupported with tools' } }, 400); }), ai = createAi({ config: readAiConfig(G), spend: createSpend(db), fetchImpl: f, savedModels: () => list, savedModel: () => 'mine' }), route = ai.status;
  const ask = () => ai.ask({ kind: 'scout', name: 'picks', system: 'SYS', user: 'USER', schema: PICKS, web: true, maxTokens: 1000, timeoutMs: 5000, route }); for (let i = 0; i < 2; i++) { await assert.rejects(ask(), { code: 'not_configured', message: /no longer on offer/ }); assert.equal(f.calls.length, 1); }
});
test('the default is paused: a search that names another provider runs there, and one that names none does not run', async (t) => {
  const openai = () => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(next()) }] }], usage: { input_tokens: 1000, output_tokens: 200 } }); let asked; const next = () => answer(asked);
  const saved = { ai_route: 'api:gemini', 'ai_api_models:gemini': '["mine"]', 'ai_plan_model:api:gemini': 'mine' }, off = (page) => [...page.matchAll(/name="action" value="\w+" (disabled)?>/g)].map((m) => !!m[1]);
  await using(t, { env: { ...G, ...O, AI_API_PROVIDERS: 'gemini,openai', AI_PROVIDER: 'gemini' }, saved, answers: ({ body }) => { asked = body.instructions; return openai(); } }, async (a) => {
    a.db.exec(PERSON); assert.equal(a.ai.ready, true); await change(a, 'remove', 'gemini', 'mine'); assert.deepEqual([a.ai.status.state, a.ai.route('api:openai').state], ['unavailable', 'ready']);
    const page = (await a.go('/search/1')).t; assert.match(page, /Your default AI is paused<\/strong><p>The model saved for planning is no longer on offer for Gemini API[\s\S]*pick another provider below/); assert.match(page, /<details open data-routes/); assert.deepEqual([off(page), options(page).map(([key, , can]) => [key, can])], [[false, false], [['api:openai', true], ['api:gemini', true]]]);
    const other = (await a.go('/search/1?route=api%3Aopenai')).t; assert.ok(!/is paused/.test(other)); assert.deepEqual([picked(other, 'route'), picked(other, 'plan_model'), off(other)], ['api:openai', 'gpt-6-luna', [false, false]]);
    // The default, left alone or as the form sends it: refused, and nobody takes its place.
    assert.equal((await a.go('/search/1', { action: 'run' })).s, 503); const same = await a.go('/search/1', { action: 'run', route: 'api:gemini', scout_model: 'gemini-3.5-flash-lite' }); assert.equal(same.s, 400); assert.match(same.t, /saved for planning is no longer on offer/); for (const route of ['', 'nonsense', 'api:anthropic', 'subscription:claude']) assert.equal((await a.go('/search/1', { action: 'run', route })).s, 400, route);
    assert.throws(() => a.research.start(1, 1), { code: 'not_configured' }); assert.ok(a.research.queueUpcoming(365).note); assert.equal(a.row('SELECT count(*) n FROM run').n, 0); a.nothing();
    const run = await settled(a.db, Number(/\d+$/.exec((await a.go('/search/1', { action: 'run', route: 'api:openai', plan_model: 'gpt-6-luna', scout_model: 'gpt-6-luna' })).to)[0])); assert.deepEqual([run.status, run.provider, run.model], ['done', 'openai', 'gpt-6-luna'], run.error);
    assert.ok(a.f.calls.length && a.f.calls.every((c) => c.url === 'https://api.openai.com/v1/responses')); assert.deepEqual([a.ai.status.state, a.settings().ai_route], ['unavailable', 'api:gemini']); // for that search only
  });
  // A default that is not even there, next to the one provider that is: the page still has the list to pick it from.
  await using(t, { env: O, out: ['claude'], saved: { ai_route: 'subscription:claude', 'ai_sub_enabled:claude': '1' } }, async (a) => {
    a.db.exec(PERSON); const page = (await a.go('/search/1')).t; assert.match(page, /Your default AI is paused/); assert.match(page, /<select name="route" required data-route-select><option value="" disabled selected>Pick a provider</); assert.deepEqual([options(page).map(([key]) => key), off(page)], [['api:openai'], [false, false]]); assert.equal((await a.go('/search/1', { action: 'run' })).s, 503); a.nothing();
  });
  await using(t, { env: G, saved }, async (a) => { a.db.exec(PERSON); await change(a, 'remove', 'gemini', 'mine'); const page = (await a.go('/search/1')).t; assert.match(page, /AI is paused/); assert.deepEqual(off(page), [true, true]); }); // nobody else to ask
  await using(t, {}, async (a) => { a.db.exec(PERSON); const page = (await a.go('/search/1')).t; assert.match(page, /AI is not set up yet/); assert.deepEqual(off(page), [true, true]); });
});
test('a search page that loses the server says so from the second missed answer on, until one comes through', async () => {
  const code = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'), from = code.indexOf('function watch(box) {'), el = () => ({ children: [], remove() { this.in = false; } }), parts = {}, seen = { reloads: 0 }; let tick, next;
  const box = { dataset: { run: '7' }, querySelector: (s) => (parts[s] ??= el()), prepend: (x) => { x.in = true; seen.lost = x; } }, run = { status: 'running', label: 'Searching', log: [], angles: [] };
  new Function('box', 'document', 'setTimeout', 'fetch', 'location', `${code.slice(from)}\nwatch(box);`)(box, { createElement: el }, (fn) => { tick = fn; }, async () => next(), { reload: () => { seen.reloads++; } });
  const go = async (answer) => { next = answer; await tick(); return !!seen.lost?.in; }, down = () => { throw new TypeError('fetch failed'); }, broken = () => reply('<html>', 502), fine = () => reply(run);
  assert.deepEqual([await go(fine), await go(down), await go(fine), await go(broken)], [false, false, false, false]); assert.equal(await go(down), true); assert.deepEqual([seen.lost.textContent, seen.lost.role], ['Connection lost. Retrying...', 'alert']);
  assert.deepEqual([await go(broken), await go(fine), await go(down), seen.reloads], [true, false, false, 0]); await go(() => reply({}, 401)); assert.equal(seen.reloads, 1);
});
