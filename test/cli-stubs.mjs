// Stand-ins for agy, claude and codex: small Node programs written into a temp folder. No real CLI, account or network is involved. And what the tests need from the
// system they run on, which is Linux, macOS or Windows.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const WINDOWS = process.platform === 'win32';
/** Can links to files be made here? Windows leaves that to some users only. */
export const LINKS = !WINDOWS || (() => { const dir = mkdtempSync(join(tmpdir(), 'gift-scout-')); try { symlinkSync(process.execPath, join(dir, 'x')); return true; } catch { return false; } finally { rmSync(dir, { recursive: true, force: true }); } })();
/** For limits on time: starting a program takes longer elsewhere, on the machines that test this most of all. */
export const SLOW = process.platform === 'linux' ? 1 : 5;
/** The mode of a file that only we can read. Windows has no such bits, and always says this. */
export const PRIVATE = WINDOWS ? 0o666 : 0o600;
/** The variables a program needs to start at all here. */
export const SYSTEM = WINDOWS ? Object.fromEntries(['PATH', 'SystemRoot', 'TEMP', 'TMP'].map((k) => [k, process.env[k]])) : { PATH: process.env.PATH };
/** Runs a hook the way agy does: from the folder its hooks.json is in, on Windows with whatever quotes Node puts in. */
export function runHook(command, input, cwd) {
  const [shell, flag] = WINDOWS ? [`${process.env.SystemRoot}\\System32\\cmd.exe`, '/c'] : ['/bin/sh', '-c'];
  return execFileSync(shell, [flag, command], { cwd, input, encoding: 'utf8', windowsHide: true });
}
/** When Windows made a process, as .NET reads it: the other way to the number that the job objects go by. */
export const startOf = (pid) => execFileSync(`${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', `[Diagnostics.Process]::GetProcessById(${Number(pid)}).StartTime.ToFileTimeUtc()`], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', windowsHide: true }).trim();
/** Does it still run? One that is over and only waits to be counted (Linux) does not. */
export function alive(pid) {
  try { process.kill(pid, 0); } catch { return false; }
  return process.platform !== 'linux' || !/^State:\s+Z/m.test((() => { try { return readFileSync(`/proc/${pid}/status`, 'utf8'); } catch { return 'State: Z'; } })());
}
/** What npm writes on Windows for a Node program, word for word (cmd-shim 8). script: where that is, seen from the .cmd file. */
export const npmShim = (script) => ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '', 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${script}" %*`, ''].join('\r\n');
/** Windows does not read or replace a file at the very moment somebody else has it open. */
const again = (fn) => { for (let i = 0; ; i++) try { return fn(); } catch (e) { if (i === 200 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } };

/** Runs inside the stand-in. It writes down how it was called, then plays its part as `play` (set by the test) says. */
const BODY = (name) => `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), me = ${JSON.stringify(name)}, args = process.argv.slice(2);
const again = ${again}, read = () => JSON.parse(again(() => fs.readFileSync(path.join(__dirname, 'play.json'), 'utf8'))), play = read();
const note = (o) => fs.appendFileSync(path.join(__dirname, 'log.jsonl'), JSON.stringify(o) + '\\n');
const say = (o) => process.stdout.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\\n');
const files = {}; for (const f of fs.readdirSync('.', { recursive: true, withFileTypes: true })) if (f.isFile() && !f.name.startsWith('.owner')) { const p = path.join(f.parentPath, f.name); files[path.relative('.', p).replaceAll('\\\\', '/')] = { text: fs.readFileSync(p, 'latin1'), mode: fs.statSync(p).mode & 0o777 }; }
const about = { args, env: process.env, cwd: process.cwd(), files }, stay = () => setInterval(() => {}, 1000);
/** play.answers: [how the system prompt starts, the answer]. play.wait holds the answer back until it is played away. */
const answerTo = async (system) => { while (read().wait) await new Promise((r) => setTimeout(r, 5)); return play.answers.find(([start]) => system.startsWith(start))[1]; };
let stdin = ''; process.stdin.setEncoding('utf8');
if (args.includes('--help') || args[0] === 'features') { note({ ...about, probe: true }); process.stdout.write(args[0] === 'features' ? play.features : play.help); process.exitCode = play.helpExit || 0; }
else if (['auth', 'login', 'usage'].includes(args[0])) {
  note({ ...about, check: true }); const out = typeof play.auth === 'string' ? play.auth : JSON.stringify(play.auth, null, 2);
  (me === 'codex' ? process.stderr : process.stdout).write(out + '\\n'); process.exitCode = play.authExit || 0;
} else if (me !== 'agy') process.stdin.on('data', (d) => { stdin += d; }).on('end', async () => {
  note({ ...about, stdin });
  const lines = play.lines || (me === 'claude' ? ((a) => [{ type: 'system', subtype: 'init' }, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: a }] } }, { type: 'result', subtype: 'success', is_error: false, result: '', structured_output: a }])(await answerTo(args[args.indexOf('--system-prompt') + 1]))
    : ((a) => [{ type: 'thread.started' }, { type: 'item.completed', item: { type: 'reasoning', text: 'hm' } }, { type: 'item.completed', item: { type: 'agent_message', text: 'Working on it.' } }, { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(a) } }, { type: 'turn.completed' }])(await answerTo(stdin)));
  process.stderr.write(play.stderr || ''); lines.forEach(say); if (play.stay) stay(); else process.exitCode = play.exit || 0;
});
else {
  note({ ...about, acp: true });
  const reply = (id, result) => say({ jsonrpc: '2.0', id, result }), update = (u) => say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-1', update: u } });
  let asked, text;
  const answer = async () => { const chunks = play.chunks || [['m1', 'Looking.'], ['m2', '\`\`\`json\\n'], ['m2', JSON.stringify(await answerTo(text)) + '\\n\`\`\`'], ['m3', ' ']]; for (const [messageId, t] of chunks) update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: t } }); reply(asked, { stopReason: play.stopReason || 'end_turn' }); };
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const m = JSON.parse(line); note({ got: m });
    if (m.method === 'initialize') reply(m.id, { protocolVersion: 1 });
    if (m.method === 'session/new') reply(m.id, { sessionId: 's-1', models: { availableModels: play.models }, _meta: { antigravity: { tier: play.tier } } });
    if (m.method === 'session/set_model') reply(m.id, {});
    if (m.method === 'session/prompt') { asked = m.id; text = m.params.prompt[0].text;
      if (play.exit) { process.stderr.write(play.stderr); process.exit(play.exit); }
      (play.updates || []).forEach(update); if (play.stay) return stay();
      if (play.permission) say({ jsonrpc: '2.0', id: 'ask-1', method: 'session/request_permission', params: play.permission }); else answer(); }
    if (m.id === 'ask-1' && m.result) answer();
  });
}`;
export const usage = (...left) => ({ status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini Models', buckets: left.map((remaining_fraction) => ({ window: 'weekly', remaining_fraction })) }, { name: 'Third-Party Models' }] } } });
/** The options in the help of each program, laid out like the real ones. */
export const HELP = {
  agy: 'Usage: agy acp [flags]\n\nFlags:\n  --agent                           Agent for the ACP session\n  --include-default-customizations  Include default customizations (default true)\n',
  claude: `Usage: claude [options]\n\nOptions:\n  --allowedTools, --allowed-tools <tools...>  Tools to allow\n${['--tools <tools...>', '--setting-sources <sources>', '--safe-mode', '--strict-mcp-config', '--mcp-config <configs...>', '--permission-mode <mode>', '--permission-prompts <target>', '--json-schema <schema>', '--no-session-persistence', '--disable-slash-commands', '--effort <level>'].map((o) => `  ${o.padEnd(38)}What it does, see\n${' '.repeat(40)}--other-option for more\n`).join('')}`,
  codex: `Usage: codex exec [OPTIONS] [PROMPT]\n\nOptions:\n${['    --disable <FEATURE>', '-s, --sandbox <SANDBOX_MODE>', '    --skip-git-repo-check', '    --ephemeral', '    --ignore-user-config', '    --ignore-rules', '    --output-schema <FILE>', '    --json'].map((o) => `  ${o}\n          What it does\n\n`).join('')}`,
};
/** A token with this text as its payload, and as its header if that is given too. */
export const jwt = (payload, header = '{"alg":"RS256","typ":"JWT"}') => `${[header, payload].map((s) => Buffer.from(s).toString('base64url')).join('.')}.c2lnbmF0dXJl`;
/** Writes the file codex keeps its sign-in in. o changes what is in it. */
export function codexSignIn(home, o = {}, mode = 0o600) {
  const token = jwt(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 5 * 86_400 })), file = join(home, 'auth.json');
  rmSync(file, { force: true }); writeFileSync(file, typeof o === 'string' ? o : JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: token, refresh_token: 'pretend' }, last_refresh: new Date().toISOString(), ...o })); chmodSync(file, mode); return file;
}
/** A program that is signed in to a subscription. */
const SIGNED_IN = {
  agy: { auth: usage(0.9, 0.5), tier: { id: 'ws-gemini-teams-premium-tier', name: 'Gemini Teams Premium' }, models: [{ name: 'Gemini Helium (High)', modelId: 'gemini-helium-high' }, { name: 'Gemini Neon (High)', modelId: 'gemini-neon-high' }, { name: 'Other Maker', modelId: 'other-1' }] },
  claude: { auth: { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro', email: 'someone@example.com' } },
  codex: { auth: 'Logged in using ChatGPT', features: ['apps', 'hooks', 'plugins', 'shell_tool', 'view_image'].map((f) => `${f.padEnd(40)} stable             true\n`).join('') },
};
/**
 * { bin, play(o), log(), runs(), probes(), checks(), got() }: play changes what the next run does, the others list what was seen so far.
 * bin gets there the way a real one does: a script that starts itself, or on Windows npm's .cmd file next to a script.
 */
export function stub(dir, name, first = {}) {
  const at = (f) => join(dir, f), bin = at(WINDOWS ? `${name}.cmd` : name); let now = { help: HELP[name], ...SIGNED_IN[name] };
  if (WINDOWS) { writeFileSync(at(`${name}.cjs`), BODY(name)); writeFileSync(bin, npmShim(`${name}.cjs`)); } else writeFileSync(bin, BODY(name), { mode: 0o755 });
  const play = (o) => { now = { ...now, ...o }; writeFileSync(at('play.new'), JSON.stringify(now)); again(() => renameSync(at('play.new'), at('play.json'))); }; play(first);
  const log = () => (existsSync(at('log.jsonl')) ? readFileSync(at('log.jsonl'), 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l)) : []);
  return { bin, play, log, runs: () => log().filter((l) => l.args && !l.check && !l.probe), probes: () => log().filter((l) => l.probe), checks: () => log().filter((l) => l.check), got: () => log().filter((l) => l.got).map((l) => l.got) };
}
export const jobDirs = (dataDir) => { try { return readdirSync(join(dataDir, 'tmp')); } catch { return []; } };
