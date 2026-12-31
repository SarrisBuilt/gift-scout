// Runs one command-line program for one job: its own folder, its own process group, a short list of environment
// variables, and limits on time and output. Nothing of it is left behind when runCli returns.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const MAX_OUTPUT = 4 * 1024 * 1024, STDERR_TAIL = 8 * 1024, GRACE_MS = 3000, DEAD_WAIT_MS = 5000;

/** code says what went wrong. detail is for the server log: an exit code, a name that was checked or words of our own, never what a program wrote or where a file is. */
export class CliError extends Error {
  constructor(code, detail = '') { super(code); this.code = code; this.detail = String(detail); }
}
/** Any error as a CliError. Of one that is not ours only the kind is kept, because its message can hold a path. */
export const asCliError = (e) => (e instanceof CliError ? e : new CliError('crashed', `internal error ${[e?.code, e?.name].find((s) => /^\w{1,40}$/.test(s ?? '')) ?? ''}`));

const ALLOWED = ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'TERM', 'TMPDIR', 'TZ', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR'];
/** What a program needs to run as the signed-in user, and the vars we set for it. A list of what stays, so that no key or password can slip through. */
export const childEnv = (base, vars = {}) => ({ ...Object.fromEntries(ALLOWED.filter((k) => base[k] !== undefined).map((k) => [k, base[k]])), ...vars });

