// The AI providers that are programs on this machine, signed in to a subscription: agy, claude and codex.
// Each gets one question, no key and no tools, except its own web search during a search. Before a question is sent the
// program has to know every option that shuts it in and to show that it runs on a subscription, and a tool that starts
// without being allowed ends the run.
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CliError, asCliError, childEnv, homeOf, readRegular, runCli, systemTool } from './cli-exec.mjs';
import { jsonOnly } from './validate.mjs';

const GATE = fileURLToPath(new URL('./agy-gate.mjs', import.meta.url)), exec = promisify(execFile);
const HELD_PER_JOB = 0.01, CHECK_MS = 15_000, PROBE_MS = 30_000, PROBE_AGE_MS = 15_000, MAX_LISTED = 50;
/** The longest one question may take. A sign-in that ends sooner counts as run out. */
export const LONGEST_MS = 15 * 60_000;
/** agy models that hand the work to several agents, which means tools. */
export const ORCHESTRATOR = /orchestrator/i;

const SIGN_IN = { agy: 'agy', claude: 'claude auth login', codex: 'codex login' };
const signIn = (c) => `Run "${SIGN_IN[c.provider]}" in a terminal, sign in with your subscription, then try again.`;
/** What the user is told. The program's own words are read to pick one of these and then dropped: not even the server log gets them. */
const MESSAGES = {
  auth: (c) => `${c.label} is not signed in. ${signIn(c)}`,
  auth_unknown: (c) => `${c.label} did not confirm which account it uses, so nothing was sent. ${signIn(c)}`,
  auth_api: (c) => `${c.label} is not signed in to a subscription, so this could be billed to an API account. Nothing was sent. ${signIn(c)}`,
  auth_none: (c) => `${c.label} has no sign-in file, so nothing was sent. ${signIn(c)} A sign-in that is only in the system keyring does not work here.`,
  auth_file: (c) => `The sign-in file of ${c.label} (auth.json) cannot be trusted, so nothing was sent. It has to be a regular file that is yours and that nobody else can read, and neither it nor a folder above it may be a link. ${signIn(c)}`,
  auth_old: (c) => `The sign-in of ${c.label} is about to run out, or does not say how long it lasts, so nothing was sent. ${signIn(c)}`,
  auth_settings: (c) => `${c.label} has its own settings for which account or model provider to use, or they cannot be read, so this could be billed to an API account. Nothing was sent. Check modelProvider in its settings.json, then try again.`,
  auth_plan: (c) => `${c.label} is signed in to a plan that Gift Scout does not know as a subscription, so nothing was sent. The server log has its name.`,
  options: (c) => `${c.label} on this machine does not offer every option that keeps its tools and your own rules out, so nothing was sent. Update it, then try again. The server log says more.`,
  tier: (c) => `${c.label} is not signed in to the plan that AGY_REQUIRE_TIER in .env asks for, so nothing was sent.`,
  quota: (c) => `The subscription behind ${c.label} is at its limit for now. Try again after it resets.`,
  quota_unknown: () => 'Could not read how much of the subscription is left, so nothing was sent. Try again, or see AGY_QUOTA_RESERVE in .env.',
  model: (c, model) => `${c.label} does not offer ${model ? `the model "${model}"` : 'the chosen model'} on this subscription. Pick another one in Settings, or check the model names in .env.`,
  not_found: (c) => `${c.label} was not found. Install it on the machine that runs Gift Scout and sign in, or set ${c.provider.toUpperCase()}_BIN in .env to its full path.`,
  unsupported_windows_shim: (c) => `${c.label} is installed, but only as a .cmd or .bat file of a kind that Gift Scout does not start. Set ${c.provider.toUpperCase()}_BIN in .env to the full path of its .exe file, or of its Node script (.js, .mjs or .cjs), then restart Gift Scout.`,
  jobs: (c) => `Windows PowerShell could not start ${c.label} in a way that keeps it under control, so nothing was sent. An antivirus program or a policy can be in the way. The server log says why.`,
  timeout: (c) => `${c.label} took too long to answer. Try again.`,
  too_large: (c) => `${c.label} sent far more than an answer should hold, so it was stopped. Try again.`,
  policy: (c) => `${c.label} tried to use a tool that Gift Scout does not allow, so it was stopped. Try again.`,
  no_models: (c) => `${c.label} offers no Gemini model on this subscription.`,
  gate: () => 'The check that keeps tools turned off did not work, so nothing was sent. The server log says why.',
  crashed: (c) => `${c.label} stopped unexpectedly. Try again. The server log says more.`,
};
export const cliMessage = (code, c, model) => (MESSAGES[code] ?? MESSAGES.crashed)(c, model);

