// The only file that talks to an AI. Two ways in: a provider's API with plain fetch on the user's own key, where every
// request is counted against the monthly limit before it is sent, or a CLI on the user's own subscription (cli-providers.mjs).
// Every answer is checked against its schema, whichever way it came.
import { asCliError } from './cli-exec.mjs';
import { LONGEST_MS, ORCHESTRATOR, cliMessage, createCli, createDetector } from './cli-providers.mjs';
import { MAX_SEARCHES, actualUsd, estimateUsd, roomFor } from './pricing.mjs';
import { jsonOnly, providerSchema, validate } from './validate.mjs';

/** Every effort level there is, lowest first. default leaves it to the provider: then nothing about it is sent. */
export const EFFORTS = ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const TO_HIGH = ['default', 'low', 'medium', 'high'], TO_XHIGH = [...TO_HIGH, 'xhigh'], TO_MAX = [...TO_XHIGH, 'max'];
/** The Claude models by their full names, which the CLI takes too. */
const CLAUDE = { 'claude-sonnet-4-6': [...TO_HIGH, 'max'], 'claude-haiku-4-5': [], 'claude-sonnet-5-5': TO_MAX, 'claude-opus-5-5': TO_MAX, 'claude-sonnet-5-6': TO_MAX, 'claude-opus-5-6': TO_MAX };
/**
 * plan and scout are the default models, models the others on offer in Settings. pricing.mjs has a price for each one that is paid per use.
 * efforts are the levels of each model we know, custom those of any other one: no guesses there, so AI_CUSTOM_EFFORTS has to name them. standard is the level of a model that does not start at default.
 * family tells whose a model name is, for a setting that does not say which CLI it is for.
 * detect is the setting that says this provider is in use. Without one it is a program on this machine, used only when it is asked for by name.
 */
const PROVIDERS = {
  gemini: { label: 'Gemini API', detect: 'GEMINI_API_KEY', endpoint: 'https://generativelanguage.googleapis.com', plan: 'gemini-3.5-flash-lite', scout: 'gemini-3.5-flash-lite', models: ['gemini-3.5-flash-lite', 'gemini-3.8-flash'], efforts: { 'gemini-3.5-flash-lite': ['default', 'minimal', 'low', 'medium', 'high'], 'gemini-3.8-flash': TO_HIGH }, custom: ['default'] },
  openai: { label: 'OpenAI API', detect: 'OPENAI_API_KEY', endpoint: 'https://api.openai.com', plan: 'gpt-6-luna', scout: 'gpt-6-luna', models: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol'], efforts: { 'gpt-6-luna': TO_XHIGH, 'gpt-6.1-terra': TO_XHIGH, 'gpt-6.2-sol': TO_XHIGH }, custom: ['default'] },
  anthropic: { label: 'Anthropic API', detect: 'ANTHROPIC_API_KEY', endpoint: 'https://api.anthropic.com', plan: 'claude-sonnet-4-6', scout: 'claude-haiku-4-5', models: Object.keys(CLAUDE), efforts: CLAUDE, custom: ['default'] },
  // No default model: only the person running the server knows what it serves.
  'openai-compatible': { label: 'OpenAI-compatible / local server', detect: 'AI_BASE_URL', plan: '', scout: '', models: [], efforts: {}, custom: TO_XHIGH },
  // live: the program says which models it has. The effort of an agy model is part of its name.
  agy: { label: 'Antigravity CLI', live: true, efforts: {}, custom: [], family: /^gemini[ -].*(?:low|medium|high)\)?$/i, plan: 'Gemini Helium (High)', scout: 'Gemini Helium (High)', models: ['Gemini Helium (High)', 'Gemini Helium (Medium)', 'Gemini Neon (Medium)', 'Gemini Neon (High)', 'Gemini Carbon (Medium)'] },
  claude: { label: 'Claude CLI', plan: 'sonnet', scout: 'sonnet', models: ['sonnet', 'opus', 'haiku'], efforts: { sonnet: TO_MAX, opus: TO_MAX, haiku: [], ...CLAUDE }, custom: ['default'], standard: { sonnet: 'high', opus: 'high' }, family: /claude|sonnet|opus|haiku|fable/i },
  codex: { label: 'Codex CLI', live: true, plan: 'gpt-6-astra', scout: 'gpt-6-astra', models: ['gpt-6-astra', 'gpt-5.6-luna'], efforts: { 'gpt-6-astra': [...TO_MAX, 'ultra'], 'gpt-5.6-luna': TO_MAX }, custom: ['default'], standard: { 'gpt-6-astra': 'medium', 'gpt-5.6-luna': 'medium' }, family: /gpt|codex|^o\d/i },
};
const NAMES = Object.keys(PROVIDERS), API = NAMES.filter((p) => PROVIDERS[p].detect), CLI = NAMES.filter((p) => !PROVIDERS[p].detect);
/** The order in which pages list them. */
const LISTED = [...CLI, 'anthropic', 'openai', 'gemini', 'openai-compatible'];
const ALIASES = { compatible: 'openai-compatible', local: 'openai-compatible', antigravity: 'agy', 'claude-cli': 'claude', 'codex-cli': 'codex' };
const OUTPUT_MODES = ['auto', 'json_schema', 'json_object', 'prompt'], MAX_MODELS = 50, MAX_REPLY = 4 * 1024 * 1024;
export const NOT_CONFIGURED = 'AI is not set up. Turn on a connected subscription in Settings, or add one provider key to .env (for example GEMINI_API_KEY) and restart Gift Scout.';
const PICK_ONE = 'Multiple AI providers are configured. Pick a default provider in Settings, or set AI_PROVIDER in .env.', PICK_FIRST = 'No default AI provider is picked yet. Pick one in Settings.';
const turnedOff = (label) => `${label} is turned off in Settings, so nothing was sent. Turn it on there, or pick another provider.`;

const modeOf = (provider) => (CLI.includes(provider) ? 'subscription' : 'api');
/** What the model settings of one provider start with, such as AGY in AGY_MODEL. */
const prefixOf = (provider) => (provider === 'openai-compatible' ? 'COMPATIBLE' : provider.toUpperCase());
/** The setting that adds models to a provider's list, whatever else is set up, and the one that says which efforts the unknown ones have. */
export const modelsSetting = (provider) => `${prefixOf(provider)}_MODELS`, effortsSetting = (provider) => `${prefixOf(provider)}_CUSTOM_EFFORTS`;
const KEY_SETTINGS = ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'AI_API_KEY'], KEY_SHAPE = /^(?:sk-|AIza|ya29\.|eyJ)/;
const KINDS_OF_MODEL = ['MODEL', 'PLAN_MODEL', 'SCOUT_MODEL', 'MODELS', 'EFFORT', 'CUSTOM_EFFORTS'];
/** One model as Settings offers it: { id, label, efforts, defaultEffort, source }. efforts is empty when there is nothing to choose, and defaultEffort with it. customEfforts: for a model we do not know, from .env. */
function capability({ provider, customEfforts }, id, source) {
  const p = PROVIDERS[provider], efforts = Object.hasOwn(p.efforts, id) ? p.efforts[id] : customEfforts;
  return Object.freeze({ id, label: id, efforts: Object.freeze([...efforts]), defaultEffort: p.standard?.[id] ?? efforts[0] ?? '', source });
}
/** Can a model of this name be meant for this CLI? One that looks like none of them could be for any, except agy, whose names all look alike. A name that no CLI can take is not sorted out here but reported. */
const fits = (provider, name) => badName(name, true) || PROVIDERS[provider].family.test(name) || (provider !== 'agy' && !CLI.some((p) => PROVIDERS[p].family.test(name)) && !/^gemini/i.test(name));
const GENERAL_EFFORT = /^AI_(?:SUB_)?EFFORT$/;
/** val for a CLI that .env does not name. Then the general settings may be meant for another one, so only what this one can use of them counts. */
function fitting(val, provider) {
  const { custom } = PROVIDERS[provider];
  return (k) => {
    const v = val(k); if (!v || !/^AI_/.test(k) || k === 'AI_API_KEY') return v;
    if (/_CUSTOM_EFFORTS$/.test(k)) return custom.length ? v : '';
    if (GENERAL_EFFORT.test(k)) return !custom.length && v.toLowerCase() === 'default' ? '' : v; // see readUnnamed for the others
    return /_MODELS$/.test(k) ? v.split(',').map((s) => s.trim()).filter((s) => s && fits(provider, s)).join() : fits(provider, v) ? v : '';
  };
}
/**
 * The settings of a CLI that .env does not name. An effort in the general ones is a mistake when it does not go with the model, unless it is about another CLI.
 * Whose it is, the models next to it say. When they do not, it is the one that Settings makes the default: `misfit` is what is wrong if that is this one.
 */
