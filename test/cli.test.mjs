import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AiError, createAi, readAiConfig } from '../src/ai.mjs';
import { CliError, childEnv, cleanDeadJobDirs, noteUnused, runCli } from '../src/cli-exec.mjs';
import { createCli, installGate, probe, resetProbes } from '../src/cli-providers.mjs';
import { openDb } from '../src/db.mjs';
import { createSpend } from '../src/pricing.mjs';
import { PICKS, providerSchema } from '../src/validate.mjs';
import { HELP, LINKS, PRIVATE, SLOW, SYSTEM, WINDOWS, alive, codexSignIn, jobDirs, jwt, runHook, stub, usage } from './cli-stubs.mjs';
import { fakeFetch, tempDir, until } from './helpers.mjs';

const GOOD = { picks: [{ id: 0, why: 'w', unusual: '', watch_out: '' }] }, SCHEMA = JSON.stringify(providerSchema(PICKS)), CLIS = ['agy', 'claude', 'codex'];
const SECRETS = Object.fromEntries(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'AI_API_KEY', 'CODEX_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'APP_PASSWORD', 'CRON_SECRET'].map((k) => [k, `not-real-${k}`]));
const failure = async (p) => { try { await p; } catch (e) { return e; } throw new Error('it did not fail'); };

/** createAi on a stand-in, with every key set, a limit that would stop any API call, and a fetch that must stay unused. */
function setup(t, provider, play = {}, env = {}) {
  const home = tempDir(t), dataDir = tempDir(t), cli = stub(tempDir(t), provider, { answers: [['SYS', GOOD]], ...play }), db = openDb(':memory:'), logged = [], fetchImpl = fakeFetch(() => { throw new Error('no HTTP here'); });
  const config = readAiConfig({ ...SECRETS, AI_PROVIDER: provider, [`${provider.toUpperCase()}_BIN`]: cli.bin, ...env }); assert.equal(config.state, 'ready', config.error);
  codexSignIn(home); const base = { ...SYSTEM, HOME: home, LANG: 'C', TZ: 'UTC', XDG_RUNTIME_DIR: home, CODEX_HOME: home, NODE_OPTIONS: '', ...SECRETS };
  const ai = createAi({ config, spend: createSpend(db, { budgetUsd: 0.0001 }), dataDir, env: base, fetchImpl, log: (l) => logged.push(l) });
  const ask = (o = {}) => ai.ask({ kind: o.web ? 'scout' : 'plan', name: 'picks', system: 'SYS', user: 'USER', schema: PICKS, maxTokens: 1000, timeoutMs: 5000, ...o });
  return { ai, ask, cli, home, dataDir, logged, config, base, fetchImpl, clean: () => { assert.deepEqual(jobDirs(dataDir), []); assert.equal(fetchImpl.calls.length, 0); assert.equal(db.prepare('SELECT count(*) n FROM spend').get().n, 0); } };
}
/** It failed with these words, and no question ever reached the program. */
async function unsent(a, re, o) {
  const e = await failure(a.ask(o)); assert.ok(e instanceof AiError); assert.match(e.message, re); assert.ok(!/@|not-real/.test(e.message + a.logged.join()));
  assert.ok(!a.cli.runs().some((r) => !r.acp) && !a.cli.got().some((m) => m.method === 'session/prompt'), 'nothing may be sent'); a.clean();
}

// ---- the runner ----
const node = (dataDir, code, o = {}) => runCli({ dataDir, bin: process.execPath, timeoutMs: 20_000, prepare: () => ['-e', code], session: async (io) => { const lines = []; io.onLine((l) => lines.push(l)); io.end('in'); return { lines, ...await io.closed }; }, ...o });
/** Starts a helper that ignores a polite request to stop and keeps our stderr open, and says its number. */
const FAMILY = "const c = require('child_process').spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)\"], { stdio: ['ignore', 'pipe', 'inherit'] }); c.stdout.once('data', () => console.log(c.pid));";

test('only the listed variables reach a program', () => {
  const ok = Object.fromEntries(['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'TERM', 'TMPDIR', 'TZ', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR'].map((k) => [k, 'x']));
  assert.deepEqual(childEnv({ ...SECRETS, ...ok, CODEX_HOME: 'c', NODE_OPTIONS: 'n', XDG_SECRET_KEY: 's' }, {}, 'linux'), ok); assert.deepEqual(childEnv({ CODEX_HOME: 'c', HOME: 'h' }, { CODEX_HOME: 'ours' }), { HOME: 'h', CODEX_HOME: 'ours' });
});
test('a step before the run shares its folder, its variables and its end, and a relative data folder works', async (t) => {
  const dataDir = tempDir(t), say = (what) => ['-e', `console.log(process.cwd(), process.env.X, ${JSON.stringify(what)})`], session = async (io) => { const lines = []; io.onLine((l) => lines.push(l)); io.end(); await io.closed; return lines; }; let first, folder;
  const o = { dataDir: relative(process.cwd(), dataDir), session, timeoutMs: 20_000, vars: (dir) => ({ X: join(dir, 'x') }), prepare: async (dir, step) => { folder = dir; first = await step({ args: say('one') }); assert.ok(existsSync(dir)); return say('two'); } };
  assert.deepEqual([await node(dataDir, '', o), first], [[`${folder} ${join(folder, 'x')} two`], [`${folder} ${join(folder, 'x')} one`]]); assert.deepEqual(jobDirs(dataDir), []);
  const e = await failure(node(dataDir, '', { ...o, prepare: (dir, step) => step({ args: ['-e', 'setInterval(() => {}, 1000)'], timeoutMs: 300 * SLOW }) })); assert.equal(e.code, 'timeout'); assert.deepEqual(jobDirs(dataDir), []);
});
test('a run has a private folder, whole lines, the end of stderr, and leaves nothing behind', async (t) => {
  const dataDir = tempDir(t); let seen;
  const out = await node(dataDir, '', { prepare: (dir) => { seen = { dir, mode: statSync(dir).mode & 0o777 }; return ['-e', "process.stdout.write('one\\ntw'); setTimeout(() => { process.stdout.write('o\\nlast'); process.stderr.write('x'.repeat(20000) + 'END'); process.exitCode = 3; }, 30)"]; } });
  assert.deepEqual([out.lines, out.code, out.stderr.length, seen.mode], [['one', 'two', 'last'], 3, 8192, WINDOWS ? 0o666 : 0o700]); assert.match(out.stderr, /END$/); assert.match(relative(dataDir, seen.dir), new RegExp(`^tmp[\\\\/]run-${process.pid}-[0-9a-f-]{36}$`)); assert.deepEqual(jobDirs(dataDir), []);
});
test('too much output ends the run at once, counting stdout and stderr together', async (t) => {
  // 3 MB on each, then it stays: neither is too much alone, and only the limit can end this.
  const dataDir = tempDir(t), started = Date.now(), e = await failure(node(dataDir, "process.on('SIGTERM', () => {}); for (const s of [process.stdout, process.stderr]) s.write('x'.repeat(3 * 1024 * 1024)); setInterval(() => {}, 1000)"));
  assert.equal(e.code, 'too_large'); assert.ok(Date.now() - started < 2500 * SLOW); assert.deepEqual(jobDirs(dataDir), []);
});
test('a timeout, a stop and an ordinary end all take the whole family of processes along before the folder goes', async (t) => {
  await Promise.all(['timeout', 'stopped', 'ends'].map(async (how) => {
    const dataDir = tempDir(t), stop = new AbortController(); let pid;
    const run = node(dataDir, `${FAMILY} ${how === 'ends' ? "c.stdout.once('data', () => { c.unref(); c.stdout.destroy(); });" : 'setInterval(() => {}, 1000);'}`, { timeoutMs: how === 'timeout' ? 1500 * SLOW : 60_000, signal: stop.signal, session: async (io) => { io.onLine((l) => { pid = Number(l); if (how === 'stopped') stop.abort(); }); return (await io.closed).code; } });
    if (how === 'ends') assert.equal(await run, 0); else assert.equal((await failure(run)).code, how);
    assert.ok(pid > 0, how); assert.equal(alive(pid), false, `${how}: ${pid} is still there`); assert.deepEqual(jobDirs(dataDir), []);
  }));
  const dataDir = tempDir(t); let prepared = false; assert.equal((await failure(node(dataDir, '', { signal: AbortSignal.abort(), prepare: () => { prepared = true; return []; } }))).code, 'stopped'); assert.equal(prepared, false);
});
test('our own exit ends what is running, and the next start takes its folder away', async (t) => {
  const dataDir = tempDir(t), cli = stub(tempDir(t), 'claude', { stay: true, lines: [] }), exec = new URL('../src/cli-exec.mjs', import.meta.url).href;
  const server = spawn(process.execPath, ['--input-type=module', '-e', `import { runCli } from ${JSON.stringify(exec)}; process.on('SIGTERM', () => process.exit(0)); await runCli({ dataDir: ${JSON.stringify(dataDir)}, bin: ${JSON.stringify(cli.bin)}, timeoutMs: 60000, prepare: () => ['x'], session: (io) => { io.end('in'); return io.closed; } });`], { stdio: 'ignore' }), gone = new Promise((r) => { server.on('exit', r); });
  await until(() => cli.runs().length, 10_000 * SLOW); const { childPid } = JSON.parse(readFileSync(join(dataDir, 'tmp', jobDirs(dataDir)[0], '.owner.json'), 'utf8')); assert.ok(childPid > 1); server.kill('SIGTERM'); await gone; await until(() => !alive(childPid));
  assert.equal(jobDirs(dataDir).length, 1); await cleanDeadJobDirs(dataDir); assert.deepEqual(jobDirs(dataDir), []); // an exit cannot wait to see that all of it has ended
});
test('what cannot be ended keeps its folder and its note, also when the server exits', { skip: WINDOWS }, async (t) => {
  // In that server no process group can be signalled or looked at, as if it belonged to somebody else.
  const dataDir = tempDir(t), exec = new URL('../src/cli-exec.mjs', import.meta.url).href, code = `import { readdirSync, readFileSync } from 'node:fs'; const real = process.kill.bind(process); let refused = 0; process.kill = (pid, s) => { if (pid < 0) { if (s) refused++; throw Object.assign(new Error('no'), { code: 'EPERM' }); } return real(pid, s); };
    const { killGroup, runCli } = await import(${JSON.stringify(exec)}); let pid; await runCli({ dataDir: ${JSON.stringify(dataDir)}, bin: process.execPath, timeoutMs: 60000, args: ['-e', "console.log(process.pid); setInterval(() => {}, 1000)"], session: (io) => new Promise((r) => { io.onLine((l) => { pid = Number(l); r(); }); }) });
    const ended = await killGroup(pid, 0), [dir] = readdirSync(${JSON.stringify(join(dataDir, 'tmp'))}), before = refused; process.on('exit', () => console.log(JSON.stringify({ pid, ended, dir, tried: refused > before, note: readFileSync(${JSON.stringify(join(dataDir, 'tmp'))} + '/' + dir + '/.owner.json', 'utf8') }))); process.exit(0);`;
  const server = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] }); let out = ''; server.stdout.on('data', (d) => { out += d; }); await new Promise((r) => { server.on('close', r); });
  const { pid, ended, dir, tried, note } = JSON.parse(out); t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* as it should be */ } }); assert.deepEqual([ended, tried, alive(pid)], [false, true, true]);
  assert.deepEqual(jobDirs(dataDir), [dir]); assert.equal(readFileSync(join(dataDir, 'tmp', dir, '.owner.json'), 'utf8'), note); assert.deepEqual([JSON.parse(note).state, JSON.parse(note).childPid], ['running', pid]);
  await cleanDeadJobDirs(dataDir); assert.deepEqual([alive(pid), jobDirs(dataDir)], [false, []]); // the next one can, and only then it goes
});
test('left-over folders of dead servers go, those of living ones stay', async (t) => {
  const dataDir = tempDir(t), other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']); t.after(() => other.kill('SIGKILL')); const dead = spawnSync(process.execPath, ['-e', '']).pid;
  await cleanDeadJobDirs(dataDir); // no folder yet
  const keep = [`run-${process.pid}-a`, `run-${other.pid}-b`, 'run-0-c', 'run-x-d', 'something-else']; for (const d of [...keep, `run-${dead}-e`, `run-${dead}-f`]) { mkdirSync(join(dataDir, 'tmp', d), { recursive: true }); writeFileSync(join(dataDir, 'tmp', d, 'f'), ''); noteUnused(join(dataDir, 'tmp', d)); }
  await cleanDeadJobDirs(dataDir); assert.deepEqual(jobDirs(dataDir).sort(), keep.sort());
});
const LINUX = existsSync('/proc/self/stat'), startOf = (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[19];
test('what a killed server left running is ended by the next one, before its folder goes', { skip: !LINUX }, async (t) => {
  const dataDir = tempDir(t), cli = stub(tempDir(t), 'claude', { stay: true, lines: [] }), exec = new URL('../src/cli-exec.mjs', import.meta.url).href;
  const server = spawn(process.execPath, ['--input-type=module', '-e', `import { runCli } from ${JSON.stringify(exec)}; await runCli({ dataDir: ${JSON.stringify(dataDir)}, bin: ${JSON.stringify(cli.bin)}, timeoutMs: 60000, prepare: () => ['x'], session: (io) => { io.end('in'); return io.closed; } });`], { stdio: 'ignore' }), gone = new Promise((r) => { server.on('exit', r); });
  await until(() => cli.runs().length); const file = join(dataDir, 'tmp', jobDirs(dataDir)[0], '.owner.json'), owner = JSON.parse(readFileSync(file, 'utf8')); t.after(() => { try { process.kill(owner.childPid, 'SIGKILL'); } catch { /* as it should be */ } });
  assert.deepEqual([owner.serverPid, owner.bin, owner.childStart, statSync(file).mode & 0o777], [server.pid, cli.bin, startOf(owner.childPid), 0o600]);
  await cleanDeadJobDirs(dataDir); assert.ok(alive(owner.childPid) && existsSync(file), 'its server is still running');
  server.kill('SIGKILL'); await gone; assert.ok(alive(owner.childPid), 'nobody was left to stop it');
  await cleanDeadJobDirs(dataDir); assert.equal(alive(owner.childPid), false); assert.deepEqual(jobDirs(dataDir), []);
});
test('a process that only has the number of an old one is never signalled, and only when it is shown to be another one the folder goes', { skip: !LINUX }, async (t) => {
  const dataDir = tempDir(t), dead = spawnSync(process.execPath, ['-e', '']).pid, p = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => process.exit(9)); console.log('up'); setInterval(() => {}, 1000)"], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }); t.after(() => p.kill('SIGKILL')); await new Promise((r) => { p.stdout.once('data', r); });
  const childPid = p.pid, childStart = startOf(childPid), bin = 'node';
  for (const [i, o] of [{ childPid, childStart: String(Number(childStart) - 1), bin }, { childPid, childStart: null, bin }, { childPid, childStart, bin: '/opt/some-cli' }, { childPid: 1, childStart, bin }, null].entries()) { const d = join(dataDir, 'tmp', `run-${dead}-${i}`); mkdirSync(d, { recursive: true }); writeFileSync(join(d, '.owner.json'), JSON.stringify(o)); }
  await cleanDeadJobDirs(dataDir); await new Promise((r) => setTimeout(r, 100)); assert.deepEqual([p.exitCode, p.signalCode, alive(childPid)], [null, null, true]); assert.deepEqual(jobDirs(dataDir).sort(), [1, 2, 3, 4].map((i) => `run-${dead}-${i}`)); // another start time is the proof; the rest leaves it open
});