/** Which of the errors above a program's own words mean. */
function classify(text) {
  if (/quota|resource.?exhausted|rate.?limit|too many requests|\b429\b|usage limit|hit your [\w -]*limit|spending limit|out of credits/i.test(text)) return 'quota';
  if (/unauthenticated|unauthorized|not (?:logged|signed) in|(?:log|sign).?in (?:is )?required|run \/login|\b401\b|invalid_grant/i.test(text)) return 'auth';
  if (/model\b.{0,120}(?:not (?:exist|found|supported|available)|no access)/i.test(text)) return 'model';
  return 'crashed';
}
const ended = ({ code, stderr }, said = '') => new CliError(classify(`${said}\n${stderr}`), `exit ${code}`);
/** The name of a plan, for the log, when it looks like one. */
const planName = (s) => (/^[\w.-]{1,120}$/.test(s) ? `signed in to "${s}"` : 'signed in to a plan with an unusual name');
const event = (line) => { try { const e = JSON.parse(line); return e !== null && typeof e === 'object' ? e : {}; } catch { return {}; } }; // anything else it prints is not for us
const readAll = async (io) => { let out = ''; io.onLine((line) => { out += `${line}\n`; }); io.end(); return { ...await io.closed, out }; };
/** Runs a short question about the program itself. Whatever goes wrong with it counts as "unknown", never as fine. */
const check = (run, args, unknown, more) => run({ timeoutMs: CHECK_MS, args, session: readAll, ...more })
  .catch((e) => { throw ['stopped', 'not_found', 'unsupported_windows_shim', 'jobs'].includes(e.code) ? e : new CliError(unknown, asCliError(e).code); });

// ---- before the first question ----
/** What each program has to offer, going by its own help. */
const OPTIONS = {
  agy: [['acp', '--help'], ['--include-default-customizations']],
  claude: [['--help'], ['--tools', '--setting-sources', '--safe-mode', '--strict-mcp-config', '--mcp-config', '--permission-mode', '--permission-prompts', '--json-schema', '--no-session-persistence', '--disable-slash-commands', '--effort']],
  codex: [['exec', '--help'], ['--ephemeral', '--ignore-user-config', '--ignore-rules', '--disable', '--sandbox', '--output-schema', '--skip-git-repo-check', '--json']],
};
/** Is there a line that explains this option? A mention inside the text of another one, further to the right, does not count. */
const explains = (help, option) => new RegExp(`^ {0,8}(?:--?[\\w-]+,? +)*${option}(?![\\w-])`, 'm').test(help);
/** Codex features next to TOOLS_OFF that not every version has, and that refuse to start when they are named to one without them. */
const MAY_HAVE = ['hooks', 'plugins', 'view_image'];
async function look({ provider }, run) {
  const [args, wanted] = OPTIONS[provider], more = provider === 'codex' ? { vars: (jobDir) => ({ CODEX_HOME: jobDir }) } : {}; // an empty home, not the user's
  const { code, out, stderr } = await check(run, args, 'options', more), missing = wanted.filter((option) => !explains(`${out}\n${stderr}`, option));
  if (code !== 0 || missing.length) throw new CliError('options', `exit ${code}, missing: ${missing.join(', ')}`);
  if (provider !== 'codex') return {};
  const list = await check(run, ['features', 'list'], 'options', more), has = new Set(list.out.split('\n').map((line) => line.trim().split(/\s+/)[0]));
  if (list.code !== 0 || !has.has('shell_tool')) throw new CliError('options', `exit ${list.code}, no list of features`);
  return { off: MAY_HAVE.filter((f) => has.has(f)) };
}
const looked = new Map();
export const resetProbes = () => looked.clear();
/** Once per program, and again after a failure, so that an update needs no restart. No question and no account is involved. */
export function probe(c, run) {
  const key = `${c.provider} ${c.bin}`;
  if (!looked.has(key)) { const found = look(c, run); looked.set(key, found); found.catch(() => looked.delete(key)); }
  return looked.get(key);
}
/** A name from outside that is fit for a list, a command line and the database. */
const isName = (s) => typeof s === 'string' && s.trim() === s && s !== '' && s.length <= 120 && !s.startsWith('-') && !/\p{Cc}/u.test(s);
const isSet =(v) => ![undefined, null, ''].includes(v);

