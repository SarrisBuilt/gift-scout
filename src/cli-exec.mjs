// Runs command-line programs for one job, on Linux, macOS and Windows: a folder of its own, a process group (on Windows a job
// object, see windows-jobs.mjs) for each, a short list of environment variables, and limits on time and output. No shell is ever started for it.
// Nothing of it is left behind when runCli returns, unless something of it cannot be ended: then its folder stays for the next start.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { inside, segments } from './paths.mjs';
import { recoverJobs, startJob } from './windows-jobs.mjs';

const MAX_OUTPUT = 4 * 1024 * 1024, STDERR_TAIL = 8 * 1024, GRACE_MS = 3000, DEAD_WAIT_MS = 5000, MAX_PRIVATE = 1024n * 1024n, MAX_SHIM = 16 * 1024;
const WIN = process.platform === 'win32';
/** Never through a link, and never waiting for the other end of a pipe. Windows has neither flag; the checks around it do that part there. */
const READ_ONLY = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** code says what went wrong. detail is for the server log: an exit code, a name that was checked or words of our own, never what a program wrote or where a file is. */
export class CliError extends Error {
  constructor(code, detail = '') { super(code); this.code = code; this.detail = String(detail); }
}
/** Any error as a CliError. Of one that is not ours only the kind is kept, because its message can hold a path. */
export const asCliError = (e) => (e instanceof CliError ? e : new CliError('crashed', `internal error ${[e?.code, e?.name].find((s) => /^\w{1,40}$/.test(s ?? '')) ?? ''}`));
/**
 * Is that path written the way the system itself writes it, name by name, capitals too? For a path without links in it. Windows can know a folder by a short name as
 * well (C:\Users\RUNNER~1), which is fine as long as it is the very same folder.
 */
function isRealName(full) {
  const asked = segments(full), real = segments(realpathSync.native(full)); if (asked.length !== real.length) return false;
  const id = (parts, i) => { const st = lstatSync(parts.slice(0, i + 1).join(path.sep), { bigint: true }); return `${st.dev}:${st.ino}`; };
  return asked.every((name, i) => name === real[i] || (WIN && /~\d/.test(name) && id(asked, i) === id(real, i)));
}
/**
 * The bytes of a sign-in or settings file, or null when there is none. Read through one handle, and never by way of a link: not the file, not its
 * folder nor any one above (on Windows that includes a junction), and not a file that has a second name somewhere else.
 * mine: it also has to belong to us, and nobody else may read it. Windows has neither owners nor modes like these: there the user's own profile folder keeps others out.
 * Fails with the code "file", for the caller to say which one it was. Its path is never told.
 */
export function readRegular(file, { mine = false } = {}) {
  const no = (why) => new CliError('file', why), exact = { bigint: true, throwIfNoEntry: false };
  const full = path.resolve(file).replace(/^[a-z]:/, (drive) => drive.toUpperCase()); // the one part of a Windows path that is the same either way
  const check = (st) => {
    if (!st.isFile()) throw no('not a regular file'); if (st.nlink !== 1n) throw no('has more than one name'); if (st.size > MAX_PRIVATE) throw no('too large');
    if (mine && process.getuid && (Number(st.uid) !== process.getuid() || (Number(st.mode) & 0o077) !== 0)) throw no('belongs to somebody else, or others can read it');
  };
  let fd;
  try {
    for (let at = path.dirname(full); ; at = path.dirname(at)) { if (lstatSync(at, exact)?.isSymbolicLink()) throw no('a folder above it is a link'); if (at === path.dirname(at)) break; }
    const seen = lstatSync(full, exact); if (!seen) return null; check(seen); // of a link itself, never of what it points to
    if (!isRealName(full)) throw no('not the real name of its path');
    fd = openSync(full, READ_ONLY);
    const open = fstatSync(fd, exact); check(open); if (open.ino !== seen.ino || open.dev !== seen.dev) throw no('replaced while it was read');
    return readFileSync(fd);
  } catch (e) { throw e instanceof CliError ? e : no(e.code ?? 'cannot be read'); } finally { if (fd !== undefined) closeSync(fd); }
}

