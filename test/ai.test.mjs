import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { createAi, parseJson, readAiConfig } from '../src/ai.mjs';
import { actualUsd, createSpend, estimateUsd } from '../src/pricing.mjs';
import { PICKS } from '../src/validate.mjs';
import { openDb } from '../src/db.mjs';
import { stub } from './cli-stubs.mjs';
import { fakeFetch, gemini, reply, tempDir } from './helpers.mjs';

const GOOD = { picks: [{ id: 0, why: 'w', unusual: '', watch_out: '' }] }, TEXT = JSON.stringify(GOOD);
const KEYS = { gemini: { GEMINI_API_KEY: 'g-key-123' }, openai: { OPENAI_API_KEY: 'o-key-123' }, anthropic: { ANTHROPIC_API_KEY: 'a-key-123' }, compatible: { AI_BASE_URL: 'http://127.0.0.1:11434/v1/', AI_MODEL: 'local-1', AI_API_KEY: 'c-key-123' } };
function setup(env, answers, budgetUsd = 10) {
  const db = openDb(':memory:'), spend = createSpend(db, { budgetUsd }), fetchImpl = fakeFetch(answers), ai = createAi({ config: readAiConfig(env), spend, fetchImpl });
  return { db, spend, ai, calls: fetchImpl.calls, rows: () => db.prepare('SELECT * FROM spend ORDER BY id').all(),
    ask: (o = {}) => ai.ask({ kind: 'plan', name: 'picks', system: 'SYS', user: 'USER', schema: PICKS, maxTokens: 1000, timeoutMs: 5000, ...o }) };
}
const openai = (text, o = {}) => ({ status: 'completed', output: [{ type: 'reasoning' }, { type: 'web_search_call', action: { type: 'search' } }, { type: 'web_search_call', action: { type: 'open_page' } }, { type: 'message', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 1000, output_tokens: 200 }, ...o });
const claude = (content, stop_reason = 'end_turn') => ({ stop_reason, content: typeof content === 'string' ? [{ type: 'text', text: content }] : content, usage: { input_tokens: 1000, output_tokens: 200, server_tool_use: { web_search_requests: 2 } } });
const chat = (content, o = {}) => ({ choices: [{ finish_reason: 'stop', message: { content }, ...o }], usage: { prompt_tokens: 1000, completion_tokens: 200 } });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

test('settings: one provider, picked on purpose, and no key in any message', () => {
  assert.equal(readAiConfig({}).state, 'disabled');
  assert.equal(readAiConfig({ AI_API_KEY: 'x' }).state, 'disabled');
  const g = readAiConfig(KEYS.gemini).api; assert.deepEqual([g.provider, g.planModel, g.scoutModel, g.web], ['gemini', 'gemini-3.5-flash-lite', 'gemini-3.5-flash-lite', true]);
  assert.deepEqual([readAiConfig(KEYS.openai).api.planModel, readAiConfig(KEYS.anthropic).api.planModel, readAiConfig(KEYS.anthropic).api.scoutModel], ['gpt-6-luna', 'claude-sonnet-4-6', 'claude-haiku-4-5']);
  const m = readAiConfig({ ...KEYS.anthropic, AI_MODEL: 'all', AI_SCOUT_MODEL: 'scout' }).api; assert.deepEqual([m.planModel, m.scoutModel], ['all', 'scout']);
  const two = { ...KEYS.gemini, ...KEYS.openai };
  assert.match(readAiConfig(two).error, /More than one AI provider.*gemini, openai/); assert.equal(readAiConfig({ ...KEYS.gemini, AI_BASE_URL: 'http://x/v1' }).state, 'invalid');
  assert.equal(readAiConfig({ ...two, AI_PROVIDER: 'openai' }).api.apiKey, 'o-key-123');
  for (const [env, re] of [[{ AI_PROVIDER: 'sk-pasted' }, /not a known provider/], [{ AI_PROVIDER: 'openai', ...KEYS.gemini }, /OPENAI_API_KEY is empty/], [{ ...KEYS.compatible, AI_MODEL: '' }, /AI_MODEL/], [{ ...KEYS.compatible, AI_OUTPUT_MODE: 'yaml' }, /AI_OUTPUT_MODE/],
    ...['http://h/v1?', 'http://h/v1#', 'http://u:p@h/v1', 'ftp://h', 'h:11434', 'http://h/v1/chat/completions'].map((AI_BASE_URL) => [{ AI_BASE_URL, AI_MODEL: 'm' }, /AI_BASE_URL/])]) {
    const c = readAiConfig(env); assert.equal(c.state, 'invalid', JSON.stringify(env)); assert.match(c.error, re); assert.ok(!/pasted|u:p|key-123/.test(c.error));
  }
  const c = readAiConfig({ ...KEYS.compatible, OPENAI_API_KEY: 'o', AI_PROVIDER: 'openai-compatible' }).api; assert.deepEqual([c.baseUrl, c.apiKey, c.web], ['http://127.0.0.1:11434/v1', 'c-key-123', false]);
});
test('no provider, or two: refused before anything is sent', async () => {
  for (const env of [{}, { ...KEYS.gemini, ...KEYS.openai }]) { const s = setup(env, []); await assert.rejects(s.ask(), { code: 'not_configured' }); assert.equal(s.calls.length, 0); assert.equal(s.rows().length, 0); assert.equal(s.ai.ready, false); }
});
const invalid = (env, re) => { const c = readAiConfig(env); assert.equal(c.state, 'invalid', JSON.stringify(env)); assert.match(c.error, re); assert.ok(!/pasted|key-123/.test(c.error), c.error); assert.deepEqual([c.api, c.subscription], [null, null]); };
test('settings: a subscription CLI alone, by name or alias, and no key is ever in use next to it', () => {
  for (const [asked, provider, label, model, n] of [['agy', 'agy', 'Antigravity CLI', 'Gemini Helium (High)', 5], ['Antigravity', 'agy', 'Antigravity CLI', 'Gemini Helium (High)', 5], ['claude', 'claude', 'Claude CLI', 'sonnet', 3], ['claude-cli', 'claude', 'Claude CLI', 'sonnet', 3], ['codex', 'codex', 'Codex CLI', 'gpt-6-astra', 2], ['codex-cli', 'codex', 'Codex CLI', 'gpt-6-astra', 2]]) {
    const c = readAiConfig({ AI_PROVIDER: asked, ...KEYS.gemini, ...KEYS.openai }), s = c.subscription; assert.deepEqual([c.state, c.defaultMode, c.api, s.provider, s.label, s.bin, s.planModel, s.scoutModel, s.models.length, s.web], ['ready', 'subscription', null, provider, label, provider, model, model, n, true]); assert.deepEqual(c.secrets, ['g-key-123', 'o-key-123']);
  }
  for (const asked of ['compatible', 'local', 'OpenAI-Compatible']) assert.equal(readAiConfig({ ...KEYS.compatible, AI_PROVIDER: asked }).api.provider, 'openai-compatible');
  invalid({ AI_PROVIDER: 'codex', AI_SUB_PROVIDER: 'agy' }, /AI_PROVIDER is codex, but AI_SUB_PROVIDER asks for agy/); invalid({ AI_PROVIDER: 'codex', CLAUDE_CLI_ENABLED: '1' }, /CLAUDE_CLI_ENABLED=1 asks for claude/); invalid({ AI_PROVIDER: 'codex', ...KEYS.gemini, AI_MODE: 'api' }, /AI_MODE is api, but AI_PROVIDER names/);
  assert.equal(readAiConfig({ AI_PROVIDER: 'claude', AI_SUB_PROVIDER: 'claude', CLAUDE_CLI_ENABLED: '1' }).state, 'ready'); assert.equal(readAiConfig({ AGY_BIN: 'agy', CODEX_BIN: 'codex' }).state, 'disabled'); // installed is not asked for
  assert.equal(readAiConfig({ AI_PROVIDER: 'toString' }).state, 'invalid');
});
test('settings: an API and a subscription CLI next to each other', () => {
  for (const sub of ['agy', 'claude', 'codex']) for (const [api, keys] of [['gemini', KEYS.gemini], ['openai', KEYS.openai], ['anthropic', KEYS.anthropic], ['openai-compatible', KEYS.compatible]]) for (const AI_PROVIDER of ['', api]) {
    const c = readAiConfig({ ...keys, AI_PROVIDER, AI_SUB_PROVIDER: sub }); assert.deepEqual([c.state, c.defaultMode, c.api.provider, c.subscription.provider], ['ready', 'api', api, sub]); assert.equal(readAiConfig({ ...keys, AI_SUB_PROVIDER: sub, AI_MODE: 'Subscription' }).defaultMode, 'subscription');
  }
  assert.deepEqual([readAiConfig({ AI_SUB_PROVIDER: 'codex' }).defaultMode, readAiConfig({ AI_SUB_PROVIDER: 'codex' }).api], ['subscription', null]);
  invalid({ ...KEYS.gemini, ...KEYS.openai, AI_SUB_PROVIDER: 'agy' }, /More than one AI provider/); for (const bad of ['gemini', 'sk-pasted']) invalid({ ...KEYS.gemini, AI_SUB_PROVIDER: bad }, /AI_SUB_PROVIDER in \.env is not a known/);
  const asks = readAiConfig({ ...KEYS.gemini, AI_MODE: 'subscription' }); assert.deepEqual([asks.state, asks.defaultRoute, asks.apis, asks.keyed, asks.leftOutBy], ['disabled', '', {}, ['gemini'], 'AI_MODE']); assert.match(asks.needsSub, /no subscription is turned on.*in Settings\.$/); const named = readAiConfig({ ...KEYS.gemini, AI_API_PROVIDERS: 'gemini', AI_MODE: 'subscription' }); assert.deepEqual([named.state, named.defaultRoute, Object.keys(named.apis)], ['ready', '', ['gemini']]); assert.match(named.needsSub, /or pick another provider there/); invalid({ AI_SUB_PROVIDER: 'agy', AI_MODE: 'api' }, /no AI provider key/); invalid({ ...KEYS.gemini, AI_MODE: 'sk-pasted' }, /AI_MODE/); // never silently bills the API key
});
test('settings: CLAUDE_CLI_ENABLED=1 from earlier versions means what it always did', () => {
  const old = { CLAUDE_CLI_ENABLED: '1' };
  for (const v of ['', '0', 'true', 'yes']) assert.equal(readAiConfig({ CLAUDE_CLI_ENABLED: v, CLAUDE_BIN: 'x' }).state, 'disabled', v);
  const only = readAiConfig(old); assert.deepEqual([only.state, only.defaultMode, only.api], ['ready', 'subscription', null]); const { bin, planModel, scoutModel, effort } = only.subscription; assert.deepEqual([bin, planModel, scoutModel, effort], ['claude', 'sonnet', 'sonnet', '']);
  const both = readAiConfig({ ...old, ...KEYS.gemini, AI_MODEL: 'for-the-api', CLAUDE_BIN: '/opt/claude', CLAUDE_PLAN_MODEL: 'opus', CLAUDE_SCOUT_MODEL: 'haiku', CLAUDE_EFFORT: 'High' }), s = both.subscription; assert.deepEqual([both.defaultMode, both.api.planModel, s.provider, s.bin, s.planModel, s.scoutModel, s.effort], ['api', 'for-the-api', 'claude', '/opt/claude', 'opus', 'haiku', 'high']);
  invalid({ ...old, AI_SUB_PROVIDER: 'codex' }, /CLAUDE_CLI_ENABLED=1/); invalid({ ...old, AI_MODE: 'api' }, /AI_MODE/); invalid({ ...old, CLAUDE_EFFORT: 'sk-pasted' }, /CLAUDE_EFFORT/); invalid({ ...old, CLAUDE_PLAN_MODEL: '--sk-pasted' }, /CLAUDE_PLAN_MODEL/);
});
test('settings: which model setting counts, what is on offer, and what no model or program may be called', () => {
  const api = (env) => { const { planModel, scoutModel, models } = readAiConfig({ ...KEYS.gemini, ...env }).api; return [planModel, scoutModel, models]; }, sub = (env) => { const { planModel, scoutModel, models } = readAiConfig(env).subscription; return [planModel, scoutModel, models]; };
  assert.deepEqual(api({ AI_MODELS: 'x, y,,x', AI_SUB_MODEL: 'no' }), ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite', ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'x', 'y']]); assert.deepEqual(api({ AI_MODEL: 'm', AI_PLAN_MODEL: 'p' }), ['p', 'm', ['p', 'm', 'gemini-3.5-flash-lite', 'gemini-3.8-flash']]);
  assert.deepEqual(readAiConfig(KEYS.anthropic).api.models, ['claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6']);
  assert.deepEqual(sub({ AI_PROVIDER: 'codex', AI_MODEL: 'm', AI_SCOUT_MODEL: 's', AI_MODELS: 'x' }), ['m', 's', ['m', 's', 'gpt-6-astra', 'gpt-5.6-luna', 'x']]); // on its own, the general settings are for it
  assert.deepEqual(sub({ ...KEYS.gemini, AI_SUB_PROVIDER: 'codex', AI_MODEL: 'm', AI_MODELS: 'x', AI_SUB_SCOUT_MODEL: 's', AI_SUB_MODELS: 'z' }), ['gpt-6-astra', 's', ['gpt-6-astra', 's', 'gpt-5.6-luna', 'z']]); // next to an API, they are not
  assert.deepEqual(sub({ AI_SUB_PROVIDER: 'claude', CLAUDE_PLAN_MODEL: 'opus', CLAUDE_SCOUT_MODEL: 'haiku', AI_SUB_PLAN_MODEL: 'fable' }).slice(0, 2), ['fable', 'haiku']);
  const c = readAiConfig({ ...KEYS.compatible, AI_MODEL: '', AI_PLAN_MODEL: 'p', AI_SCOUT_MODEL: 's' }).api; assert.deepEqual(c.models, ['p', 's']); invalid({ ...KEYS.compatible, AI_MODEL: '', AI_PLAN_MODEL: 'p' }, /AI_MODEL/);
  const many = (n) => Array.from({ length: n }, (_, i) => `m${i}`).join(); assert.equal(api({ AI_MODELS: many(48) })[2].length, 50); invalid({ ...KEYS.gemini, AI_MODELS: many(49) }, /50 models/); invalid({ AI_SUB_PROVIDER: 'claude', AI_SUB_MODELS: many(48) }, /50 models/);
  for (const bad of ['x'.repeat(121), 'a\u0007b']) for (const k of ['AI_MODEL', 'AI_PLAN_MODEL', 'AI_SCOUT_MODEL', 'AI_MODELS']) invalid({ ...KEYS.gemini, [k]: bad }, new RegExp(`${k} in`));
  for (const k of ['AI_SUB_MODEL', 'AI_SUB_PLAN_MODEL', 'AI_SUB_SCOUT_MODEL', 'AI_SUB_MODELS']) { invalid({ AI_SUB_PROVIDER: 'codex', [k]: '-pasted' }, new RegExp(`${k} in`)); invalid({ AI_SUB_PROVIDER: 'agy', [k]: 'Orchestrator (Neon)' }, /Orchestrator/); }
  for (const [p, k] of [['agy', 'AGY_BIN'], ['claude', 'CLAUDE_BIN'], ['codex', 'CODEX_BIN']]) { for (const bad of ['./pasted', 'a/pasted', '-pasted', 'pasted; id', 'my pasted', '$(pasted)', '\\\\server\\pasted', 'C:pasted']) invalid({ AI_PROVIDER: p, [k]: bad }, new RegExp(k)); assert.equal(readAiConfig({ AI_PROVIDER: p, [k]: '/opt/tool-1.2' }).subscription.bin, '/opt/tool-1.2'); }
  const agy = (env) => readAiConfig({ AI_PROVIDER: 'agy', ...env }).subscription; assert.deepEqual([agy().quotaReserve, agy({ AGY_QUOTA_RESERVE: '0' }).quotaReserve, agy({ AGY_REQUIRE_TIER: 'pro' }).requireTier], [0.03, 0, 'pro']); for (const bad of ['-1', '1', 'pasted']) invalid({ AI_PROVIDER: 'agy', AGY_QUOTA_RESERVE: bad }, /AGY_QUOTA_RESERVE/); invalid({ AI_PROVIDER: 'agy', AGY_REQUIRE_TIER: 'x'.repeat(121) }, /AGY_REQUIRE_TIER/);
});
test('no key reaches a page', () => { for (const env of Object.values(KEYS)) assert.ok(!JSON.stringify(setup(env, []).ai.status).includes('key-123')); });

test('gemini: search and schema in one request, sources come along', async () => {
  const s = setup(KEYS.gemini, [gemini(GOOD, { groundingMetadata: { webSearchQueries: ['q'], groundingChunks: [{ web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/x', title: 'shop.com' } }, {}] } }), gemini(GOOD)]);
  const r = await s.ask({ kind: 'scout', web: true }); assert.deepEqual(r.data, GOOD); assert.deepEqual(r.sources, [{ url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/x', title: 'shop.com' }]);
  const c = s.calls[0]; assert.equal(c.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
  assert.deepEqual(c.body.tools, [{ google_search: {} }]); assert.equal(c.body.generationConfig.responseMimeType, 'application/json'); assert.equal(c.body.generationConfig.maxOutputTokens, 1000); assert.ok(c.body.generationConfig.responseJsonSchema.properties.picks);
  assert.deepEqual([c.headers['x-goog-api-key'], c.init.redirect, c.init.method], ['g-key-123', 'error', 'POST']); assert.ok(!c.url.includes('key'));
  await s.ask(); assert.equal(s.calls[1].body.tools, undefined);
});
test('gemini: a model that refuses search with a schema is asked once more without it', async () => {
  const no = () => reply({ error: { code: 400, status: 'INVALID_ARGUMENT', message: "Tool use with a response mime type: 'application/json' is unsupported" } }, 400);
  const s = setup(KEYS.gemini, [no(), gemini(`\`\`\`json\n${TEXT}\n\`\`\``)]);
  assert.deepEqual((await s.ask({ web: true })).data, GOOD);
  assert.equal(s.calls.length, 2); assert.equal(s.calls[1].body.generationConfig.responseJsonSchema, undefined); assert.equal(s.calls[1].body.generationConfig.responseMimeType, undefined);
  assert.deepEqual(s.calls[1].body.tools, [{ google_search: {} }]); assert.match(s.calls[1].body.systemInstruction.parts[0].text, /JSON schema/); assert.equal(s.rows().length, 2); // each request is counted
  const twice = setup(KEYS.gemini, [no(), no()]); await assert.rejects(twice.ask({ web: true }), /unsupported/); assert.equal(twice.calls.length, 2);
  const other = setup(KEYS.gemini, [reply({ error: { message: 'The prompt is too long' } }, 400)]); await assert.rejects(other.ask({ web: true }), /too long/); assert.equal(other.calls.length, 1);
  const plain = setup(KEYS.gemini, [no()]); await assert.rejects(plain.ask()); assert.equal(plain.calls.length, 1); // no search, no second try
});
test('gemini: blocked, cut off, thoughts left out', async () => {
  await assert.rejects(setup(KEYS.gemini, [{ promptFeedback: { blockReason: 'SAFETY' } }]).ask(), /declined/);
  await assert.rejects(setup(KEYS.gemini, [{ candidates: [{ finishReason: 'SAFETY' }] }]).ask(), /declined/);
  await assert.rejects(setup(KEYS.gemini, [{ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{' }] } }] }]).ask(), /ran out of room/);
  assert.deepEqual((await setup(KEYS.gemini, [{ candidates: [{ content: { parts: [{ text: 'hmm', thought: true }, { text: TEXT }] } }] }]).ask()).data, GOOD);
});

test('openai: responses API, web search, refusal and incomplete', async () => {
  const s = setup(KEYS.openai, [openai(TEXT), openai(TEXT)]); assert.deepEqual((await s.ask({ web: true })).data, GOOD);
  const { url, body, headers } = s.calls[0]; assert.equal(url, 'https://api.openai.com/v1/responses'); assert.equal(headers.authorization, 'Bearer o-key-123');
  assert.deepEqual([body.model, body.instructions, body.input, body.max_output_tokens, body.tools, body.store], ['gpt-6-luna', 'SYS', 'USER', 1000, [{ type: 'web_search' }], false]);
  assert.deepEqual([body.text.format.type, body.text.format.name, body.text.format.strict], ['json_schema', 'picks', true]); assert.equal(body.text.format.schema.additionalProperties, false);
  near(s.rows()[0].actual_usd, (1000 * 0.10 + 200 * 0.50) / 1e6 + 0.010); // opening a page is not a billed search
  await s.ask(); assert.equal(s.calls[1].body.tools, undefined);
  await assert.rejects(setup(KEYS.openai, [openai('', { output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] })]).ask(), /declined/);
  await assert.rejects(setup(KEYS.openai, [openai('{', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })]).ask(), /ran out of room/);
  await assert.rejects(setup(KEYS.openai, [openai('', { status: 'incomplete', incomplete_details: { reason: 'content_filter' } })]).ask(), /declined/);
});

test('anthropic: schema without limits, search tool, and a paused turn carried on', async () => {
  const paused = [{ type: 'text', text: 'Looking' }, { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'q' } }];
  const s = setup(KEYS.anthropic, [claude(paused, 'pause_turn'), claude(paused, 'pause_turn'), claude([{ type: 'text', text: 'Here you go: ' }, { type: 'web_search_tool_result' }, { type: 'text', text: TEXT }])]);
  assert.deepEqual((await s.ask({ kind: 'scout', web: true })).data, GOOD); assert.equal(s.calls.length, 3); assert.equal(s.rows().length, 3); assert.equal(new Set(s.rows().map((r) => r.call_id)).size, 3);
  const { url, body, headers } = s.calls[0]; assert.equal(url, 'https://api.anthropic.com/v1/messages'); assert.deepEqual([headers['x-api-key'], headers['anthropic-version'], body.model, body.max_tokens], ['a-key-123', '2023-06-01', 'claude-haiku-4-5', 1000]);
  assert.deepEqual(body.tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }]); assert.equal(body.output_config.format.type, 'json_schema');
  assert.ok(!/minimum|maximum|minLength|maxLength|minItems|maxItems/.test(JSON.stringify(body.output_config)));
  assert.deepEqual(s.calls[2].body.messages, [{ role: 'user', content: 'USER' }, { role: 'assistant', content: paused }, { role: 'assistant', content: paused }]);
  near(s.rows()[2].actual_usd, (1000 * 1 + 200 * 5) / 1e6 + 0.02);
  const forever = setup(KEYS.anthropic, () => claude(paused, 'pause_turn')); await assert.rejects(forever.ask({ web: true }), /without finishing/); assert.equal(forever.calls.length, 4);
  await assert.rejects(setup(KEYS.anthropic, [claude('', 'refusal')]).ask(), /declined/); await assert.rejects(setup(KEYS.anthropic, [claude('{', 'max_tokens')]).ask(), /ran out of room/);
});
test('anthropic: the limit also stops a paused turn half way', async () => {
  const est = estimateUsd({ provider: 'anthropic', model: 'claude-haiku-4-5', chars: 900, maxTokens: 1000, web: true });
  const s = setup(KEYS.anthropic, () => ({ ...claude([], 'pause_turn'), usage: undefined }), est * 1.5);
  await assert.rejects(s.ask({ kind: 'scout', web: true }), { code: 'budget' }); assert.equal(s.calls.length, 1);
});

test('compatible server: falls back from schema to plain JSON, never pretends to browse', async () => {
  const no = () => reply({ error: { message: "'response_format.type' must be 'json_object' or 'text'" } }, 400);
  const s = setup(KEYS.compatible, [no(), chat(TEXT)]); assert.deepEqual((await s.ask({ web: true })).data, GOOD);
  assert.equal(s.calls[0].url, 'http://127.0.0.1:11434/v1/chat/completions'); assert.equal(s.calls[0].headers.authorization, 'Bearer c-key-123');
  assert.deepEqual(s.calls.map((c) => c.body.response_format.type), ['json_schema', 'json_object']); assert.ok(s.calls.every((c) => c.body.tools === undefined)); assert.equal(s.ai.status.web, false);
  const both = setup(KEYS.compatible, [no(), no()]); await assert.rejects(both.ask(), /AI_OUTPUT_MODE=prompt/); assert.equal(both.calls.length, 2);
  const p = setup({ ...KEYS.compatible, AI_OUTPUT_MODE: 'prompt', AI_API_KEY: '' }, [chat(`Sure!\n${TEXT}`)]); assert.deepEqual((await p.ask()).data, GOOD); assert.equal(p.calls[0].body.response_format, undefined); assert.equal(p.calls[0].headers.authorization, undefined);
  const missing = setup(KEYS.compatible, [reply({ error: 'model not found' }, 404)]); await assert.rejects(missing.ask(), /Check AI_BASE_URL/); assert.equal(missing.calls.length, 1);
  await assert.rejects(setup(KEYS.compatible, [chat('{', { finish_reason: 'length' })]).ask(), /ran out of room/);
});

test('errors never show a key', async () => {
  const leak = 'bad key a-key-123 Bearer abc.def sk-ant-xyz AIzaSyFoo';
  for (const a of [reply({ error: { message: leak } }, 401), Object.assign(new TypeError('fetch failed a-key-123'), { cause: { message: leak } })]) {
    const e = await setup({ ...KEYS.anthropic, AI_PROVIDER: 'anthropic', OPENAI_API_KEY: 'other-secret' }, [a]).ask().catch((x) => x);
    const everything = `${e.message} ${e.stack} ${JSON.stringify(e)} ${JSON.stringify(Object.getOwnPropertyNames(e).map((k) => String(e[k])))}`; // as a logger might print it
    assert.ok(!/key-123|abc\.def|sk-ant|AIza/.test(everything), everything); assert.deepEqual(Object.keys(e).filter((k) => !['code', 'formatRefused'].includes(k)), []); assert.match(e.message, /\[hidden\]/);
  }
});
test('a reply that is too large is given up on, whatever length it claims, and its reservation stays', async () => {
  const MB = 1024 * 1024, body = (mb, seen) => new ReadableStream({ pull(c) { if (seen.sent >= mb) return c.close(); seen.sent++; c.enqueue(new Uint8Array(MB).fill(32)); }, cancel() { seen.cancelled = true; } });
  for (const headers of [{}, { 'content-length': '10' }, { 'content-length': String(500 * MB) }]) {
    const seen = { sent: 0 }, a = setup(KEYS.compatible, [new Response(body(500, seen), { headers })]); await assert.rejects(a.ask(), { code: 'provider', message: /sent a reply that is too large/ });
    assert.ok(seen.cancelled && seen.sent <= 6, String(seen.sent)); assert.deepEqual([a.calls.length, a.rows().length, a.rows()[0].actual_usd], [1, 1, null]); // not asked again in another format
  }
  const fits = JSON.stringify(chat(TEXT)); for (const text of [fits.padEnd(4 * MB), `\ufeff${fits}`]) assert.deepEqual((await setup(KEYS.compatible, [reply(text)]).ask()).data, GOOD); // up to the limit, and with a byte order mark as before
  await assert.rejects(setup(KEYS.compatible, [reply(fits.padEnd(4 * MB + 1))]).ask(), /too large/); await assert.rejects(setup(KEYS.compatible, [new Response(null, { status: 502 })]).ask(), /HTTP 502/);
});
test('every answer is checked here, whatever the provider promised', async () => {
  for (const [text, re] of [['not json', /not valid JSON/], ['', /empty answer/], ['{"picks":[{"id":"0"}]}', /wrong shape/], ['[]', /wrong shape/]]) await assert.rejects(setup(KEYS.gemini, [gemini(text)]).ask(), re);
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 }); assert.deepEqual(parseJson('Found it: {"a":{"b":2}} done'), { a: { b: 2 } }); assert.equal(parseJson('{'), undefined);
  await assert.rejects(setup(KEYS.gemini, [reply('<html>502</html>', 502)]).ask(), /HTTP 502/); await assert.rejects(setup(KEYS.gemini, [reply('hello')]).ask(), /not JSON/);
});
test('a stop or a deadline ends the question', async () => {
  const hang = ({ init }) => new Promise((_, no) => init.signal.addEventListener('abort', () => no(init.signal.reason)));
  const ctl = new AbortController(), s = setup(KEYS.gemini, hang), p = s.ask({ signal: ctl.signal }); setTimeout(() => ctl.abort(), 10);
  await assert.rejects(p, { code: 'stopped' }); assert.equal(s.rows()[0].actual_usd, null);
  const keep = setTimeout(() => {}, 1000); await assert.rejects(setup(KEYS.gemini, hang).ask({ timeoutMs: 20 }), /took too long/); clearTimeout(keep);
  const before = setup(KEYS.gemini, []); await assert.rejects(before.ask({ signal: AbortSignal.abort() }), { code: 'stopped' }); assert.equal(before.rows().length, 0);
});

test('both ways set up: a saved choice counts at once, a question keeps the route it was given, and a stale choice stops its provider', async (t) => {
  const db = openDb(':memory:'), rows = () => db.prepare('SELECT count(*) n FROM spend').get().n, fetchImpl = fakeFetch(() => gemini(GOOD)), cli = stub(tempDir(t), 'claude', { answers: [['SYS', GOOD]] }), saved = {}, asked = [];
  const ai = createAi({ config: readAiConfig({ ...KEYS.gemini, AI_SUB_PROVIDER: 'claude', CLAUDE_BIN: cli.bin }), spend: createSpend(db, { budgetUsd: 10 }), dataDir: tempDir(t), fetchImpl, savedMode: () => saved.mode ?? null, savedModel: (...of) => { asked.push(of.join(':')); return saved[of.join(':')] ?? null; } });
  const ask = (o) => ai.ask({ kind: 'plan', name: 'picks', system: 'SYS', user: 'USER', schema: PICKS, maxTokens: 1000, timeoutMs: 5000, ...o }), seen = () => [fetchImpl.calls.length, cli.runs().length, rows()], route = ai.status;
  assert.deepEqual(Object.keys(ai.modes), ['subscription', 'api']); assert.deepEqual([route.mode, route.provider, route.planModel, route.scoutModel, route.web], ['api', 'gemini', 'gemini-3.5-flash-lite', 'gemini-3.5-flash-lite', true]); assert.ok(Object.isFrozen(route) && Object.isFrozen(route.models)); await ask(); assert.deepEqual(seen(), [1, 0, 1]);
  saved.mode = 'subscription'; saved['plan:subscription:claude'] = 'opus'; saved['scout:subscription:claude'] = 'haiku'; assert.deepEqual([ai.status.mode, ai.status.planModel, ai.status.scoutModel], ['subscription', 'opus', 'haiku']); await ask(); await ask({ kind: 'scout', web: true }); assert.deepEqual(seen(), [1, 2, 1]); assert.deepEqual(cli.runs().map((r) => r.args[r.args.indexOf('--model') + 1]), ['opus', 'haiku']);
  await ask({ route }); assert.deepEqual(seen(), [2, 2, 2]); assert.match(fetchImpl.calls[1].url, /gemini-3\.5-flash-lite/); // a search holds on to the one it began with
  saved['plan:subscription:claude'] = 'gone-model'; saved['plan:api:gemini'] = 'sonnet'; const stale = async (provider) => { assert.deepEqual([ai.status.provider, ai.status.state, ai.status.planModel], [provider, 'unavailable', '']); await assert.rejects(ask(), { code: 'not_configured', message: /The model saved for planning is no longer on offer for/ }); assert.deepEqual(seen(), [2, 2, 2]); };
  await stale('claude'); saved.mode = 'api'; await stale('gemini');
  saved['plan:api:gemini'] = 'gemini-3.8-flash'; await ask(); assert.match(fetchImpl.calls[2].url, /gemini-3\.8-flash/); assert.equal(db.prepare('SELECT model FROM spend ORDER BY id DESC').get().model, 'gemini-3.8-flash'); assert.deepEqual([...new Set(asked)].sort(), ['plan:api:gemini', 'plan:subscription:claude', 'scout:api:gemini', 'scout:subscription:claude']);
});
test('a saved way that is gone from .env stops everything, and never becomes the other one', async (t) => {
  const cli = stub(tempDir(t), 'claude', { answers: [['SYS', GOOD]] }), sub = { AI_SUB_PROVIDER: 'claude', CLAUDE_BIN: cli.bin };
  for (const [env, mode, name, other] of [[KEYS.gemini, 'subscription', 'Subscription', 'api'], [sub, 'api', 'API', 'subscription'], [{ ...KEYS.gemini, ...sub }, 'nonsense', 'unknown', 'api']]) {
    let saved = mode; const db = openDb(':memory:'), fetchImpl = fakeFetch(() => gemini(GOOD)), ai = createAi({ config: readAiConfig(env), spend: createSpend(db), dataDir: tempDir(t), fetchImpl, savedMode: () => saved }), ask = (o) => ai.ask({ kind: 'plan', name: 'picks', system: 'SYS', user: 'USER', schema: PICKS, maxTokens: 1000, timeoutMs: 5000, ...o });
    const s = ai.status; assert.deepEqual([ai.ready, s.state, s.mode, s.provider, s.models.length, s.error], [false, 'unavailable', '', '', 0, `Your saved AI mode (${name}) is no longer configured in .env. Pick an available AI mode in Settings to resume AI features.`]);
    for (const o of [{}, { route: s }]) await assert.rejects(ask(o), { code: 'not_configured', message: s.error }); assert.deepEqual([fetchImpl.calls.length, cli.log().length, db.prepare('SELECT count(*) n FROM spend').get().n], [0, 0, 0]);
    saved = other; assert.deepEqual([ai.ready, ai.status.mode], [true, other]);
  }
  const gone = createAi({ config: readAiConfig({}), savedMode: () => 'api' }); assert.equal(gone.status.state, 'disabled'); // nothing left at all is not the same
});
test('an API that fails never turns into a subscription run or another provider', async (t) => {
  const cli = stub(tempDir(t), 'codex', { answers: [['SYS', GOOD]] });
  for (const status of [401, 429, 500]) { const db = openDb(':memory:'), fetchImpl = fakeFetch(() => reply({ error: { message: 'quota' } }, status)), ai = createAi({ config: readAiConfig({ ...KEYS.gemini, ...KEYS.openai, AI_PROVIDER: 'gemini', AI_SUB_PROVIDER: 'codex', CODEX_BIN: cli.bin }), spend: createSpend(db), dataDir: tempDir(t), fetchImpl });
    await assert.rejects(ai.ask({ kind: 'plan', name: 'picks', system: 'SYS', user: 'USER', schema: PICKS, maxTokens: 1000, timeoutMs: 5000 }), new RegExp(`HTTP ${status}`)); assert.equal(fetchImpl.calls.length, 1); assert.match(fetchImpl.calls[0].url, /googleapis/); assert.equal(ai.status.mode, 'api'); }
  assert.equal(cli.log().length, 0);
});

test('spend: reserved first, settled once, and never undercounted', async () => {
  const s = setup(KEYS.gemini, [gemini(GOOD)]); await s.ask(); const [r] = s.rows();
  assert.match(r.month, /^\d{4}-\d\d$/); assert.deepEqual([r.provider, r.model, r.kind], ['gemini', 'gemini-3.5-flash-lite', 'plan']); near(r.actual_usd, (1000 * 0.30 + 200 * 2.50) / 1e6); assert.ok(r.est_usd > r.actual_usd);
  s.spend.settle(r.call_id, 99); near(s.rows()[0].actual_usd, r.actual_usd); near(s.spend.used(), r.actual_usd);
  for (const [a, kept] of [[{ candidates: gemini(GOOD).candidates }, true], [reply({ error: { message: 'x' } }, 500), true], [reply({ error: { message: 'x' } }, 429), true], [new Error('reset'), true],
    [Object.assign(new TypeError('x'), { cause: { code: 'ECONNRESET' } }), true], [Object.assign(new TypeError('x'), { cause: { code: 'ENOTFOUND' } }), false]]) {
    const q = setup(KEYS.gemini, [a]); await q.ask().catch(() => {}); const [row] = q.rows(); assert.equal(row.actual_usd, kept ? null : 0); near(q.spend.used(), kept ? row.est_usd : 0);
  }
});
test('spend: two calls at once cannot both take the last of the budget', async () => {
  const est = estimateUsd({ provider: 'gemini', model: 'gemini-3.5-flash-lite', chars: 900, maxTokens: 1000 });
  const s = setup(KEYS.gemini, async () => { await new Promise((x) => setTimeout(x, 10)); return { candidates: gemini(GOOD).candidates }; }, est * 1.5);
  const r = await Promise.allSettled([s.ask(), s.ask(), s.ask()]);
  assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected', 'rejected']); assert.equal(s.calls.length, 1); assert.ok(r.filter((x) => x.reason).every((x) => x.reason.code === 'budget'));
});
test('spend: a call that turns out dearer than its reservation counts in full and stops the next one', async () => {
  const dear = { ...gemini(GOOD, { groundingMetadata: { webSearchQueries: Array(40).fill('q') } }), usageMetadata: { promptTokenCount: 400_000, candidatesTokenCount: 900 } };
  const s = setup(KEYS.gemini, () => dear, 0.5); await s.ask({ kind: 'scout', web: true }); const [r] = s.rows();
  assert.ok(r.actual_usd > r.est_usd, `${r.actual_usd} is not above ${r.est_usd}`); near(r.actual_usd, (400_000 * 0.30 + 900 * 2.50) / 1e6 + 40 * 0.014); near(s.spend.used(), r.actual_usd); assert.equal(s.spend.remaining(), 0);
  await assert.rejects(s.ask(), { code: 'budget' }); assert.equal(s.calls.length, 1); assert.equal(s.rows().length, 1);
});
test('spend: two connections at the same moment share one limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gift-scout-')), file = join(dir, 'x.db'), db = openDb(file);
  try {
    // Two threads, each with its own connection, both trying to reserve 20 times 0.1 of a limit of 1.
    const work = `const { workerData: w, parentPort } = require('node:worker_threads');
      Promise.all([import(w.db), import(w.pricing)]).then(([{ openDb }, { createSpend }]) => { const db = openDb(w.file), s = createSpend(db, { budgetUsd: 1 }), got = { yes: 0, budget: 0, other: 0 };
        parentPort.once('message', () => { for (let i = 0; i < 20; i++) try { s.reserve({ provider: 'gemini', model: 'm', kind: 'scout', est: 0.1 }); got.yes++; } catch (e) { got[e.code === 'budget' ? 'budget' : 'other']++; } db.close(); parentPort.postMessage(got); parentPort.close(); }); parentPort.postMessage('ready'); });`;
    const workers = [1, 2].map(() => new Worker(work, { eval: true, workerData: { file, db: new URL('../src/db.mjs', import.meta.url).href, pricing: new URL('../src/pricing.mjs', import.meta.url).href } }));
    await Promise.all(workers.map((w) => once(w, 'message'))); const done = workers.map((w) => once(w, 'message')); for (const w of workers) w.postMessage('go');
    const got = (await Promise.all(done)).map(([m]) => m); assert.deepEqual([got[0].yes + got[1].yes, got[0].budget + got[1].budget, got[0].other + got[1].other], [10, 30, 0]);
    near(createSpend(db, { budgetUsd: 1 }).used(), 1);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
test('spend: a crash keeps its reservation, a new month starts at zero, 0 means no limit', () => {
  const db = openDb(':memory:'); let now = new Date('2026-12-15T12:00:00Z');
  const s = createSpend(db, { budgetUsd: 1, now: () => now }), call = { provider: 'gemini', model: 'm', kind: 'scout' };
  s.reserve({ ...call, est: 0.8 }); const again = createSpend(db, { budgetUsd: 1, now: () => now }); // restarted, never settled
  assert.throws(() => again.reserve({ ...call, est: 0.3 }), { code: 'budget' }); again.reserve({ ...call, est: 0.2 }); near(again.remaining(), 0);
  now = new Date('2027-01-02T12:00:00Z'); near(again.used(), 0); again.reserve({ ...call, est: 0.9 });
  const free = createSpend(db, { budgetUsd: 0, now: () => now }); free.reserve({ ...call, est: 500 }); assert.equal(free.remaining(), Infinity);
});
test('prices: unknown models count high, announced changes apply, odd counts are refused', () => {
  const e = (model, at) => estimateUsd({ provider: 'gemini', model, chars: 3000, maxTokens: 1000 }, new Date(at ?? '2026-12-30'));
  assert.ok(e('something-new') > e('gemini-3.1-pro-preview')); near(e('gemini-3.8-flash', '2027-01-01'), 2 * e('gemini-3.8-flash')); near(e('models/gemini-3.5-flash-lite'), e('gemini-3.5-flash-lite'));
  near(estimateUsd({ provider: 'anthropic', model: 'claude-haiku-4-5-20251001', chars: 3000, maxTokens: 1000 }), 0.006);
  for (const u of [undefined, {}, { promptTokenCount: 0, candidatesTokenCount: 5 }, { promptTokenCount: 5 }, { promptTokenCount: -1, candidatesTokenCount: 5 }, { promptTokenCount: '9', candidatesTokenCount: 5 }]) assert.equal(actualUsd({ provider: 'gemini', model: 'm' }, { usageMetadata: u }), null, JSON.stringify(u));
});
