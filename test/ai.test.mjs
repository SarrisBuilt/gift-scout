import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { AiError, createAi, killAll, parseJson, readAiConfig } from '../src/ai.mjs';
import { actualUsd, createSpend, estimateUsd } from '../src/pricing.mjs';
import { PICKS } from '../src/validate.mjs';
import { openDb } from '../src/db.mjs';
import { PLAN, fakeFetch, fakeSpawn, gemini, reply } from './helpers.mjs';

const GOOD = { picks: [{ id: 0, why: 'w', unusual: '', watch_out: '' }] }, TEXT = JSON.stringify(GOOD);
const KEYS = { gemini: { GEMINI_API_KEY: 'g-key-123' }, openai: { OPENAI_API_KEY: 'o-key-123' }, anthropic: { ANTHROPIC_API_KEY: 'a-key-123' }, compatible: { AI_BASE_URL: 'http://127.0.0.1:11434/v1/', AI_MODEL: 'local-1', AI_API_KEY: 'c-key-123' } };
function setup(env, answers, budgetUsd = 10) {
  const db = openDb(':memory:'), spend = createSpend(db, { budgetUsd }), fetchImpl = fakeFetch(answers), ai = createAi({ config: readAiConfig(env), spend, fetchImpl });
  return { db, spend, ai, calls: fetchImpl.calls, rows: () => db.prepare('SELECT * FROM spend ORDER BY id').all(),
    ask: (o = {}) => ai.ask({ kind: 'plan', name: 'picks', system: 'SYS', user: 'USER', schema: PICKS, maxTokens: 1000, timeoutMs: 5000, ...o }) };
}
const CLI = { CLAUDE_CLI_ENABLED: '1' }, QUESTION = { kind: 'plan', name: 'picks', system: 'SYS', user: 'USER', schema: PICKS, maxTokens: 1000, timeoutMs: 5000 };
/** The same, with a stand-in for the Claude CLI and a limit that would stop any API call. */
function cli(env, answers, mode = null, options = {}) {
  const db = openDb(':memory:'), spend = createSpend(db, { budgetUsd: 0.01 }), spawnImpl = fakeSpawn(answers, options), ai = createAi({ config: readAiConfig({ ...CLI, ...env }), spend, spawnImpl, savedMode: () => mode });
  return { ai, calls: spawnImpl.calls, checks: spawnImpl.checks, rows: () => db.prepare('SELECT * FROM spend').all(), ask: (o = {}) => ai.ask({ ...QUESTION, ...o }) };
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
test('settings: the Claude CLI is off until it is asked for, and stands next to one API', () => {
  for (const v of ['', '0', 'true', 'yes']) assert.equal(readAiConfig({ CLAUDE_CLI_ENABLED: v, CLAUDE_BIN: 'x' }).state, 'disabled', v);
  const only = readAiConfig(CLI); assert.deepEqual([only.state, only.defaultMode, only.api], ['ready', 'subscription', null]);
  assert.deepEqual([only.subscription.bin, only.subscription.planModel, only.subscription.scoutModel, only.subscription.effort], ['claude', 'sonnet', 'sonnet', '']);
  assert.equal(readAiConfig({ ...KEYS.gemini, AI_MODE: 'subscription' }).state, 'invalid'); // never silently bills the API key
  assert.equal(readAiConfig({ ...CLI, AI_MODE: 'api' }).state, 'invalid');
  const both = readAiConfig({ ...CLI, ...KEYS.gemini }); assert.deepEqual([both.state, both.defaultMode, both.api.provider, both.subscription.provider], ['ready', 'api', 'gemini', 'claude-cli']);
  assert.equal(readAiConfig({ ...CLI, ...KEYS.gemini, AI_MODE: 'Subscription' }).defaultMode, 'subscription');
  for (const [env, re] of [[{ ...KEYS.gemini, ...KEYS.openai }, /More than one AI provider/], [{ AI_MODE: 'sk-pasted' }, /AI_MODE/], [{ CLAUDE_EFFORT: 'sk-pasted' }, /CLAUDE_EFFORT/], [{ CLAUDE_BIN: './sk-pasted' }, /CLAUDE_BIN/], [{ CLAUDE_PLAN_MODEL: '--sk-pasted' }, /CLAUDE_PLAN_MODEL/]]) {
    const c = readAiConfig({ ...CLI, ...env }); assert.equal(c.state, 'invalid', JSON.stringify(env)); assert.match(c.error, re); assert.ok(!c.error.includes('pasted'));
  }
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

test('claude cli: what it is started with, the question on stdin, a clean environment, no spend', async () => {
  const secrets = { APP_PASSWORD: 'pw-secret', CRON_SECRET: 'cron-secret', GEMINI_API_KEY: 'g-key-123', OPENAI_API_KEY: 'o-key-123', ANTHROPIC_API_KEY: 'a-key-123', AI_API_KEY: 'c-key-123', SOMETHING_ELSE: 'other-secret' }, before = { ...process.env };
  Object.assign(process.env, secrets, { TZ: 'UTC', XDG_RUNTIME_DIR: '/run/x' });
  try {
    const s = cli({ CLAUDE_EFFORT: 'high', CLAUDE_SCOUT_MODEL: 'haiku' }, () => ({ is_error: false, result: '', structured_output: GOOD }));
    assert.deepEqual(await s.ask({ web: false }), { data: GOOD, sources: [] }); assert.deepEqual((await s.ask({ kind: 'scout', web: true })).data, GOOD);
    const [plan, scout] = s.calls, schema = plan.args.at(-1), end = ['--system-prompt', 'SYS', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--output-format', 'json', '--json-schema', schema];
    assert.equal(plan.bin, 'claude'); assert.equal(JSON.parse(schema).additionalProperties, false);
    assert.deepEqual(plan.args, ['-p', '--model', 'sonnet', '--effort', 'high', '--tools', '', ...end]);
    assert.deepEqual(scout.args, ['-p', '--model', 'haiku', '--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch', '--disallowedTools', 'WebFetch(domain:localhost),WebFetch(domain:127.0.0.1),WebFetch(domain:[::1])', ...end]); // haiku has no effort setting
    for (const c of s.calls) {
      assert.equal(c.input, 'USER'); assert.ok(!c.args.includes('USER')); assert.equal(c.options.detached, true); assert.ok(!c.options.shell);
      assert.deepEqual(Object.keys(c.options.env).filter((k) => !['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'TZ', 'XDG_RUNTIME_DIR'].includes(k)), []); assert.deepEqual([c.options.env.PATH, c.options.env.TZ], [process.env.PATH, 'UTC']);
      for (const v of Object.values(secrets)) assert.ok(!JSON.stringify(c).includes(v), v);
      assert.match(c.options.cwd, /gift-scout-/); assert.equal(existsSync(c.options.cwd), false); // its folder is gone again
    }
    assert.equal(s.rows().length, 0); // the monthly limit is one cent here
  } finally { for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k]; Object.assign(process.env, before); }
});
test('claude cli: every answer is checked, every failure is said plainly and without a key', async () => {
  for (const a of [{ structured_output: GOOD }, { result: `Here:\n${TEXT}` }, [{ type: 'system' }, { type: 'result', structured_output: GOOD }]]) assert.deepEqual((await cli({}, () => a).ask()).data, GOOD);
  for (const [a, re] of [[{ structured_output: { picks: [{ id: 'x' }] } }, /Claude CLI sent an answer in the wrong shape/], [{ result: '{"picks":[{"id":0}]}' }, /wrong shape/], [{ result: 'no idea' }, /not valid JSON/], [{ result: '' }, /empty answer/], ['oops', /not JSON/], ['null', /not JSON/],
    [{ is_error: true, result: 'Please run /login' }, /returned an error: Please run \/login/], [{ is_error: true, subtype: 'error_max_turns' }, /error_max_turns/]]) await assert.rejects(cli({}, () => a).ask(), re);
  const leak = await cli(KEYS.anthropic, () => ({ is_error: true, result: 'bad key a-key-123 sk-ant-xyz' }), 'subscription').ask().catch((e) => e); assert.match(leak.message, /\[hidden\]/); assert.ok(!/key-123|sk-ant/.test(`${leak.message} ${leak.stack}`));
  const missing = createAi({ config: readAiConfig({ ...CLI, CLAUDE_BIN: 'no-such-program-here' }) }); await assert.rejects(missing.ask(QUESTION), /was not found.*CLAUDE_BIN/);
  const throws = createAi({ config: readAiConfig(CLI), spawnImpl: () => { throw new Error('secret detail'); } }); await assert.rejects(throws.ask(QUESTION), { message: 'Claude CLI could not start (unknown error).' });
});
/** A real program in place of the Claude CLI: signed in, starts a helper, notes the process numbers and its folder, then does what `then` says. */
async function standIn(then, fn, stdio = 'inherit') {
  const dir = mkdtempSync(join(tmpdir(), 'gift-scout-')), bin = join(dir, 'claude'), note = join(dir, 'pids'), q = JSON.stringify;
  writeFileSync(bin, `#!${process.execPath}
if (process.argv[2] === 'auth') { console.log(${q(q(PLAN))}); return; }
const { spawn } = require('node:child_process'), { writeFileSync, renameSync } = require('node:fs');
const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ${q(stdio)} }); helper.unref();
writeFileSync(${q(`${note}.part`)}, JSON.stringify([process.pid, helper.pid, process.cwd()])); renameSync(${q(`${note}.part`)}, ${q(note)});
${then}
`, { mode: 0o755 });
  const until = async (ok) => { for (let i = 0; i < 1000; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail('waited too long'); };
  const gone = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };
  const started = async () => { await until(() => existsSync(note)); return JSON.parse(readFileSync(note, 'utf8')); };
  try { await fn({ ai: createAi({ config: readAiConfig({ ...CLI, CLAUDE_BIN: bin }) }), note, until, gone, started }); }
  finally { killAll(); if (existsSync(note)) for (const pid of JSON.parse(readFileSync(note, 'utf8')).slice(0, 2)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone, as it should be */ } rmSync(dir, { recursive: true, force: true }); }
}
test('claude cli: a stop, a deadline and our own exit end it and everything it started', async (t) => {
  const asked = []; let ctl, limit; t.mock.method(AbortSignal, 'timeout', (ms) => { asked.push(ms); return limit.signal; });
  await standIn('setInterval(() => {}, 1000);', async ({ ai, note, until, gone, started }) => {
    for (const [end, want, kind] of [[() => ctl.abort(), { code: 'stopped' }, 'scout'], [() => limit.abort(), /took too long/, 'pick'], [killAll, /returned an error/, 'profile']]) {
      ctl = new AbortController(); limit = new AbortController(); rmSync(note, { force: true });
      const failed = assert.rejects(ai.ask({ ...QUESTION, kind, signal: ctl.signal }), want), [one, two, cwd] = await started();
      assert.ok(!gone(one) && !gone(two)); end(); await failed; await until(() => gone(one) && gone(two)); assert.equal(existsSync(cwd), false);
    }
    assert.deepEqual(asked, [15 * 60_000, 10_000, 5 * 60_000, 10_000, 5 * 60_000, 10_000]); assert.ok(process.listeners('exit').includes(killAll));
    await assert.rejects(ai.ask({ ...QUESTION, signal: AbortSignal.abort() }), { code: 'stopped' }); // and nothing is started for a question that is already over
  });
});
test('claude cli: a helper it leaves behind is ended with it, also after a good answer', async () => {
  // Once with an output of its own, once holding ours open, which would keep us waiting for the end of it.
  for (const stdio of ['ignore', 'inherit']) await standIn(`process.stdout.write(${JSON.stringify(JSON.stringify({ structured_output: GOOD }))}, () => process.exit(0));`, async ({ ai, until, gone, started }) => {
    assert.deepEqual((await ai.ask(QUESTION)).data, GOOD); const [one, two] = await started(); await until(() => gone(one) && gone(two));
  }, stdio);
});
test('claude cli: too much output ends it, counting stdout and stderr together', async () => {
  // 3 MB on each, then it stays: neither is too much alone, and only the limit can end this.
  await standIn("for (const s of [process.stdout, process.stderr]) s.write('x'.repeat(3 * 1024 * 1024)); setInterval(() => {}, 1000);", async ({ ai, until, gone, started }) => {
    const e = await ai.ask(QUESTION).catch((x) => x); assert.match(e.message, /^Claude CLI sent far more than an answer should hold/); assert.ok(e.message.length < 200); const [one, two] = await started(); await until(() => gone(one) && gone(two));
  });
  const s = cli({}, () => ({ structured_output: GOOD }), null, { auth: { ...PLAN, more: 'x'.repeat(64 * 1024) } }); await assert.rejects(s.ask(), /far more than/); assert.equal(s.calls.length, 0);
});
test('claude cli: nothing is sent unless it is signed in to a subscription', async () => {
  const no = async (options, re) => { const s = cli({}, () => ({ structured_output: GOOD }), null, options), e = await s.ask().catch((x) => x); assert.ok(e instanceof AiError, JSON.stringify(options)); assert.match(e.message, re); assert.ok(!/@|own-org/.test(e.message)); assert.deepEqual([s.calls.length, s.checks.length, s.rows().length], [0, 1, 0]); };
  const who = { email: 'someone@example.com', orgName: 'own-org' };
  await no({ auth: { loggedIn: false, authMethod: 'none' }, authCode: 1 }, /is not signed in\. Nothing was sent.*claude auth login/);
  for (const auth of [{ ...PLAN, ...who, authMethod: 'apiKey' }, { ...PLAN, ...who, authMethod: 'third_party' }, { ...PLAN, authMethod: undefined }, { ...PLAN, subscriptionType: '' }, { ...PLAN, subscriptionType: null }, { ...PLAN, subscriptionType: true }]) await no({ auth }, /not signed in to a Claude subscription.*API account/);
  for (const o of [{ auth: 'Logged in as someone@example.com' }, { auth: '' }, { auth: 'null' }, { auth: '[]' }, { auth: { ...PLAN, loggedIn: 'true' } }, { auth: PLAN, authCode: 1 }]) await no(o, /did not confirm which account/);
  const s = cli({}, () => ({ structured_output: GOOD })); await s.ask(); await s.ask(); assert.equal(s.checks.length, 2); // every time: the sign-in can change while we run
  const { args, input, options } = s.checks[0]; assert.deepEqual([args, input, options.detached], [['auth', 'status'], '', true]); assert.deepEqual(options.env, s.calls[0].options.env); assert.equal(existsSync(options.cwd), false);
});
test('both ways set up: the saved choice counts at once, the API keeps its short deadline and its limit', async (t) => {
  const asked = [], real = AbortSignal.timeout; t.mock.method(AbortSignal, 'timeout', (ms) => { asked.push(ms); return real.call(AbortSignal, ms); });
  const db = openDb(':memory:'), spend = createSpend(db, { budgetUsd: 10 }), fetchImpl = fakeFetch(() => gemini(GOOD)), spawnImpl = fakeSpawn(() => ({ structured_output: GOOD })); let saved = null;
  const ai = createAi({ config: readAiConfig({ ...CLI, ...KEYS.gemini }), spend, savedMode: () => saved, fetchImpl, spawnImpl }), rows = () => db.prepare('SELECT count(*) n FROM spend').get().n;
  assert.deepEqual(Object.keys(ai.modes), ['subscription', 'api']); assert.deepEqual([ai.status.mode, ai.status.provider], ['api', 'gemini']); await ai.ask(QUESTION); assert.deepEqual([fetchImpl.calls.length, spawnImpl.calls.length, rows()], [1, 0, 1]);
  saved = 'subscription'; assert.deepEqual([ai.status.mode, ai.status.label], ['subscription', 'Claude CLI']); await ai.ask(QUESTION); assert.deepEqual([fetchImpl.calls.length, spawnImpl.calls.length, rows()], [1, 1, 1]);
  await ai.ask({ ...QUESTION, mode: 'api' }); assert.deepEqual([fetchImpl.calls.length, spawnImpl.calls.length, rows()], [2, 1, 2]); // a search holds on to the one it began with
  saved = 'nonsense'; assert.equal(ai.status.mode, 'api'); assert.deepEqual(asked, [5000, 300_000, 10_000, 5000]);
  const alone = createAi({ config: readAiConfig(KEYS.gemini), spend, savedMode: () => 'subscription', fetchImpl }); assert.equal(alone.status.mode, 'api'); // a choice from before the CLI was taken out of .env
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