const ALLOWED = ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'TERM', 'TMPDIR', 'TZ', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR'];
/** What programs on Windows cannot start without, on top of that. */
const ALLOWED_WINDOWS = ['USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'SystemDrive', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData'];
/** One variable. Windows does not care how its name is written ("Path", "PATH"), so there the first one that fits counts. */
const envValue = (env, name, platform) => env[platform === 'win32' ? Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase() && env[k] !== undefined) : name];
/** What a program needs to run as the signed-in user, plus what this job sets itself. A list of what stays, so that no key or password can slip through. */
export const childEnv = (base, set = {}, platform = process.platform) => ({
  ...Object.fromEntries([...ALLOWED, ...(platform === 'win32' ? ALLOWED_WINDOWS : [])].map((k) => [k, envValue(base, k, platform)]).filter(([, value]) => value !== undefined)), ...set,
});
/** The home folder of whoever runs this, on any system. */
export const homeOf = (env) => env.HOME || env.USERPROFILE || (env.HOMEDRIVE && env.HOMEPATH ? env.HOMEDRIVE + env.HOMEPATH : '') || homedir();
/** A program that comes with Windows, by its full path, so that another one of that name in PATH is never the one that runs. */
export function systemTool(env, ...parts) {
  const root = envValue(env, 'SystemRoot', 'win32') ?? '';
  return path.win32.join(/^[a-z]:[\\/]/i.test(root) ? root : 'C:\\Windows', 'System32', ...parts);
}

// ---- which program to start ----
const SCRIPT = /\.[cm]?js$/i, STARTABLE = ['.exe', '.com', '.cmd', '.bat'];
/**
 * The .cmd files that npm, pnpm and yarn write for a Node program, whole and word for word as their generators write them. <script> is where the
 * program is, the same at both places. pnpm can also write one that sets NODE_PATH. That is not here: the .cmd file itself is never run, so the program would go without.
 */
const EXTENSIONS = '@SET PATHEXT=%PATHEXT:;.JS;=;%', NEW_NODE = String.raw`IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)`;
const SHIMS = [
  String.raw`@IF EXIST "%~dp0\node.exe" (
  "%~dp0\node.exe"  "%~dp0\<script>" %*
) ELSE (
  @SETLOCAL
  ${EXTENSIONS}
  node  "%~dp0\<script>" %*
)`, // cmd-shim 1, and yarn
  String.raw`@SETLOCAL

@IF EXIST "%~dp0\node.exe" (
  @SET "_prog=%~dp0\node.exe"
) ELSE (
  @SET "_prog=node"
  ${EXTENSIONS}
)

"%_prog%"  "%~dp0\<script>" %*
@ENDLOCAL`, // cmd-shim 2
  String.raw`@ECHO off
SETLOCAL
CALL :find_dp0

${NEW_NODE}

"%_prog%"  "%dp0%\<script>" %*
ENDLOCAL
EXIT /b %errorlevel%
:find_dp0
SET dp0=%~dp0
EXIT /b`, // cmd-shim 3
  String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

${NEW_NODE}

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\<script>" %*`, // cmd-shim 4 and later: npm today
  String.raw`@SETLOCAL
@IF EXIST "%~dp0\node.exe" (
  "%~dp0\node.exe"  "%~dp0\<script>" %*
) ELSE (
  ${EXTENSIONS}
  node  "%~dp0\<script>" %*
)`, // pnpm
].map((text) => new RegExp(`^${text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&').replace('<script>', '(?<script>[^"%!&|<>^\\r\\n]+)').replace(/(?<!\?)<script>/, '\\k<script>')}$`));
const isPlainFile = (file) => { try { return lstatSync(file).isFile(); } catch { return false; } };
/** The Node program a .cmd or .bat file stands for. Only for a file that is one of the above and nothing else: whatever else it did would be lost. */
function scriptOf(shim) {
  const no = () => new CliError('unsupported_windows_shim', 'not a .cmd file that npm, pnpm or yarn wrote for a Node program'); let fd;
  try {
    if (!isPlainFile(shim)) throw no();
    fd = openSync(shim, READ_ONLY); const st = fstatSync(fd); if (!st.isFile() || st.size > MAX_SHIM) throw no();
    const text = readFileSync(fd, 'utf8').replaceAll('\r\n', '\n').replace(/\n$/, ''), parts = SHIMS.map((s) => s.exec(text)?.groups.script).find(Boolean)?.split('\\');
    if (!parts || !SCRIPT.test(parts.at(-1)) || parts.some((p) => !p || p === '..' || /[/:]/.test(p))) throw no();
    // The folder itself may be reached through a link, as with version managers. From there on it has to stay below it.
    const root = realpathSync.native(path.dirname(shim)), script = realpathSync.native(path.join(root, ...parts));
    if (!inside(root, script) || !SCRIPT.test(script) || !isPlainFile(script)) throw no();
    return script;
  } catch (e) { throw e instanceof CliError ? e : no(); } finally { if (fd !== undefined) closeSync(fd); }
}
/**
 * What to start for a name or a full path: { command, argsPrefix }. Linux and macOS find a name by themselves. On Windows that would leave .cmd files to a
 * shell, so it is done here: folder by folder in the order of PATH, in each one .exe before .cmd, and a .cmd file only for the Node program behind it.
 */
