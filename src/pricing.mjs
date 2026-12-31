// What an AI call costs, and the monthly limit. LOCAL ESTIMATES from public price lists: your provider's bill is what counts.
// Sources, read on AS_OF (standard paid tier, USD). Update the numbers and AS_OF together.
//   https://ai.google.dev/gemini-api/docs/pricing   https://platform.openai.com/docs/pricing
//   https://platform.claude.com/docs/en/about-claude/pricing
import { randomUUID } from 'node:crypto';
import { tx } from './db.mjs';
import { today } from './dates.mjs';

export const AS_OF = '2026-12-30';

/** USD per 1M tokens. Output includes thinking tokens. `over`: dearer rates once the input passes that many tokens. */
const TOKENS = {
  'gemini-3.5-flash-lite': { in: 0.30, out: 2.50 },
  'gemini-3.8-flash': { in: 0.75, out: 3.75, next: { from: '2027-01-01', in: 1.50, out: 7.50 } }, // announced price change
  'gemini-3.1-pro-preview': { in: 2, out: 12, over: { tokens: 200_000, in: 4, out: 18 } },
  'gpt-6-luna': { in: 0.10, out: 0.50 }, 'gpt-6-sol': { in: 2, out: 10 }, 'gpt-6.1-sol': { in: 2, out: 10 }, 'gpt-6.2-sol': { in: 2, out: 10 }, 'gpt-6.1-terra': { in: 1, out: 5 },
  'claude-haiku-4-5': { in: 1, out: 5 }, 'claude-haiku-5-5': { in: 0.10, out: 0.50, over: { tokens: 100_000, in: 0.50, out: 2.50 } },
  'claude-sonnet-4-6': { in: 3, out: 15 }, 'claude-sonnet-5-5': { in: 2, out: 10 }, 'claude-sonnet-5-6': { in: 2, out: 10 },
  'claude-opus-5-5': { in: 4, out: 20 }, 'claude-opus-5-6': { in: 4, out: 20 },
};
/** A model that is not listed counts at a high price, so the limit errs on the safe side. */
const UNKNOWN = { in: 10, out: 50 };
/** USD per web search. Google gives some away each month; that is not counted here. */
const SEARCH = { gemini: 0.014, openai: 0.010, anthropic: 0.010, 'openai-compatible': 0 };
export const MAX_SEARCHES = 5; // assumed per request. OpenAI and Anthropic are told to stop there; Gemini and its Google Search take no such cap, so it may do more
const SEARCH_INPUT = 60_000; // tokens of search results a request may read, billed as input
const CHARS_PER_TOKEN = 3; // on the high side
/** How many times the usual length an answer may have at this effort. Thinking counts as output, so without more room a hard thinker would be cut off. */
export const roomFor = (effort) => ({ high: 2, xhigh: 4, max: 4, ultra: 4 })[effort] ?? 1;

function usd(provider, model, input, output, searches, at) {
  const key = model.replace(/^models\//, '').replace(/-\d{8}$/, '');
  let p = Object.hasOwn(TOKENS, key) ? TOKENS[key] : UNKNOWN;
  if (p.next && at.toISOString().slice(0, 10) >= p.next.from) p = p.next;
  if (p.over && input > p.over.tokens) p = p.over;
  return (input * p.in + output * p.out) / 1e6 + searches * (SEARCH[provider] ?? 0.014);
}
/** Before a call: the whole allowed answer, MAX_SEARCHES searches and an allowance for what they return. High on purpose, but not a ceiling. */
export const estimateUsd = ({ provider, model, chars, maxTokens, web = false }, at = new Date()) =>
  usd(provider, model, Math.ceil(chars / CHARS_PER_TOKEN) + (web ? SEARCH_INPUT : 0), maxTokens, web ? MAX_SEARCHES : 0, at);

const count = (n) => Number.isFinite(n) && n >= 0;
/** After it: what the reply says was used. null when the counts are missing or make no sense, so a call never undercounts. */
export function actualUsd({ provider, model, web = false }, reply, at = new Date()) {
  let input, output, searches = 0;
  if (provider === 'gemini') {
    const u = reply?.usageMetadata;
    input = (u?.promptTokenCount ?? NaN) + (u?.toolUsePromptTokenCount ?? 0); output = (u?.candidatesTokenCount ?? NaN) + (u?.thoughtsTokenCount ?? 0);
    // Google says the queries it lists are not the number it bills, so the full reservation for searches stays.
    if (web) searches = Math.max(MAX_SEARCHES, reply?.candidates?.[0]?.groundingMetadata?.webSearchQueries?.length ?? 0);
  } else if (provider === 'openai') {
    input = reply?.usage?.input_tokens; output = reply?.usage?.output_tokens;
    searches = (Array.isArray(reply?.output) ? reply.output : []).filter((i) => i?.type === 'web_search_call' && (i.action?.type ?? 'search') === 'search').length;
  } else if (provider === 'anthropic') {
    const u = reply?.usage;
    input = (u?.input_tokens ?? NaN) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0); output = u?.output_tokens;
    searches = u?.server_tool_use?.web_search_requests ?? 0;
  } else { input = reply?.usage?.prompt_tokens; output = reply?.usage?.completion_tokens; }
  if (![input, output, searches].every(count) || input === 0 || output === 0) return null;
  return usd(provider, model, input, output, searches, at);
}

export class BudgetError extends Error { code = 'budget'; }

/**
 * The monthly guard: conservative, local and based on estimates. It is not a hard cap on the bill.
 * Every AI request reserves its estimate first; a crash leaves the reservation standing. A call can turn out dearer than
 * its reservation. Then the higher amount is recorded, and what it went over by counts against the calls after it.
 */
export function createSpend(db, { budgetUsd = 10, now = () => new Date() } = {}) {
  const month = () => today(now()).slice(0, 7);
  const used = (m = month()) => db.prepare('SELECT COALESCE(SUM(COALESCE(actual_usd, est_usd)), 0) usd FROM spend WHERE month = ?').get(m).usd;
  return {
    used, budgetUsd, now,
    remaining: () => (budgetUsd > 0 ? Math.max(0, budgetUsd - used()) : Infinity),
    /** Checks the limit and writes the reservation in one transaction, so two calls at once cannot both take the last of it. */
    reserve: ({ provider, model, kind, est, runId = null }) => tx(db, () => {
      const m = month();
      if (budgetUsd > 0 && used(m) + est > budgetUsd + 1e-9) throw new BudgetError(`This would pass the monthly AI limit of $${budgetUsd}. Raise MONTHLY_BUDGET_USD in .env and restart, or wait for next month.`);
      const id = randomUUID();
      db.prepare('INSERT INTO spend (call_id, month, provider, model, kind, est_usd, run_id) VALUES (?,?,?,?,?,?,?)').run(id, m, provider, model, kind, est, runId);
      return id;
    }),
    /** Only the first answer for a call counts. null (no usable numbers) keeps the estimate. */
    settle: (id, actual) => { if (actual != null) db.prepare('UPDATE spend SET actual_usd = ? WHERE call_id = ? AND actual_usd IS NULL').run(actual, id); },
  };
}
