// Reads one shop page the way a polite visitor would: one request, an honest
// name, and no working around a shop that says no. Never reaches a private address.
import https from 'node:https';
import dns from 'node:dns/promises';
import net from 'node:net';
import zlib from 'node:zlib';

const MAX_BYTES = 4_000_000, TOTAL_MS = 30_000, MAX_REDIRECTS = 5, MAX_HEADERS = 65_536; // large shops send more than the 16 KB Node allows by default
const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(a, p, 'ipv4');
// Public IPv6 is 2000::/3 only; the carve-outs below can embed an IPv4 address or are documentation ranges.
const v6ok = new net.BlockList(); v6ok.addSubnet('2000::', 3, 'ipv6');
const v6no = new net.BlockList();
for (const [a, p] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) v6no.addSubnet(a, p, 'ipv6');

export function publicAddress(ip) {
  const f = net.isIP(ip);
  if (f === 4) return !blocked.check(ip, 'ipv4');
  if (f === 6) return v6ok.check(ip, 'ipv6') && !v6no.check(ip, 'ipv6');
  return false;
}
// Search engines and their redirect services. Fine to pass through, never a place where a gift is sold.
const SEARCH_HOST = /^(?:vertexaisearch\.cloud\.google\.com|(?:www\.|shopping\.)?google\.(?:com|[a-z]{2}|com?\.[a-z]{2})|(?:www\.)?bing\.com|(?:www\.)?duckduckgo\.com|search\.yahoo\.com)$/;
/** "shop.com." is the same place as "shop.com", so it gets the same name everywhere. */
const hostOf = (u) => u.hostname.toLowerCase().replace(/\.+$/, '');
export const isSearchHost = (url) => SEARCH_HOST.test(hostOf(new URL(url)));
export function cleanUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { return null; }
  if (u.protocol === 'http:') u.protocol = 'https:';
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const host = hostOf(u);
  if (net.isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.') || /\.(local|internal|lan|home|arpa|ts\.net)$/.test(host)) return null;
  u.hostname = host; u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (/^(utm_|gclid|fbclid|msclkid|srsltid|ref$|ref_|tag$|aff)/i.test(k)) u.searchParams.delete(k);
  return u.href;
}
async function resolvePublic(host, lookup) {
  const all = await lookup(host, { all: true });
  if (!all.length || all.some((a) => !publicAddress(a.address))) throw new Error('address not allowed');
  return all[0];
}
function getOnce(url, addr, signal) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      signal, maxHeaderSize: MAX_HEADERS, agent: false, // a fresh connection per request, so the checked address below is always the one used
      lookup: (_h, o, cb) => (o.all ? cb(null, [addr]) : cb(null, addr.address, addr.family)),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; GiftScout/1.0; +https://github.com/SarrisBuilt/gift-scout)', accept: 'text/html,application/xhtml+xml', 'accept-language': 'en;q=0.9,*;q=0.5', 'accept-encoding': 'gzip, br' },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.resume(); req.destroy(); return resolve({ status: res.statusCode, location: res.headers.location }); }
      if (res.statusCode !== 200) { res.resume(); req.destroy(); return resolve({ status: res.statusCode }); }
      const chunks = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (n > MAX_BYTES) req.destroy(new Error('page too large')); else chunks.push(c); });
      res.on('error', reject);
      res.on('end', () => {
        try {
          const enc = res.headers['content-encoding']; let b = Buffer.concat(chunks);
          if (enc === 'gzip') b = zlib.gunzipSync(b, { maxOutputLength: MAX_BYTES * 3 });
          else if (enc === 'br') b = zlib.brotliDecompressSync(b, { maxOutputLength: MAX_BYTES * 3 });
          resolve({ status: 200, body: b.toString('utf8') });
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
  });
}

// --- reading a product page ------------------------------------------------
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const chr = (n) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');
const unent = (s) => s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi, (_, d, h, e) => (d ? chr(Number(d)) : h ? chr(parseInt(h, 16)) : ENT[e.toLowerCase()]));
const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const isType = (o, t) => list(o?.['@type']).some((x) => String(x).split('/').pop().toLowerCase() === t);