function readUnnamed(val, provider, own, shared) {
  const fit = fitting(val, provider), c = readCli(fit, provider, [own, ...shared]); if (!c.error) return c;
  const names = shared.flatMap((x) => ['MODEL', 'PLAN_MODEL', 'SCOUT_MODEL', 'MODELS'].flatMap((kind) => val(`${x}_${kind}`).split(','))).map((m) => m.trim());
  const owner = names.map((m) => CLI.find((p) => PROVIDERS[p].family.test(m))).find(Boolean); if (owner === provider) return c;
  const without = readCli((k) => (GENERAL_EFFORT.test(k) && EFFORTS.includes(fit(k).toLowerCase()) ? '' : fit(k)), provider, [own, ...shared]);
  return without.error ? c : owner ? without : { ...without, misfit: c.error };
}

/**
 * Reads the AI settings: { state, error, secrets, keyed, leftOutBy, clis, subscriptions, apis, defaultRoute, needsSub }. subscriptions and apis hold what is set up, by provider.
 * needsSub is what to say while no subscription is on, when AI_MODE asks for one that .env does not name: Settings may have one. Until then no API is the default. One can only be picked.
 * keyed are the APIs that have a key or an address in .env, in use or not, and leftOutBy is the setting that keeps the others of them out.
 * clis holds every CLI there is, because Settings can turn on one that .env does not ask for. One with a setting that cannot be used is { provider, label, error } there, and misfit is explained at readUnnamed.
 * A route is one provider and the way to it, written mode:provider, such as subscription:agy. defaultRoute is empty when there are several and
 * nothing says which: then Settings has to, because a guess could spend something that was not chosen.
 * api, subscription and defaultMode are the same facts for a setup with one of each; api and subscription are null when there is none, or more than one.
 * Never repeats a bad value: it could be a key pasted into the wrong line.
 */
