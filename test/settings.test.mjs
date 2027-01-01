// The AI provider card in Settings: what it lists, what can be picked, and that one Save means everything or nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createAi, readAiConfig } from '../src/ai.mjs';
import { stub } from './cli-stubs.mjs';
import { aiForm, fakeFetch, start, tempDir } from './helpers.mjs';

const CLIS = ['agy', 'claude', 'codex'], APIS = ['anthropic', 'openai', 'gemini', 'openai-compatible'], SEVEN = [...CLIS.map((p) => `subscription:${p}`), ...APIS.map((p) => `api:${p}`)];
const A = { ANTHROPIC_API_KEY: 'a-key-123' }, O = { OPENAI_API_KEY: 'o-key-123' }, G = { GEMINI_API_KEY: 'g-key-123' }, LOCAL = { AI_BASE_URL: 'http://127.0.0.1:9/v1', AI_API_KEY: 'c-key-123', AI_MODEL: 'local-1' };
const OUT = { agy: { auth: 'no json' }, claude: { auth: { loggedIn: false } }, codex: { auth: 'Not logged in', authExit: 1 } };
const sets = (list) => (db) => { for (const [k, v] of Object.entries(list)) db.prepare('INSERT INTO setting (key, value) VALUES (?, ?)').run(k, v); };
/** The app on stand-ins. out: the CLIs that are not signed in. nothing(): no question went anywhere. */
async function using(t, { env = {}, out = [], saved = {} }, fn) {
  const at = Object.fromEntries(CLIS.map((p) => [p, stub(tempDir(t), p, out.includes(p) ? OUT[p] : {})])), f = fakeFetch([]);
  const a = await start({ env: { ...Object.fromEntries(CLIS.map((p) => [`${p.toUpperCase()}_BIN`, at[p].bin])), ...env }, fetchImpl: f, before: sets(saved) });
  const settings = () => Object.fromEntries(a.rows("SELECT key, value FROM setting WHERE key LIKE 'ai_%' ORDER BY key").map((r) => [r.key, r.value]));
  const nothing = () => assert.deepEqual([f.calls.length, ...CLIS.map((p) => at[p].runs().filter((r) => !r.acp).length + at[p].got().filter((m) => m.method === 'session/prompt').length)], [0, 0, 0, 0]);
  try { await fn({ ...a, settings, nothing, page: async (path = '/settings') => { const r = await a.go(path); assert.equal(r.s, 200); return r.t; }, save: (b) => a.go('/settings/ai', b) }); } finally { a.stop(); }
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
