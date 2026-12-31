import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as D from '../src/dates.mjs';
import { createAuth } from '../src/auth.mjs';
import { ANGLES, FINDS, PICKS, PROFILE_TURN, providerSchema, validate } from '../src/validate.mjs';
import { calendar, fold } from '../src/calendar.mjs';
import { openDb, snapshot } from '../src/db.mjs';
import { ConfigError, dataDirOf, loadDotEnv, parseDotEnv, readConfig } from '../src/config.mjs';
import { noteUnused } from '../src/cli-exec.mjs';
import { PRIVATE, SYSTEM, WINDOWS } from './cli-stubs.mjs';
import { makeTemp, removeTemp, until } from './helpers.mjs';

test('dates: fixed days, moving Sundays, leap years, one-offs', () => {
  const n = (kind, from, o = {}, b = '') => D.nextDate({ kind, yearly: 1, ...o }, b, from);
  assert.equal(n('christmas', '2026-12-25'), '2026-12-25');
  assert.equal(n('christmas', '2026-12-26'), '2027-12-25');
  assert.equal(n('valentines', '2026-12-26'), '2027-02-14');
  assert.equal(n('mothers', '2026-11-30'), '2027-05-09');
  assert.equal(n('mothers', '2022-01-01'), '2022-05-08'); // May 1 is itself a Sunday
  assert.equal(n('fathers', '2026-11-30'), '2027-06-20');
  assert.equal(n('birthday', '2027-01-01', {}, '2016-02-29'), '2027-02-28');
  assert.equal(n('birthday', '2028-01-01', {}, '2016-02-29'), '2028-02-29');
  assert.equal(n('birthday', '2026-11-30'), null);
  assert.equal(n('anniversary', '2026-11-30', { date: '2010-06-12' }), '2027-06-12');
  assert.equal(n('anniversary', '2026-11-30', { date: '2028-06-12' }), '2028-06-12'); // the first one is still ahead
  assert.equal(n('anniversary', '2026-11-30', { date: '2010-06-12', yearly: 0 }), null);
  assert.equal(n('other', '2026-11-30', { date: '2026-11-29', yearly: 0 }), null);
  assert.equal(D.ageOn('2016-12-01', '2026-11-30'), 9);
  assert.equal(D.ageOn('2016-11-30', '2026-11-30'), 10);
  assert.equal(D.validDate('2026-02-30'), false);
  assert.equal(D.daysBetween('2026-12-30', '2027-01-01'), 2);
  assert.equal(D.addDays('2028-02-28', 1), '2028-02-29');
});
test('dates: today follows APP_TZ', () => {
  const at = new Date('2026-07-01T02:30:00Z'), before = process.env.APP_TZ;
  try {
    process.env.APP_TZ = 'Pacific/Auckland'; assert.equal(D.today(at), '2026-07-01');
    process.env.APP_TZ = 'America/Los_Angeles'; assert.equal(D.today(at), '2026-06-30');
    delete process.env.APP_TZ; assert.equal(D.today(at), '2026-06-30');
  } finally { if (before === undefined) delete process.env.APP_TZ; else process.env.APP_TZ = before; }
});