// "1,234.50" and "1.234,50" both become cents; anything unclear is null.
export function cents(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v * 100) : null;
  let s = String(v ?? '').replace(/[^\d.,]/g, '');
  if (!s) return null;
  if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.'); else s = s.replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Math.round(Number(s) * 100);
  return n > 0 ? n : null;
}
function walk(node, out, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return;
  if (Array.isArray(node)) { for (const n of node) walk(n, out, depth + 1); return; }
  if (isType(node, 'product') || isType(node, 'productgroup')) { out.push(node); return; }
  for (const k of ['@graph', 'mainEntity', 'itemListElement', 'item']) walk(node[k], out, depth + 1);
}
function stockOf(a) {
  const s = String(a ?? '').split('/').pop().toLowerCase();
  if (/^(instock|limitedavailability|onlineonly)$/.test(s)) return 'in';
  if (/^(outofstock|soldout|discontinued|instoreonly)$/.test(s)) return 'out';
  if (/^(preorder|presale|backorder|madetoorder)$/.test(s)) return 'later';
  return 'unknown';
}
// Does this page product look like the gift the scout described?
const words = (s) => new Set(String(s).toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter((w) => w.length > 2));
export function overlap(a, b) { const A = words(a), B = words(b); return A.size && B.size ? [...A].filter((x) => B.has(x)).length / Math.min(A.size, B.size) : 0; }
const codeOf = (v) => String(v ?? '').trim().toUpperCase();

// Countries by their English name, so "DE" and "Germany" are the same place. Groups like the EU are not countries.
// SHORTCUT: of the three-letter codes only the common ones are known; any other counts as "cannot tell", never as a yes.
const regionNames = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' });
const ALIAS = { USA: 'US', 'UNITED STATES OF AMERICA': 'US', UK: 'GB', GBR: 'GB', 'GREAT BRITAIN': 'GB', CAN: 'CA', AUS: 'AU', DEU: 'DE', FRA: 'FR' };
const nameOfCode = (code) => (/^(?:EU|EZ|UN|QO|XA|XB|ZZ)$/.test(code) ? undefined : regionNames.of(code)?.toUpperCase());
const AZ = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'], COUNTRIES = new Set(AZ.flatMap((a) => AZ.map((b) => nameOfCode(a + b))).filter(Boolean));
const countryName = (s) => { const t = ALIAS[s] ?? s; return /^[A-Z]{2}$/.test(t) ? nameOfCode(t) : COUNTRIES.has(t) ? t : undefined; };
/** How much of `country` a place on a shop page takes in: all, part, none, or ? when the page's words do not say. */
function covers(place, country) {
  const at = place?.address ?? place, narrow = at?.addressRegion || at?.postalCode || at?.postalCodePrefix || at?.postalCodeRange;
  const each = list(at?.addressCountry ?? at?.name ?? at).map((c) => {
    const s = codeOf(c?.name ?? c), region = /^([A-Z]{2})-[A-Z0-9]{1,3}$/.exec(s)?.[1]; // US-NY
    if (/^(?:WORLD ?WIDE|WORLD|GLOBAL|WW|001)$/.test(s)) return 'all';
    const name = countryName(region ?? s);
    return !name ? '?' : name !== countryName(country) ? 'none' : narrow || region ? 'part' : 'all';
  });
  return ['all', 'part', '?'].find((x) => each.includes(x)) ?? (each.length ? 'none' : '?');
}
const refusesToShip = (s) => /true$/i.test(String(s?.doesNotShip ?? ''));
/** Does this offer sell to `country`? false when the page rules it out, null when it names places we cannot judge. */
function reaches(o, country) {
  const no = [...list(o.ineligibleRegion), ...list(o.shippingDetails).filter(refusesToShip).flatMap((s) => (s.shippingDestination ? list(s.shippingDestination) : ['WORLDWIDE']))].map((x) => covers(x, country));
  const yes = list(o.eligibleRegion).map((x) => covers(x, country));
  if (no.includes('all') || (yes.length && yes.every((x) => x === 'none'))) return false;
  return no.includes('?') || (yes.length && !yes.includes('all')) ? null : true;
}
/** Every price of one offer as [cents, currency]. A price without its own currency takes it from what it is part of, never from a neighbor. */
function pricesOf(o, outer, country) {
  const own = codeOf(o.priceCurrency) || outer, specs = list(o.priceSpecification).filter(Boolean).map((s) => ({ s, reach: reaches(s, country) }));
  const prices = [...[o.price, o.lowPrice, o.highPrice].map((v) => [cents(v), own, true]),
    ...specs.filter((x) => x.reach !== false).map(({ s, reach }) => [cents(s.price), codeOf(s.priceCurrency) || own, reach])].filter(([c]) => c);
  return { prices, closed: specs.some((x) => x.reach === false), unsure: specs.some((x) => x.reach === null) }; // closed/unsure: specs with country rules, even without a readable price
}
/** One offer for `country`. outer and limit: the currency and the reach of the summary it is part of. */
function readOffer(o, country, outer = '', limit = true) {
  const region = reaches(o, country), { prices, closed, unsure } = pricesOf(o, outer, country);
  const barred = region === false || limit === false || (closed && !prices.length); // every price it has is for somewhere else
  return { o, region, closed, prices, reach: barred ? false : unsure ? null : region && limit };
}