export function resolveCommand(bin, env = process.env, { platform = process.platform } = {}) {
  const missing = () => new CliError('not_found', 'no such program'), node = (script) => ({ command: process.execPath, argsPrefix: [script] });
  if (platform !== 'win32') {
    if (!path.isAbsolute(bin) || !SCRIPT.test(bin)) return { command: bin, argsPrefix: [] };
    if (!isPlainFile(bin)) throw missing(); return node(bin);
  }
  const isFull = (p) => /^[a-z]:[\\/]/i.test(p) || (!WIN && path.isAbsolute(p)); // the second one lets the tests try this on any system
  const full = isFull(bin); if (!full && /[\\/:]/.test(bin)) throw missing();
  const folders = full ? [path.dirname(bin)] : (envValue(env, 'PATH', platform) ?? '').split(';').map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(isFull); // never "." or a network folder
  const name = full ? path.basename(bin) : bin, names = SCRIPT.test(name) || STARTABLE.includes(path.extname(name).toLowerCase()) ? [name] : STARTABLE.map((ext) => name + ext);
  for (const folder of folders) for (const n of names) {
    const file = path.join(folder, n); let found; try { found = statSync(file).isFile(); } catch { found = false; } if (!found) continue;
    if (SCRIPT.test(n)) { if (!isPlainFile(file)) throw missing(); return node(realpathSync.native(file)); }
    return /\.(?:cmd|bat)$/i.test(n) ? node(scriptOf(file)) : { command: file, argsPrefix: [] };
  }
  throw missing();
}

// ---- processes ----
/**
 * The programs that may still have something running, by number: on Linux and macOS that of a process group. On Windows with { end }, which ends the job object it is in.
 */
const live = new Map();
const signalGroup = (pid, sig) => { try { process.kill(-pid, sig); } catch { /* gone */ } };
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
const windowsHost = () => ({ powershell: systemTool(process.env, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), env: childEnv(process.env) });
// For a server that is about to end, so nothing here waits to see whether it worked, and every folder stays for cleanDeadJobDirs at the next start. Windows itself ends the job objects.
if (!WIN) process.on('exit', () => { for (const pid of live.keys()) signalGroup(pid, 'SIGKILL'); });
async function ends(stillThere, ms) {
  for (const end = Date.now() + ms; stillThere();) { if (Date.now() >= end) return false; await sleep(20); }
  return true;
}
/** Ends a program and all it started: asked first and forced after the grace period, on Windows forced at once. Can be called again at any time. True once nothing of it is left. */
export async function killGroup(pid, graceMs = GRACE_MS) {
  const program = live.get(pid); if (!program) return true; // the number may belong to somebody else by now
  if (WIN) { if (!await program.end()) return false; } else {
    signalGroup(pid, 'SIGTERM');
    if (!await ends(() => isAlive(-pid), graceMs)) { signalGroup(pid, 'SIGKILL'); if (!await ends(() => isAlive(-pid), DEAD_WAIT_MS)) return false; }
  }
  live.delete(pid);
  return true;
}
/**
 * Starts a program in a job folder with nothing to hold on to but its three pipes, and resolves once it runs: { pid, stdin, stdout, stderr, exited, closed }. exited: the
 * program itself is over. closed: and all it wrote has been read. Fails with a CliError, also when on Windows it cannot be kept in a job object: it is never started without one.
 */