const rules = (web) => (web ? '\n\nYour only tool is web search. You cannot run commands, read files or open pages in any other way. When a page cannot be opened, work from what the search results say.'
  : '\n\nUse no tools, commands, scripts or file reads. Everything you need is in the message.');

// ---- agy: the Agent Client Protocol, JSON-RPC over stdin and stdout ----
/**
 * The hook for the shell that agy hands it to, sh -c or on Windows cmd /c: { command, script }. script is what gate.cmd next to hooks.json has to hold, null
 * elsewhere. On Windows agy may escape quotes on their way to cmd, which breaks any line that has some. So the line there has neither quotes nor spaces, and the
 * file has the rest. cmd has no way to write some characters safely; a path with one of those is refused.
 */
export function buildHook(parts, platform = process.platform) {
  if (platform !== 'win32') return { command: parts.map((p) => `'${p.replaceAll("'", `'\\''`)}'`).join(' '), script: null };
  if (parts.some((p) => /[%"!&|<>^\p{Cc}]|\\$/u.test(p))) throw new CliError('gate', 'the path of Node or of Gift Scout has a character that cmd cannot take');
  const line = parts.map((p) => `"${p}"`).join(' '), utf8 = /[^\x20-\x7e]/.test(line) ? `"${systemTool(process.env, 'chcp.com')}" 65001 <nul >nul\r\n` : ''; // else cmd reads a name with an accent in the code page of the system
  return { command: '.\\gate.cmd', script: `@echo off\r\n${utf8}${line}\r\n` };
}
/** What the gate has to say in each mode before a question may be sent. What it cannot read is a no as well. */
const tool = (name) => JSON.stringify({ toolCall: { name } }), GATE_TESTS = [false, true].map((web) => [[tool('search_web'), web ? 'ask' : 'deny'], ...[tool('run_command'), tool('read_file'), tool('WebFetch'), '{not-json'].map((input) => [input, 'deny'])]);
/**
 * Puts the hook in place. agy ignores one that does not run, so the very hook this job gets proves itself first: in the mode of this job, through the same shell and from
 * the same folder. On Windows also with quotes around it, the other way it may arrive there. Only then hooks.json names it.
 */
export async function installGate(jobDir, web, { gate = GATE, env = process.env } = {}) {
  const { command, script } = buildHook([process.execPath, gate, web ? '1' : '0']), cwd = path.join(jobDir, '.agents');
  const [shell, flag] = script ? [systemTool(env, 'cmd.exe'), '/c'] : ['/bin/sh', '-c'], tests = (script ? [command, `"${command}"`] : [command]).flatMap((line) => GATE_TESTS[Number(web)].map((t) => [line, ...t]));
  const ask = async ([line, input]) => {
    const run = exec(shell, [flag, line], { cwd, env: childEnv(env), timeout: 10_000, windowsHide: true, windowsVerbatimArguments: true });
    run.child.stdin.on('error', () => {}); run.child.stdin.end(input); return JSON.parse((await run).stdout).decision;
  };
  mkdirSync(cwd, { mode: 0o700 }); if (script) writeFileSync(path.join(cwd, 'gate.cmd'), script, { mode: 0o600 });
  let said, timer; const late = new Promise((_, no) => { timer = setTimeout(no, 12_000); }); // when the shell is ended, what it started can still hold on to the answer
  try { said = await Promise.race([late, Promise.all(tests.map(ask))]); } catch { throw new CliError('gate', 'the tool gate does not run'); } finally { clearTimeout(timer); }
  const wrong = tests.findIndex(([, , want], i) => said[i] !== want); if (wrong >= 0) throw new CliError('gate', `the tool gate does not say ${tests[wrong][2]} in test ${wrong + 1}, mode ${Number(web)}`);
  writeFileSync(path.join(cwd, 'hooks.json'), JSON.stringify({ 'gift-scout-gate': { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command, timeout: 15 }] }] } }), { mode: 0o600 });
}
/** The plans that are known to be subscriptions. One that is billed by use, or that nobody has heard of, is not in here. */
const PLANS = /^(?:(?:ws-)?gemini-teams?-(?:standard|premium)-tier|(?:google-ai-|g1-)?(?:free|pro|ultra|individual|enterprise)(?:-tier)?|teams?-(?:standard|premium))$/i;
/** With modelProvider set, agy leaves the plan it is signed in to and uses an API key or another service. */
function checkSettings(env) {
  let settings; try { const bytes = readRegular(path.join(homeOf(env), '.gemini', 'antigravity-cli', 'settings.json')); if (!bytes) return; settings = JSON.parse(bytes); } catch (e) { throw new CliError('auth_settings', `settings.json: ${e instanceof CliError ? e.detail : 'not JSON'}`); }
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings) || isSet(settings.modelProvider)) throw new CliError('auth_settings', 'modelProvider is set, or settings.json holds no settings');
}

function createAgy({ c, run, env }) {
  /** The smallest share left in any window of the subscription. Anything unreadable counts as unknown, never as enough. */
  async function quotaLeft(signal) {
    const { code, out } = await check(run, ['usage', '--json'], 'quota_unknown', { signal });
    let left; try { left = JSON.parse(out).command.data.groups.find((g) => g.name === 'Gemini Models').buckets.map((b) => b.remaining_fraction); } catch { /* checked below */ }
    if (code !== 0 || !left?.length || !left.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) throw new CliError(classify(out) === 'auth' ? 'auth' : 'quota_unknown', `exit ${code}`);
    return Math.min(...left);
  }
  let queue = Promise.resolve(), inFlight = 0;
  /**
   * Lets one job in at a time, each on a fresh reading. A job still running may not show in that reading yet, so it holds back a share.
   * The reading is also proof of a subscription, so it is needed without a reserve too.
   */
  function admit(signal) {
    const turn = queue.then(async () => {
      checkSettings(env); const left = await quotaLeft(signal);
      if (c.quotaReserve && left - inFlight * HELD_PER_JOB <= c.quotaReserve) throw new CliError('quota', `${left} left with ${inFlight} running`);
      inFlight++; return () => { inFlight--; };
    });
    queue = turn.catch(() => {});
    return turn;
  }

  // agy also lists other makers' models. Those are billed by use, outside the subscription and outside the quota read above.
  const ours = (m) => isName(m?.name) && /^gemini-/i.test(m.modelId) && !ORCHESTRATOR.test(m.modelId) && !ORCHESTRATOR.test(m.name);
  /** list: stop before any question, and return the models on offer. */
  async function talk(io, jobDir, { model: asked, system, user, schema, web, list }) {
    const waiting = new Map(), messages = [], tools = new Map(); let nextId = 0;
    const allowed = (name) => web && name === 'search_web';
    const send = (m) => io.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
    const call = (method, params) => new Promise((resolve, reject) => { const id = ++nextId; waiting.set(id, { resolve, reject }); send({ id, method, params }); });
    io.onLine((line) => {
      const m = event(line), u = m.params?.update;
      if (m.method === 'session/request_permission') {
        // Only an answer that was offered counts, so it is looked up. Without one on offer the question is called off, which is a no too.
        const offered = Array.isArray(m.params?.options) ? m.params.options : [], kinds = allowed(m.params?.toolCall?.name) ? ['allow_once'] : ['reject_once', 'reject_always'];
        const pick = kinds.map((kind) => offered.find((o) => o?.kind === kind)).find(Boolean);
        send({ id: m.id, result: { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } } });
      } else if (m.method === 'session/update') {
        if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
          const last = messages.at(-1); if (last && last.id === u.messageId) last.text += u.content.text; else messages.push({ id: u.messageId, text: String(u.content.text) });
        } else if (['tool_call', 'tool_call_update'].includes(u?.sessionUpdate)) {
          // An update may leave the name out, and then the one its call began with counts. A call that was only asked for, or refused, never ran.
          const first = tools.get(u.toolCallId) ?? u.name, name = u.name ?? first; tools.set(u.toolCallId, first);
          const ran = ![undefined, null, 'pending', 'failed'].includes(u.status);
          if (ran && !(allowed(first) && allowed(name))) throw new CliError('policy', 'a tool that is not allowed was started');
        }
      } else if (m.method && m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'Not supported' } });
      else if (waiting.has(m.id)) {
        const { resolve, reject } = waiting.get(m.id); waiting.delete(m.id);
        if (m.error) { const said = `${m.error.message} ${JSON.stringify(m.error.data ?? '')}`; reject(new CliError(classify(said), `a request was refused, error ${Number(m.error.code)}`)); } else resolve(m.result);
      }
    });
    await call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'gift-scout', title: 'Gift Scout', version: '1.0.0' } });
    const session = await call('session/new', { cwd: jobDir, mcpServers: [] }), sessionId = session?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new CliError('crashed', 'no session id');
    const tier = session._meta?.antigravity?.tier?.id;
    if (typeof tier !== 'string' || !tier.trim()) throw new CliError('auth_unknown', 'no plan in the session');
    if (!PLANS.test(tier)) throw new CliError('auth_plan', planName(tier));
    if (c.requireTier && !tier.toLowerCase().includes(c.requireTier.toLowerCase())) throw new CliError('tier', planName(tier));
    const offered = Array.isArray(session.models?.availableModels) ? session.models.availableModels : [];
    if (list) return offered.filter(ours);
    const model = offered.find((m) => m?.name === asked || m?.modelId === asked);
    if (!model || !ours(model)) throw new CliError('model', model ? 'listed, but not one of the plan' : 'not in the list');
    await call('session/set_model', { sessionId, modelId: model.modelId });
    const done = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text: `${system}${rules(web)}\n\n${user}${jsonOnly(schema)}` }] });
    const text = messages.map((m) => m.text.trim()).filter(Boolean).at(-1) ?? '';
    if (done?.stopReason !== 'end_turn') throw new CliError(classify(text), 'stopped before the end of its turn');
    return text;
  }
  const converse = (q) => run({
    signal: q.signal, timeoutMs: q.timeoutMs, prepare: async (jobDir) => { await installGate(jobDir, !!q.web, { env }); return ['acp', '--include-default-customizations=false']; },
    session: (io, jobDir) => Promise.race([talk(io, jobDir, q), io.closed.then((end) => { throw ended(end); })]),
  });
  return {
    async ask(q) { const release = await admit(q.signal); try { return await converse(q); } finally { release(); } }, // after run, and so after the last of its processes
    async detect(signal) {
      checkSettings(env); await quotaLeft(signal); // there has to be a plan with limits. Whether enough is left is for each question to find out
      const offered = await converse({ list: true, web: false, signal, timeoutMs: CHECK_MS }); if (!offered.length) throw new CliError('no_models');
      return offered.map(({ name, modelId }) => ({ id: name, label: name, modelId }));
    },
  };
}

// ---- claude: one message in, a stream of events out ----
/** Its answer goes in through a tool of its own, and the rules say to use none, or only the search. */
const CLAUDE_ANSWER = ' The one exception: hand in your answer with StructuredOutput.';
async function checkClaude(run, signal) {
  const { code, out } = await check(run, ['auth', 'status'], 'auth_unknown', { signal }), s = event(out); // what it says is never repeated: it holds an email address
  if (s.loggedIn === false) throw new CliError('auth');
  if (code !== 0 || s.loggedIn !== true) throw new CliError('auth_unknown', `exit ${code}`);
  if (s.authMethod !== 'claude.ai' || typeof s.subscriptionType !== 'string' || !s.subscriptionType) throw new CliError('auth_api');
}
const createClaude = ({ run }) => ({ detect: async (signal) => { await checkClaude(run, signal); return null; }, async ask({ model, effort, system, user, schema, web, signal, timeoutMs }) {
  await checkClaude(run, signal);
  const allowed = ['StructuredOutput', ...(web ? ['WebSearch'] : [])];
  return run({
    signal, timeoutMs,
    prepare: () => ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--json-schema', JSON.stringify(schema), '--system-prompt', system + rules(web) + CLAUDE_ANSWER,
      ...(web ? ['--tools', 'WebSearch', '--allowedTools', 'WebSearch'] : ['--tools', '']), '--setting-sources', '', '--safe-mode', // the last two keep the user's own hooks, settings and CLAUDE.md files out
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--no-session-persistence', '--disable-slash-commands', '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--model', model,
      ...(effort ? ['--effort', effort] : [])],
    async session(io) {
      let result, structured;
      io.onLine((line) => {
        const e = event(line), content = e.type === 'assistant' ? e.message?.content : null;
        for (const b of Array.isArray(content) ? content : []) {
          if (!/tool_use$/.test(b?.type)) continue;
          if (!allowed.includes(b.name)) throw new CliError('policy', 'a tool that is not allowed was started');
          if (b.name === 'StructuredOutput') structured = b.input;
        }
        if (e.type === 'result') result = e;
      });
      io.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: user }] } })}\n`); // on stdin: everybody on this machine can read the arguments of a process
      const end = await io.closed, answer = result?.structured_output ?? structured;
      if (end.code !== 0 || !result || result.is_error) throw ended(end, `${result?.subtype ?? 'no result'} ${result?.result ?? ''}`);
      return answer ? JSON.stringify(answer) : String(result.result ?? '');
    },
  });
} });