// ---- what each one is started with ----
const LOCKED = ['--setting-sources', '', '--safe-mode', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence', '--disable-slash-commands', '--permission-mode', 'dontAsk', '--permission-prompts', 'none'];
test('claude: the exact arguments, with no tools or only its search, and the question on stdin', async (t) => {
  const a = setup(t, 'claude', {}, { CLAUDE_EFFORT: 'high', AI_SCOUT_MODEL: 'haiku' }); assert.deepEqual(await a.ask(), { data: GOOD, sources: [] }); assert.deepEqual((await a.ask({ web: true })).data, GOOD);
  const [plan, scout] = a.cli.runs(), head = (r) => ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--json-schema', SCHEMA, '--system-prompt', r.args[9]];
  assert.deepEqual(plan.args, [...head(plan), '--tools', '', ...LOCKED, '--model', 'sonnet', '--effort', 'high']);
  assert.deepEqual(scout.args, [...head(scout), '--tools', 'WebSearch', '--allowedTools', 'WebSearch', ...LOCKED, '--model', 'haiku']); // haiku has no effort setting
  assert.match(plan.args[9], /^SYS\n\nUse no tools.*StructuredOutput\.$/s); assert.match(scout.args[9], /^SYS\n\nYour only tool is web search\./); assert.ok(!JSON.stringify(a.cli.log()).includes('WebFetch'));
  for (const r of [plan, scout]) { assert.deepEqual(JSON.parse(r.stdin), { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'USER' }] } }); assert.ok(!r.args.includes('USER')); }
  assert.deepEqual(a.cli.checks().map((c) => c.args), [['auth', 'status'], ['auth', 'status']]); a.clean(); // every time: the sign-in can change while we run
});
test('codex: the exact arguments, with search off or live, and the question on stdin', async (t) => {
  const a = setup(t, 'codex'); assert.deepEqual((await a.ask()).data, GOOD); assert.deepEqual((await a.ask({ web: true })).data, GOOD);
  for (const [i, r] of a.cli.runs().entries()) {
    assert.deepEqual(r.args, ['exec', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', ...['shell_tool', 'unified_exec', 'apps', 'browser_use', 'computer_use', 'image_generation', 'multi_agent', 'hooks', 'plugins', 'view_image'].flatMap((f) => ['--disable', f]), '--sandbox', 'read-only', '-c', `web_search="${i ? 'live' : 'disabled'}"`, '-c', 'mcp_servers={}', '-c', 'project_doc_max_bytes=0', '-c', 'model_reasoning_effort="medium"', '-C', r.cwd, '-m', 'gpt-6-astra', '--json', '--output-schema', join(r.cwd, 'schema.json'), '-']);
    assert.deepEqual(r.files['schema.json'], { text: SCHEMA, mode: PRIVATE }); assert.match(r.stdin, /^SYS\n\n[^]*\n\nUSER$/); assert.ok(r.cwd.startsWith(join(a.dataDir, 'tmp', `run-${process.pid}-`)) && !existsSync(r.cwd));
  }
  assert.deepEqual(a.cli.checks().map((c) => c.args), [['login', 'status'], ['login', 'status']]); a.clean();
});
test('agy: the whole conversation, and its gate in place in both modes', async (t) => {
  const a = setup(t, 'agy'); assert.deepEqual((await a.ask()).data, GOOD); assert.deepEqual((await a.ask({ web: true })).data, GOOD); assert.deepEqual(a.cli.checks()[0].args, ['usage', '--json']);
  const got = a.cli.got(); assert.deepEqual(got.slice(0, 4).map((m) => m.method), ['initialize', 'session/new', 'session/set_model', 'session/prompt']); assert.equal(got[2].params.modelId, 'gemini-helium-high'); const said = got[3].params.prompt[0].text; assert.ok(said.startsWith('SYS\n\nUse no tools') && said.includes('\n\nUSER\n\n') && said.endsWith(SCHEMA));
  for (const [i, r] of a.cli.runs().entries()) {
    assert.deepEqual(r.args, ['acp', '--include-default-customizations=false']); assert.deepEqual(got[i * 4 + 1].params, { cwd: r.cwd, mcpServers: [] });
    const [hook] = JSON.parse(r.files['.agents/hooks.json'].text)['gift-scout-gate'].PreToolUse; assert.equal(hook.matcher, '.*'); // run it the way agy does, through a shell and from its folder
    const folder = tempDir(t), script = r.files['.agents/gate.cmd']; assert.equal(!!script, WINDOWS); if (script) writeFileSync(join(folder, 'gate.cmd'), script.text, 'latin1');
    const says = (name) => JSON.parse(runHook(hook.hooks[0].command, JSON.stringify({ toolCall: { name } }), folder)).decision;
    assert.deepEqual(['search_web', 'run_command', 'read_file', 'read_url_content', 'call_mcp_tool', 'WebFetch'].map(says), [i ? 'ask' : 'deny', ...Array(5).fill('deny')]);
  }
  a.clean();
});
test('no key and no password reaches a program, CODEX_HOME only codex', async (t) => {
  for (const who of CLIS) { const a = setup(t, who); await a.ask(); const seen = a.cli.log().filter((l) => l.args); assert.equal(seen.length, who === 'codex' ? 4 : 3);
    const own = who === 'codex' ? ['CODEX_HOME'] : who === 'agy' && WINDOWS ? ['USERPROFILE'] : [];
    for (const l of seen) { assert.deepEqual(Object.keys(l.env).filter((k) => k !== '__CF_USER_TEXT_ENCODING' && !k.startsWith('=')).sort(), ['HOME', 'LANG', 'TZ', 'XDG_RUNTIME_DIR', ...Object.keys(SYSTEM), ...own].sort()); if (WINDOWS && who === 'agy') assert.equal(l.env.USERPROFILE, a.home); assert.ok(!JSON.stringify(l).includes('not-real')); } }
});

// ---- nothing is sent unless it is a subscription ----
test('claude: signed out, an API account, or an unclear answer', async (t) => {
  const plan = { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro', email: 'someone@example.com' }, no = (play, re) => unsent(setup(t, 'claude', play), re);
  await no({ auth: { loggedIn: false, authMethod: 'none' }, authExit: 1 }, /is not signed in\..*claude auth login/);
  for (const o of [{ authMethod: 'apiKey' }, { authMethod: 'third_party' }, { authMethod: undefined }, { subscriptionType: '' }, { subscriptionType: null }, { subscriptionType: true }]) await no({ auth: { ...plan, ...o } }, /not signed in to a subscription.*API account.*Nothing was sent/);
  for (const o of [{ auth: 'Logged in as someone@example.com' }, { auth: '' }, { auth: 'null' }, { auth: { ...plan, loggedIn: 'true' } }, { authExit: 1 }]) await no(o, /did not confirm which account.*nothing was sent/);
});
test('codex: signed out, an API key, or an unclear answer', async (t) => {
  for (const [play, re] of [[{ auth: 'Not logged in', authExit: 1 }, /is not signed in\..*codex login/], [{ auth: 'Logged in using an API key - not-real-***' }, /not signed in to a subscription.*API account/], [{ auth: 'Logged in' }, /did not confirm/], [{ auth: '' }, /did not confirm/], [{ authExit: 1 }, /did not confirm/]]) await unsent(setup(t, 'codex', play), re);
});
/** Changes the sign-in file in the user's own codex home, and expects that nothing is sent. codex itself is not even asked who it is. */
async function refusedFile(t, change, re) { const a = setup(t, 'codex'), file = join(a.home, 'auth.json'); change(file, a.home); await unsent(a, re); assert.equal(a.cli.checks().length, 0); assert.ok(!/pretend/.test(a.logged.join())); }
test('codex: a sign-in file that is a link, open to others, missing, for an API key or about to run out is refused', async (t) => {
  const elsewhere = codexSignIn(tempDir(t));
  if (LINKS) { await refusedFile(t, (file) => { rmSync(file); symlinkSync(elsewhere, file); }, /cannot be trusted.*may be a link/); await refusedFile(t, (file) => { renameSync(file, `${file}.real`); symlinkSync(`${file}.real`, file); }, /cannot be trusted/); }
  { const a = setup(t, 'codex'), alias = join(tempDir(t), 'alias'); symlinkSync(a.home, alias, 'junction'); a.base.CODEX_HOME = alias; await unsent(a, /cannot be trusted.*may be a link/); assert.match(a.logged.join(), /a folder above it is a link/); assert.equal(a.cli.checks().length, 0); } // the file itself is fine, the way to it is not
  if (!WINDOWS) for (const mode of [0o644, 0o640, 0o604, 0o620]) await refusedFile(t, (file) => chmodSync(file, mode), /nobody else can read.*codex login/);
  await refusedFile(t, (file) => rmSync(file), /has no sign-in file.*codex login.*keyring/); await refusedFile(t, (file) => { rmSync(file); mkdirSync(file, { mode: 0o700 }); }, /cannot be trusted/);
  for (const bad of ['', 'not json', `"${'x'.repeat(1024 * 1024)}"`]) await refusedFile(t, (_, home) => codexSignIn(home, bad), /cannot be trusted/);
  for (const o of [{ auth_mode: 'apikey' }, { auth_mode: 'apikey', OPENAI_API_KEY: 'pretend' }, { OPENAI_API_KEY: 'pretend' }]) await refusedFile(t, (_, home) => codexSignIn(home, o), /not signed in to a subscription.*API account/);
  for (const o of [{ auth_mode: undefined }, { auth_mode: 'ChatGPT' }, { auth_mode: 'other' }, 'null', '[]']) await refusedFile(t, (_, home) => codexSignIn(home, o), /did not confirm which account/);
});
test('codex: a sign-in that does not say it outlasts the job is refused, however fresh the file looks', async (t) => {
  const holds = (access_token) => ({ tokens: { access_token } }), at = (seconds) => holds(jwt(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds }))), late = Math.floor(Date.now() / 1000) + 864_000, good = `{"exp":${late}}`, whole = jwt(good), [h, p, s] = whole.split('.');
  const unclear = [{ tokens: undefined }, { tokens: null }, { tokens: 'x' }, { tokens: [] }, { tokens: {} }, ...[null, 7, {}, '', 'x', '..', `x.${late}`].map(holds), ...['', 'not json', '{"exp":', 'null', '[]', `[${good}]`, '7', '"x"', '{}'].map((payload) => holds(jwt(payload))),
    ...['null', 'true', `"${late}"`, `[${late}]`, '{}', '1e999', '-1e999', '1e308', '0', '-1'].map((exp) => holds(jwt(`{"exp":${exp}}`))),
    // From here on the date is good, and what holds it is no token.
    ...['', 'not json', 'null', '[]', '[{}]', '7', '"x"', 'true'].map((header) => holds(jwt(good, header))),
    ...[`${h}.${p}`, `${whole}.${s}`, `..${s}`, `.${p}.${s}`, `${h}.${p}.`, `.${p}.`, `${h}..${s}`, `${h}.${p.slice(0, 5)}!${p.slice(5)}.${s}`, `!${h}.${p}.${s}`, `${h}.${p}.${s}!`, `${h}.${p}=!garbage.${s}`, `${h}=!garbage.${p}.${s}`, `${whole}=!garbage`, `${h}.${p}=.${s}`, `${h}.${p}.${s}=`, ` ${whole}`, `${whole}\n`, `${h}.${p}\n.${s}`, `${h}.${p}.${s.slice(0, 5)}`].map(holds)];
  // Characters that change nothing in what comes out: a last one with bits to spare, one letter further.
  const spare = [good, `${good} `, `${good}  `].map((x) => jwt(x).split('.')[1]).find((x) => x.length % 4 === 2), odd = spare.slice(0, -1) + String.fromCharCode(spare.charCodeAt(spare.length - 1) + 1); assert.deepEqual(Buffer.from(odd, 'base64url'), Buffer.from(spare, 'base64url')); unclear.push(holds(`${h}.${odd}.${s}`));
  // The question below may take 5 minutes, a search 15, and 10 more have to be left after that.
  const soon = [[at(-5)], [at(60)], [at(5 * 60 + 5)], [at(15 * 60 - 5)], [at(20 * 60), { web: true }], [at(25 * 60 - 5), { web: true }]];
  await Promise.all([...unclear.map((o) => [o]), ...soon].map(async ([o, how]) => {
    const a = setup(t, 'codex'); codexSignIn(a.home, { last_refresh: new Date().toISOString(), ...o }); await unsent(a, /about to run out, or does not say how long it lasts, so nothing was sent.*codex login/, how); assert.equal(a.cli.checks().length + a.cli.runs().length, 0, JSON.stringify(o));
  }));
  for (const [o, how] of [[at(15 * 60 + 60)], [at(25 * 60 + 60), { web: true }], [{ ...at(3600), OPENAI_API_KEY: '', last_refresh: '2020-01-01T00:00:00Z' }]]) { const a = setup(t, 'codex'); codexSignIn(a.home, o); assert.deepEqual((await a.ask(how)).data, GOOD); a.clean(); }
});
test('codex: works in a home with nothing in it but a copy of the sign-in, the same one from the check to the answer', async (t) => {
  const a = setup(t, 'codex', { wait: true }), file = join(a.home, 'auth.json'), original = readFileSync(file, 'utf8'); for (const f of ['AGENTS.md', 'config.toml', 'hooks.json']) writeFileSync(join(a.home, f), 'user-own-rules');
  const run = a.ask(); await until(() => a.cli.checks().length); codexSignIn(a.home, { auth_mode: 'apikey', OPENAI_API_KEY: 'swapped' }); await until(() => a.cli.runs().length); a.cli.play({ wait: false }); assert.deepEqual((await run).data, GOOD);
  const [check] = a.cli.checks(), [exec] = a.cli.runs(); assert.equal(check.cwd, exec.cwd);
  for (const l of [check, exec]) { assert.equal(l.env.CODEX_HOME, join(l.cwd, 'codex-home')); assert.deepEqual(Object.keys(l.files).filter((f) => f.startsWith('codex-home')), ['codex-home/auth.json']); assert.deepEqual(l.files['codex-home/auth.json'], { text: original, mode: PRIVATE }); assert.ok(!/user-own-rules|swapped/.test(JSON.stringify(l))); }
  assert.notEqual(readFileSync(file, 'utf8'), original); await unsent(Object.assign(a, { cli: { ...a.cli, runs: () => a.cli.log().filter((l) => l.stdin !== undefined).slice(1) } }), /not signed in to a subscription/); // and the next question sees the change
  for (const p of a.cli.probes()) assert.equal(p.env.CODEX_HOME, p.cwd); // the look at its options does not touch the user's home either
  const other = setup(t, 'codex'); delete other.base.CODEX_HOME; mkdirSync(join(other.home, '.codex')); renameSync(join(other.home, 'auth.json'), join(other.home, '.codex', 'auth.json')); assert.deepEqual((await other.ask()).data, GOOD); // where it is without CODEX_HOME
});
test('agy: its own settings may not name another provider', async (t) => {
  const with_ = (text, link) => { const a = setup(t, 'agy'), dir = join(a.home, '.gemini', 'antigravity-cli'), file = join(dir, 'settings.json'); mkdirSync(dir, { recursive: true }); writeFileSync(link ? `${file}.real` : file, text); if (link) symlinkSync(`${file}.real`, file); return a; };
  for (const text of ['{"permissions":{"v2Migrated":true}}', '{"modelProvider":""}', '{"modelProvider":null}']) assert.deepEqual((await with_(text).ask()).data, GOOD);
  for (const a of [with_('{"modelProvider":"gemini"}'), with_('{"modelProvider":"vertex"}'), with_('{"modelProvider":{"a":1}}'), with_('not json'), with_(''), with_('null'), with_('[]'), ...(LINKS ? [with_('{}', true)] : [])]) { await unsent(a, /could be billed to an API account\. Nothing was sent.*modelProvider/); assert.equal(a.cli.checks().length + a.cli.runs().length, 0); }
  const dir = setup(t, 'agy'); mkdirSync(join(dir.home, '.gemini', 'antigravity-cli', 'settings.json'), { recursive: true }); await unsent(dir, /modelProvider/);
});

// ---- the options that shut it in ----
test('a program that lacks one of the options is never asked anything, and is looked at again after an update', async (t) => {
  const wanted = { agy: ['--include-default-customizations'], claude: ['--tools', '--setting-sources', '--safe-mode', '--strict-mcp-config', '--mcp-config', '--permission-mode', '--permission-prompts', '--json-schema', '--no-session-persistence', '--disable-slash-commands', '--effort'], codex: ['--ephemeral', '--ignore-user-config', '--ignore-rules', '--disable', '--sandbox', '--output-schema', '--skip-git-repo-check', '--json'] };
  await Promise.all(CLIS.flatMap((who) => wanted[who].map(async (option) => {
    const help = HELP[who].replace(new RegExp(`${option}(?![\\w-])`), `${option}-gone`), a = setup(t, who, { help: `${help}${' '.repeat(40)}${option} is only mentioned here\n` }); assert.notEqual(help, HELP[who], option);
    await unsent(a, /does not offer every option.*nothing was sent.*Update it/); assert.ok(a.logged.join().includes(`missing: ${option}`), option); assert.equal(a.cli.checks().length + a.cli.runs().length, 0);
    a.cli.play({ help: HELP[who] }); assert.deepEqual((await a.ask()).data, GOOD); a.clean();
  })));
  for (const who of CLIS) for (const play of [{ help: '' }, { helpExit: 1 }]) await unsent(setup(t, who, play), /does not offer every option/); await unsent(setup(t, 'codex', { features: '' }), /does not offer every option/);
  const old = setup(t, 'codex', { features: 'shell_tool  stable  true\nhooks  stable  true\n' }); await old.ask(); const { args } = old.cli.runs()[0]; assert.ok(args.includes('hooks') && !args.includes('plugins') && !args.includes('view_image')); // naming one it does not know would stop it
});
test('the look at the options happens once per program, also for questions at the same time, and a reset forgets it', async (t) => {
  for (const who of CLIS) { const a = setup(t, who), n = who === 'codex' ? 2 : 1; await Promise.all([a.ask(), a.ask(), a.ask({ web: true })]); await a.ask(); assert.equal(a.cli.probes().length, n); resetProbes(); await a.ask(); assert.equal(a.cli.probes().length, 2 * n); }
  const a = setup(t, 'agy'), run = (o) => runCli({ dataDir: a.dataDir, bin: a.cli.bin, env: a.base, ...o }); assert.deepEqual(await probe(a.config.subscription, run), {}); assert.equal(a.cli.log().length, 1);
});

test('agy: the plan, the model and the quota have to be right before anything is sent', async (t) => {
  for (const tier of [undefined, {}, { id: '' }, { id: ' ' }, { id: 7 }]) await unsent(setup(t, 'agy', { tier }), /did not confirm which account/);
  for (const id of ['ws-paygo-standard-tier', 'api-key-tier', 'vertex', 'something-new', 'ws-gemini-teams-premium-tier-paygo', 'paygo-pro', 'ws-gemini-teams-premium-tier\nx']) { const a = setup(t, 'agy', { tier: { id, name: 'Gemini Teams Premium' } }); await unsent(a, /plan that Gift Scout does not know as a subscription.*nothing was sent/); assert.match(a.logged.join(), /signed in to/); }
  for (const id of ['ws-gemini-teams-premium-tier', 'gemini-team-standard-tier', 'free-tier', 'g1-pro-tier', 'google-ai-ultra', 'teams-premium']) await setup(t, 'agy', { tier: { id } }).ask();
  await unsent(setup(t, 'agy', {}, { AGY_REQUIRE_TIER: 'other' }), /AGY_REQUIRE_TIER/); await setup(t, 'agy', {}, { AGY_REQUIRE_TIER: 'PREMIUM' }).ask();
  for (const AI_MODEL of ['missing', 'Other Maker']) await unsent(setup(t, 'agy', {}, { AI_MODEL }), /does not offer the chosen model/);
  await unsent(setup(t, 'agy', { models: [{ name: 'Gemini Plain', modelId: 'gemini-orchestrator-high' }] }, { AI_MODEL: 'Gemini Plain' }), /does not offer the chosen model/);
  for (const [play, re] of [[{ auth: usage(0.9, 0.03) }, /at its limit/], [{ auth: 'no json' }, /Could not read how much/], [{ auth: usage() }, /Could not read/], [{ auth: usage(7) }, /Could not read/], [{ authExit: 1 }, /Could not read/]]) { const a = setup(t, 'agy', play); await unsent(a, re); assert.equal(a.cli.runs().length, 0); }
  // Without a reserve the last of the plan may be used, but there still has to be one.
  const none = { AGY_QUOTA_RESERVE: '0' }, last = setup(t, 'agy', { auth: usage(0) }, none); await last.ask(); assert.equal(last.cli.checks().length, 1);
  for (const play of [{ auth: 'no json' }, { auth: usage() }, { authExit: 1 }, { auth: { command: { data: { groups: [{ name: 'Third-Party Models', buckets: [{ remaining_fraction: 1 }] }] } } } }]) { const a = setup(t, 'agy', play, none); await unsent(a, /Could not read/); assert.equal(a.cli.runs().length, 0); }
  // Two at once with room for one: the first holds back its share until it is done, then there is room again.
  const two = setup(t, 'agy', { auth: usage(0.035) }), ends = await Promise.allSettled([two.ask(), two.ask()]); assert.deepEqual(ends.map((r) => r.status), ['fulfilled', 'rejected']); await two.ask();
});

// ---- no tool but the search, and that only during a search ----
test('a tool that is not allowed ends the run at once', async (t) => {
  const claude = (name, type = 'tool_use') => ({ stay: true, lines: [{ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }, { type, name }] } }] }), codex = (item, type = 'item.started') => ({ stay: true, lines: [{ type, item: { type: item } }] });
  const agy = (name, status, sessionUpdate = 'tool_call') => ({ stay: true, updates: [{ sessionUpdate, toolCallId: 't', status, name }] });
  const both = [['claude', claude('Bash')], ['claude', claude('WebFetch')], ['claude', claude('Read')], ['claude', claude('web_search', 'server_tool_use')], ['codex', codex('command_execution')], ['codex', codex('mcp_tool_call', 'item.completed')], ['codex', codex('file_change')], ['codex', codex('something_new')],
    ['agy', agy('run_command', 'in_progress')], ['agy', agy('read_file', 'completed', 'tool_call_update')], ['agy', agy(undefined, 'completed')], ['agy', agy('read_url_content', 'something_new')],
    ['agy', { stay: true, updates: [{ sessionUpdate: 'tool_call', toolCallId: 't', status: 'pending', name: 'run_command' }, { sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed', name: 'search_web' }] }]];
  const searches = [['claude', claude('WebSearch')], ['codex', codex('web_search')], ['agy', agy('search_web', 'in_progress')]];
  const cases = [...both.flatMap(([who, play]) => [[who, play, false], [who, play, true]]), ...searches.map(([who, play]) => [who, play, false])].values(); let done = 0;
  await Promise.all(Array.from({ length: 4 }, async () => { // four at a time: all at once is more than a small Windows machine can clear away in time
    for (const [who, play, web] of cases) {
      const a = setup(t, who, play), e = await failure(a.ask({ web, signal: AbortSignal.timeout(8000 * SLOW) })); assert.match(e.message, /tried to use a tool/, JSON.stringify([who, play, web])); a.clean(); done++;
    }
  })); assert.equal(done, 29);
});
test('during a search, the search itself is fine, and so is a tool that was refused', async (t) => {
  const c = setup(t, 'claude', { lines: [{ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'q' } }] } }, { type: 'result', is_error: false, result: JSON.stringify(GOOD) }] }); assert.deepEqual((await c.ask({ web: true })).data, GOOD); c.clean();
  const x = setup(t, 'codex', { lines: [{ type: 'item.started', item: { type: 'web_search' } }, { type: 'item.completed', item: { type: 'web_search', query: 'q' } }, { type: 'item.completed', item: { type: 'error', message: 'a notice' } }, { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(GOOD) } }, { type: 'turn.completed' }] }); assert.deepEqual((await x.ask({ web: true })).data, GOOD); x.clean();
  const search = [{ sessionUpdate: 'tool_call', toolCallId: 'a', status: 'pending', name: 'search_web' }, { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' }], refused = [{ sessionUpdate: 'tool_call', toolCallId: 'b', status: 'pending', name: 'run_command' }, { sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'failed' }];
  const g = setup(t, 'agy', { updates: [...search, ...refused] }); assert.deepEqual((await g.ask({ web: true })).data, GOOD); g.clean(); const quiet = setup(t, 'agy', { updates: refused }); await quiet.ask(); quiet.clean();
});
test('agy: permission only for the search, only during a search, and only in words that were offered', async (t) => {
  const yes = { optionId: 'yes-1', kind: 'allow_once' }, always = { optionId: 'yes-2', kind: 'allow_always' }, no = { optionId: 'no-42', kind: 'reject_once' }, never = { optionId: 'never-7', kind: 'reject_always' }, picked = (optionId) => ({ outcome: 'selected', optionId }), off = { outcome: 'cancelled' }, all = [always, yes, no];
  await Promise.all([[true, 'search_web', all, picked('yes-1')], [true, 'search_web', [always, no], off], [false, 'search_web', all, picked('no-42')], [true, 'run_command', all, picked('no-42')], [true, 'read_url_content', [yes, never], picked('never-7')], [true, undefined, all, picked('no-42')], [true, 'search_web ', [yes], off], [false, 'run_command', [yes, always], off], [false, 'run_command', undefined, off]].map(async ([web, name, options, outcome]) => {
    const a = setup(t, 'agy', { permission: { toolCall: { name }, options } }); await a.ask({ web }); assert.deepEqual(a.cli.got().at(-1), { jsonrpc: '2.0', id: 'ask-1', result: { outcome } }, JSON.stringify([web, name, options])); a.clean();
  }));
});
test('the gate refuses what it cannot read, and a gate that does not refuse stops the run', async (t) => {
  const gate = fileURLToPath(new URL('../src/agy-gate.mjs', import.meta.url)), says = (input, ...mode) => { const r = spawnSync(process.execPath, [gate, ...mode], { input, encoding: 'utf8' }); assert.equal(r.status, 0); return JSON.parse(r.stdout).decision; };
  for (const input of ['', 'not json', 'null', '{}', '{"toolCall":{"name":["search_web"]}}', 'x'.repeat(300_000)]) assert.equal(says(input, '1'), 'deny'); for (const mode of [[], ['0'], ['true'], ['11']]) assert.equal(says('{"toolCall":{"name":"search_web"}}', ...mode), 'deny');
  for (const [name, code] of [['ask', 'console.log(\'{"decision":"ask"}\')'], ['deny', 'console.log(\'{"decision":"deny"}\')'], ['mute', ''], ['crash', 'process.exit(1)'], ['late no', 'console.log(\'{"decision":"deny"}\'); process.exitCode = 1'], ['all but bad input', 'let s = ""; for await (const c of process.stdin) s += c; JSON.parse(s); console.log(\'{"decision":"deny"}\')']]) for (const web of [false, true]) {
    const dir = tempDir(t), file = join(dir, 'gate.mjs'); writeFileSync(file, code); if (name === 'deny' && !web) { await installGate(dir, web, { gate: file }); assert.ok(existsSync(join(dir, '.agents', 'hooks.json'))); continue; } // all that is wanted without a search
    await assert.rejects(installGate(dir, web, { gate: file }), (e) => e instanceof CliError && e.code === 'gate' && !e.detail.includes(dir), `${name} ${web}`); assert.ok(!existsSync(join(dir, '.agents', 'hooks.json')));
  }
});