test('validator: refuses what does not fit, names the place, never repeats the value', () => {
  const find = { title: 'a', url: '', shop: '', price: null, why: '', unusual: '', arrives_in_time: 'yes', delivery_evidence: '' };
  assert.ok(validate(FINDS, { finds: [find, { ...find, price: 9.5 }] }));
  const bad = (s, v, re) => assert.throws(() => validate(s, v), re);
  bad(FINDS, { finds: [{ ...find, price: 'SECRET' }] }, /^Error: answer\.finds\[0\]\.price should be number or null$/);
  bad(FINDS, { finds: [{ ...find, price: -1 }] }, /out of range/);
  bad(FINDS, { finds: [{ ...find, arrives_in_time: 'maybe' }] }, /allowed values/);
  bad(FINDS, { finds: [{ ...find, extra: 1 }] }, /does not belong/);
  bad(FINDS, { finds: 'x' }, /should be array/);
  bad(FINDS, [], /should be object/);
  bad(FINDS, null, /should be object/);
  bad(ANGLES, { angles: [] }, /number of items/);
  bad(ANGLES, { angles: [{ name: '', look_for: '', where: '' }] }, /wrong length/);
  bad(PICKS, { picks: [{ id: 1.5, why: '', unusual: '', watch_out: '' }] }, /integer/);
  bad(PICKS, { picks: [{ id: 1, why: '' }] }, /missing unusual/);
  bad(PICKS, JSON.parse('{"picks":[],"__proto__":1}'), /does not belong/);
  const turn = { message: 'hi', done: false, updates: {}, suggested_past_gifts: [] };
  assert.ok(validate(PROFILE_TURN, turn) && validate(PROFILE_TURN, { ...turn, updates: { avoid: null, budget_max: 40 } }));
  bad(PROFILE_TURN, { ...turn, updates: { birthday: '2016-01-01' } }, /does not belong/);
  bad(PROFILE_TURN, { ...turn, updates: { budget_max: 0 } }, /out of range/);
});
test('validator: the provider copy is closed, complete and free of limits', () => {
  const s = providerSchema(PROFILE_TURN), text = JSON.stringify(s);
  for (const k of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems']) assert.ok(!text.includes(`"${k}"`), k);
  assert.deepEqual(s.properties.updates.required, Object.keys(s.properties.updates.properties));
  assert.equal(s.properties.suggested_past_gifts.items.additionalProperties, false);
  assert.ok(JSON.stringify(PROFILE_TURN).includes('maxLength')); // the original keeps them
});

test('calendar: valid lines, reminders, no gifts', () => {
  const row = { id: 7, kind: 'other', label: 'Recital; big, one', date: '2026-07-04', yearly: 1, notes: 'secret necklace', person_name: 'Zo\u00eb '.repeat(12).trim(), birthday: '' };
  const ics = calendar([row, { ...row, id: 8, kind: 'birthday', birthday: '' }], new Date('2026-07-01T12:00:00Z')), flat = ics.replace(/\r\n /g, '');
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n') && ics.endsWith('END:VCALENDAR\r\n'));
  assert.ok(ics.split('\r\n').every((l) => Buffer.byteLength(l) <= 75 && !l.includes('\n')));
  assert.match(flat, /DTSTART;VALUE=DATE:20260704\r\nDTEND;VALUE=DATE:20260705\r\n/);
  assert.match(flat, /SUMMARY:Gift occasion: Zo\u00eb .*\(Recital\\; big\\, one\)\r\n/);
  assert.equal(flat.match(/BEGIN:VEVENT/g).length, 1); // a birthday without a date has no event
  assert.equal(flat.match(/BEGIN:VALARM/g).length, 2);
  assert.ok(!ics.includes('necklace'));
  assert.equal(fold('a'.repeat(80)), `${'a'.repeat(75)}\r\n ${'a'.repeat(5)}`);
});

test('database: strict rules hold, daily copies are kept to 14', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gift-scout-'));
  try {
    const db = openDb(join(dir, 'gift-scout.db'));
    db.exec("INSERT INTO person (id, name) VALUES (1, 'x')");
    const idea = (cols, vals) => db.exec(`INSERT INTO idea (person_id, title, price_state, stock, checked_at, ${cols}) VALUES (1, 't', 'none', 'unknown', 'now', ${vals})`);
    assert.throws(() => idea('source', "'ai'"), /CHECK/); // an AI idea needs its run
    assert.throws(() => idea('source, run_id', "'manual', 1"), /CHECK|FOREIGN/);
    assert.throws(() => idea('source, status', "'manual', 'lost'"), /CHECK/);
    assert.throws(() => db.exec("INSERT INTO clue (person_id, text) VALUES (99, 'x')"), /FOREIGN/);
    assert.throws(() => db.exec("INSERT INTO profile_chat (person_id, role, content) VALUES (1, 'system', 'x')"), /CHECK/);
    idea('source', "'manual'");
    for (let d = 1; d <= 16; d++) snapshot(db, dir, `2026-01-${String(d).padStart(2, '0')}`);
    snapshot(db, dir, '2026-01-16');
    const kept = readdirSync(join(dir, 'snapshots')).sort();
    assert.equal(kept.length, 14); assert.equal(kept[0], 'gift-scout-2026-01-03.db');
    db.close();
    const again = openDb(join(dir, 'gift-scout.db')); assert.equal(again.prepare('SELECT count(*) n FROM idea').get().n, 1); again.close(); // opening twice changes nothing
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('.env: quotes, notes, empty values, and the real environment always wins', () => {
  const e = parseDotEnv("\ufeffA=1 # note\nB='x #$y'\r\nC=\nexport D=\"a\\tb\"\n# E=1\nbroken\nF=abc#1\n");
  assert.deepEqual({ ...e }, { A: '1', B: 'x #$y', C: '', D: 'a\tb', F: 'abc#1' });
  const dir = mkdtempSync(join(tmpdir(), 'gift-scout-'));
  try {
    writeFileSync(join(dir, '.env'), 'PORT=1234\nHOST=file\n');
    const env = { PORT: '', X: '1' }; loadDotEnv(join(dir, '.env'), env); loadDotEnv(join(dir, 'missing'), env);
    assert.deepEqual(env, { PORT: '', X: '1', HOST: 'file' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('config: who can reach it decides whether a password is needed', () => {
  const pw = { APP_PASSWORD: 'long enough' }, no = (env, re) => assert.throws(() => readConfig(env), (e) => e instanceof ConfigError && re.test(e.message), JSON.stringify(env));
  const c = readConfig({});
  assert.deepEqual([c.host, c.port, c.password, c.currency, c.country, c.monthlyBudgetUsd, c.autoScoutDays, c.ai.state], ['127.0.0.1', 3030, '', 'USD', 'US', 10, 30, 'disabled']);
  assert.ok(c.hosts.has('localhost:3030') && c.hosts.has('[::1]:3030') && !c.hosts.has('evil.com'));
  for (const env of [{ HOST: '192.168.1.5' }, { HOST: '0.0.0.0', ALLOWED_HOSTS: 'localhost' }, { TRUST_PROXY: 'xff' }, { TRUST_PROXY: 'cloudflare' }, { ALLOWED_HOSTS: 'gifts.example.com' }, { APP_URL: 'https://gifts.example.com' }]) {
    no(env, /needs a password/);
    readConfig({ ...env, ...pw }); readConfig({ ...env, ALLOW_UNAUTHENTICATED_LAN: '1' });
  }
  readConfig({ HOST: '::1' });
  no({ HOST: '0.0.0.0', ...pw }, /ALLOWED_HOSTS/); no({ HOST: '::', ALLOW_UNAUTHENTICATED_LAN: '1' }, /ALLOWED_HOSTS/);
  no({ HOST: '0.0.0.0', APP_URL: 'https://a.example.com', ...pw }, /ALLOWED_HOSTS/);
  no({ APP_PASSWORD: 'short' }, /8 to 200/); no({ TRUST_PROXY: '1', ...pw }, /xff/); no({ ALLOWED_HOSTS: 'https://a.com', ...pw }, /not a host name/);
  no({ APP_URL: 'https://a.com/gifts', ...pw }, /APP_URL/); no({ PORT: '99999' }, /PORT/); no({ MONTHLY_BUDGET_USD: 'ten' }, /MONTHLY/);
  no({ APP_TZ: 'Mars/Base' }, /APP_TZ/); no({ COUNTRY: 'USA' }, /COUNTRY/); no({ CURRENCY: 'XQZ' }, /CURRENCY/); no({ CRON_SECRET: 'short' }, /CRON_SECRET/); no({ AUTO_SCOUT_DAYS: '0' }, /AUTO_SCOUT_DAYS/);
  assert.ok(readConfig({ APP_URL: 'https://gifts.example.com', ...pw }).hosts.has('gifts.example.com'));
});

test('config: a password hash counts as a password, and only one of the two may be set', () => {
  const hash = `${'0f'.repeat(16)}:${'a1'.repeat(64)}`, no = (env, re) => assert.throws(() => readConfig(env), (e) => e instanceof ConfigError && re.test(e.message) && !e.message.includes('a1a1'), JSON.stringify(env));
  assert.deepEqual([readConfig({ APP_PASSWORD_HASH: hash }).passwordHash, readConfig({}).passwordHash], [hash, '']); readConfig({ TRUST_PROXY: 'xff', APP_PASSWORD_HASH: hash });
  for (const bad of ['plain password', hash.slice(0, -1), hash.slice(2), `${hash}00`, hash.replace(':', ''), hash.replace('0f', 'zz'), `0${hash}`]) no({ APP_PASSWORD_HASH: bad }, /not a hash made by Gift Scout.*hash-password/);
  no({ APP_PASSWORD_HASH: hash, APP_PASSWORD: 'long enough' }, /both set/);
});
test('the hash command: its line works in .env, and it never takes a password as an argument', () => {
  const run = (input, ...args) => spawnSync(process.execPath, ['bin/hash-password.mjs', ...args], { cwd: fileURLToPath(new URL('..', import.meta.url)), input, encoding: 'utf8' });
  const { stdout, status } = run('correct horse\n'); assert.equal(status, 0); const { passwordHash } = readConfig(parseDotEnv(stdout)), auth = createAuth({ db: openDb(':memory:'), passwordHash });
  assert.deepEqual([auth.login('correct horse', 'a'), auth.login('correct horse\n', 'a')], ['ok', 'no']); assert.notEqual(run('correct horse').stdout, stdout); // a new salt every time
  const short = run('short'); assert.deepEqual([short.status, short.stdout], [1, '']); assert.match(short.stderr, /8 to 200/); const arg = run('', 'my-password'); assert.equal(arg.status, 1); assert.ok(!arg.stderr.includes('my-password'));
});

test('the server starts for real, keeps its data private, and the calendar command rotates the link', async () => {
  const dir = makeTemp(), root = fileURLToPath(new URL('..', import.meta.url)), port = 20_000 + Math.floor(Math.random() * 12_000); // below the ports Linux gives to outgoing connections, which refuse a listener for a while
  const env = { ...SYSTEM, DATA_DIR: dir, HOST: '127.0.0.1', PORT: String(port), GEMINI_API_KEY: '', OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', AI_BASE_URL: '', AI_PROVIDER: '', APP_PASSWORD: '', APP_PASSWORD_HASH: '', CLAUDE_CLI_ENABLED: '', AI_SUB_PROVIDER: '', AI_SUB_PROVIDERS: '', AI_API_PROVIDERS: '', AI_DEFAULT_ROUTE: '', AI_MODE: '', ALLOWED_HOSTS: '', APP_URL: '', TRUST_PROXY: '0' }, left = join(dir, 'tmp', `run-${spawnSync(process.execPath, ['-e', '']).pid}-x`); mkdirSync(left, { recursive: true }); noteUnused(left);
  const child = spawn(process.execPath, [join(root, 'src/server.mjs')], { cwd: dirname(dir), env: { ...env, DATA_DIR: basename(dir) } }), over = once(child, 'exit'); // a relative one counts from where it is started
  try {
    let out = ''; for await (const c of child.stdout) { out += c; if (/AI is off/.test(out)) break; }
    const page = await fetch(`http://127.0.0.1:${port}/settings`); assert.equal(page.status, 200); const token = /token=([\w-]+)/.exec(await page.text())[1], feed = (t) => fetch(`http://127.0.0.1:${port}/calendar.ics?token=${t}`).then((r) => r.status);
    assert.equal(await feed(token), 200); const next = /token=([\w-]+)/.exec(execFileSync(process.execPath, ['bin/reset-ics-token.mjs'], { cwd: root, env, encoding: 'utf8' }))[1]; assert.equal(await feed(token), 403); assert.equal(await feed(next), 200);
    assert.equal(statSync(join(dir, 'gift-scout.db')).mode & 0o777, PRIVATE); assert.equal(readdirSync(join(dir, 'snapshots')).length, 1); await until(() => !existsSync(left)); // what an earlier run left behind
    const open = spawnSync(process.execPath, ['src/server.mjs'], { cwd: root, env: { ...env, HOST: '0.0.0.0', ALLOWED_HOSTS: 'x' }, encoding: 'utf8' }); assert.equal(open.status, 1); assert.match(open.stderr, /needs a password/); // and not without a password
  } finally { child.kill(); await over; removeTemp(dir); }
});
test('the data folder is always a full path, whichever way it is written', () => {
  const root = fileURLToPath(new URL('..', import.meta.url)); assert.equal(dataDirOf({}), join(root, 'data')); assert.equal(dataDirOf({ DATA_DIR: ' ' }), join(root, 'data'));
  for (const DATA_DIR of ['x/y', './x/y', ' x/y ', resolve('x/y'), ...(WINDOWS ? ['x\\y', '.\\x\\y'] : [])]) assert.equal(readConfig({ DATA_DIR }).dataDir, resolve('x/y'), DATA_DIR);
});