// ---- codex: the question on stdin, a stream of events out ----
const TOOLS_OFF = ['shell_tool', 'unified_exec', 'apps', 'browser_use', 'computer_use', 'image_generation', 'multi_agent'].flatMap((f) => ['--disable', f]); // the sandbox alone still lets it run commands
const PRIVATE_HOME = 'codex-home', EXPIRY_MARGIN_MS = 10 * 60_000, codexVars = (jobDir) => ({ CODEX_HOME: path.join(jobDir, PRIVATE_HOME) });
const codexHome = (env) => env.CODEX_HOME || path.join(homeOf(env), '.codex');
/** One part of a token as the JSON object it has to be. Node skips what is not base64url, so only text that comes out the same again counts. */
function tokenPart(part) {
  const bytes = Buffer.from(part, 'base64url'), o = JSON.parse(bytes.toString('utf8'));
  if (bytes.toString('base64url') !== part || typeof o !== 'object' || o === null || Array.isArray(o)) throw new Error('not a token');
  return o;
}
/** Does the sign-in say, in its own token, that it lasts until then? Anything missing or unreadable is a no. */
function lastsUntil({ tokens }, time) {
  try {
    const parts = tokens.access_token.split('.'); if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p) && p.length % 4 !== 1)) return false;
    const [, { exp }] = parts.slice(0, 2).map(tokenPart);
    return typeof exp === 'number' && Number.isFinite(exp * 1000) && exp * 1000 > time;
  } catch { return false; }
}
/**
 * Gives codex a home of its own for this job, with nothing in it but a checked copy of the sign-in. In the real one it would also find the user's
 * AGENTS.md, which no option turns off. And what was checked is what is used, whatever happens to the original meanwhile.
 */