const launch = WIN ? async (command, args, options, stopped) => {
  let box; const note = (more) => noteBox(options.cwd, { ...box, bin: command, ...more });
  try {
    const job = await startJob(windowsHost(), command, args, { ...options, endMs: DEAD_WAIT_MS, stopped, prepare(b) { box = b; note(); } }); live.set(job.pid, { end: job.end });
    try { note({ childPid: job.pid, childStart: job.started }); } catch { /* a virus scanner can be looking at it. The note from before finds the box as well, and with it the program */ }
    return job;
  } catch (e) {
    const code = e.step === 'stopped' ? 'stopped' : /^CreateProcessW (?:2|3|5|193)$/.test(e.step) ? 'not_found' : 'jobs'; // no such file, no such folder, not allowed, not a program
    throw Object.assign(new CliError(code, `could not be started: ${e.step ?? e.name}`), { unsure: e.unsure === true });
  }
} : (command, args, options, stopped, bin) => new Promise((resolve, reject) => {
  noteOwner(options.cwd, null, bin); // before there is anything to lose track of. From here on, only a note that says which process it was lets the folder go
  const child = spawn(command, args, { ...options, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }), when = (name) => new Promise((r) => { child.on(name, (code) => r(code)); }), exited = when('exit'), closed = when('close');
  let unnoted; if (child.pid) { live.set(child.pid, {}); try { noteOwner(options.cwd, child.pid, bin); } catch (e) { unnoted = e; } }
  child.on('error', (e) => reject(new CliError(['ENOENT', 'EACCES'].includes(e.code) ? 'not_found' : 'crashed', `could not be started: ${e.code}`)));
  child.on('spawn', () => {
    if (!unnoted) resolve({ pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited, closed });
    else killGroup(child.pid, 0).then((gone) => reject(Object.assign(asCliError(unnoted), { unsure: !gone }))); // no later server could find it
  });
});

