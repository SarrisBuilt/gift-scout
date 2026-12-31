// The only file that talks to an AI. Two ways in: a provider's API with plain fetch on the user's own key, where every
// request is counted against the monthly limit before it is sent, or the Claude CLI on the user's own subscription.
// Every answer is checked against its schema, whichever way it came.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { MAX_SEARCHES, actualUsd, estimateUsd } from './pricing.mjs';
import { providerSchema, validate } from './validate.mjs';

/** detect: the setting that says this provider is in use. No default model for a compatible server: only its owner knows. */
const PROVIDERS = {
  gemini: { label: 'Google Gemini', detect: 'GEMINI_API_KEY', plan: 'gemini-3.5-flash-lite', scout: 'gemini-3.5-flash-lite' },
  openai: { label: 'OpenAI', detect: 'OPENAI_API_KEY', plan: 'gpt-6-luna', scout: 'gpt-6-luna' },
  anthropic: { label: 'Anthropic', detect: 'ANTHROPIC_API_KEY', plan: 'claude-sonnet-4-6', scout: 'claude-haiku-4-5' },
  'openai-compatible': { label: 'OpenAI-compatible server', detect: 'AI_BASE_URL', plan: '', scout: '' },
};
const OUTPUT_MODES = ['auto', 'json_schema', 'json_object', 'prompt'], EFFORTS = ['low', 'medium', 'high', 'max'];
export const NOT_CONFIGURED = 'AI is not set up. Add one provider key to .env (for example GEMINI_API_KEY), or set CLAUDE_CLI_ENABLED=1 to use the Claude CLI, and restart Gift Scout.';

/**
 * Reads the AI settings: { state, error, secrets, api, subscription, defaultMode }. api and subscription are null when not set up.
 * Never repeats a bad value: it could be a key pasted into the wrong line.
 */