function snapshotSignIn(env, jobDir, timeoutMs) {
  let bytes, auth; try { bytes = readRegular(path.join(codexHome(env), 'auth.json'), { mine: true }); auth = bytes && JSON.parse(bytes); } catch (e) { throw new CliError('auth_file', `auth.json: ${e instanceof CliError ? e.detail : 'not JSON'}`); }
  if (!bytes) throw new CliError('auth_none');
  if (auth?.auth_mode === 'apikey' || isSet(auth?.OPENAI_API_KEY)) throw new CliError('auth_api');
  if (auth?.auth_mode !== 'chatgpt') throw new CliError('auth_unknown', 'auth.json does not say chatgpt');
  // A renewal in the copy would be thrown away with it, and could leave the original with a used-up token. So codex has to do that one at home.
  if (!lastsUntil(auth, Date.now() + timeoutMs + EXPIRY_MARGIN_MS)) throw new CliError('auth_old');
  const home = path.join(jobDir, PRIVATE_HOME); mkdirSync(home, { mode: 0o700 }); writeFileSync(path.join(home, 'auth.json'), bytes, { mode: 0o600, flag: 'wx' });
}
/** What `codex login status` has to say. It answers on stderr. */
function checkCodex({ code, out, stderr }) {
  const said = `${out}\n${stderr}`;
  if (/not logged in/i.test(said)) throw new CliError('auth');
  if (/api key/i.test(said)) throw new CliError('auth_api');
  if (code !== 0 || !/Logged in using ChatGPT/i.test(said)) throw new CliError('auth_unknown', `exit ${code}`);
}
/** The list codex keeps of what this account may use. Without a readable one, null: the names built in here count. Leaving the effort to codex goes with any of its levels. */
function cachedModels(env) {
  const levels = (list) => { const all = Array.isArray(list) ? list.map((l) => l?.effort).filter((e) => typeof e === 'string') : []; return all.length ? ['default', ...all] : []; };
  try {
    const { models } = JSON.parse(readRegular(path.join(codexHome(env), 'models_cache.json'), { mine: true }));
    const list = models.filter((m) => m?.visibility === 'list' && isName(m.slug)).map((m) => ({ id: m.slug, label: isName(m.display_name) ? m.display_name : m.slug, defaultEffort: m.default_reasoning_level, efforts: levels(m.supported_reasoning_levels) }));
    return list.length ? list : null;
  } catch { return null; }
}
const createCodex = ({ run, env }) => ({ async detect(signal) {
  checkCodex(await run({ signal, timeoutMs: CHECK_MS, session: readAll, vars: codexVars, prepare(jobDir) { snapshotSignIn(env, jobDir, LONGEST_MS); return ['login', 'status']; } }));
  return cachedModels(env);
}, async ask({ model, effort, system, user, schema, web, off, signal, timeoutMs }) {
  const allowed = ['agent_message', 'reasoning', ...(web ? ['web_search'] : [])];
  return run({
    signal, timeoutMs, vars: codexVars,
    async prepare(jobDir, step) {
      snapshotSignIn(env, jobDir, timeoutMs);
      checkCodex(await check(step, ['login', 'status'], 'auth_unknown'));
      const file = path.join(jobDir, 'schema.json'); writeFileSync(file, JSON.stringify(schema), { mode: 0o600 });
      return ['exec', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', ...TOOLS_OFF, ...off.flatMap((f) => ['--disable', f]), '--sandbox', 'read-only', '-c', `web_search="${web ? 'live' : 'disabled'}"`, '-c', 'mcp_servers={}',
        '-c', 'project_doc_max_bytes=0', // no AGENTS.md from the folders above this one either
        ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []), '-C', jobDir, '-m', model, '--json', '--output-schema', file, '-'];
    },
    async session(io) {
      let answer = '', words = '', completed = false, failed = false;
      io.onLine((line) => {
        const { type, item, error, message } = event(line);
        if (type === 'turn.completed') completed = true; else if (type === 'turn.failed') failed = true;
        // An "error" event alone can be a retry that works out. Whether the turn did is up to the two above.
        if (type === 'error' || type === 'turn.failed') words = String(error?.message ?? message ?? words);
        // An "error" item is only a notice, such as a slower connection being used. Everything else that is not allowed is a tool.
        else if (item?.type === 'error') words = String(item.message ?? words);
        else if (item && !allowed.includes(item.type)) throw new CliError('policy', 'a tool that is not allowed was started');
        else if (type === 'item.completed' && item?.type === 'agent_message') answer = String(item.text ?? '');
      });
      io.end(`${system}${rules(web)}\n\n${user}`);
      const end = await io.closed; if (end.code !== 0 || failed || !completed) throw ended(end, words); // a message from a turn that did not finish is not the answer
      return answer;
    },
  });
} });