export function readAiConfig(env = process.env) {
  const val = (k) => (env[k] ?? '').trim(), alias = (v) => (Object.hasOwn(ALIASES, v) ? ALIASES[v] : v), named = (k) => alias(val(k).toLowerCase());
  const list = (k) => [...new Set(val(k).toLowerCase().split(',').map((s) => alias(s.trim())).filter(Boolean))];
  // Every key, also those of providers not in use, so that none can end up in a message.
  const secrets = KEY_SETTINGS.map(val).filter(Boolean), keyed = API.filter((p) => val(PROVIDERS[p].detect));
  const invalid = (error) => ({ state: 'invalid', error, secrets, keyed, leftOutBy: '', clis: {}, subscriptions: {}, apis: {}, defaultRoute: '', needsSub: '', api: null, subscription: null, defaultMode: '' });

  const provider = named('AI_PROVIDER'), legacy = val('CLAUDE_CLI_ENABLED') === '1', only = CLI.includes(provider), sub = named('AI_SUB_PROVIDER'), subList = list('AI_SUB_PROVIDERS'), apiList = list('AI_API_PROVIDERS');
  if (provider && !NAMES.includes(provider)) return invalid(`AI_PROVIDER in .env is not a known provider. Use one of: ${NAMES.join(', ')}.`);
  if (sub && !CLI.includes(sub)) return invalid(`AI_SUB_PROVIDER in .env is not a known subscription CLI. Use one of: ${CLI.join(', ')}.`);
  if (!subList.every((p) => CLI.includes(p))) return invalid(`AI_SUB_PROVIDERS in .env has a name that is not a known subscription CLI. Use any of: ${CLI.join(', ')}, separated by commas.`);
  if (!apiList.every((p) => API.includes(p))) return invalid(`AI_API_PROVIDERS in .env has a name that is not a known API provider. Use any of: ${API.join(', ')}, separated by commas.`);
  if (sub && subList.length) return invalid('Set AI_SUB_PROVIDERS or AI_SUB_PROVIDER, not both.');
  const asked = subList.length ? subList : sub ? [sub] : [], where = subList.length ? 'AI_SUB_PROVIDERS' : 'AI_SUB_PROVIDER';
  if (legacy && asked.length && !asked.includes('claude')) return invalid(`${where} is ${asked.join(', ')}, but CLAUDE_CLI_ENABLED=1 asks for the Claude CLI. Remove one of them from .env.`);
  const clis = asked.length ? asked : legacy ? ['claude'] : only ? [provider] : [];
  if (only && !clis.includes(provider)) return invalid(`AI_PROVIDER is ${provider}, but ${asked.length ? where : 'CLAUDE_CLI_ENABLED=1'} asks for ${clis.join(', ')}. Keep one of them in .env.`);
  // Next to AI_SUB_PROVIDERS, a CLI in AI_PROVIDER only says which one to start with. By itself it means that CLI and nothing else.
  if (only && apiList.length && !subList.length) return invalid(`AI_PROVIDER is ${provider}, which means that CLI and no API, but AI_API_PROVIDERS asks for APIs. Name the CLI in AI_SUB_PROVIDERS instead, or remove one of them from .env.`);

  // With a CLI in AI_PROVIDER, or with AI_MODE=subscription, no API is set up unless one is asked for by name, so a key that is also there can never be billed.
  const mode = val('AI_MODE').toLowerCase(), unnamed = !apiList.length && !provider, apiNames = apiList.length ? apiList : only || (unnamed && mode === 'subscription') ? [] : provider ? [provider] : keyed;
  // Guessing here could bill the wrong account.
  if (!apiList.length && apiNames.length > 1) return invalid(`More than one AI provider is set up (${keyed.join(', ')}). Set AI_PROVIDER in .env to pick one, or list the ones to use in AI_API_PROVIDERS.`);
  // A model name means nothing to another provider, so with several of a kind each one has settings of its own.
  for (const [names, prefix] of [[apiNames, 'AI'], [clis, 'AI_SUB']]) {
    const k = names.length > 1 && KINDS_OF_MODEL.map((kind) => `${prefix}_${kind}`).find(val);
    if (k) return invalid(`${k} in .env does not say which provider it is for, and more than one is set up. Use ${names.map((p) => k.replace(prefix, prefixOf(p))).join(', ')} instead.`);
  }
  const apis = {}, subscriptions = {}, all = {};
  for (const p of apiNames) { const c = readApi(val, p, { listed: apiList.length > 0, single: apiNames.length === 1 }); if (c.error) return invalid(c.error); apis[p] = c; }
  for (const p of new Set([...clis, ...CLI])) {
    const asks = clis.includes(p);
    // Until AI_SUB_PROVIDERS came, the general settings won over CLAUDE_PLAN_MODEL and CLAUDE_SCOUT_MODEL. A .env from then keeps its models.
    // Without any CLI in .env they are for the one that Settings turns on. AI_... can also be meant for a key that AI_MODE leaves out.
    const own = prefixOf(p), shared = clis.length > 1 || (clis.length && !asks) ? [] : ['AI_SUB', ...((only || (!clis.length && !(unnamed && keyed.length))) && !apiNames.length ? ['AI'] : [])];
    const c = !asks ? readUnnamed(val, p, own, shared) : readCli(val, p, p === 'claude' && !subList.length ? [...shared, own] : [own, ...shared]); if (c.error && asks) return invalid(c.error);
    all[p] = c.error ? { provider: p, label: PROVIDERS[p].label, error: c.error } : c; if (asks) subscriptions[p] = c;
  }

  const routes = [...clis, ...apiNames].map((p) => ({ key: `${modeOf(p)}:${p}`, mode: modeOf(p) })), has = (key) => routes.some((r) => r.key === key);
  const inMode = routes.filter((r) => r.mode === mode);
  if (!['', 'api', 'subscription'].includes(mode)) return invalid('AI_MODE in .env is not valid. Use api or subscription, or leave it empty.');
  const needsSub = mode === 'subscription' && !inMode.length ? 'AI_MODE in .env is subscription, but no subscription is turned on, so nothing was sent. Turn one on in Settings' + (apiNames.length ? ', or pick another provider there.' : '.') : '';
  if (mode === 'api' && !inMode.length) return invalid(`AI_MODE is api, but ${only ? 'AI_PROVIDER names a subscription CLI' : 'no AI provider key is set'}. Set up an API in .env or remove AI_MODE.`);
  // Without the two lists, AI_PROVIDER has a second job: saying which of several keys to use. AI_MODE=subscription next to that is no contradiction.
  const picksKey = !only && mode === 'subscription' && !subList.length && !apiList.length, first = provider && !picksKey ? `${modeOf(provider)}:${provider}` : '';
  if (first && mode && modeOf(provider) !== mode) return invalid(`AI_MODE is ${mode}, but AI_PROVIDER is ${provider}, which is ${mode === 'api' ? 'a subscription CLI' : 'an API'}. Remove one of them from .env.`);
  if (first && !has(first)) return invalid(`AI_PROVIDER is ${provider}, but ${only ? 'AI_SUB_PROVIDERS' : 'AI_API_PROVIDERS'} in .env does not list it.`);
  let wanted = '';
  if (val('AI_DEFAULT_ROUTE')) {
    const [m, p, ...rest] = val('AI_DEFAULT_ROUTE').toLowerCase().split(':').map((s) => s.trim()); wanted = `${m}:${alias(p ?? '')}`;
    if (rest.length || !has(wanted)) return invalid(`AI_DEFAULT_ROUTE in .env is not a provider that is set up. ${routes.length ? `Use one of: ${routes.map((r) => r.key).join(', ')}.` : 'None is.'}`);
    if (mode && m !== mode) return invalid(`AI_DEFAULT_ROUTE is ${wanted}, but AI_MODE is ${mode}. Remove one of them from .env.`);
    if (provider && wanted !== `${modeOf(provider)}:${provider}`) return invalid(`AI_DEFAULT_ROUTE is ${wanted}, but AI_PROVIDER is ${provider}. Remove one of them from .env.`);
  }
  const defaultRoute = needsSub ? '' : routes.length === 1 ? routes[0].key : wanted || first || (mode ? (inMode.length === 1 ? inMode[0].key : '')
    : !subList.length && !apiList.length && clis.length === 1 && apiNames.length === 1 ? `api:${apiNames[0]}` : '');
  const sole = (o) => (Object.keys(o).length === 1 ? Object.values(o)[0] : null);
  return { state: routes.length ? 'ready' : 'disabled', error: '', secrets, keyed, leftOutBy: apiList.length ? 'AI_API_PROVIDERS' : provider ? 'AI_PROVIDER' : 'AI_MODE', clis: all, subscriptions, apis, defaultRoute, needsSub, api: sole(apis), subscription: sole(subscriptions), defaultMode: defaultRoute.split(':')[0] };
}
/** To a program, a name that starts with a dash would be an option. */
const badName = (m, cli) => m.length > 120 || /\p{Cc}/u.test(m) || (cli && m.startsWith('-'));
/** Is this no model name that Settings may add for an API? Stricter than for .env, because it comes from a form. Gemini has the name in its address, so there it has to be one plain part of a path. */
export const badApiModelName = (provider, m) => typeof m !== 'string' || !m || KEY_SHAPE.test(m) || /\s|^-|[?#%]|\.\./.test(m) || badName(m, false) || (provider === 'gemini' && (m === '.' || !/^[A-Za-z0-9._-]+$/.test(m)));
/** The models of one provider: { planModel, scoutModel, models, effort, customEfforts } or { error }. effort is empty when .env names none. prefixes: what the settings that count start with, the first one that is filled in wins. */
function readModels(val, provider, prefixes) {
  const [plan, scout] = ['PLAN', 'SCOUT'].map((kind) => prefixes.flatMap((p) => [`${p}_${kind}_MODEL`, `${p}_MODEL`])), more = prefixes.map((p) => `${p}_MODELS`);
  const p = PROVIDERS[provider], cli = !p.detect, split = (k) => val(k).split(',').map((s) => s.trim()).filter(Boolean);
  const bad = (m) => badName(m, cli), isKey = (m) => KEY_SHAPE.test(m) || KEY_SETTINGS.some((k) => val(k) === m);
  const set = [...new Set([...plan, ...scout])].map((k) => [k, val(k) ? [val(k)] : []]).concat(more.map((k) => [k, split(k)]));
  for (const [k, names] of set) {
    if (names.some(bad)) return { error: `${k} in .env must be ${more.includes(k) ? 'model names' : 'a model name'} of 120 characters or less${more.includes(k) ? ', separated by commas' : ''}${cli ? ', not starting with a dash' : ''}.` };
    if (names.some(isKey)) return { error: `${k} in .env has an API key where a model name belongs. Put the name of a model there.` }; // a model name is shown on pages, so a key must never pass for one
    if (provider === 'agy' && names.some((m) => ORCHESTRATOR.test(m))) return { error: `${k} in .env cannot name an Orchestrator model. Those run several agents with tools, which Gift Scout does not allow.` };
  }
  const first = (keys) => keys.map(val).find(Boolean), planModel = first(plan) ?? p.plan, scoutModel = first(scout) ?? p.scout;
  const models = [...new Set([planModel, scoutModel, ...p.models, ...set.flatMap(([, names]) => names)].filter(Boolean))];
  if (models.length > MAX_MODELS) return { error: `${more.filter(val).join(' and ')} in .env makes the list too long. Settings can offer ${MAX_MODELS} models in all, its own included.` };
  // The provider's own list comes first here, whatever the order of the others.
  const lists = [...new Set([prefixOf(provider), ...prefixes])].map((x) => [`${x}_CUSTOM_EFFORTS`, split(`${x}_CUSTOM_EFFORTS`).map((e) => e.toLowerCase())]).filter(([, list]) => list.length);
  const efforts = prefixes.map((x) => [`${x}_EFFORT`, val(`${x}_EFFORT`).toLowerCase()]).filter(([, e]) => e), named = (lists[0] ?? efforts[0])?.[0];
  if (named && provider === 'agy') return { error: `${named} in .env cannot be used: with ${p.label} the effort is part of the model name, such as ${p.plan}. Remove it.` };
  const odd = lists.find(([, list]) => !list.every((e) => EFFORTS.includes(e)))?.[0]; if (odd) return { error: `${odd} in .env is not valid. Use any of: ${EFFORTS.join(', ')}, separated by commas.` };
  const customEfforts = lists.length ? EFFORTS.filter((e) => e === 'default' || lists[0][1].includes(e)) : p.custom, levels = EFFORTS.filter((e) => [customEfforts, ...Object.values(p.efforts)].some((list) => list.includes(e)));
  const wrong = efforts.find(([, e], i) => !(i ? EFFORTS : levels).includes(e))?.[0]; if (wrong) return { error: `${wrong} in .env is not valid. Use one of: ${levels.join(', ')}, or leave it empty.` };
  // Only the first one counts. A model without any levels is passed over while the other one has them: they share this setting, and nothing is sent for it.
  const [setting, effort] = efforts[0] ?? ['', ''], levelsOf = (m) => (Object.hasOwn(p.efforts, m) ? p.efforts[m] : customEfforts), used = [planModel, scoutModel].filter(Boolean), none = used.every((m) => !levelsOf(m).length);
  // A name that did not come with the app is not repeated: it could be something else that was pasted into the wrong line.
  const misfit = effort && effort !== 'default' && used.find((m) => none || (levelsOf(m).length && !levelsOf(m).includes(effort)));
  if (misfit) return { error: `${setting} in .env asks for the effort "${effort}", which ${Object.hasOwn(p.efforts, misfit) ? `the model ${misfit}` : 'the configured model'} (${p.label}) does not have. ${none ? 'Leave it empty.' : `Use one of: ${levelsOf(misfit).join(', ')}, or leave it empty.`}${Object.hasOwn(p.efforts, misfit) ? '' : ` If the model does have it, name it in ${prefixOf(provider)}_CUSTOM_EFFORTS.`}` };
  return { planModel, scoutModel, models, effort, customEfforts };
}
/**
 * A program name to look up in PATH, or a full path: /opt/claude, C:\Program Files (x86)\Claude\claude.exe. No shell ever sees it, and nothing that would mean
 * something to one is accepted, except the spaces and brackets such folders have. Not a network folder, and not a way up to another one.
 */
export function isBinary(s) {
  const windows = /^[a-z]:[\\/]/i.test(s), full = windows || /^\/(?!\/)/.test(s);
  if (!s || s !== s.trim() || s.startsWith('-') || /[^\S ]|[\p{Cc}"'`$&|;<>[\]{}*?!~#%^]/u.test(s) || s.split(/[\\/]/).includes('..')) return false;
  return windows ? !s.includes(':', 2) : full ? !/[\\()]/.test(s) : !/[\\/:() ]/.test(s);
}
/** A CLI on this machine. Never used just because it is installed: it spends the owner's plan. */
function readCli(val, provider, prefixes) {
  const { error, ...models } = readModels(val, provider, prefixes);
  if (error) return { error };
  const setting = `${provider.toUpperCase()}_BIN`, c = { mode: 'subscription', provider, label: PROVIDERS[provider].label, web: true, endpoint: '', bin: val(setting) || provider, ...models };
  if (!isBinary(c.bin)) return { error: `${setting} in .env must be a command name, such as ${provider}, or a full path on this machine, without special characters.` };
  if (provider !== 'agy') return c;
  const quotaReserve = Number(val('AGY_QUOTA_RESERVE') || 0.03), requireTier = val('AGY_REQUIRE_TIER');
  if (!(quotaReserve >= 0 && quotaReserve <= 0.95)) return { error: 'AGY_QUOTA_RESERVE in .env must be a share from 0 to 0.95, like 0.03. 0 turns the check off.' };
  if (requireTier.length > 120 || /\p{Cc}/u.test(requireTier)) return { error: 'AGY_REQUIRE_TIER in .env must be a plan name of 120 characters or less.' };
  return { ...c, quotaReserve, requireTier };
}
/** listed: AI_API_PROVIDERS names it. single: it is the only API, so the general model settings are meant for it. */
function readApi(val, provider, { listed, single }) {
  const invalid = (error) => ({ error }), { label, detect, endpoint } = PROVIDERS[provider], general = single ? 'AI' : prefixOf(provider);
  if (!val(detect)) return invalid(`${listed ? `AI_API_PROVIDERS lists ${provider}` : `AI_PROVIDER is ${provider}`}, but ${detect} is empty. Set it in .env.`);
  const models = readModels(val, provider, [...new Set([prefixOf(provider), general])]);
  if (models.error) return models;
  const c = { mode: 'api', provider, label, web: provider !== 'openai-compatible', endpoint, apiKey: val(detect), baseUrl: '', outputMode: 'auto', ...models };
  if (provider !== 'openai-compatible') return c;

  const raw = val(detect), url = URL.canParse(raw) ? new URL(raw) : null;
  // On the raw text: a bare trailing ? or # leaves url.search and url.hash empty.
  if (/[?#]/.test(raw)) return invalid('AI_BASE_URL must not contain a ? or # part.');
  if (!url || !['http:', 'https:'].includes(url.protocol)) return invalid('AI_BASE_URL must be a full http:// or https:// address, such as http://127.0.0.1:11434/v1.');
  if (url.username || url.password) return invalid('AI_BASE_URL must not contain a username or password. Put the key in AI_API_KEY instead.');
  if (/\/chat\/completions\/*$/i.test(url.pathname)) return invalid('AI_BASE_URL must stop before /chat/completions, such as http://127.0.0.1:11434/v1.');
  if (!c.planModel || !c.scoutModel) return invalid(`AI_BASE_URL needs a model name. Set ${general}_MODEL in .env to a model your server offers, or both ${general}_PLAN_MODEL and ${general}_SCOUT_MODEL.`);
  const outputMode = val('AI_OUTPUT_MODE').toLowerCase() || 'auto';
  if (!OUTPUT_MODES.includes(outputMode)) return invalid(`AI_OUTPUT_MODE in .env is not valid. Use one of: ${OUTPUT_MODES.join(', ')}.`);
  const baseUrl = url.href.replace(/\/+$/, '');
  return { ...c, apiKey: val('AI_API_KEY'), baseUrl, endpoint: baseUrl, outputMode };
}

/** code: not_configured | turned_off | stopped | provider. A message is always fit to show. */
export class AiError extends Error { constructor(message, code = 'provider') { super(message); this.code = code; } }

const NAMES_FORMAT = /response[ _]?(?:format|mime|json|schema)|json_schema|json_object|json mode|structured output|controlled generation|application\/json/i;
const SAYS_NO = /unsupported|incompatible|cannot|can't|(?:not|n't) (?:currently )?(?:be )?(?:support|allow|combin|available|implement|permit)|unavailable|unknown|unrecogni[sz]ed|unexpected|extra inputs|must be/i;
/** A 400 that says the server will not do this response format, as opposed to a bad model or a prompt that is too long. */
const refusesFormat = (status, words) => status === 400 && NAMES_FORMAT.test(words) && SAYS_NO.test(words);
const formatRefused = (e) => e instanceof AiError && e.formatRefused === true;

/** The body of a reply as text, or null when it is larger than MAX_REPLY. The rest of such a reply is never read. */
async function readReply(res) {
  if (!res.body) return '';
  const reader = res.body.getReader(), parts = [];
  const giveUp = () => { reader.cancel().catch(() => {}); return null; };
  if (Number(res.headers.get('content-length')) > MAX_REPLY) return giveUp();
  for (let size = 0; ;) {
    const { done, value } = await reader.read();
    if (done) return new TextDecoder().decode(Buffer.concat(parts));
    size += value.length; if (size > MAX_REPLY) return giveUp(); // counted as it comes in: the length above is only a claim
    parts.push(value);
  }
}

/** Reads the JSON out of an answer that may sit in a code fence or behind a sentence. */
export function parseJson(text) {
  const t = text.trim(), tries = [t, t.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)?.[1], t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)];
  for (const s of tries) if (s) try { return JSON.parse(s); } catch { /* next form */ }
  return undefined;
}

/** What to look for in words that are not ours, and what to put there. In this order: a token before the path or the address it may be a part of. */
const PRIVATE = [
  [/(access|refresh|id)_?token\\*["']?\s*(?:[:=]|%3D)\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\\*["']?[^\s"',;&})\\]+)/gi, '$1_token=[hidden]'],
  [/\bBearer\s+\S+/gi, '[hidden]'], [/eyJ[\w-]+\.[\w-]+(?:\.[\w-]*)?/g, '[hidden]'], [/\b(?:sk-|AIza|ya29\.)[\w*.-]+/g, '[hidden]'],
  [/:\/\/[^\s/@]+@/g, '://[hidden]@'], [/[^\s/@<>()[\]"'`,;:=]+@[^\s/@<>()[\]"'`,;:=]+\.[^\s/@<>()[\]"'`,;:=]+/g, '[email]'],
  [/file:\/\/[^\s"'`<>]+/gi, '[path]'], [/(["'`])(?:~?\/[^/\n]+\/|[A-Za-z]:[\\/])(?:(?!\1).)*\1/g, '[path]'],
  [/(?:\b[A-Za-z]:[\\/]|\\\\[\w.-]+\\)[^\s"'`<>|]*(?: [^\s"'`<>|\\]+\\[^\s"'`<>|]*)*/g, '[path]'],
  [/https?:\/\/[^\s"'`<>]+|~\/[^\s"'`<>:;,|)]+|(?<![\w/])\/[^\s"'`<>:;,|)/]+\/[^\s"'`<>:;,|)]*/gi, (m) => (/^https?:/i.test(m) ? m : '[path]')], // an address stays readable
];

/** A CLI search looks at many results one after the other, so it gets longer than an API call. */
const CLI_MS = { scout: LONGEST_MS, other: 5 * 60_000 };

/**
 * savedRoute(), savedMode() (from before there could be several providers of a kind), savedModel(kind, mode, provider), savedEffort(kind, route), savedSub(provider)
 * ('1' on, '0' off) and savedModels(provider) (the models added for an API, as a JSON list) are the choices made on the Settings page, or null. Asked for every time, so a change there needs no restart.
 * env is what a CLI may get a few harmless variables from, never a key. log gets a line when a CLI fails, without the CLI's own words.
 */
export function createAi({ config, spend, dataDir, env = process.env, savedRoute = () => null, savedMode = () => null, savedModel = () => null, savedEffort = () => null, savedSub = () => null, savedModels = () => null, fetchImpl = (...a) => fetch(...a), log = console.error }) {
  /** Is it an API key that ended up where a model name belongs? By its look, or because it is one of the keys in .env. */
  const isKey = (m) => KEY_SHAPE.test(m) || config.secrets.includes(m);
  const clis = new Map(Object.values(config.clis).filter((c) => !c.error).map((c) => [c.provider, { c, ask: createCli({ c, dataDir, env }) }]));
  const detector = createDetector(clis, { log: (s) => log(safeText(s)) });
  const keyOf = (c) => `${c.mode}:${c.provider}`, inEnv = [...Object.values(config.subscriptions), ...Object.values(config.apis)].map(keyOf);
  /** The one rule on which subscriptions may be used: what was said in Settings counts, on or off, and .env only while nothing was. */
  const isOn = (provider) => { const s = savedSub(provider); return s === null ? Object.hasOwn(config.subscriptions, provider) : s === '1'; };
  const turnedOn = () => [...clis.values()].map(({ c }) => c).filter((c) => isOn(c.provider));
  /** What is wrong with a CLI for as long as it is the default, because the general effort in .env is about it then. */
  const misfitOf = (provider) => (config.clis[provider]?.misfit && wanted().key === `subscription:${provider}` ? config.clis[provider].misfit : '');
  const subsOn = () => turnedOn().filter((c) => !misfitOf(c.provider)), usable = () => [...subsOn(), ...Object.values(config.apis)], find = (key) => usable().find((c) => keyOf(c) === key);
  /** Said about a route that Settings turned off, or turned on while a setting of its CLI cannot be used. Else empty. */
  const offNote = (key) => { const p = CLI.find((x) => key === `subscription:${x}`); return !p || savedSub(p) === null ? '' : isOn(p) ? config.clis[p]?.error ?? misfitOf(p) : turnedOff(PROVIDERS[p].label); };
  /** Why a CLI cannot be used right now, when that is known. Empty means nothing speaks against it, not that it works: every question finds out for itself. */
  const offline = (c) => { const r = c.mode === 'subscription' ? detector.last(c.provider) : null; return r && !r.connected ? r.error : ''; };
  /** The models added in Settings for one API. Anything in there that is no model name is passed over. */
  function addedModels(provider) {
    let list; try { list = JSON.parse(savedModels(provider)); } catch { /* not ours, so nothing was added */ }
    return Array.isArray(list) ? [...new Set(list)].filter((m) => !badApiModelName(provider, m) && !isKey(m)) : [];
  }
  /** What is on offer: the list the program gave when there is one, else the one built in, and always the names from .env, except for agy, which says itself what it has. For an API also those added in Settings, as far as there is room. */
  function modelsOf(c) {
    if (c.mode === 'api') return [...new Set([...c.models, ...addedModels(c.provider)])].slice(0, MAX_MODELS).map((id) => capability(c, id, PROVIDERS[c.provider].models.includes(id) ? 'catalog' : c.models.includes(id) ? 'env' : 'settings'));
    const p = PROVIDERS[c.provider], live = detector.last(c.provider)?.models, known = (id) => p.models.includes(id);
    if (!p.live || !live) return c.models.map((id) => capability(c, id, known(id) ? 'catalog' : 'env'));
    const listed = live.map((m) => {
      const base = capability(c, m.id, 'live'), efforts = m.efforts ? EFFORTS.filter((e) => m.efforts.includes(e)) : [];
      return Object.freeze({ ...base, label: m.label, ...(efforts.length && { efforts: Object.freeze(efforts), defaultEffort: efforts.includes(m.defaultEffort) ? m.defaultEffort : efforts[0] }) });
    });
    return [...listed, ...c.models.filter((id) => !known(id) && !listed.some((m) => m.id === id) && (c.provider !== 'agy' || live.some((m) => m.modelId === id))).map((id) => capability(c, id, 'env'))];
  }
  /** The model of that name, or undefined. stored: it was on offer once. Until the program has been looked at since the start, that is enough: with a question it is checked again. */
  function modelIn(c, list, id, stored) {
    const p = PROVIDERS[c.provider], m = list.find((x) => x.id === id); if (m || !stored || !p.live || detector.last(c.provider)?.connected || typeof id !== 'string' || !id || badName(id, true) || ORCHESTRATOR.test(id) || isKey(id)) return m; // a name that is not on offer could be anything, also a key from before those were refused
    return Object.freeze({ id, label: id, efforts: Object.freeze(p.custom.length ? [...EFFORTS] : []), defaultEffort: p.custom[0] ?? '', source: 'saved' });
  }
  /** The level a model runs at when nobody asks for one: the saved one, else the one from .env, as far as the model has it, else its own. */
  const effortFor = (kind, c, m) => [savedEffort(kind, keyOf(c)), c.effort].find((e) => m.efforts.includes(e)) ?? m.defaultEffort;
  /** What pages may show, and the route one search or chat turn takes from start to end. Never a key. A saved model that is not on offer any more is never replaced: the route is then unavailable, with an empty name for it, until another one is picked. */
  function describe(key) {
    const c = find(key); if (!c) return null;
    let list = modelsOf(c), inSettings = false; const lost = [];
    const pick = (kind, standard) => {
      const saved = savedModel(kind, c.mode, c.provider), m = saved ? modelIn(c, list, saved, true) : list.find((x) => x.id === standard) ?? (standard === PROVIDERS[c.provider][kind] ? list[0] : undefined); // one that .env names is not replaced either
      if (!m) { inSettings ||= !!saved; lost.push({ plan: 'planning', scout: 'searching' }[kind]); return { [`${kind}Model`]: '', [`${kind}Effort`]: '' }; }
      if (!list.includes(m)) list = [...list, m];
      return { [`${kind}Model`]: m.id, [`${kind}Effort`]: effortFor(kind, c, m) };
    };
    const picked = { ...pick('plan', c.planModel), ...pick('scout', c.scoutModel) };
    const error = !lost.length ? '' : inSettings ? `The model saved for ${lost.join(' and ')} is no longer on offer for ${c.label}, so nothing is sent. Pick another model in Settings.`
      : `The model that .env sets for ${lost.join(' and ')} is not on offer for ${c.label}, so nothing is sent. Pick another model in Settings, or correct it in .env.`;
    return Object.freeze({ state: error ? 'unavailable' : 'ready', error, key, mode: c.mode, provider: c.provider, label: c.label, ...picked, models: Object.freeze(list), web: c.web, endpoint: c.endpoint });
  }
  const none = (state, error) => Object.freeze({ state, error, key: '', mode: '', provider: '', label: '', planModel: '', planEffort: '', scoutModel: '', scoutEffort: '', models: Object.freeze([]), web: false, endpoint: '' });
  /** { key, lost }: the route that was asked for, by Settings or else by .env, whether or not it can be used, and what to say when it is not there. key is empty when nothing says which one. */
  function wanted() {
    const chosen = savedRoute(), mode = chosen === null ? savedMode() : null, subs = turnedOn();
    if (chosen !== null) return { key: chosen, lost: `Your saved AI provider is ${config.keyed.some((p) => `api:${p}` === chosen) ? `excluded by ${config.leftOutBy} in .env` : 'no longer configured in .env'}. Pick an available provider in Settings to resume AI features.` };
    // AI_MODE asks for a subscription without naming one: the only one that is on is meant. With none on, an API may be picked, but nothing here does it.
    if (config.needsSub && !subs.length) return { key: '', lost: config.needsSub };
    const key = config.needsSub && subs.length === 1 ? keyOf(subs[0]) : config.defaultRoute;
    if (mode === null) return { key, lost: subs.length + Object.keys(config.apis).length > 1 ? PICK_ONE : PICK_FIRST };
    const matches = inEnv.filter((k) => k.startsWith(`${mode}:`)); // it was saved when .env alone said what there is, so what Settings turned on since does not count
    return { key: matches.length === 1 ? matches[0] : matches.includes(key) ? key : '', lost: matches.length ? PICK_ONE
      : `Your saved AI mode (${{ subscription: 'Subscription', api: 'API' }[mode] ?? 'unknown'}) is no longer configured in .env. Pick an available AI mode in Settings to resume AI features.` };
  }
  /** The route in use right now. A saved choice that is gone or turned off stops here, and so does one that could mean several: anything else would spend something that was not chosen. */
  function current() {
    if (config.state === 'invalid') return none('invalid', config.error);
    const { key, lost } = wanted();
    if (offNote(key)) return none('unavailable', offNote(key));
    if (!usable().length && !config.needsSub) return none('disabled', '');
    const c = find(key); if (!c) return none('unavailable', lost);
    return offline(c) ? none('unavailable', offline(c)) : describe(key);
  }
  /** What Settings knows about one CLI: { provider, label, on, connected, error }. connected is null while nobody has looked. One that cannot be used can still be on, so that it can be turned off. */
  function subscription(provider) {
    const c = config.clis[provider] ?? { error: 'Not looked for, because .env has to be corrected first.' }, r = detector.last(provider), wrong = c.error ?? misfitOf(provider);
    return { provider, label: PROVIDERS[provider].label, on: isOn(provider), connected: wrong ? false : r?.connected ?? null, error: wrong || (r?.error ?? '') };
  }
  /** [state, reason, note] of a CLI or of an API: why it cannot be picked, in a few words, and what to do about it. */
  function subscriptionState(provider) {
    const { on, connected, error } = subscription(provider);
    return !clis.has(provider) || misfitOf(provider) ? ['invalid', 'needs a fix in .env', error] : connected === false ? ['not_connected', 'not connected', error] : on ? ['ready', '', ''] : ['off', 'off', ''];
  }
  function apiState(provider) {
    const { detect } = PROVIDERS[provider];
    if (config.apis[provider]) return ['configured', '', ''];
    if (!config.keyed.includes(provider)) return ['not_set', 'not set in .env', `Set ${detect}${provider === 'openai-compatible' ? ' and AI_MODEL' : ''} in .env`];
    return config.state === 'invalid' ? ['invalid', 'needs a fix in .env', 'Not used until .env is corrected.'] : ['excluded', 'excluded by .env', `${detect} is set, but ${config.leftOutBy} leaves it out. List it in AI_API_PROVIDERS to offer it.`];
  }
  /** Text from outside made safe to show: no keys, tokens, email addresses or places on a disk, one line, short. */
  function safeText(text) {
    let s = String(text ?? '');
    for (const k of [...config.secrets].sort((a, b) => b.length - a.length)) s = s.replaceAll(k, '[hidden]').replaceAll(encodeURIComponent(k), '[hidden]');
    if (s.length > 4000) s = s.slice(0, 4000).replace(/\S*$/, ''); // whole words only: half a token would not be recognized
    for (const [re, to] of PRIVATE) s = s.replace(re, to);
    return s.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 200);
  }
  const late = (who, signal) => (signal?.aborted ? new AiError('Stopped.', 'stopped') : new AiError(`${who} took too long to answer. Try again.`));
  const refused = ({ label }) => new AiError(`${label} declined to answer this request.`);
  const cutOff = ({ label }) => new AiError(`${label} ran out of room before finishing its answer. Try again, or use a different model.`);

  /** Asked again right before anything is sent: the model may have been removed in Settings since the search or the chat turn began. */
  const stillOffered = (c, model) => { if (!modelIn(c, modelsOf(c), model, true)) throw new AiError(`The model picked for this is no longer on offer for ${c.label}, so nothing was sent. Pick another model in Settings.`, 'not_configured'); };
  /** One POST with its own spend reservation, to the account of the provider in c and of no other. Without a clear answer the reservation stays: the provider may bill it. */
  async function send({ c, url, headers, body, model, kind, web, maxTokens, runId, signal, deadline }) {
    const { provider, label, baseUrl } = c;
    if (signal?.aborted || deadline.aborted) throw late(label, signal);
    stillOffered(c, model);
    const payload = JSON.stringify(body), about = { provider, model, web };
    const id = spend.reserve({ provider, model, kind, runId, est: estimateUsd({ ...about, chars: payload.length, maxTokens }, spend.now()) });
    let res, text;
    try {
      // Following a redirect could hand the API key to another host.
      res = await fetchImpl(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', ...headers }, body: payload, signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
      text = await readReply(res);
    } catch (e) {
      if (signal?.aborted || deadline.aborted) throw late(label, signal);
      // These two mean no connection was ever made, so nothing can be billed. Only the cause is shown: the message of a refused header quotes the key.
      if (!res && ['ENOTFOUND', 'ECONNREFUSED'].includes(e?.cause?.code)) spend.settle(id, 0);
      const why = safeText(e?.cause?.code ?? e?.cause?.message);
      throw new AiError(`Could not reach ${label}${why ? ` (${why})` : ''}.`);
    }
    if (text === null) throw new AiError(`${label} sent a reply that is too large, so the rest of it was not read. Try again, or use a different model.`);
    let json; try { json = JSON.parse(text); } catch { /* a proxy's error page, or a cut-off answer */ }
    const err = (Array.isArray(json) ? json[0] : json)?.error;
    if (!res.ok || err) { // some gateways report a failure with status 200
      const said = safeText(typeof err === 'string' ? err : err?.message ?? json?.message ?? '');
      const hint = baseUrl && res.status === 404 ? ' Check AI_BASE_URL, including its API prefix such as /v1.' : '';
      // The provider's own words are judged here and then dropped: they can quote the key, so no error object carries them.
      const words = [err?.message ?? err, err?.param, err?.code].filter((x) => typeof x === 'string').join(' ');
      throw Object.assign(new AiError(`${label} returned an error (HTTP ${res.status})${said ? `: ${said}` : '.'}${hint}`), { formatRefused: refusesFormat(res.status, words) });
    }
    if (!json || typeof json !== 'object') throw new AiError(`${label} sent a reply that is not JSON.`);
    spend.settle(id, actualUsd(about, json, spend.now()));
    return json;
  }

  // One adapter per API: sends the question in its shape, returns { text, sources }. q.c holds the settings of the provider this question goes to.
  const adapters = {
    async gemini({ system, user, schema, web, ...q }) {
      if (badApiModelName('gemini', q.model)) throw new AiError('That is not the name of a Gemini model, so nothing was sent. Pick another model in Settings, or correct the name in .env.', 'not_configured'); // .env takes more, but here it becomes part of the address
      const ask = async (structured) => {
        const reply = await send({ ...q, web, url: `${q.c.endpoint}/v1beta/models/${encodeURIComponent(q.model)}:generateContent`, headers: { 'x-goog-api-key': q.c.apiKey }, body: {
          systemInstruction: { parts: [{ text: structured ? system : system + jsonOnly(schema) }] }, contents: [{ role: 'user', parts: [{ text: user }] }],
          ...(web && { tools: [{ google_search: {} }] }),
          generationConfig: { maxOutputTokens: q.maxTokens, ...(q.effort && { thinkingConfig: { thinkingLevel: q.effort.toUpperCase() } }), ...(structured && { responseMimeType: 'application/json', responseJsonSchema: schema }) },
        } });
        const c = reply.candidates?.[0];
        if (reply.promptFeedback?.blockReason || ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'].includes(c?.finishReason)) throw refused(q.c);
        if (c?.finishReason === 'MAX_TOKENS') throw cutOff(q.c);
        return { text: (c?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join(''),
          sources: (c?.groundingMetadata?.groundingChunks ?? []).filter((g) => typeof g?.web?.uri === 'string').map((g) => ({ url: g.web.uri, title: String(g.web.title ?? '') })) };
      };
      // Older models refuse Google Search together with a response schema.
      try { return await ask(true); } catch (e) { if (!web || !formatRefused(e)) throw e; return ask(false); }
    },

    async openai({ name, system, user, schema, web, ...q }) {
      const reply = await send({ ...q, web, url: `${q.c.endpoint}/v1/responses`, headers: { authorization: `Bearer ${q.c.apiKey}` }, body: {
        model: q.model, instructions: system, input: user, max_output_tokens: q.maxTokens, store: false, ...(q.effort && { reasoning: { effort: q.effort } }),
        text: { format: { type: 'json_schema', name, strict: true, schema } }, ...(web && { tools: [{ type: 'web_search' }], max_tool_calls: MAX_SEARCHES }),
      } });
      const parts = (Array.isArray(reply.output) ? reply.output : []).filter((i) => i?.type === 'message').flatMap((i) => i.content ?? []);
      if (parts.some((p) => p?.type === 'refusal') || reply.incomplete_details?.reason === 'content_filter') throw refused(q.c);
      if (reply.status === 'incomplete') throw cutOff(q.c);
      if (reply.status === 'failed') throw new AiError(`${q.c.label} could not finish this request. Try again.`);
      return { text: parts.filter((p) => p?.type === 'output_text').map((p) => p.text ?? '').join('') };
    },

    async anthropic({ system, user, schema, web, ...q }) {
      const messages = [{ role: 'user', content: user }];
      for (let turn = 0; ; turn++) {
        const reply = await send({ ...q, web, url: `${q.c.endpoint}/v1/messages`, headers: { 'x-api-key': q.c.apiKey, 'anthropic-version': '2023-06-01' }, body: {
          model: q.model, max_tokens: q.maxTokens, system, messages, output_config: { format: { type: 'json_schema', schema }, ...(q.effort && { effort: q.effort }) },
          ...(web && { tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: MAX_SEARCHES }] }),
        } });
        if (reply.stop_reason === 'refusal') throw refused(q.c);
        if (reply.stop_reason === 'max_tokens') throw cutOff(q.c);
        if (reply.stop_reason !== 'pause_turn') return { text: (reply.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('') };
        if (turn === 3) throw new AiError(`${q.c.label} kept searching without finishing. Try again.`);
        messages.push({ role: 'assistant', content: reply.content }); // unchanged, as the API asks
      }
    },

    async 'openai-compatible'({ name, system, user, schema, ...q }) {
      const ask = async (mode) => {
        const reply = await send({ ...q, web: false, url: `${q.c.endpoint}/chat/completions`, headers: q.c.apiKey ? { authorization: `Bearer ${q.c.apiKey}` } : {}, body: {
          model: q.model, max_tokens: q.maxTokens, ...(q.effort && { reasoning_effort: q.effort }), messages: [{ role: 'system', content: mode === 'json_schema' ? system : system + jsonOnly(schema) }, { role: 'user', content: user }],
          ...(mode === 'json_schema' && { response_format: { type: 'json_schema', json_schema: { name, strict: true, schema } } }),
          ...(mode === 'json_object' && { response_format: { type: 'json_object' } }),
        } });
        const c = reply.choices?.[0], content = c?.message?.content ?? '';
        if (c?.message?.refusal || c?.finish_reason === 'content_filter') throw refused(q.c);
        if (c?.finish_reason === 'length') throw cutOff(q.c);
        return { text: typeof content === 'string' ? content : content.map((p) => p?.text ?? '').join('') };
      };
      if (q.c.outputMode !== 'auto') return ask(q.c.outputMode);
      try { return await ask('json_schema'); } catch (e) {
        if (!formatRefused(e)) throw e;
        try { return await ask('json_object'); } catch (e2) { if (formatRefused(e2)) e2.message += ' Try setting AI_OUTPUT_MODE=prompt in .env.'; throw e2; }
      }
    },
  };

  /** No spend reservation: this runs on the owner's plan, not on an API bill. Whatever goes wrong here ends the question; an API never takes over. */
  async function askCli({ c, model, kind, timeoutMs, ...q }) {
    stillOffered(c, model);
    try { return { text: await clis.get(c.provider).ask({ ...q, model, timeoutMs: Math.max(timeoutMs, CLI_MS[kind] ?? CLI_MS.other) }) }; } catch (e) {
      const { code, detail } = asCliError(e);
      if (code === 'stopped') throw new AiError('Stopped.', 'stopped');
      if (detail) log(`${c.label} failed (${code}): ${safeText(detail)}`);
      const { efforts, plan } = PROVIDERS[c.provider]; throw new AiError(cliMessage(code, c, Object.hasOwn(efforts, model) || model === plan ? model : '')); // no name that is not ours
    }
  }

  return {
    /** state: ready | disabled | invalid | unavailable. A getter, because Settings can change it at any moment. */
    get status() { return current(); },
    /** The key of the route that Settings or .env ask for, whether or not it can be used right now. Empty when nothing says which one. */
    get wanted() { return wanted().key; },
    /** Every route that is set up or turned on, subscriptions first. One whose CLI is known not to be connected has the state unavailable and says why. */
    get routes() { return Object.freeze(usable().map((c) => { const r = describe(keyOf(c)), error = offline(c); return error ? Object.freeze({ ...r, state: 'unavailable', error }) : r; })); },
    /** One of them by its key, such as subscription:agy, or null when it cannot be used. */
    route: (key) => { const c = find(key); return c && !offline(c) ? describe(key) : null; },
    /** The routes by mode, for a request that names no more than that. A mode with several providers is left out: it would not say which. */
    get modes() { return Object.fromEntries(['subscription', 'api'].map((m) => [m, usable().filter((c) => c.mode === m)]).filter(([, list]) => list.length === 1).map(([m, [c]]) => [m, describe(keyOf(c))])); },
    get ready() { return current().state === 'ready'; },
    /** Every CLI there is, for the switches in Settings. */
    get subscriptions() { return CLI.map(subscription); },
    /** Every provider there is, usable or not: { key, mode, provider, label, state, reason, note }. state is ready for a CLI or configured for an API, and then reason is empty and route(key) has it. Never a key. */
    get providers() { return LISTED.map((provider) => { const mode = modeOf(provider), [state, reason, note] = (mode === 'api' ? apiState : subscriptionState)(provider); return { key: `${mode}:${provider}`, mode, provider, label: PROVIDERS[provider].label, state, reason, note }; }); },
    /** The models added in Settings for one API, also those there is no room for. */
    savedApiModels: addedModels, maxModels: MAX_MODELS, isKey,
    /** Looks which CLIs are here and signed in to a subscription, without a question. See createDetector for the options. only counts the ones turned on when it is 'on'. */
    probeSubscriptions: ({ only, ...o } = {}) => detector.probe({ ...o, ...(only && { only: only === 'on' ? [...clis.keys()].filter(isOn) : only }) }),
    /**
     * The one check on a route that is asked for by name, ready for ask(). When any part of it is not set up this throws: another way would spend something that was not chosen.
     * saved: { route: key, planModel, planEffort, scoutModel, scoutEffort } for a choice made just now, or the same with mode, provider and endpoint as a search has stored it.
     * An effort that is left out is the one the model would run at anyway. One that the model does not have is refused.
     * A stored one has to go to the same address too. Searches from before the address was stored pass without it, except on a server of the user's own, which could be any.
     */
    resolveRoute(saved) {
      const { route, mode, provider, endpoint = saved?.baseUrl } = saved ?? {}, key = route ?? `${mode}:${provider}`, c = find(key), now = describe(key);
      if (offNote(key)) throw new AiError(offNote(key), 'turned_off');
      const same = endpoint === undefined ? route !== undefined || provider !== 'openai-compatible' : endpoint === now?.endpoint;
      const part = (kind) => {
        const m = now && modelIn(c, now.models, saved[`${kind}Model`], route === undefined || endpoint !== undefined), effort = saved?.[`${kind}Effort`] || (m && effortFor(kind, c, m));
        return m && (m.efforts.includes(effort) || (!m.efforts.length && !effort)) && { [`${kind}Model`]: m.id, [`${kind}Effort`]: effort };
      }, plan = part('plan'), scout = part('scout');
      if (!same || !plan || !scout) throw new AiError('The AI provider or model this search started with is no longer configured. Start a new search.', 'not_configured');
      return Object.freeze({ ...now, state: 'ready', error: '', ...plan, ...scout }); // both are on offer, whatever became of the ones in Settings
    },
    /** kind: plan | scout | pick | profile. Resolves to { data, sources }; every failure is an Error with a message fit to show. route: ai.status as it was when a search began, so that all its questions go the same way. */
    async ask({ kind, name, system, user, schema, web = false, maxTokens, timeoutMs, signal, runId = null, route = current() }) {
      const c = find(route.key), level = kind === 'scout' ? route.scoutEffort : route.planEffort, room = roomFor(level);
      if (route.state !== 'ready' || !c) throw new AiError(route.error || offNote(route.key) || NOT_CONFIGURED, 'not_configured');
      const q = { c, kind, system, user, web: web && route.web, signal, schema: providerSchema(schema), model: kind === 'scout' ? route.scoutModel : route.planModel, effort: level === 'default' ? '' : level };
      if (room > 1) timeoutMs = Math.max(timeoutMs, c.mode === 'subscription' ? LONGEST_MS : 5 * 60_000);
      const answer = route.mode === 'subscription' ? await askCli({ ...q, timeoutMs })
        : await adapters[route.provider]({ ...q, name, maxTokens: maxTokens * room, runId, deadline: AbortSignal.timeout(timeoutMs) }); // one deadline for every request of this question
      if (!answer.text.trim()) throw new AiError(`${route.label} sent an empty answer. Try again.`);
      const data = parseJson(answer.text);
      if (data === undefined) throw new AiError(`${route.label} sent an answer that is not valid JSON. Try again, or use a different model.`);
      try { return { data: validate(schema, data), sources: answer.sources ?? [] }; } catch (e) { throw new AiError(`${route.label} sent an answer in the wrong shape (${safeText(e.message)}). Try again, or use a different model.`); }
    },
  };
}