export function readAiConfig(env = process.env) {
  const val = (k) => (env[k] ?? '').trim();
  const secrets = ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'AI_API_KEY'].map(val).filter(Boolean);
  const api = readApi(val), subscription = readCli(val), wanted = val('AI_MODE').toLowerCase();
  const error = api?.error ?? subscription?.error
    ?? (!['', 'api', 'subscription'].includes(wanted) ? 'AI_MODE in .env is not valid. Use api or subscription, or leave it empty.'
      : wanted === 'subscription' && !subscription ? 'AI_MODE is subscription, but CLAUDE_CLI_ENABLED is not 1. Set CLAUDE_CLI_ENABLED=1 in .env or remove AI_MODE.'
      : wanted === 'api' && !api ? 'AI_MODE is api, but no AI provider key is set. Add one in .env or remove AI_MODE.' : '');
  if (error) return { state: 'invalid', error, secrets, api: null, subscription: null, defaultMode: '' };
  return { state: api || subscription ? 'ready' : 'disabled', error: '', secrets, api, subscription, defaultMode: api && subscription ? wanted || 'api' : api ? 'api' : subscription ? 'subscription' : '' };
}
/** The Claude CLI on this machine. Off unless asked for, because it spends the owner's plan. */
function readCli(val) {
  if (val('CLAUDE_CLI_ENABLED') !== '1') return null;
  const c = { provider: 'claude-cli', label: 'Claude CLI', web: true, bin: val('CLAUDE_BIN') || 'claude', planModel: val('CLAUDE_PLAN_MODEL') || 'sonnet', scoutModel: val('CLAUDE_SCOUT_MODEL') || 'sonnet', effort: val('CLAUDE_EFFORT').toLowerCase() };
  // It runs in an empty folder of its own, so a path from here would not be found there.
  if (/[\\/]/.test(c.bin) && !isAbsolute(c.bin)) return { error: 'CLAUDE_BIN in .env must be a command name, such as claude, or a full path.' };
  if (![c.planModel, c.scoutModel].every((m) => /^[a-z0-9][\w.:[\]-]*$/i.test(m))) return { error: 'CLAUDE_PLAN_MODEL and CLAUDE_SCOUT_MODEL in .env must be model names, such as sonnet.' };
  if (c.effort && !EFFORTS.includes(c.effort)) return { error: `CLAUDE_EFFORT in .env is not valid. Use one of: ${EFFORTS.join(', ')}, or leave it empty.` };
  return c;
}
function readApi(val) {
  const invalid = (error) => ({ error });
  const names = Object.keys(PROVIDERS), found = names.filter((p) => val(PROVIDERS[p].detect));
  let provider = val('AI_PROVIDER').toLowerCase();
  if (provider && !names.includes(provider)) return invalid(`AI_PROVIDER in .env is not a known provider. Use one of: ${names.join(', ')}.`);
  if (!provider) {
    if (!found.length) return null;
    // Guessing here could bill the wrong account.
    if (found.length > 1) return invalid(`More than one AI provider is set up (${found.join(', ')}). Set AI_PROVIDER in .env to pick one.`);
    [provider] = found;
  }
  const { label, detect, ...defaults } = PROVIDERS[provider];
  if (!val(detect)) return invalid(`AI_PROVIDER is ${provider}, but ${detect} is empty. Set it in .env.`);
  const c = { provider, label, web: provider !== 'openai-compatible', apiKey: val(detect), baseUrl: '', outputMode: 'auto',
    planModel: val('AI_PLAN_MODEL') || val('AI_MODEL') || defaults.plan, scoutModel: val('AI_SCOUT_MODEL') || val('AI_MODEL') || defaults.scout };
  if (provider !== 'openai-compatible') return c;

  const raw = val(detect), url = URL.canParse(raw) ? new URL(raw) : null;
  // On the raw text: a bare trailing ? or # leaves url.search and url.hash empty.
  if (/[?#]/.test(raw)) return invalid('AI_BASE_URL must not contain a ? or # part.');
  if (!url || !['http:', 'https:'].includes(url.protocol)) return invalid('AI_BASE_URL must be a full http:// or https:// address, such as http://127.0.0.1:11434/v1.');
  if (url.username || url.password) return invalid('AI_BASE_URL must not contain a username or password. Put the key in AI_API_KEY instead.');
  if (/\/chat\/completions\/*$/i.test(url.pathname)) return invalid('AI_BASE_URL must stop before /chat/completions, such as http://127.0.0.1:11434/v1.');
  if (!val('AI_MODEL')) return invalid('AI_BASE_URL needs a model name. Set AI_MODEL in .env to a model your server offers.');
  const outputMode = val('AI_OUTPUT_MODE').toLowerCase() || 'auto';
  if (!OUTPUT_MODES.includes(outputMode)) return invalid(`AI_OUTPUT_MODE in .env is not valid. Use one of: ${OUTPUT_MODES.join(', ')}.`);
  return { ...c, apiKey: val('AI_API_KEY'), baseUrl: url.href.replace(/\/+$/, ''), outputMode };
}

/** code: not_configured | stopped | provider. A message is always fit to show. */
export class AiError extends Error { constructor(message, code = 'provider') { super(message); this.code = code; } }

const NAMES_FORMAT = /response[ _]?(?:format|mime|json|schema)|json_schema|json_object|json mode|structured output|controlled generation|application\/json/i;
const SAYS_NO = /unsupported|incompatible|cannot|can't|(?:not|n't) (?:currently )?(?:be )?(?:support|allow|combin|available|implement|permit)|unavailable|unknown|unrecogni[sz]ed|unexpected|extra inputs|must be/i;
/** A 400 that says the server will not do this response format, as opposed to a bad model or a prompt that is too long. */
const refusesFormat = (status, words) => status === 400 && NAMES_FORMAT.test(words) && SAYS_NO.test(words);
const formatRefused = (e) => e instanceof AiError && e.formatRefused === true;
const jsonOnly = (schema) => `\n\nAnswer with one JSON object and nothing else. It must match this JSON schema:\n${JSON.stringify(schema)}`;

/** Reads the JSON out of an answer that may sit in a code fence or behind a sentence. */
export function parseJson(text) {
  const t = text.trim(), tries = [t, t.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)?.[1], t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)];
  for (const s of tries) if (s) try { return JSON.parse(s); } catch { /* next form */ }
  return undefined;
}

const CHILD_ENV = ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'TZ', 'XDG_RUNTIME_DIR'];
/** A CLI search opens the pages itself, one after the other, so it gets longer than an API call. */
const CLI_MS = { scout: 15 * 60_000, other: 5 * 60_000 };
const CLI_MAX_BYTES = 4 * 1024 * 1024; // stdout and stderr together; a full answer is a few hundred kilobytes at most
const running = new Set(); // { child, dir } of every Claude CLI process that has not finished
/** Each one leads its own process group, so whatever it started ends with it. */
function endCli({ child }) {
  // Never 0 or 1: as a group, those mean our own and everybody.
  if (child.pid > 1) try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* gone already, or no groups on this system */ }
  try { child.kill('SIGKILL'); } catch { /* never started */ }
}
/** For a process that is about to exit, so nothing here waits. */
export function killAll() {
  for (const one of running) { endCli(one); try { rmSync(one.dir, { recursive: true, force: true }); } catch { /* the system empties its temp folder */ } }
  running.clear();
}
process.on('exit', killAll);

