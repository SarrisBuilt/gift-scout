// The only file that talks to an AI. Two ways in: a provider's API with plain fetch on the user's own key, where every
// request is counted against the monthly limit before it is sent, or a CLI on the user's own subscription (cli-providers.mjs).
// Every answer is checked against its schema, whichever way it came.
import { CliError } from './cli-exec.mjs';
import { ORCHESTRATOR, cliMessage, createCli } from './cli-providers.mjs';
import { MAX_SEARCHES, actualUsd, estimateUsd } from './pricing.mjs';
import { jsonOnly, providerSchema, validate } from './validate.mjs';

/**
 * plan and scout are the default models, models the others on offer in Settings. pricing.mjs has a price for each one that is paid per use.
 * detect is the setting that says this provider is in use. Without one it is a program on this machine, used only when it is asked for by name.
 */
const PROVIDERS = {
  gemini: { label: 'Google Gemini', detect: 'GEMINI_API_KEY', plan: 'gemini-3.5-flash-lite', scout: 'gemini-3.5-flash-lite', models: ['gemini-3.5-flash-lite', 'gemini-3.8-flash'] },
  openai: { label: 'OpenAI', detect: 'OPENAI_API_KEY', plan: 'gpt-6-luna', scout: 'gpt-6-luna', models: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol'] },
  anthropic: { label: 'Anthropic', detect: 'ANTHROPIC_API_KEY', plan: 'claude-sonnet-4-6', scout: 'claude-haiku-4-5', models: ['claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-sonnet-5-5', 'claude-opus-5-5'] },
  // No default model: only the person running the server knows what it serves.
  'openai-compatible': { label: 'OpenAI-compatible server', detect: 'AI_BASE_URL', plan: '', scout: '', models: [] },
  agy: { label: 'Antigravity CLI', plan: 'Gemini Helium (High)', scout: 'Gemini Helium (High)', models: ['Gemini Helium (High)', 'Gemini Helium (Medium)', 'Gemini Neon (Medium)', 'Gemini Neon (High)', 'Gemini Carbon (Medium)'] },
  claude: { label: 'Claude CLI', plan: 'sonnet', scout: 'sonnet', models: ['sonnet', 'opus', 'haiku'] },
  codex: { label: 'Codex CLI', plan: 'gpt-6-astra', scout: 'gpt-6-astra', models: ['gpt-6-astra', 'gpt-5.6-luna'] },
};
const NAMES = Object.keys(PROVIDERS), API = NAMES.filter((p) => PROVIDERS[p].detect), CLI = NAMES.filter((p) => !PROVIDERS[p].detect);
const ALIASES = { compatible: 'openai-compatible', local: 'openai-compatible', antigravity: 'agy', 'claude-cli': 'claude', 'codex-cli': 'codex' };
const OUTPUT_MODES = ['auto', 'json_schema', 'json_object', 'prompt'], EFFORTS = ['low', 'medium', 'high', 'max'], MAX_MODELS = 20;
export const NOT_CONFIGURED = 'AI is not set up. Add one provider key to .env (for example GEMINI_API_KEY), or set AI_PROVIDER to agy, claude or codex to use that CLI on your subscription, and restart Gift Scout.';

/**
 * Reads the AI settings: { state, error, secrets, api, subscription, defaultMode }. api and subscription are null when not set up.
 * Never repeats a bad value: it could be a key pasted into the wrong line.
 */
export function readAiConfig(env = process.env) {
  const val = (k) => (env[k] ?? '').trim(), named = (k) => { const v = val(k).toLowerCase(); return Object.hasOwn(ALIASES, v) ? ALIASES[v] : v; };
  // Every key, also those of providers not in use, so that none can end up in a message.
  const secrets = ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'AI_API_KEY'].map(val).filter(Boolean);
  const invalid = (error) => ({ state: 'invalid', error, secrets, api: null, subscription: null, defaultMode: '' });

  const provider = named('AI_PROVIDER'), legacy = val('CLAUDE_CLI_ENABLED') === '1', only = CLI.includes(provider);
  let sub = named('AI_SUB_PROVIDER');
  if (provider && !NAMES.includes(provider)) return invalid(`AI_PROVIDER in .env is not a known provider. Use one of: ${NAMES.join(', ')}.`);
  if (sub && !CLI.includes(sub)) return invalid(`AI_SUB_PROVIDER in .env is not a known subscription CLI. Use one of: ${CLI.join(', ')}.`);
  if (sub && legacy && sub !== 'claude') return invalid(`AI_SUB_PROVIDER is ${sub}, but CLAUDE_CLI_ENABLED=1 asks for the Claude CLI. Remove one of them from .env.`);
  if (legacy) sub = 'claude';
  if (only && sub && sub !== provider) return invalid(`AI_PROVIDER is ${provider}, but ${legacy ? 'CLAUDE_CLI_ENABLED=1' : 'AI_SUB_PROVIDER'} asks for ${sub}. Keep one of them in .env.`);

  // With a CLI in AI_PROVIDER no API is set up at all, so a key that is also there can never be billed.
  const api = only ? null : readApi(val, provider), subscription = only || sub ? readCli(val, only ? provider : sub, only) : null, wanted = val('AI_MODE').toLowerCase();
  const error = api?.error ?? subscription?.error
    ?? (!['', 'api', 'subscription'].includes(wanted) ? 'AI_MODE in .env is not valid. Use api or subscription, or leave it empty.'
      : wanted === 'subscription' && !subscription ? 'AI_MODE is subscription, but no subscription CLI is set up. Set AI_SUB_PROVIDER in .env to agy, claude or codex, or remove AI_MODE.'
      : wanted === 'api' && !api ? `AI_MODE is api, but ${only ? 'AI_PROVIDER names a subscription CLI' : 'no AI provider key is set'}. Set up an API in .env or remove AI_MODE.` : '');
  if (error) return invalid(error);
  return { state: api || subscription ? 'ready' : 'disabled', error: '', secrets, api, subscription, defaultMode: api && subscription ? wanted || 'api' : api ? 'api' : subscription ? 'subscription' : '' };
}
/** The models of one way in: { planModel, scoutModel, models } or { error }. Each list names the settings that count, the first one that is filled in wins. */
function readModels(val, provider, { plan, scout, more }) {
  const p = PROVIDERS[provider], cli = !p.detect, split = (k) => val(k).split(',').map((s) => s.trim()).filter(Boolean);
  // To a program, a name that starts with a dash would be an option.
  const bad = (m) => m.length > 120 || /\p{Cc}/u.test(m) || (cli && m.startsWith('-'));
  const set = [...new Set([...plan, ...scout])].map((k) => [k, val(k) ? [val(k)] : []]).concat(more.map((k) => [k, split(k)]));
  for (const [k, names] of set) {
    if (names.some(bad)) return { error: `${k} in .env must be ${more.includes(k) ? 'model names' : 'a model name'} of 120 characters or less${more.includes(k) ? ', separated by commas' : ''}${cli ? ', not starting with a dash' : ''}.` };
    if (provider === 'agy' && names.some((m) => ORCHESTRATOR.test(m))) return { error: `${k} in .env cannot name an Orchestrator model. Those run several agents with tools, which Gift Scout does not allow.` };
  }
  const first = (keys) => keys.map(val).find(Boolean), planModel = first(plan) ?? p.plan, scoutModel = first(scout) ?? p.scout;
  const models = [...new Set([planModel, scoutModel, ...p.models, ...set.flatMap(([, names]) => names)].filter(Boolean))];
  if (models.length > MAX_MODELS) return { error: `${more.join(' and ')} in .env makes the list too long. Settings can offer ${MAX_MODELS} models in all, its own included.` };
  return { planModel, scoutModel, models };
}
/** A program name to look up in PATH, or a full path. No shell ever sees it, and nothing that would mean something to one is accepted. */
const isBinary = (s) => !/[\s\p{Cc}"'`$&|;<>()[\]{}*?!~#%^\\]/u.test(s) && !s.startsWith('-') && (!s.includes('/') || s.startsWith('/'));
/** A CLI on this machine. Never used just because it is installed: it spends the owner's plan. only: AI_PROVIDER names it, so the general model settings are meant for it. */
function readCli(val, provider, only) {
  const legacy = (k) => (provider === 'claude' ? [k] : []), general = (...k) => (only ? k : []);
  const { error, ...models } = readModels(val, provider, { plan: ['AI_SUB_PLAN_MODEL', 'AI_SUB_MODEL', ...general('AI_PLAN_MODEL', 'AI_MODEL'), ...legacy('CLAUDE_PLAN_MODEL')],
    scout: ['AI_SUB_SCOUT_MODEL', 'AI_SUB_MODEL', ...general('AI_SCOUT_MODEL', 'AI_MODEL'), ...legacy('CLAUDE_SCOUT_MODEL')], more: ['AI_SUB_MODELS', ...general('AI_MODELS')] });
  if (error) return { error };
  const setting = `${provider.toUpperCase()}_BIN`, c = { provider, label: PROVIDERS[provider].label, web: true, bin: val(setting) || provider, ...models };
  if (!isBinary(c.bin)) return { error: `${setting} in .env must be a command name, such as ${provider}, or a full path, without spaces or special characters.` };
  if (provider === 'claude') {
    const effort = val('CLAUDE_EFFORT').toLowerCase();
    return effort && !EFFORTS.includes(effort) ? { error: `CLAUDE_EFFORT in .env is not valid. Use one of: ${EFFORTS.join(', ')}, or leave it empty.` } : { ...c, effort };
  }
  if (provider === 'codex') return c;
  const quotaReserve = Number(val('AGY_QUOTA_RESERVE') || 0.03), requireTier = val('AGY_REQUIRE_TIER');
  if (!(quotaReserve >= 0 && quotaReserve <= 0.95)) return { error: 'AGY_QUOTA_RESERVE in .env must be a share from 0 to 0.95, like 0.03. 0 turns the check off.' };
  if (requireTier.length > 120 || /\p{Cc}/u.test(requireTier)) return { error: 'AGY_REQUIRE_TIER in .env must be a plan name of 120 characters or less.' };
  return { ...c, quotaReserve, requireTier };
}
function readApi(val, asked) {
  const invalid = (error) => ({ error });
  const found = API.filter((p) => val(PROVIDERS[p].detect)), provider = asked || found[0];
  if (!provider) return null;
  // Guessing here could bill the wrong account.
  if (!asked && found.length > 1) return invalid(`More than one AI provider is set up (${found.join(', ')}). Set AI_PROVIDER in .env to pick one.`);
  const { label, detect } = PROVIDERS[provider];
  if (!val(detect)) return invalid(`AI_PROVIDER is ${provider}, but ${detect} is empty. Set it in .env.`);
  const models = readModels(val, provider, { plan: ['AI_PLAN_MODEL', 'AI_MODEL'], scout: ['AI_SCOUT_MODEL', 'AI_MODEL'], more: ['AI_MODELS'] });
  if (models.error) return models;
  const c = { provider, label, web: provider !== 'openai-compatible', apiKey: val(detect), baseUrl: '', outputMode: 'auto', ...models };
  if (provider !== 'openai-compatible') return c;

  const raw = val(detect), url = URL.canParse(raw) ? new URL(raw) : null;
  // On the raw text: a bare trailing ? or # leaves url.search and url.hash empty.
  if (/[?#]/.test(raw)) return invalid('AI_BASE_URL must not contain a ? or # part.');
  if (!url || !['http:', 'https:'].includes(url.protocol)) return invalid('AI_BASE_URL must be a full http:// or https:// address, such as http://127.0.0.1:11434/v1.');
  if (url.username || url.password) return invalid('AI_BASE_URL must not contain a username or password. Put the key in AI_API_KEY instead.');
  if (/\/chat\/completions\/*$/i.test(url.pathname)) return invalid('AI_BASE_URL must stop before /chat/completions, such as http://127.0.0.1:11434/v1.');
  if (!c.planModel || !c.scoutModel) return invalid('AI_BASE_URL needs a model name. Set AI_MODEL in .env to a model your server offers, or both AI_PLAN_MODEL and AI_SCOUT_MODEL.');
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

/** Reads the JSON out of an answer that may sit in a code fence or behind a sentence. */
export function parseJson(text) {
  const t = text.trim(), tries = [t, t.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)?.[1], t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)];
  for (const s of tries) if (s) try { return JSON.parse(s); } catch { /* next form */ }
  return undefined;
}

/** A CLI search looks at many results one after the other, so it gets longer than an API call. */
const CLI_MS = { scout: 15 * 60_000, other: 5 * 60_000 };

/**
 * savedMode() and savedModel(kind, mode, provider) are the choices made on the Settings page, or null. Asked for every time, so a change there needs no restart.
 * env is what a CLI may get a few harmless variables from, never a key. log gets a CLI's own words when it fails.
 */
export function createAi({ config, spend, dataDir, env = process.env, savedMode = () => null, savedModel = () => null, fetchImpl = (...a) => fetch(...a), log = console.error }) {
  const { label, provider } = config.api ?? {}, setUp = ['subscription', 'api'].filter((m) => config[m]);
  const cli = config.subscription && createCli({ c: config.subscription, dataDir, env });
  /** What pages may show, and the route one search or chat turn takes from start to end. Never a key. A saved model that is not on offer any more falls back to the one from .env, never to another provider. */
  function describe(m) {
    const c = config[m] ?? {}, model = (kind, standard) => { const s = c.models?.length ? savedModel(kind, m, c.provider) : null; return c.models?.includes(s) ? s : standard ?? ''; };
    return Object.freeze({ state: config.state, error: config.error, mode: m, provider: c.provider ?? '', label: c.label ?? '', planModel: model('plan', c.planModel), scoutModel: model('scout', c.scoutModel), models: Object.freeze([...c.models ?? []]), web: !!c.web });
  }
  /** The way in use right now. A saved choice that is gone from .env stops here: the other way would spend something that was not chosen. */
  function current() {
    const saved = config.state === 'ready' ? savedMode() : null;
    if (saved === null || setUp.includes(saved)) return describe(saved ?? config.defaultMode);
    const name = { subscription: 'Subscription', api: 'API' }[saved] ?? 'unknown';
    return Object.freeze({ ...describe(''), state: 'unavailable', error: `Your saved AI mode (${name}) is no longer configured in .env. Pick an available AI mode in Settings to resume AI features.` });
  }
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

  // One adapter per API: sends the question in its shape, returns { text, sources }.
  const adapters = {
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

  /** No spend reservation: this runs on the owner's plan, not on an API bill. Whatever goes wrong here ends the question; an API never takes over. */
  async function askCli({ model, kind, timeoutMs, ...q }) {
    try { return { text: await cli({ ...q, model, timeoutMs: Math.max(timeoutMs, CLI_MS[kind] ?? CLI_MS.other) }) }; } catch (e) {
      const { code, detail } = e instanceof CliError ? e : new CliError('crashed', e?.message);
      if (code === 'stopped') throw new AiError('Stopped.', 'stopped');
      if (detail) log(`${config.subscription.label} failed (${code}): ${safeText(detail)}`);
      throw new AiError(cliMessage(code, config.subscription, model));
    }
  }

  return {
    /** state: ready | disabled | invalid | unavailable. A getter, because Settings can change it at any moment. */
    get status() { return current(); },
    /** Every way that is set up, by mode. With two of them, Settings offers the choice. */
    get modes() { return Object.fromEntries(setUp.map((m) => [m, describe(m)])); },
    get ready() { return current().state === 'ready'; },
    /** The route a search was started with, { mode, provider, planModel, scoutModel }, ready for ask(). When any part of it is gone from .env this throws: another way would spend something that was not chosen. */
    resolveRoute(saved) {
      const { mode, provider, planModel, scoutModel } = saved ?? {}, now = setUp.includes(mode) ? describe(mode) : null;
      if (now?.state !== 'ready' || now.provider !== provider || ![planModel, scoutModel].every((m) => now.models.includes(m))) throw new AiError('The AI provider or model this search started with is no longer configured. Start a new search.', 'not_configured');
      return Object.freeze({ ...now, planModel, scoutModel });
    },
    /** kind: plan | scout | pick | profile. Resolves to { data, sources }; every failure is an Error with a message fit to show. route: ai.status as it was when a search began, so that all its questions go the same way. */
    async ask({ kind, name, system, user, schema, web = false, maxTokens, timeoutMs, signal, runId = null, route = current() }) {
      if (route.state !== 'ready') throw new AiError(route.error || NOT_CONFIGURED, 'not_configured');
      const q = { kind, system, user, web: web && route.web, signal, schema: providerSchema(schema), model: kind === 'scout' ? route.scoutModel : route.planModel };
      const answer = route.mode === 'subscription' ? await askCli({ ...q, timeoutMs })
        : await adapters[route.provider]({ ...q, name, maxTokens, runId, deadline: AbortSignal.timeout(timeoutMs) }); // one deadline for every request of this question
      if (!answer.text.trim()) throw new AiError(`${route.label} sent an empty answer. Try again.`);
      const data = parseJson(answer.text);
      if (data === undefined) throw new AiError(`${route.label} sent an answer that is not valid JSON. Try again, or use a different model.`);
      try { return { data: validate(schema, data), sources: answer.sources ?? [] }; } catch (e) { throw new AiError(`${route.label} sent an answer in the wrong shape (${safeText(e.message)}). Try again, or use a different model.`); }
    },
  };
}
