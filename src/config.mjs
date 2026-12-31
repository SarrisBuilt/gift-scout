// The settings, read once at startup. Anything unsafe or unreadable stops the server here, with what to change.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_TZ } from './dates.mjs';
import { readAiConfig } from './ai.mjs';

export class ConfigError extends Error {}

const ENV_LINE = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=(.*)$/s;
const SINGLE = /^'([^']*)'[ \t]*(?:#.*)?$/s, DOUBLE = /^"((?:[^"\\]|\\.)*)"[ \t]*(?:#.*)?$/s;
const ESCAPES = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };
/**
 * The text of a .env file as { KEY: value }. Not node:util's parseEnv: that one reads "KEY=   " as the whole next line.
 * One line, one value. Blank lines, # lines and malformed lines are skipped. A # after a space starts a note; quotes keep it.
 */
export function parseDotEnv(text) {
  const out = Object.create(null); // so a key named __proto__ is a key like any other
  for (const line of text.replace(/^\uFEFF/, '').split(/\r\n?|\n/)) {
    const [, key, rest] = ENV_LINE.exec(line) ?? []; if (!key) continue;
    const value = rest.replace(/^[ \t]+/, '');
    if (value[0] === "'") { const m = SINGLE.exec(value); if (m) out[key] = m[1]; }
    else if (value[0] === '"') { const m = DOUBLE.exec(value); if (m) out[key] = m[1].replace(/\\([nrt"\\])/g, (_, c) => ESCAPES[c]); }
    else out[key] = rest.replace(/[ \t]#.*$/s, '').replace(/^[ \t]+|[ \t]+$/g, '');
  }
  return out;
}
/** Reads a .env file into env. A variable that is already set is never replaced. */
export function loadDotEnv(file, env = process.env) {
  if (!existsSync(file)) return;
  for (const [k, value] of Object.entries(parseDotEnv(readFileSync(file, 'utf8')))) if (!Object.hasOwn(env, k)) Object.defineProperty(env, k, { value, enumerable: true, writable: true, configurable: true });
}
export const ENV_FILE = fileURLToPath(new URL('../.env', import.meta.url));
/** Always a full path. A relative one counts from the folder Gift Scout is started in. */
export const dataDirOf = (env = process.env) => resolve((env.DATA_DIR ?? '').trim() || fileURLToPath(new URL('../data/', import.meta.url)));

const LOOPBACK = ['127.0.0.1', 'localhost', '::1'], WILDCARD = ['0.0.0.0', '::'];
const inUrl = (host) => (host.includes(':') ? `[${host}]` : host);
const isLoopbackName = (entry) => LOOPBACK.some((h) => entry === inUrl(h) || entry.startsWith(`${inUrl(h)}:`));

/** Every Host header this server answers to, and nothing else: that is what stops DNS rebinding. */
export function allowedHosts(host, port, extra = []) {
  const own = LOOPBACK.includes(host) ? LOOPBACK : WILDCARD.includes(host) ? [] : [host];
  // An entry without a port stands for this port and for the bare name, which is what a proxy on 80 or 443 passes on.
  return new Set([...own.map((h) => `${inUrl(h)}:${port}`), ...extra.flatMap((e) => (/:\d+$/.test(e.replace(/^\[.*\]/, '')) ? [e] : [e, `${e}:${port}`]))]);
}

export function readConfig(env = process.env) {
  const val = (k, d = '') => (env[k] ?? '').trim() || d;
  const whole = (k, d, min, max) => { const n = Number(val(k, String(d))); if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${k} must be a whole number from ${min} to ${max}.`); return n; };

  const host = val('HOST', '127.0.0.1').toLowerCase().replace(/^\[(.*)\]$/, '$1'), port = whole('PORT', 3030, 1, 65535);
  const allowed = val('ALLOWED_HOSTS').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  for (const e of allowed) if (!/^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(:\d{1,5})?$/.test(e)) throw new ConfigError(`ALLOWED_HOSTS has an entry that is not a host name: "${e}". Write names or addresses only, separated by commas, without http:// and without wildcards. Example: ALLOWED_HOSTS=192.168.1.50:3030,gifts.example.com`);

  const rawUrl = val('APP_URL'), url = URL.canParse(rawUrl) ? new URL(rawUrl) : null;
  if (rawUrl && (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || /[?#]/.test(rawUrl))) throw new ConfigError('APP_URL must be the plain address you open in the browser, such as https://gifts.example.com, with nothing after the host.');
  const extra = url ? [...allowed, url.host] : allowed;

  const trustProxy = val('TRUST_PROXY', '0').toLowerCase();
  if (!['0', 'xff', 'cloudflare'].includes(trustProxy)) throw new ConfigError('TRUST_PROXY must be 0 (no proxy), xff (a proxy on this machine that sends X-Forwarded-For) or cloudflare (a Cloudflare tunnel on this machine).');

  const password = env.APP_PASSWORD ?? '', passwordHash = val('APP_PASSWORD_HASH').toLowerCase();
  if (password && passwordHash) throw new ConfigError('APP_PASSWORD and APP_PASSWORD_HASH are both set. Keep one of them; the hash is the safer one.');
  if (passwordHash && !/^(?:[0-9a-f]{2}){16,}:[0-9a-f]{128}$/.test(passwordHash)) throw new ConfigError('APP_PASSWORD_HASH is not a hash made by Gift Scout. Make one with: npm run hash-password');
  if (password && (password.length < 8 || password.length > 200)) throw new ConfigError('APP_PASSWORD must have 8 to 200 characters.');
  // A proxy in front of a loopback address is just as reachable as a LAN address, so it needs the password too.
  const reachable = !LOOPBACK.includes(host) || trustProxy !== '0' || extra.some((e) => !isLoopbackName(e));
  if (reachable && !password && !passwordHash && val('ALLOW_UNAUTHENTICATED_LAN') !== '1') {
    throw new ConfigError(`These settings let other devices reach Gift Scout (HOST=${host}${trustProxy !== '0' ? `, TRUST_PROXY=${trustProxy}` : ''}${extra.length ? `, addresses ${extra.join(', ')}` : ''}), so it needs a password.
Set these in .env:
  APP_PASSWORD=   at least 8 characters (or APP_PASSWORD_HASH, made with: npm run hash-password)
  ALLOWED_HOSTS=  the address you type in the browser, for example 192.168.1.50:${port}
Or set HOST=127.0.0.1 and leave ALLOWED_HOSTS, APP_URL and TRUST_PROXY empty to use it on this computer only.
ALLOW_UNAUTHENTICATED_LAN=1 skips the password: anyone who can reach this address can then read your list and spend on your API key.`);
  }
  if (WILDCARD.includes(host) && !allowed.length) throw new ConfigError(`HOST=${host} listens on every address, so ALLOWED_HOSTS must say which ones are yours. Set it in .env to what you type in the browser, for example ALLOWED_HOSTS=192.168.1.50:${port},localhost:${port}`);

  const monthlyBudgetUsd = Number(val('MONTHLY_BUDGET_USD', '10'));
  if (!Number.isFinite(monthlyBudgetUsd) || monthlyBudgetUsd < 0) throw new ConfigError('MONTHLY_BUDGET_USD must be an amount in dollars, like 10. 0 turns the limit off.');
  const tz = val('APP_TZ', DEFAULT_TZ), country = val('COUNTRY', 'US').toUpperCase(), currency = val('CURRENCY', 'USD').toUpperCase();
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { throw new ConfigError('APP_TZ must be a time zone name like America/New_York or Europe/Berlin.'); }
  if (!/^[A-Z]{2}$/.test(country) || new Intl.DisplayNames('en', { type: 'region', fallback: 'none' }).of(country) === undefined) throw new ConfigError('COUNTRY must be a two-letter country code, like US, GB or DE.');
  if (!Intl.supportedValuesOf('currency').includes(currency)) throw new ConfigError('CURRENCY must be a three-letter currency code, like USD, GBP or EUR.');
  const cronSecret = val('CRON_SECRET');
  if (cronSecret && cronSecret.length < 16) throw new ConfigError('CRON_SECRET must have at least 16 characters. Make one with: openssl rand -hex 24');

  return { host, port, hosts: allowedHosts(host, port, extra), password, passwordHash, trustProxy, appUrl: url?.origin ?? '', monthlyBudgetUsd, tz, country, currency,
    autoScoutDays: whole('AUTO_SCOUT_DAYS', 30, 1, 365), cronSecret, dataDir: dataDirOf(env), ai: readAiConfig(env) };
}