/** savedMode: the choice made on the Settings page, or null. Asked for every time, so a change there needs no restart. */
export function createAi({ config, spend, savedMode = () => null, fetchImpl = (...a) => fetch(...a), spawnImpl = spawn }) {
  const { label, provider } = config.api ?? {}, setUp = ['subscription', 'api'].filter((m) => config[m]);
  const mode = () => { const m = setUp.length > 1 ? savedMode() : null; return setUp.includes(m) ? m : config.defaultMode; };
  /** What pages may show. Never a key. */
  const describe = (m) => { const c = config[m] ?? {}; return { state: config.state, error: config.error, mode: m, provider: c.provider ?? '', label: c.label ?? '', planModel: c.planModel ?? '', scoutModel: c.scoutModel ?? '', web: !!c.web }; };
  /** Provider text made safe to show: keys removed, one line, short. */
  function safeText(text) {
    let s = String(text ?? '');
    for (const k of [...config.secrets].sort((a, b) => b.length - a.length)) s = s.replaceAll(k, '[hidden]').replaceAll(encodeURIComponent(k), '[hidden]');
    return s.replace(/\bBearer\s+\S+/gi, '[hidden]').replace(/\b(?:sk-|AIza)[\w*.-]+/g, '[hidden]').replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 200);
  }
  const late = (who, signal) => (signal?.aborted ? new AiError('Stopped.', 'stopped') : new AiError(`${who} took too long to answer. Try again.`));
  const refused = () => new AiError(`${label} declined to answer this request.`);
  const cutOff = () => new AiError(`${label} ran out of room before finishing its answer. Try again, or use a different model.`);

  /** One POST with its own spend reservation. Without a clear answer the reservation stays: the provider may bill it. */
  async function send({ url, headers, body, model, kind, web, maxTokens, runId, signal, deadline }) {
    if (signal?.aborted || deadline.aborted) throw late(label, signal);
    const payload = JSON.stringify(body), about = { provider, model, web };
    const id = spend.reserve({ provider, model, kind, runId, est: estimateUsd({ ...about, chars: payload.length, maxTokens }, spend.now()) });
    let res, text;
    try {
      // Following a redirect could hand the API key to another host.
      res = await fetchImpl(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', ...headers }, body: payload, signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
      text = await res.text();
    } catch (e) {
      if (signal?.aborted || deadline.aborted) throw late(label, signal);
      // These two mean no connection was ever made, so nothing can be billed. Only the cause is shown: the message of a refused header quotes the key.
      if (!res && ['ENOTFOUND', 'ECONNREFUSED'].includes(e?.cause?.code)) spend.settle(id, 0);
      const why = safeText(e?.cause?.code ?? e?.cause?.message);
      throw new AiError(`Could not reach ${label}${why ? ` (${why})` : ''}.`);
    }
    let json; try { json = JSON.parse(text); } catch { /* a proxy's error page, or a cut-off answer */ }
    const err = (Array.isArray(json) ? json[0] : json)?.error;
    if (!res.ok || err) { // some gateways report a failure with status 200
      const said = safeText(typeof err === 'string' ? err : err?.message ?? json?.message ?? '');
      const hint = config.api.baseUrl && res.status === 404 ? ' Check AI_BASE_URL, including its API prefix such as /v1.' : '';
      // The provider's own words are judged here and then dropped: they can quote the key, so no error object carries them.
      const words = [err?.message ?? err, err?.param, err?.code].filter((x) => typeof x === 'string').join(' ');
      throw Object.assign(new AiError(`${label} returned an error (HTTP ${res.status})${said ? `: ${said}` : '.'}${hint}`), { formatRefused: refusesFormat(res.status, words) });
    }
    if (!json || typeof json !== 'object') throw new AiError(`${label} sent a reply that is not JSON.`);
    spend.settle(id, actualUsd(about, json, spend.now()));
    return json;
  }

  /** Runs the CLI once: the question on stdin, because everybody on this machine can read the arguments of a process. */
  async function runCli(args, { input = '', signal, deadline, maxBytes }) {
    const who = config.subscription.label, end = signal ? AbortSignal.any([signal, deadline]) : deadline;
    if (end.aborted) throw late(who, signal);
    const dir = mkdtempSync(join(tmpdir(), 'gift-scout-'));
    let one, stop;
    try {
      return await new Promise((resolve, reject) => {
        // Only what it needs to find its own sign-in. Our password and keys stay here.
        const child = spawnImpl(config.subscription.bin, args, { cwd: dir, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: Object.fromEntries(CHILD_ENV.filter((k) => process.env[k]).map((k) => [k, process.env[k]])) });
        const out = [], err = [], text = (parts) => Buffer.concat(parts).toString('utf8'); let bytes = 0;
        one = { child, dir }; running.add(one);
        child.on('error', (e) => reject(new AiError(e?.code === 'ENOENT' ? `${who} was not found. Install Claude Code and sign in, or set CLAUDE_BIN in .env to its full path.` : `${who} could not start (${safeText(e?.code ?? 'unknown error')}).`)));
        child.on('exit', () => endCli(one)); // a helper it left behind may hold the output open, and then there would be no close
        child.on('close', (code) => resolve({ code, out: text(out), err: text(err) }));
        stop = () => { endCli(one); reject(late(who, signal)); }; end.addEventListener('abort', stop, { once: true });
        for (const [parts, stream] of [[out, child.stdout], [err, child.stderr]]) stream.on('data', (d) => {
          bytes += d.length;
          if (bytes <= maxBytes) parts.push(d); else { endCli(one); reject(new AiError(`${who} sent far more than an answer should hold, so it was stopped. Try again.`)); }
        });
        child.stdin.on('error', () => {}); // it ended before it read the question; the exit says why
        child.stdin.end(input);
      });
    } catch (e) { throw e instanceof AiError ? e : new AiError(`${who} could not start (${safeText(e?.code ?? 'unknown error')}).`); } finally {
      if (one) endCli(one); // however it ended
      running.delete(one); if (stop) end.removeEventListener('abort', stop);
      await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }
  /** The CLI can also run on an API account. The monthly limit does not see it, so anything but a confirmed subscription stops here. */
  async function needSubscription(signal) {
    const { out, code } = await runCli(['auth', 'status'], { signal, deadline: AbortSignal.timeout(10_000), maxBytes: 64 * 1024 });
    let s; try { s = JSON.parse(out); } catch { /* an old version, or a crash */ }
    // What it said is never repeated: it holds an email address.
    const no = (why) => new AiError(`${config.subscription.label} ${why} Nothing was sent. Run "claude auth login" in a terminal, sign in with your Claude subscription, then try again.`);
    if (s?.loggedIn === false) throw no('is not signed in.');
    if (s?.loggedIn !== true || code !== 0) throw no('did not confirm which account it uses.');
    if (s.authMethod !== 'claude.ai' || typeof s.subscriptionType !== 'string' || !s.subscriptionType) throw no('is not signed in to a Claude subscription, so this could be billed to an API account.');
  }

  // One adapter per provider: sends the question in its shape, returns { text, sources }, or { data } when it is parsed already.
  const adapters = {
    /** No spend reservation: this runs on the owner's Claude plan, not on an API bill. */
    async 'claude-cli'({ system, user, schema, web, model, signal, deadline }) {
      await needSubscription(signal);
      const { effort, label: who } = config.subscription;
      const { code, out, err } = await runCli(['-p', '--model', model, ...(effort && !/haiku/i.test(model) ? ['--effort', effort] : []), '--tools', web ? 'WebSearch,WebFetch' : '',
        ...(web ? ['--allowedTools', 'WebSearch,WebFetch', '--disallowedTools', 'WebFetch(domain:localhost),WebFetch(domain:127.0.0.1),WebFetch(domain:[::1])'] : []),
        '--system-prompt', system, '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--output-format', 'json', '--json-schema', JSON.stringify(schema)], { input: user, signal, deadline, maxBytes: CLI_MAX_BYTES });
      let reply; try { reply = JSON.parse(out); } catch { /* a crash, or an old version */ }
      if (Array.isArray(reply)) reply = reply.at(-1); // with "verbose" on in the owner's CLI, the result is the last of a list
      if (code !== 0 || reply?.is_error) { const said = safeText(reply?.result || reply?.subtype || err || out); throw new AiError(`${who} returned an error${said ? `: ${said}` : '.'}`); }
      if (!reply || typeof reply !== 'object') throw new AiError(`${who} sent a reply that is not JSON.`);
      return { data: reply.structured_output ?? undefined, text: typeof reply.result === 'string' ? reply.result : '' };
    },

    async gemini({ system, user, schema, web, ...q }) {
      const ask = async (structured) => {
        const reply = await send({ ...q, web, url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(q.model)}:generateContent`, headers: { 'x-goog-api-key': config.api.apiKey }, body: {
          systemInstruction: { parts: [{ text: structured ? system : system + jsonOnly(schema) }] }, contents: [{ role: 'user', parts: [{ text: user }] }],
          ...(web && { tools: [{ google_search: {} }] }),
          generationConfig: { maxOutputTokens: q.maxTokens, ...(structured && { responseMimeType: 'application/json', responseJsonSchema: schema }) },
        } });
        const c = reply.candidates?.[0];
        if (reply.promptFeedback?.blockReason || ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'].includes(c?.finishReason)) throw refused();
        if (c?.finishReason === 'MAX_TOKENS') throw cutOff();
        return { text: (c?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join(''),
          sources: (c?.groundingMetadata?.groundingChunks ?? []).filter((g) => typeof g?.web?.uri === 'string').map((g) => ({ url: g.web.uri, title: String(g.web.title ?? '') })) };
      };
      // Older models refuse Google Search together with a response schema.
      try { return await ask(true); } catch (e) { if (!web || !formatRefused(e)) throw e; return ask(false); }
    },

    async openai({ name, system, user, schema, web, ...q }) {
      const reply = await send({ ...q, web, url: 'https://api.openai.com/v1/responses', headers: { authorization: `Bearer ${config.api.apiKey}` }, body: {
        model: q.model, instructions: system, input: user, max_output_tokens: q.maxTokens, store: false,
        text: { format: { type: 'json_schema', name, strict: true, schema } }, ...(web && { tools: [{ type: 'web_search' }], max_tool_calls: MAX_SEARCHES }),
      } });
      const parts = (Array.isArray(reply.output) ? reply.output : []).filter((i) => i?.type === 'message').flatMap((i) => i.content ?? []);
      if (parts.some((p) => p?.type === 'refusal') || reply.incomplete_details?.reason === 'content_filter') throw refused();
      if (reply.status === 'incomplete') throw cutOff();
      if (reply.status === 'failed') throw new AiError(`${label} could not finish this request. Try again.`);
      return { text: parts.filter((p) => p?.type === 'output_text').map((p) => p.text ?? '').join('') };
    },

    async anthropic({ system, user, schema, web, ...q }) {
      const messages = [{ role: 'user', content: user }];
      for (let turn = 0; ; turn++) {
        const reply = await send({ ...q, web, url: 'https://api.anthropic.com/v1/messages', headers: { 'x-api-key': config.api.apiKey, 'anthropic-version': '2023-06-01' }, body: {
          model: q.model, max_tokens: q.maxTokens, system, messages, output_config: { format: { type: 'json_schema', schema } },
          ...(web && { tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: MAX_SEARCHES }] }),
        } });
        if (reply.stop_reason === 'refusal') throw refused();
        if (reply.stop_reason === 'max_tokens') throw cutOff();
        if (reply.stop_reason !== 'pause_turn') return { text: (reply.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('') };
        if (turn === 3) throw new AiError(`${label} kept searching without finishing. Try again.`);
        messages.push({ role: 'assistant', content: reply.content }); // unchanged, as the API asks
      }
    },

    async 'openai-compatible'({ name, system, user, schema, ...q }) {
      const ask = async (mode) => {
        const reply = await send({ ...q, web: false, url: `${config.api.baseUrl}/chat/completions`, headers: config.api.apiKey ? { authorization: `Bearer ${config.api.apiKey}` } : {}, body: {
          model: q.model, max_tokens: q.maxTokens, messages: [{ role: 'system', content: mode === 'json_schema' ? system : system + jsonOnly(schema) }, { role: 'user', content: user }],
          ...(mode === 'json_schema' && { response_format: { type: 'json_schema', json_schema: { name, strict: true, schema } } }),
          ...(mode === 'json_object' && { response_format: { type: 'json_object' } }),
        } });
        const c = reply.choices?.[0], content = c?.message?.content ?? '';
        if (c?.message?.refusal || c?.finish_reason === 'content_filter') throw refused();
        if (c?.finish_reason === 'length') throw cutOff();
        return { text: typeof content === 'string' ? content : content.map((p) => p?.text ?? '').join('') };
      };
      if (config.api.outputMode !== 'auto') return ask(config.api.outputMode);
      try { return await ask('json_schema'); } catch (e) {
        if (!formatRefused(e)) throw e;
        try { return await ask('json_object'); } catch (e2) { if (formatRefused(e2)) e2.message += ' Try setting AI_OUTPUT_MODE=prompt in .env.'; throw e2; }
      }
    },
  };

  return {
    /** The way in use right now. A getter, because Settings can change it at any moment. */
    get status() { return describe(mode()); },
    /** Every way that is set up, by mode. With two of them, Settings offers the choice. */
    modes: Object.fromEntries(setUp.map((m) => [m, describe(m)])),
    ready: config.state === 'ready',
    /** kind: plan | scout | pick | profile. Resolves to { data, sources }; every failure is an Error with a message fit to show. mode: a search passes the one it began with. */
    async ask({ kind, name, system, user, schema, web = false, maxTokens, timeoutMs, signal, runId = null, mode: m = mode() }) {
      if (config.state !== 'ready') throw new AiError(config.error || NOT_CONFIGURED, 'not_configured');
      const c = config[m], ms = m === 'subscription' ? Math.max(timeoutMs, CLI_MS[kind] ?? CLI_MS.other) : timeoutMs;
      const answer = await adapters[c.provider]({ kind, name, system, user, web: web && c.web, maxTokens, signal, runId, schema: providerSchema(schema),
        model: kind === 'scout' ? c.scoutModel : c.planModel, deadline: AbortSignal.timeout(ms) }); // one deadline for every request of this question
      let { data } = answer;
      if (data === undefined) {
        if (!answer.text.trim()) throw new AiError(`${c.label} sent an empty answer. Try again.`);
        data = parseJson(answer.text);
        if (data === undefined) throw new AiError(`${c.label} sent an answer that is not valid JSON. Try again, or use a different model.`);
      }
      try { return { data: validate(schema, data), sources: answer.sources ?? [] }; } catch (e) { throw new AiError(`${c.label} sent an answer in the wrong shape (${safeText(e.message)}). Try again, or use a different model.`); }
    },
  };
}