/** What a product page says about itself. Prices are in cents of `currency` when the page offers it, else of the currency it names. */
export function readProduct(htmlText, wanted = '', { currency = 'USD', country = 'US' } = {}) {
  const prods = [];
  for (const m of htmlText.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { walk(JSON.parse(m[1].trim()), prods); } catch { /* broken block on their page */ }
  }
  const meta = {};
  for (const m of htmlText.matchAll(/<meta\b[^>]*>/gi)) {
    const key = /(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i.exec(m[0])?.[1]?.toLowerCase();
    const val = /content\s*=\s*"([^"]*)"|content\s*=\s*'([^']*)'/i.exec(m[0]);
    if (key && val && !(key in meta)) meta[key] = unent(val[1] ?? val[2]);
  }
  const out = { matched: !wanted, excluded: false, title: '', price: null, priceHigh: null, currency: null, stock: 'unknown', shipping: null, image: '', ogImage: (meta['og:image'] ?? '').trim(),
    pageTitle: unent(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(htmlText)?.[1]?.trim() ?? ''), ogTitle: (meta['og:title'] ?? '').trim() };
  const ranked = prods.map((x) => [wanted ? overlap(wanted, unent(String(x.name ?? ''))) : 1, x]).sort((a, b) => b[0] - a[0]);
  const p = ranked[0]?.[1];
  let unsure = false, foreign = false; // some offer names regions we cannot judge; some price is only for other countries
  if (p) {
    out.title = unent(String(p.name ?? ''));
    if (ranked[0][0] >= 0.5) out.matched = true;
    const isOffer = (o) => o && typeof o === 'object';
    const all = [...list(p.offers), ...list(p.hasVariant).flatMap((v) => list(v?.offers))].filter(isOffer).flatMap((o) => {
      const sum = readOffer(o, country), kids = list(o.offers).filter(isOffer).map((x) => readOffer(x, country, codeOf(o.priceCurrency), sum.region));
      return kids.some((k) => k.reach === false) ? kids : [sum, ...kids]; // a summary that includes offers closed to us says nothing about the rest
    });
    let offers = all.filter((x) => x.reach !== false);
    out.excluded = all.length > 0 && !offers.length; unsure = offers.some((x) => x.reach === null); foreign = all.some((x) => x.reach === false || x.closed);
    // Only prices in one known currency are ever compared: ours when the page has it, else the single one it names.
    if (offers.some((x) => x.prices.some(([, c]) => c === currency))) offers = offers.filter((x) => x.prices.some(([, c]) => c === currency));
    const known = new Set(offers.flatMap((x) => x.prices.map(([, c]) => c)).filter(Boolean));
    out.currency = known.has(currency) ? currency : known.size > 1 ? 'MIXED' : [...known][0] ?? null;
    const prices = [], stocks = [];
    for (const { o, reach, prices: own } of offers) {
      const st = stockOf(o.availability); if (o.availability) stocks.push(reach === null && st !== 'out' ? 'unknown' : st);
      if (st !== 'out') for (const [c, cur] of own) if (cur === (out.currency ?? '')) prices.push(c);
      // Only a rate that plainly covers the whole country counts; with several, the dearest one.
      for (const s of list(o.shippingDetails)) {
        const v = Number(s?.shippingRate?.value ?? NaN);
        if (!refusesToShip(s) && list(s?.shippingDestination).some((d) => covers(d, country) === 'all') && codeOf(s?.shippingRate?.currency) === currency && Number.isFinite(v) && v >= 0) out.shipping = Math.max(out.shipping ?? 0, Math.round(v * 100));
      }
    }
    if (prices.length) { out.price = Math.min(...prices); out.priceHigh = Math.max(...prices); }
    out.stock = stocks.includes('in') ? 'in' : stocks.includes('later') ? 'later' : stocks.length && stocks.every((s) => s === 'out') ? 'out' : 'unknown';
    out.image = list(p.image).map((im) => String(typeof im === 'string' ? im : (im?.url ?? im?.contentUrl ?? '')).trim()).find((s) => s.length > 1) ?? '';
  }
  // The page's meta tags know nothing about countries, so they cannot bring back a price that is closed to ours.
  if (out.price == null && !foreign) {
    // An amount and its currency come from the same set of tags or not at all.
    const [c, code] = [['product:price:amount', 'product:price:currency'], ['og:price:amount', 'og:price:currency'], ['price', 'pricecurrency']].map(([a, b]) => [cents(meta[a]), codeOf(meta[b])]).find(([a]) => a) ?? [];
    if (c && (!p || out.matched)) { if (!out.title) { out.title = out.ogTitle || out.pageTitle; out.matched = !wanted || overlap(wanted, out.title) >= 0.5; } out.price = out.priceHigh = c; out.currency = code || null; }
  }
  if (out.stock === 'unknown' && !out.excluded && !unsure) out.stock = stockOf((meta['product:availability'] ?? meta['og:availability'] ?? meta.availability ?? '').replace(/[\s_]/g, ''));
  out.image ||= out.ogImage;
  return out;
}
// A page that is gone but answers 200 says so in its title or its first heading. Body text is never looked at.
const GONE_SURE = /(?:page|product|item) (?:(?:was |is )?not|cannot be|can['\u2019]t be|could not be|couldn['\u2019]t be) found|we (?:could not|couldn['\u2019]t|cannot|can['\u2019]t) find (?:that|this|the) page|\b404 (?:error|not found)|\berror 404\b/i;
const GONE_SOFT = /no longer available/i;
function saysGone(htmlText, p, ogTitle) {
  const at = htmlText.search(/<h1[\s>]/i), start = at < 0 ? '' : htmlText.slice(at, at + 6000); // only the first one, and only its start, so a huge page stays quick
  const h1 = unent((/^<h1[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(start)?.[1] ?? '').replace(/<[^>]*>/g, ' '));
  const heads = [p.pageTitle, ogTitle, h1].map((s) => s.replace(/\s+/g, ' '));
  // Explicit page-not-found headings always win, even over an overlapping "you may also like" block. Variant wording or bare 404 still yields to a live price.
  return heads.some((s) => GONE_SURE.test(s) || (GONE_SOFT.test(s) && (p.price == null || !p.matched)) || (/\b404\b/.test(s) && p.price == null));
}
const homeish = (p) => /^\/?([a-z]{2}(-[a-z]{2})?\/?)?$/i.test(p);

/**
 * Opens one product page. state: ok | gone | unread (shop refused, page failed, or nothing readable).
 * io replaces the network in tests; every address still has to pass publicAddress().
 */
export async function checkLink(raw, { title = '', signal, currency, country, io = {} } = {}) {
  const stop = AbortSignal.any([AbortSignal.timeout(TOTAL_MS), ...(signal ? [signal] : [])]);
  const aborted = new Promise((r) => { const f = () => r({ state: 'unread', why: 'the page took too long' }); if (stop.aborted) f(); else stop.addEventListener('abort', f, { once: true }); });
  return Promise.race([check(raw, title, stop, { currency, country }, { lookup: dns.lookup, get: getOnce, ...io }), aborted]);
}
async function check(raw, title, signal, where, io) {
  let url = cleanUrl(raw);
  if (!url) return { state: 'gone', why: 'not a usable link' };
  const first = new URL(url);
  try {
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      const res = await io.get(url, await resolvePublic(new URL(url).hostname, io.lookup), signal);
      if (res.location) { url = cleanUrl(new URL(res.location, url).href); if (!url) return { state: 'gone', why: 'bad redirect' }; continue; }
      if (isSearchHost(url)) return { state: 'gone', why: 'the link leads to a search page, not a shop' };
      if (res.status === 404 || res.status === 410) return { state: 'gone', why: 'page not found' };
      if (res.status !== 200) return { state: 'unread', url, why: 'the shop does not allow automatic checks' };
      const end = new URL(url);
      if (homeish(end.pathname) && !homeish(first.pathname)) return { state: 'gone', why: 'product page is gone' };
      const { ogImage, ogTitle, ...p } = readProduct(res.body, title, where);
      if (saysGone(res.body, p, ogTitle)) return { state: 'gone', why: 'product page is gone' };
      const abs = (s) => { try { const u = s && cleanUrl(new URL(s, url).href); return u && u !== url ? u : ''; } catch { return ''; } };
      p.image = abs(p.image) || abs(ogImage);
      if (p.price == null && !p.title) return { state: 'unread', url, noProduct: true, title: ogTitle || p.pageTitle, image: p.image, why: 'no price on the page we could read' };
      return { state: 'ok', url, ...p };
    }
    return isSearchHost(url) ? { state: 'gone', why: 'the link leads to a search page, not a shop' } : { state: 'unread', url, why: 'too many redirects' };
  } catch (e) {
    if (e.code === 'ENOTFOUND') return { state: 'gone', why: 'site not found' };
    if (e.message === 'address not allowed') return { state: 'gone', why: 'address not allowed' };
    return isSearchHost(url) ? { state: 'gone', why: 'the search link could not be followed' } : { state: 'unread', url, why: 'the page could not be read' };
  }
}