// ---- job folders ----
const OWNER = '.owner.json', FREE = '.old';
/** Next to the job, for the next server in case this one is killed. Never seen half written. */
function writeNote(jobDir, note) { const file = path.join(jobDir, OWNER); writeFileSync(`${file}.new`, JSON.stringify({ serverPid: process.pid, ...note }), { mode: 0o600 }); renameSync(`${file}.new`, file); }
/** The first note of a folder: nothing was started in there yet. */
export const noteUnused = (jobDir) => (WIN ? noteBox(jobDir, null) : writeNote(jobDir, { state: 'unused' }));
/** What Linux says about a process, or null: elsewhere, or when it is gone. start is counted from boot, so a number that is used again has another one. */
function inspect(pid) {
  const read = (f) => { try { return f(); } catch { return ''; } }, at = `/proc/${pid}`;
  const stat = read(() => readFileSync(`${at}/stat`, 'utf8')), fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // the name before it may hold spaces
  const args = read(() => readFileSync(`${at}/cmdline`, 'utf8')).split('\0');
  return stat && { start: fields[19], group: Number(fields[2]), session: Number(fields[3]), name: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')), args, cmd: args.join(' ').trim(), cwd: read(() => readlinkSync(`${at}/cwd`)) };
}
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LSTART = new RegExp(`^(${DAYS.join('|')})\\s+(${MONTHS.join('|')})\\s+(\\d{1,2})\\s+(\\d{2}):(\\d{2}):(\\d{2})\\s+(\\d{4})$`);
/** The start of a process as ps writes it, in UTC, or NaN. Not Date.parse: that one takes "12:34" for 12:34:00 and Feb 30 for Mar 2, and another start means another process. */
function parseLstart(s) {
  const [, dow, mon, ...rest] = LSTART.exec(s) ?? [], [day, hr, min, sec, yr] = rest.map(Number), month = MONTHS.indexOf(mon); if (!dow || hr > 23 || min > 59 || sec > 59) return NaN;
  const ms = Date.UTC(yr, month, day, hr, min, sec), dt = new Date(ms);
  return dt.getUTCFullYear() === yr && dt.getUTCMonth() === month && dt.getUTCDate() === day && DAYS[dt.getUTCDay()] === dow ? ms : NaN;
}
/** What macOS says about its processes, which it has no files for: [{ pid, group, start, cmd }]. In UTC and plain English, so that every server reads the same start. Fails on a line it cannot read: without that one the list would not be whole. */
function listed(...which) {
  const out = execFileSync('/bin/ps', ['-ww', ...which, '-o', 'pid=', '-o', 'pgid=', '-o', 'lstart=', '-o', 'command='], { env: { LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8', timeout: DEAD_WAIT_MS, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  return out.split('\n').filter((line) => line.trim()).map((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})(?:\s+(.*))?$/.exec(line), start = m ? parseLstart(m[3]) : NaN;
    if (!Number.isFinite(start)) throw new Error('a line of ps that cannot be read'); return { pid: Number(m[1]), group: Number(m[2]), start, cmd: m[4] ?? '' };
  });
}
/** The program of a folder: about to be started (childPid is null), or running. bin: the program or, for one that Node runs, its script. Not on Windows, see noteBox. */
export function noteOwner(jobDir, childPid, bin, platform = process.platform) {
  if (childPid === null) { writeNote(jobDir, { state: 'launching', bin }); return; }
  const p = platform === 'linux' ? inspect(childPid) : null; let seen;
  if (p) seen = { childStart: p.start, cmd: p.cmd.slice(0, 200) };
  else try { seen = { childStart: listed('-p', String(childPid))[0]?.start ?? null }; } catch { seen = { childStart: null }; }
  writeNote(jobDir, { state: 'running', childPid, bin, ...seen });
}
const UNSURE = Symbol('something may still be running, and it cannot be shown to be ours');
/**
 * What a dead server left running for this folder: a number for killGroup, null for nothing, or UNSURE. Nothing: none was ever started, or the very process that is written
 * down is over. A note that is missing, cannot be read or leaves something open can mean that the server was killed right after a start, so that is UNSURE.
 */
function orphanOf(jobDir, platform) {
  if (jobDir.endsWith(FREE)) return null; // shown to be free before
  let o; try { o = JSON.parse(readFileSync(path.join(jobDir, OWNER), 'utf8')); } catch { return UNSURE; }
  if (o?.state === 'unused' && isPid(o.serverPid) && Object.keys(o).length === 2) return null;
  const linux = platform === 'linux', started = linux ? typeof o?.childStart === 'string' && /^\d+$/.test(o.childStart) : Number.isFinite(o?.childStart);
  if (![undefined, 'running'].includes(o?.state) || !isPid(o?.childPid) || o.childPid < 2 || !started || typeof o.bin !== 'string' || !o.bin) return UNSURE; // undefined: the version before this wrote no state
  if (linux) return linuxOrphan(jobDir, o);
  const { childPid: pid, childStart, bin } = o;
  let all; try { all = listed('-A'); } catch { return UNSURE; } if (!all.some((p) => p.pid === process.pid)) return UNSURE; // a list without us is not the whole list
  const leader = all.find((p) => p.pid === pid), group = all.filter((p) => p.group === pid), ours = (p) => [jobDir, path.basename(bin)].some((s) => p.cmd.includes(s));
  if (!leader && !group.length) return isAlive(-pid) ? UNSURE : null; // the system itself has the last word on whether the group is gone
  if (leader && leader.start !== childStart) return null; // the number is somebody else's now, which it cannot be while a group still goes by it
  return (leader ? leader.group === pid && ours(leader) : group.some((p) => p.start >= childStart && ours(p))) ? pid : UNSURE;
}
/**
 * The same on Linux. The program itself has to match in start time and looks: the number alone may be
 * somebody else's by now. When the program has ended, one member of its group that is shown to be ours is enough.
 */
function linuxOrphan(jobDir, { childPid: pid, childStart, bin }) {
  let real; try { real = realpathSync(jobDir); } catch { return UNSURE; }
  const name = path.basename(bin), leader = inspect(pid);
  // A number is not given out again while a group still goes by it: if somebody else has it now, nothing of ours is left.
  if (leader && leader.start !== childStart) return null;
  const inFolder = (p) => p.cwd === real || p.cwd.startsWith(real + path.sep) || p.cmd.includes(jobDir) || p.cmd.includes(real);
  if (leader && (inFolder(leader) || leader.name === name || leader.cmd.includes(name))) return pid;
  if (leader) return UNSURE; // the very process, but it does not look like ours
  if (!isAlive(-pid)) return null;
  // runCli starts every program in a session of its own, so its group and its session have the same number. A job started from a shell does not.
  const ours = (p) => p && p.group === pid && p.session === pid && Number(p.start) >= Number(childStart) && (inFolder(p) || p.args.some((a) => a === bin || path.basename(a) === bin));
  let all; try { all = readdirSync('/proc'); } catch { return UNSURE; }
  return all.some((n) => /^\d+$/.test(n) && ours(inspect(n))) ? pid : UNSURE;
}
/**
 * The same for Windows, for the job object the next program runs in: { jobName, helperPid, helperStart, bin }, and childPid and childStart once it runs. null: nothing was
 * started in this folder yet. A folder has a note from its first moment, and one that names the job object before there is one, so it always says what there can be to end.
 */
export const noteBox = (jobDir, box) => writeNote(jobDir, box ?? { jobName: null });
/** When Windows made a process, exactly: a FILETIME, 64 bits of 100 ns since 1601. Written out, since a number would round it. */
const isFileTime = (s) => typeof s === 'string' && /^[1-9]\d{0,18}$/.test(s) && BigInt(s) < 2n ** 63n, isPid = (n) => Number.isInteger(n) && n > 0 && n < 2 ** 31;
/** The job object of a folder, null when nothing was ever started in there, or UNSURE when its note does not say. */
function boxOf(jobDir) {
  if (jobDir.endsWith(FREE)) return null;
  let o; try { o = JSON.parse(readFileSync(path.join(jobDir, OWNER), 'utf8')); } catch { return UNSURE; }
  if (o?.jobName === null && isPid(o.serverPid) && Object.keys(o).length === 2) return null;
  const named = typeof o?.jobName === 'string' && /^Local\\gift-scout-job-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(o.jobName), child = (o?.childPid === undefined && o?.childStart === undefined) || (isPid(o?.childPid) && isFileTime(o?.childStart));
  return named && isPid(o.helperPid) && isFileTime(o.helperStart) && child ? o : UNSURE;
}
/** The folders in which nothing runs any more, after ending what did. */
async function freeOnWindows(jobDirs) {
  const all = jobDirs.map((dir) => ({ dir, box: boxOf(dir) })), boxed = all.filter(({ box }) => box !== null && box !== UNSURE);
  const said = boxed.length ? await recoverJobs(windowsHost(), boxed.map(({ box }) => box), DEAD_WAIT_MS).catch(() => []) : [];
  return [...all.filter(({ box }) => box === null), ...boxed.filter((_, i) => said[i] === 'ok')].map(({ dir }) => dir);
}
const IN_USE = ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'];
/**
 * Removes a job folder in which nothing runs any more. Moved aside first: on Windows that fails as a whole while a program still works in it, and then nothing in there may
 * go, least of all what keeps that program in check. Such a folder stays, and the next start tries again. The new name says that it was shown to be free.
 */
async function discard(jobDir) {
  let at = jobDir;
  for (let i = 1; ; i++) {
    try { if (!at.endsWith(FREE)) { renameSync(at, `${at}${FREE}`); at += FREE; } rmSync(at, { recursive: true, force: true, maxRetries: 3 }); return; } catch (e) {
      if (e.code === 'ENOENT') return; if (!IN_USE.includes(e.code)) throw e; if (i === 10) return;
    }
    await sleep(Math.min(500, 100 * i)); // a virus scanner lets go again, on a busy machine only after seconds
  }
}
/**
 * Clears up after servers that are no longer running: first what they left running, then its folder.
 * A folder that belongs to a living server is never touched, and neither is a process that cannot be shown to be ours. Where that cannot be told, the folder stays.
 */
export async function cleanDeadJobDirs(dataDir, platform = process.platform) {
  const root = path.resolve(dataDir, 'tmp');
  let names; try { names = readdirSync(root); } catch { return; } // nothing was ever run
  const dead = names.filter((name) => { const server = Number(/^run-([1-9]\d*)-/.exec(name)?.[1]); return server && !isAlive(server); }).map((name) => path.join(root, name));
  if (platform === 'win32') { await Promise.all((await freeOnWindows(dead)).map(discard)); return; }
  await Promise.all(dead.map(async (jobDir) => {
    const pid = orphanOf(jobDir, platform); if (pid === UNSURE) return;
    if (pid) { live.set(pid, {}); if (!await killGroup(pid)) return; } // it can still write there
    await discard(jobDir);
  }));
}

/**
 * Runs a program in a folder of its own. args are its arguments, or prepare(jobDir, step) returns them. step({ args, session, timeoutMs }) runs the
 * same program in the same folder and environment first. vars(jobDir) are more environment variables. session(io, jobDir) holds the conversation and returns the result:
 *   io.write(text), io.end(text)   to the program's stdin
 *   io.onLine(fn)                  every line of its stdout; an error thrown there ends the run at once
 *   io.closed                      resolves to { code, stderr } when the program has ended
 * The folder goes when all of it is done, and only when nothing can write to it any more.
 */
export async function runCli({ dataDir, args, prepare = () => args, vars = () => ({}), ...o }) {
  if (o.signal?.aborted) throw new CliError('stopped');
  const jobDir = path.resolve(dataDir, 'tmp', `run-${process.pid}-${randomUUID()}`), left = { running: false }; // a full path: the program starts in there, where a relative one would lead nowhere
  try {
    mkdirSync(jobDir, { recursive: true, mode: 0o700 }); noteUnused(jobDir);
    const step = (more) => run(jobDir, left, { ...o, vars: vars(jobDir), ...more });
    return await step({ args: await prepare(jobDir, step) });
  } finally { if (!left.running) await discard(jobDir); }
}
async function run(jobDir, left, { bin, args, session, env = process.env, vars, timeoutMs, signal }) {
  if (signal?.aborted) throw new CliError('stopped');
  if (left.running) throw new CliError('crashed', 'the program before it could not be ended'); // the note next to the job has room for one, and that one is still needed
  let child, timer, fail, over = false; const failed = new Promise((_, reject) => { fail = reject; }), onAbort = () => fail(new CliError('stopped')); failed.catch(() => {});
  try {
    signal?.addEventListener('abort', onAbort, { once: true });
    const { command, argsPrefix } = resolveCommand(bin, env);
    child = await launch(command, [...argsPrefix, ...args], { cwd: jobDir, env: childEnv(env, vars) }, () => !!signal?.aborted, argsPrefix[0] ?? command).catch((e) => { if (e.unsure) left.running = true; throw e; });
    // The program itself is done: whatever it started and left behind ends too, and with it the last hold on the pipes.
    child.exited.then(() => killGroup(child.pid));
    timer = setTimeout(() => fail(new CliError('timeout')), timeoutMs);

    let onLine = () => {}, size = 0, rest = '', stderr = '';
    const decoder = new StringDecoder('utf8');
    /** No grace period: the program is doing something it must not, or flooding us. */
    const stopNow = (e) => { over = true; rest = ''; if (WIN) killGroup(child.pid); else signalGroup(child.pid, 'SIGKILL'); fail(e); };
    const take = (line) => { if (over || !line.trim()) return; try { onLine(line); } catch (e) { stopNow(e); } };
    /** Both outputs count together, while they are being written. */
    const fits = (d) => { size += d.length; if (size > MAX_OUTPUT && !over) stopNow(new CliError('too_large')); return !over; };
    child.stdout.on('data', (d) => {
      if (!fits(d)) return;
      const lines = (rest + decoder.write(d)).split('\n'); rest = lines.pop(); lines.forEach(take);
    });
    child.stderr.on('data', (d) => { if (fits(d)) stderr = (stderr + d.toString('utf8')).slice(-STDERR_TAIL); });
    child.stdin.on('error', () => {}); // it ended without reading everything, which its exit code will say
    const closed = child.closed.then((code) => { take(rest); return { code, stderr }; });

    const io = { write: (s) => child.stdin.write(s), end: (s) => child.stdin.end(s), onLine: (fn) => { onLine = fn; }, closed };
    if (signal?.aborted) throw new CliError('stopped'); // while it was being started. session would send the question before failed has its say
    return await Promise.race([failed, session(io, jobDir)]);
  } finally {
    over = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); // over: a session that was stopped hears no late answer, and so sends no question after it
    if (child && !await killGroup(child.pid)) left.running = true;
  }
}