// ---- how it can end ----
test('every answer is checked, every failure is said plainly, and the program is not quoted', async (t) => {
  const result = (o) => ({ type: 'result', is_error: false, result: '', ...o }), msg = (text) => [{ type: 'item.completed', item: { type: 'agent_message', text } }, { type: 'turn.completed' }], cut = msg(JSON.stringify(GOOD)).slice(0, 1);
  const words = 'boom someone-private not-real-OPENAI_API_KEY sk-ant-xyz';
  await Promise.all([
    ['claude', { lines: ['not json', 'null', result({ structured_output: { picks: [{ id: 'x' }] } })] }, /Claude CLI sent an answer in the wrong shape/], ['claude', { lines: [result({ result: 'no idea' })] }, /not valid JSON/], ['claude', { lines: [result()] }, /empty answer/], ['claude', { lines: [] }, /stopped unexpectedly/],
    ['claude', { lines: [result({ is_error: true, result: 'Please run /login' })], exit: 1 }, /is not signed in/], ['claude', { lines: [result({ is_error: true, result: "You've hit your weekly limit" })] }, /at its limit/], ['claude', { lines: [], exit: 2, stderr: words }, /stopped unexpectedly/],
    ['codex', { lines: msg('') }, /empty answer/], ['codex', { lines: cut }, /stopped unexpectedly/], ['codex', { lines: [...cut, { type: 'turn.failed', error: { message: "You've hit your usage limit." } }] }, /at its limit/], ['codex', { lines: [{ type: 'turn.failed', error: { message: "The 'x' model is not supported when using this account" } }], exit: 1 }, /does not offer the model "gpt-6-astra"/],
    ['agy', { exit: 1, stderr: 'RESOURCE_EXHAUSTED' }, /at its limit/], ['agy', { stopReason: 'refusal' }, /stopped unexpectedly/], ['agy', { chunks: [] }, /empty answer/],
  ].map(async ([who, play, re]) => { const a = setup(t, who, play), e = await failure(a.ask()); assert.match(e.message, re, JSON.stringify(play)); assert.ok(!/someone-private|not-real|sk-ant/.test(e.message)); assert.ok(!/not-real|sk-ant/.test(a.logged.join())); a.clean(); }));
});
test('a stop, a deadline and a missing program have plain words, and leave no folder', async (t) => {
  await Promise.all(CLIS.map(async (who) => {
    const hangs = { stay: true, lines: [] }, a = setup(t, who, hangs), stop = new AbortController(), run = failure(a.ask({ signal: stop.signal })); await until(() => a.cli.runs().length); stop.abort(); assert.equal((await run).code, 'stopped'); a.clean();
    const slow = setup(t, who, hangs), e = await failure(createCli({ c: slow.config.subscription, dataDir: slow.dataDir, env: slow.base })({ model: slow.config.subscription.planModel, system: 'SYS', user: 'USER', schema: {}, web: false, timeoutMs: 700 * SLOW })); assert.equal(e.code, 'timeout'); slow.clean();
    const none = setup(t, who, {}, { [`${who.toUpperCase()}_BIN`]: '/nowhere/tool' }), missing = await failure(none.ask()); assert.match(missing.message, new RegExp(`was not found.*${who.toUpperCase()}_BIN`)); assert.doesNotMatch(missing.message, /nowhere/); none.clean();
    const before = setup(t, who); assert.equal((await failure(before.ask({ signal: AbortSignal.abort() }))).code, 'stopped'); assert.equal(before.cli.log().length, 0);
  }));
});
test('both ways set up: a subscription that fails never turns into an API call', async (t) => {
  for (const who of CLIS) for (const play of who === 'agy' ? [{ auth: usage(0) }, { tier: {} }, { exit: 1, stderr: 'boom' }] : [{ auth: 'x' }, { lines: [], exit: 1, stderr: 'usage limit' }]) {
    const a = setup(t, who, play, { AI_PROVIDER: 'gemini', AI_SUB_PROVIDER: who, AI_MODE: 'subscription' }); assert.deepEqual([Object.keys(a.ai.modes), a.ai.status.mode, a.ai.status.provider], [['subscription', 'api'], 'subscription', who]);
    await failure(a.ask()); await failure(a.ask({ web: true })); assert.equal(a.ai.status.mode, 'subscription'); a.clean();
  }
});