const CLIS = { agy: createAgy, claude: createClaude, codex: createCodex };
/**
 * Returns ask({ model, effort, system, user, schema, web, signal, timeoutMs }), which resolves to the answer as text and fails with a CliError.
 * ask.detect(signal) goes through the same checks without a question, and resolves to the models the program lists, or null when it lists none.
 */
export function createCli({ c, dataDir, env }) {
  // The home folder whose settings.json is checked is also the one agy gets. On Windows it goes by USERPROFILE, whatever HOME says.
  const vars = c.provider === 'agy' ? () => ({ [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: homeOf(env) }) : undefined;
  const run = (o) => runCli({ dataDir, bin: c.bin, env, vars, ...o }), cli = CLIS[c.provider]({ c, run, env });
  return Object.assign(async (q) => { if (q.signal?.aborted) throw new CliError('stopped'); return cli.ask({ ...q, ...await probe(c, run) }); },
    { detect: async (signal) => { await probe(c, run); return cli.detect(signal); } });
}
/**
 * Which of these programs are here and signed in to a subscription: { probe, last }. Only looks: no question is ever sent, and a question goes through every check again.
 * clis is a Map of provider to { c, ask }. A result is { provider, label, connected, code, error, models, at }, all of it fit to show.
 */
export function createDetector(clis, { log = () => {}, now = Date.now, timeoutMs = PROBE_MS } = {}) {
  const seen = new Map(), busy = new Map();
  async function look(provider) {
    const { c, ask } = clis.get(provider), signal = AbortSignal.timeout(timeoutMs), result = { provider, label: c.label, connected: false, code: '', error: '', models: null };
    try {
      const late = new Promise((_, no) => { signal.addEventListener('abort', () => no(new CliError('timeout')), { once: true }); }), models = await Promise.race([ask.detect(signal), late]);
      Object.assign(result, { connected: true, models: models?.slice(0, MAX_LISTED) ?? null });
    } catch (e) {
      const { code, detail } = asCliError(e);
      Object.assign(result, { code, error: cliMessage(code, c) });
      if (detail && code !== 'not_found' && seen.get(provider)?.code !== code) log(`${c.label} is not connected (${code}): ${detail}`); // once, not on every page
    }
    seen.set(provider, Object.freeze({ ...result, at: now() })); return seen.get(provider);
  }
  return {
    /** What was found last, or undefined. One that is not connected is only true for a moment: the user may be signing in right now. */
    last: (provider) => { const r = seen.get(provider); return r && !r.connected && now() - r.at >= PROBE_AGE_MS ? undefined : r; },
    /** only: these providers, all by default. fresh: look now, whatever is known. maxAgeMs: how old a connected one may be. One look at a time per program. */
    async probe({ only = [...clis.keys()], fresh = false, maxAgeMs = PROBE_AGE_MS } = {}) {
      if (fresh) resetProbes();
      return Promise.all(only.filter((p) => clis.has(p)).map((p) => {
        if (busy.has(p)) return busy.get(p);
        const r = seen.get(p); if (r && !fresh && now() - r.at < (r.connected ? maxAgeMs : PROBE_AGE_MS)) return r;
        const looking = look(p).finally(() => busy.delete(p)); busy.set(p, looking); return looking;
      }));
    },
  };
}