// ---- processes ----
const live = new Set(); // leaders of process groups that may still have members
const open = new Set(); // job folders in use
const signalGroup = (pid, sig) => { try { process.kill(-pid, sig); } catch { /* gone */ } };
const groupAlive = (pid) => { try { process.kill(-pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
/** For a server that is about to end, so nothing here waits. What it misses, cleanDeadJobDirs finds at the next start. */
process.on('exit', () => { for (const pid of live) signalGroup(pid, 'SIGKILL'); for (const dir of open) try { rmSync(dir, { recursive: true, force: true }); } catch { /* the next start tries again */ } });
async function groupEnds(pid, ms) {
  for (const end = Date.now() + ms; groupAlive(pid);) { if (Date.now() >= end) return false; await new Promise((r) => setTimeout(r, 20)); }
  return true;
}
/** Ends a whole process group: asked first, forced after the grace period. Can be called again at any time. True once nothing of it is left. */
export async function killGroup(pid, graceMs = GRACE_MS) {
  if (!live.has(pid)) return true; // the number may belong to somebody else by now
  signalGroup(pid, 'SIGTERM');
  if (!await groupEnds(pid, graceMs)) { signalGroup(pid, 'SIGKILL'); if (!await groupEnds(pid, DEAD_WAIT_MS)) return false; }
  live.delete(pid);
  return true;
}

// ---- job folders ----
const OWNER = '.owner.json';
/** What Linux says about a process, or null: elsewhere, or when it is gone. start is counted from boot, so a number that is used again has another one. */
function inspect(pid) {
  const read = (f) => { try { return f(); } catch { return ''; } }, at = `/proc/${pid}`;
  const stat = read(() => readFileSync(`${at}/stat`, 'utf8')), fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // the name before it may hold spaces
  const args = read(() => readFileSync(`${at}/cmdline`, 'utf8')).split('\0');
  return stat && { start: fields[19], group: Number(fields[2]), session: Number(fields[3]), name: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')), args, cmd: args.join(' ').trim(), cwd: read(() => readlinkSync(`${at}/cwd`)) };
}
/** Written down next to the job, for the next server in case this one is killed. */
function noteOwner(jobDir, childPid, bin) {
  const p = inspect(childPid);
  writeFileSync(path.join(jobDir, OWNER), JSON.stringify({ serverPid: process.pid, childPid, bin, childStart: p?.start ?? null, cmd: p?.cmd.slice(0, 200) ?? '' }), { mode: 0o600 });
}
/**
 * The process group a dead server left running for this folder, or null. The program itself has to match in start time and looks: the number alone may be
 * somebody else's by now. When the program has ended, one member of its group that is shown to be ours is enough.
 */
function orphanOf(jobDir) {
  let o, real; try { o = JSON.parse(readFileSync(path.join(jobDir, OWNER), 'utf8')); real = realpathSync(jobDir); } catch { return null; }
  if (!Number.isInteger(o?.childPid) || o.childPid < 2 || typeof o.bin !== 'string' || !o.bin || !/^\d+$/.test(o.childStart ?? '')) return null;
  const { childPid: pid, childStart, bin } = o, name = path.basename(bin), leader = inspect(pid);
  // A number is not given out again while a group still goes by it: if somebody else has it now, nothing of ours is left.
  if (leader && leader.start !== childStart) return null;
  const inFolder = (p) => p.cwd === real || p.cwd.startsWith(real + path.sep) || p.cmd.includes(jobDir) || p.cmd.includes(real);
  if (leader && (inFolder(leader) || leader.name === name || leader.cmd.includes(name))) return pid;
  if (!groupAlive(pid)) return null;
  // runCli starts every program in a session of its own, so its group and its session have the same number. A job started from a shell does not.
  const ours = (p) => p && p.group === pid && p.session === pid && Number(p.start) >= Number(childStart) && (inFolder(p) || p.args.some((a) => a === bin || path.basename(a) === bin));
  let all; try { all = readdirSync('/proc'); } catch { return null; }
  return all.some((n) => /^\d+$/.test(n) && ours(inspect(n))) ? pid : null;
}
/**
 * Clears up after servers that are no longer running: first what they left running, then its folder.
 * A folder that belongs to a living server is never touched, and neither is a process that cannot be shown to be ours.
 */
export async function cleanDeadJobDirs(dataDir) {
  const root = path.join(dataDir, 'tmp');
  let names; try { names = readdirSync(root); } catch { return; } // nothing was ever run
  await Promise.all(names.map(async (name) => {
    const server = Number(/^run-([1-9]\d*)-/.exec(name)?.[1]); if (!server) return;
    try { process.kill(server, 0); return; } catch (e) { if (e.code !== 'ESRCH') return; }
    const jobDir = path.join(root, name), orphan = orphanOf(jobDir);
    if (orphan) { live.add(orphan); if (!await killGroup(orphan)) return; } // it can still write there
    rmSync(jobDir, { recursive: true, force: true });
  }));
}

/**
 * Runs a program in a folder of its own. args are its arguments, or prepare(jobDir, step) returns them. step({ args, session, timeoutMs }) runs the
 * same program in the same folder and environment first. vars(jobDir) are more environment variables. session(io, jobDir) holds the conversation and returns the result:
 *   io.write(text), io.end(text)   to the program's stdin
 *   io.onLine(fn)                  every line of its stdout; an error thrown there ends the run at once
 *   io.closed                      resolves to { code, stderr } when the program has ended
 */
export async function runCli({ dataDir, args, prepare = () => args, vars = () => ({}), ...o }) {
  if (o.signal?.aborted) throw new CliError('stopped');
  const jobDir = path.resolve(dataDir, 'tmp', `run-${process.pid}-${randomUUID()}`), pids = []; // a full path: the program starts in there, where a relative one would lead nowhere
  try {
    open.add(jobDir); mkdirSync(jobDir, { recursive: true, mode: 0o700 });
    const step = (more) => launch(jobDir, pids, { ...o, vars: vars(jobDir), ...more });
    return await step({ args: await prepare(jobDir, step) });
  } finally {
    // The folder goes last, and only when nothing can write to it any more.
    if (!pids.some((pid) => live.has(pid))) { rmSync(jobDir, { recursive: true, force: true, maxRetries: 3 }); open.delete(jobDir); }
  }
}
async function launch(jobDir, pids, { bin, args, session, env = process.env, vars, timeoutMs, signal }) {
  if (signal?.aborted) throw new CliError('stopped');
  let child, timer, fail; const failed = new Promise((_, reject) => { fail = reject; }), onAbort = () => fail(new CliError('stopped')); failed.catch(() => {});
  try {
    child = spawn(bin, args, { cwd: jobDir, env: childEnv(env, vars), shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    if (child.pid) { live.add(child.pid); pids.push(child.pid); noteOwner(jobDir, child.pid, bin); }
    child.on('error', (e) => fail(new CliError(['ENOENT', 'EACCES'].includes(e.code) ? 'not_found' : 'crashed', `did not start: ${e.code}`)));
    // The program itself is done: whatever it started and left behind ends too, and with it the last hold on the pipes.
    child.on('exit', () => killGroup(child.pid));
    timer = setTimeout(() => fail(new CliError('timeout')), timeoutMs); signal?.addEventListener('abort', onAbort, { once: true });

    let onLine = () => {}, size = 0, rest = '', over = false, stderr = '';
    const decoder = new StringDecoder('utf8');
    /** No grace period: the program is doing something it must not, or flooding us. */
    const stopNow = (e) => { over = true; rest = ''; signalGroup(child.pid, 'SIGKILL'); fail(e); };
    const take = (line) => { if (over || !line.trim()) return; try { onLine(line); } catch (e) { stopNow(e); } };
    /** Both outputs count together, while they are being written. */
    const fits = (d) => { size += d.length; if (size > MAX_OUTPUT && !over) stopNow(new CliError('too_large')); return !over; };
    child.stdout.on('data', (d) => {
      if (!fits(d)) return;
      const lines = (rest + decoder.write(d)).split('\n'); rest = lines.pop(); lines.forEach(take);
    });
    child.stderr.on('data', (d) => { if (fits(d)) stderr = (stderr + d.toString('utf8')).slice(-STDERR_TAIL); });
    child.stdin.on('error', () => {}); // it ended without reading everything, which its exit code will say
    const closed = new Promise((resolve) => { child.on('close', (code) => { take(rest); resolve({ code, stderr }); }); });

    const io = { write: (s) => child.stdin.write(s), end: (s) => child.stdin.end(s), onLine: (fn) => { onLine = fn; }, closed };
    return await Promise.race([failed, session(io, jobDir)]);
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
    if (child?.pid) await killGroup(child.pid);
  }
}
