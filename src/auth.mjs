// Who may come in: the Host list, the same-origin check, the optional password, and which proxy is believed.
import { createHash, createHmac, scryptSync, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { secretSetting } from './db.mjs';

const DAYS = 60, PER_IP = { max: 8, ms: 15 * 60_000 }, OVERALL = { max: 60, ms: 60 * 60_000 };
const sha = (s) => createHash('sha256').update(String(s)).digest();
/** Compares two secrets without telling, by how long it takes, how much of a guess was right. */
export const sameSecret = (a, b) => timingSafeEqual(sha(a), sha(b));

/** Only a proxy on this same machine is believed, and only when TRUST_PROXY says there is one. */
const viaProxy = (req, trustProxy) => trustProxy !== '0' && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress);
export const isHttps = (req, { trustProxy, appUrl }) => appUrl.startsWith('https://') || (viaProxy(req, trustProxy) && req.headers['x-forwarded-proto'] === 'https');
/** Who is asking, for counting wrong passwords. An IPv6 visitor owns a whole /64, so that is what counts. */
export function visitor(req, trustProxy) {
  const named = !viaProxy(req, trustProxy) ? '' : trustProxy === 'cloudflare' ? req.headers['cf-connecting-ip'] : String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1); // the last one is what our own proxy added
  const given = String(named ?? '').trim(), ip = (isIP(given) ? given : String(req.socket?.remoteAddress ?? '')).replace(/^::ffff:(?=\d+\.)/i, '');
  if (isIP(ip) !== 6) return ip;
  const [head, tail = ''] = new URL(`http://[${ip.split('%')[0]}]/`).hostname.slice(1, -1).split('::'), h = head.split(':').filter(Boolean), n = tail.split(':').filter(Boolean);
  while (h.length + n.length < 8) h.push('0');
  return [...h, ...n].slice(0, 4).join(':');
}
/** null when the request may go on, else why not. */
export function refuse(req, config) {
  const { host, origin } = req.headers, site = req.headers['sec-fetch-site'];
  if (!config.hosts.has(host)) return 'This address is not served here. If it is yours, add it to ALLOWED_HOSTS in .env and restart.';
  if (req.method === 'GET' || req.method === 'HEAD') return null;
  const other = 'Requests from other sites are not allowed.';
  if (site !== undefined && site !== 'same-origin') return other;
  if (origin === undefined) return site === 'same-origin' ? null : other; // a browser always sends at least one of the two
  if (config.appUrl && origin === config.appUrl && new URL(config.appUrl).host === host) return null;
  const viaHttps = viaProxy(req, config.trustProxy) && req.headers['x-forwarded-proto'] === 'https';
  if (origin === `${viaHttps ? 'https' : 'http'}://${host}`) return null;
  return origin === `https://${host}` ? 'This page came over HTTPS through a proxy that is not trusted yet. See TRUST_PROXY and APP_URL in the README.' : other;
}

/** The salt goes in as the text it is written as, not as the bytes that text may stand for. */
export const hashPassword = (password, salt) => scryptSync(String(password).normalize('NFKC'), salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

/** passwordHash: "salt:hash" from .env, already checked by readConfig(). It stands in for the password itself. */
export function createAuth({ db, password = '', passwordHash = '', now = Date.now }) {
  if (!password && !passwordHash) return { required: false, signedIn: () => true };
  const [salt, hex] = passwordHash ? passwordHash.split(':') : [secretSetting(db, 'password_salt')];
  const expected = hex ? Buffer.from(hex, 'hex') : hashPassword(password, salt);
  // The signing key depends on the password, so a new password or hash signs out every device. A restart does not.
  const key = createHmac('sha256', secretSetting(db, 'session_secret')).update(expected).digest();
  const sign = (v) => createHmac('sha256', key).update(v).digest('base64url');
  const name = (secure) => (secure ? '__Host-giftscout' : 'giftscout');
  const cookie = (value, seconds, secure) => `${name(secure)}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
  let failures = []; // { ip, at }, never longer than OVERALL.max

  return {
    required: true,
    signedIn(req, secure) {
      const v = new RegExp(`(?:^|;\\s*)${name(secure)}=(\\d{13})\\.([\\w-]+)(?:;|$)`).exec(req.headers.cookie ?? '');
      return !!v && Number(v[1]) > now() && sameSecret(v[2], sign(v[1]));
    },
    /** ok | no | locked. Every wrong try counts, against its address and against all of them together. */
    login(given, ip) {
      const t = now();
      failures = failures.filter((f) => t - f.at < OVERALL.ms);
      if (failures.length >= OVERALL.max || failures.filter((f) => f.ip === ip && t - f.at < PER_IP.ms).length >= PER_IP.max) return 'locked';
      if (typeof given !== 'string' || given.length > 200 || !timingSafeEqual(hashPassword(given, salt), expected)) { failures.push({ ip, at: t }); return 'no'; }
      failures = failures.filter((f) => f.ip !== ip);
      return 'ok';
    },
    cookie: (secure) => { const exp = String(now() + DAYS * 864e5); return cookie(`${exp}.${sign(exp)}`, DAYS * 86400, secure); },
    clear: (secure) => cookie('', 0, secure),
  };
}
