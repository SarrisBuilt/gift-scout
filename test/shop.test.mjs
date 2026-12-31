import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { cents, checkLink, cleanUrl, isSearchHost, publicAddress, readProduct } from '../src/shop.mjs';
import { judge, readLink, sameGift, urlKey } from '../src/research.mjs';

const ld = (...o) => `<title>x</title><script type="application/ld+json">${JSON.stringify(o)}</script>`;
const product = (name, price, x = {}) => ({ '@type': 'Product', name, offers: { price, priceCurrency: 'USD', availability: 'https://schema.org/InStock', ...x } });
/** A pretend internet: { url: response }, and where each host points. */
const web = (pages, hosts = {}) => ({ io: { seen: [],
  lookup: async (h) => { if (hosts[h] === null) throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); return (hosts[h] ?? ['93.184.216.34']).map((address) => ({ address, family: address.includes(':') ? 6 : 4 })); },
  async get(url, addr) { this.seen.push([url, addr.address]); const r = pages[url]; if (r instanceof Error) throw r; return typeof r === 'string' ? { status: 200, body: r } : r ?? { status: 404 }; } } });

test('only public addresses, only plain https links', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '100.64.0.1', '100.127.255.254', '169.254.169.254', '172.20.0.1', '192.168.1.1', '192.0.2.1', '198.51.100.7', '203.0.113.7', '198.18.0.1', '224.0.0.1', '255.255.255.255', '0.0.0.0',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', 'fd7a:115c:a1e0::1', 'fc00::1', 'fe80::1', 'ff02::1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', '2001::1', '3fff::1', 'x', '']) assert.equal(publicAddress(ip), false, ip);
  for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700::1111']) assert.equal(publicAddress(ip), true, ip);
  for (const u of ['ftp://a.com', 'file:///etc/passwd', 'https://u:p@a.com', 'https://a.com:3000/', 'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f.1/', 'https://[::1]/', 'https://localhost/', 'https://nas.local/', 'https://box.foo.ts.net/', 'javascript:alert(1)', '']) assert.equal(cleanUrl(u), null, u);
  assert.equal(cleanUrl('http://shop.com/p?id=2&utm_source=x&gclid=1#y'), 'https://shop.com/p?id=2');
});
test('a name that points inside, or a redirect that leads inside, is never opened', async () => {
  let w = web({}, { 'evil.com': ['127.0.0.1'] });
  assert.deepEqual(await checkLink('https://evil.com/p', w), { state: 'gone', why: 'address not allowed' }); assert.equal(w.io.seen.length, 0);
  w = web({}, { 'mixed.com': ['8.8.8.8', '10.0.0.1'] }); assert.equal((await checkLink('https://mixed.com/p', w)).state, 'gone'); assert.equal(w.io.seen.length, 0);
  w = web({}, { 'six.com': ['fd00::1'] }); assert.equal((await checkLink('https://six.com/p', w)).state, 'gone');
  w = web({ 'https://a.com/p': { status: 302, location: 'https://inside.com/x' } }, { 'inside.com': ['192.168.0.9'] });
  assert.equal((await checkLink('https://a.com/p', w)).why, 'address not allowed'); assert.equal(w.io.seen.length, 1);
  for (const location of ['http://169.254.169.254/latest', 'https://a.com:8443/', 'file:///etc/passwd', 'https://router.lan/']) assert.equal((await checkLink('https://a.com/p', web({ 'https://a.com/p': { status: 301, location } }))).why, 'bad redirect', location);
  w = web({ 'https://a.com/p': { status: 302, location: '/p' } }); assert.equal((await checkLink('https://a.com/p', w)).why, 'too many redirects'); assert.equal(w.io.seen.length, 6);
  assert.equal((await checkLink('https://nowhere.com/p', web({}, { 'nowhere.com': null }))).why, 'site not found');
});
test('search redirects are followed to the shop, and never count as one', async () => {
  const g = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AbC-1';
  const good = await checkLink(g, { ...web({ [g]: { status: 302, location: 'https://shop.com/p/lamp?utm_source=g' }, 'https://shop.com/p/lamp': ld(product('Brass lamp', 30)) }), title: 'Brass lamp' });
  assert.deepEqual([good.state, good.url, good.price], ['ok', 'https://shop.com/p/lamp', 3000]);
  for (const r of [ld(product('Brass lamp', 30)), { status: 403 }, { status: 200, body: '' }]) assert.equal((await checkLink(g, web({ [g]: r }))).state, 'gone');
  assert.equal((await checkLink('https://a.com/p', web({ 'https://a.com/p': { status: 302, location: 'https://www.google.com/search?q=lamp' }, 'https://www.google.com/search?q=lamp': ld(product('Lamp', 3)) }))).state, 'gone');
  assert.equal((await checkLink(g, web({ [g]: new Error('reset') }))).state, 'gone');
  for (const u of ['https://google.com/x', 'https://www.google.co.uk/x', 'https://www.google.de/x']) assert.ok(isSearchHost(u), u);
  for (const u of ['https://store.google.com/x', 'https://notgoogle.com/x', 'https://shop.com/']) assert.ok(!isSearchHost(u), u);
});
test('gone, refused and empty pages', async () => {
  const at = (r, u = 'https://a.com/p/1') => checkLink(u, web({ [u]: r, 'https://a.com/': ld(product('x', 1)) }));
  assert.equal((await at({ status: 410 })).state, 'gone');
  assert.equal((await at({ status: 403 })).state, 'unread');
  assert.equal((await at({ status: 302, location: '/' })).why, 'product page is gone');
  assert.equal((await at('<title>Page not found</title>')).state, 'gone');
  const article = await at('<title>Ten nice lamps</title><meta property="og:title" content="Ten lamps">');
  assert.deepEqual([article.state, article.noProduct, article.title], ['unread', true, 'Ten lamps']);
});
test('a shop with very large headers still gives its real answer', async (t) => {
  const server = http.createServer((q, r) => { r.writeHead(q.url === '/p/live' ? 200 : 404, { 'content-security-policy': 'x'.repeat(40_000) }); r.end(ld(product('Lamp', 30))); }).listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); }); let sent;
  // The real request with its real options, only led to a plain server on this machine.
  t.mock.method(https, 'get', (url, o, cb) => { sent = o; return http.get({ ...o, host: '127.0.0.1', port: server.address().port, path: new URL(url).pathname }, cb); });
  const io = { lookup: web({}).io.lookup };
  assert.deepEqual(await checkLink('https://a.com/p/dead', { io }), { state: 'gone', why: 'page not found' }); assert.ok(sent.maxHeaderSize >= 65_536);
  const live = await checkLink('https://a.com/p/live', { io }); assert.deepEqual([live.state, live.price], ['ok', 3000]);
});
test('a page that says it is gone, in its title or first heading, is gone even with status 200', async () => {
  const at = (body, title) => checkLink('https://a.com/p/1', { ...web({ 'https://a.com/p/1': body }), title });
  for (const body of ['<title>Shop</title><h1>Product not found</h1>', '<title>Shop</title><h1 class="t"><span>We couldn&#8217;t find\n that page</span></h1>', '<title>Shop</title><meta property="og:title" content="Item cannot be found">', '<title>404</title>', '<title>Shop</title><h1>This item is no longer available</h1>'])
    assert.deepEqual(await at(body), { state: 'gone', why: 'product page is gone' }, body);
  // something else for sale on a dead page does not bring it back
  assert.equal((await at(`<h1>Page not found</h1>${ld(product('Sticker pack', 5))}`, 'Brass field microscope')).state, 'gone');
  for (const [body, title] of [[`<h1>Model 404 lamp</h1>${ld(product('Model 404 lamp', 30))}`], [`<h1>Model 404 lamp</h1>${ld(product('Model 404 lamp', 30))}`, 'Brass field microscope'], [`<h1>Lamp</h1><h1>Product not found</h1><p>404, page not found</p>${ld(product('Lamp', 30))}`], [`<h1>Old color no longer available</h1>${ld(product('Lamp', 30))}`]]) {
    const p = await at(body, title); assert.deepEqual([p.state, p.price], ['ok', 3000], body);
  }
  assert.equal((await at('<title>Lamp</title><h1>Lamp</h1><p>Error 404, page not found</p>')).state, 'unread'); // body text and later headings do not count
});

test('prices in every spelling', () => {
  assert.deepEqual(['$1,234.50', '1.234,50', 19, 'free', 0, '12.5', '\u20ac 1 234,50'].map(cents), [123450, 123450, 1900, null, null, 1250, 123450]);
  const a = readProduct(ld({ '@graph': [{ '@type': 'Product', name: 'Kit &amp; co&#8217;s', image: ['https://a/i.jpg'], offers: { '@type': 'Offer', price: '24.00', priceCurrency: 'USD', availability: 'https://schema.org/InStock' } }] }));
  assert.deepEqual([a.title, a.price, a.currency, a.stock, a.image], ['Kit & co\u2019s', 2400, 'USD', 'in', 'https://a/i.jpg']);
  const b = readProduct(ld({ '@type': 'ProductGroup', name: 'V', hasVariant: [{ offers: { price: 10, priceCurrency: 'USD', availability: 'OutOfStock' } }, { offers: { price: 60, priceCurrency: 'USD', availability: 'InStock' } }] }));
  assert.deepEqual([b.price, b.priceHigh, b.stock], [6000, 6000, 'in']); // a sold-out cheap version does not set the price
  const c = readProduct('<meta property="og:price:amount" content="15.00"><meta property="og:price:currency" content="CAD"><script type="application/ld+json">{broken</script>');
  assert.deepEqual([c.price, c.currency], [1500, 'CAD']);
});
test('several currencies and countries: only ours counts', () => {
  const page = ld({ '@type': 'Product', name: 'Mug', offers: [{ price: 20, priceCurrency: 'USD', availability: 'InStock' }, { price: '18,50', priceCurrency: 'EUR', availability: 'InStock' }, { price: 16, priceCurrency: 'GBP', availability: 'OutOfStock' }] });
  assert.deepEqual([readProduct(page), readProduct(page, '', { currency: 'EUR', country: 'DE' })].map((p) => [p.price, p.currency]), [[2000, 'USD'], [1850, 'EUR']]);
  assert.equal(readProduct(page, '', { currency: 'JPY', country: 'JP' }).currency, 'MIXED');
  const ship = (to, value, currency = 'USD', x = {}) => ({ shippingRate: { value, currency }, shippingDestination: { addressCountry: to, ...x } });
  const cost = (details, where) => readProduct(ld(product('A', 35, { shippingDetails: details, priceCurrency: where?.currency ?? 'USD' })), '', where).shipping;
  assert.equal(cost([ship('CA', 0), ship('US', 20)]), 2000);
  assert.equal(cost([ship('US', 0, 'USD', { addressRegion: ['NY'] })]), null);
  assert.equal(cost([ship(['FR', 'DE'], 4.9, 'EUR'), ship('US', 30, 'EUR')], { currency: 'EUR', country: 'DE' }), 490);
  assert.equal(cost([ship({ name: 'Germany' }, 5, 'EUR')], { currency: 'EUR', country: 'DE' }), 500);
  assert.equal(cost([ship('DE', 5, 'USD')], { currency: 'EUR', country: 'DE' }), null);
});
test('a price only counts in its own currency', () => {
  const read = (...offers) => { const p = readProduct(ld({ '@type': 'Product', name: 'Mug', offers })); return [p.price, p.priceHigh, p.currency]; }, IN = { availability: 'InStock' };
  assert.deepEqual(read({ ...IN, priceSpecification: [{ price: 80, priceCurrency: 'USD' }, { price: 1, priceCurrency: 'EUR' }] }), [8000, 8000, 'USD']);
  assert.deepEqual(read({ ...IN, priceSpecification: [{ price: 1, priceCurrency: 'EUR' }, { price: 80, priceCurrency: 'USD' }] }), [8000, 8000, 'USD']); // whichever comes first
  assert.deepEqual(read({ ...IN, price: 80, priceCurrency: 'USD' }, { ...IN, price: 5 }), [8000, 8000, 'USD']); // a neighbor without a currency does not borrow one
  assert.deepEqual(read({ ...IN, price: 5, priceSpecification: { price: 80, priceCurrency: 'USD' } }), [8000, 8000, 'USD']);
  assert.deepEqual(read({ ...IN, price: 80, priceCurrency: 'USD', priceSpecification: { price: 90 } }), [8000, 9000, 'USD']); // a part of an offer does
  assert.deepEqual(read({ '@type': 'AggregateOffer', priceCurrency: 'USD', lowPrice: 70, highPrice: 90, offers: [{ ...IN, price: 70 }] }), [7000, 9000, 'USD']);
  assert.deepEqual(read({ ...IN, price: 5 }), [500, 500, null]); assert.deepEqual(read({ ...IN, price: 5, priceCurrency: 'CAD' }, { ...IN, price: 1 }), [500, 500, 'CAD']);
  assert.deepEqual(read({ ...IN, price: 5, priceCurrency: 'CAD' }, { ...IN, price: 4, priceCurrency: 'EUR' }), [null, null, 'MIXED']);
});
test('a shop that rules our country out is never in stock for us', () => {
  const at = (x, country = 'US') => readProduct(ld(product('Mug', 30, x)) + '<meta property="og:price:amount" content="30"><meta property="og:price:currency" content="USD"><meta property="og:availability" content="instock">', '', { currency: 'USD', country });
  const free = (to, x = {}) => ({ shippingRate: { value: 0, currency: 'USD' }, shippingDestination: { addressCountry: to }, ...x });
  const closed = [{ ineligibleRegion: 'US' }, { ineligibleRegion: ['CA', { '@type': 'Country', name: 'United States' }] }, { ineligibleRegion: { address: { addressCountry: 'USA' } } }, { eligibleRegion: 'GB' }, { eligibleRegion: [{ name: 'Germany' }, 'FR'] }, { eligibleRegion: ['US', 'CA'], ineligibleRegion: 'US' },
    { shippingDetails: free('US', { doesNotShip: true }) }, { shippingDetails: [free('US'), free('US', { doesNotShip: 'https://schema.org/True' })] }, { shippingDetails: { doesNotShip: true } }];
  for (const x of closed) {
    const p = at(x); assert.deepEqual([p.excluded, p.stock, p.price, p.shipping], [true, 'unknown', null, null], JSON.stringify(x));
    assert.match(judge({ price: 30, arrives_in_time: 'unknown', delivery_evidence: '' }, { state: 'ok', ...p }, null).drop, /does not send it to your country/); assert.deepEqual([readLink({ state: 'ok', ...p }).confirmed, readLink({ state: 'ok', ...p }).price_state], [0, 'none']);
  }
  const open = [{ eligibleRegion: ['CA', 'US'] }, { eligibleRegion: 'Worldwide' }, { ineligibleRegion: ['CA', 'Germany'] }, { ineligibleRegion: 'US-HI' }, { shippingDetails: [free('US'), free('CA', { doesNotShip: true })] }, { shippingDetails: { doesNotShip: true, shippingDestination: { addressCountry: 'US', addressRegion: ['AK', 'HI'] } } }];
  for (const x of open) { const p = at(x); assert.deepEqual([p.excluded, p.stock, p.price], [false, 'in', 3000], JSON.stringify(x)); }
  for (const x of [{ eligibleRegion: 'Europe' }, { eligibleRegion: 'US-NY' }, { ineligibleRegion: 'some places' }]) { const p = at(x); assert.deepEqual([p.excluded, p.stock], [false, 'unknown'], JSON.stringify(x)); } // cannot tell, so not verified
  assert.equal(at({ eligibleRegion: 'Germany' }, 'DE').stock, 'in'); assert.equal(at({ eligibleRegion: 'EU' }, 'DE').stock, 'unknown'); assert.equal(at({ shippingDetails: free('US', { doesNotShip: true }) }, 'GB').excluded, false);
  const two = readProduct(ld({ '@type': 'Product', name: 'Mug', offers: { '@type': 'AggregateOffer', priceCurrency: 'USD', lowPrice: 10, highPrice: 40, availability: 'InStock', offers: [{ price: 10, availability: 'InStock', ineligibleRegion: 'US' }, { price: 40, availability: 'InStock' }] } }));
  assert.deepEqual([two.price, two.priceHigh, two.stock], [4000, 4000, 'in']); // the cheap one is not for us
});
const metas = (o) => Object.entries(o).map(([k, v]) => `<meta property="${k}" content="${v}">`).join('');
test('meta tags: an amount only goes with the currency of its own set', () => {
  const read = (o) => { const p = readProduct(`<title>Mug</title>${metas(o)}`); return [p.price, p.currency]; }, find = { price: null, arrives_in_time: 'unknown', delivery_evidence: '' };
  const mixed = { 'product:price:amount': '10', 'og:price:amount': '80', 'og:price:currency': 'USD', 'og:availability': 'instock' };
  assert.deepEqual(read(mixed), [1000, null]); assert.equal(judge(find, { state: 'ok', ...readProduct(`<title>Mug</title>${metas(mixed)}`) }, null).confirmed, 0);
  assert.deepEqual(read({ 'product:price:amount': 'ask us', 'product:price:currency': 'EUR', 'og:price:amount': '80', 'og:price:currency': 'usd' }), [8000, 'USD']); // no usable amount: the next set, whole
  assert.deepEqual(read({ price: '12', priceCurrency: 'USD' }), [1200, 'USD']); assert.deepEqual(read({ price: '12', 'og:price:currency': 'USD' }), [1200, null]);
});
test('an offer whose only prices are for other countries is closed, and meta tags do not reopen it', () => {
  const tags = metas({ 'og:price:amount': '30', 'og:price:currency': 'USD', 'og:availability': 'instock' }), spec = (price, x = {}) => ({ price, priceCurrency: 'USD', ...x }), find = { price: 30, arrives_in_time: 'unknown', delivery_evidence: '' };
  const read = (...offers) => readProduct(ld({ '@type': 'Product', name: 'Mug', offers }) + tags), offer = (priceSpecification, x = {}) => ({ availability: 'InStock', priceSpecification, ...x });
  for (const s of [spec(30, { eligibleRegion: 'GB' }), spec(30, { ineligibleRegion: 'US' }), [spec(30, { eligibleRegion: 'GB' }), spec(35, { eligibleRegion: 'DE' })]]) {
    const p = read(offer(s)); assert.deepEqual([p.excluded, p.price, p.stock], [true, null, 'unknown'], JSON.stringify(s)); assert.ok(judge(find, { state: 'ok', ...p }, null).drop); assert.equal(readLink({ state: 'ok', ...p }).confirmed, 0);
  }
  const both = read(offer([spec(30, { eligibleRegion: 'GB' }), spec(40, { eligibleRegion: 'US' })])); assert.deepEqual([both.excluded, both.price, both.priceHigh, both.stock], [false, 4000, 4000, 'in']);
  assert.equal(read(offer(spec(30, { eligibleRegion: 'GB' }), { price: 45, priceCurrency: 'USD' })).price, 4500);
  assert.equal(read(offer(spec(30, { eligibleRegion: 'GB' })), { availability: 'InStock' }).price, null); // the tag may well be the price for GB
  assert.equal(read(offer(spec(30, { eligibleRegion: 'Europe' }))).stock, 'unknown'); // cannot tell, so not verified
  for (const s of [{ priceCurrency: 'USD', eligibleRegion: 'Europe' }, { price: 'ask', priceCurrency: 'USD', ineligibleRegion: 'Europe' }]) {
    const p = read(offer(s));
    assert.equal(p.stock, 'unknown', JSON.stringify(s));
    assert.equal(readLink({ state: 'ok', ...p }).confirmed, 0, JSON.stringify(s));
    assert.equal(judge(find, { state: 'ok', ...p }, null).confirmed, 0, JSON.stringify(s));
  }
});
test('a dot at the end of a name changes nothing', async () => {
  assert.equal(cleanUrl('https://Shop.com./p?id=1'), 'https://shop.com/p?id=1'); for (const u of ['https://localhost./', 'https://nas.local./', 'https://127.0.0.1./']) assert.equal(cleanUrl(u), null, u);
  for (const u of ['https://www.google.com./shopping', 'https://vertexaisearch.cloud.google.com./x']) assert.ok(isSearchHost(u), u);
  const page = ld(product('Lamp', 3)), pages = { 'https://a.com/p': { status: 302, location: 'https://www.google.com./shopping/product/1' }, 'https://www.google.com/shopping/product/1': page };
  for (const u of ['https://a.com/p', 'https://www.google.com./shopping/product/1']) assert.deepEqual(await checkLink(u, web(pages)), { state: 'gone', why: 'the link leads to a search page, not a shop' }, u);
});
test('the right product on a page with several', () => {
  const two = readProduct(ld(product('Sticker pack', 5), product('Brass Field Microscope', 500)), 'Brass field microscope, antique');
  assert.deepEqual([two.matched, two.price], [true, 50000]);
  assert.equal(readProduct(ld(product('Sticker pack', 5)), 'Brass field microscope').matched, false);
});

test('budget and stock rules', () => {
  const f = { price: 30, arrives_in_time: 'yes', delivery_evidence: 'ships in 2 days' }, ok = { state: 'ok', price: 3000, priceHigh: 3000, currency: 'USD', stock: 'in', shipping: null, image: '' };
  assert.equal(judge(f, ok, 4000).confirmed, 1);
  assert.equal(judge(f, { ...ok, shipping: 1500 }, 4000).drop, 'over budget');
  assert.equal(judge(f, { ...ok, priceHigh: 9000 }, 4000).confirmed, 0);
  assert.equal(judge(f, { ...ok, stock: 'out' }, 4000).drop, 'sold out');
  assert.equal(judge(f, ok, 15000, 10000).drop, 'under the lowest price');
  assert.equal(judge(f, { ...ok, matched: false }, 4000).confirmed, 0);
  assert.equal(judge(f, { ...ok, stock: 'unknown' }, 4000).confirmed, 0);
  assert.deepEqual([judge(f, { ...ok, currency: 'CAD' }, 4000).price_state, judge(f, { ...ok, currency: 'CAD' }, 4000, null, 'CAD').price_state], ['claimed', 'checked']);
  assert.equal(judge({ ...f, arrives_in_time: 'no' }, ok, 4000).confirmed, 0);
  assert.equal(judge({ ...f, delivery_evidence: '' }, ok, 4000).arrival, 'unknown');
  assert.equal(judge({ ...f, price: 50 }, { state: 'unread', why: 'x' }, 4000).drop, 'over budget');
  assert.equal(judge({ ...f, price: null }, { state: 'unread', why: 'x' }, 4000).price_state, 'none');
  assert.match(readLink({ ...ok, currency: 'CAD' }).price_note, /CA\$30\.00, not a price in USD/);
  assert.ok(sameGift('Hand-Carved Axolotl Night Light', 'Axolotl night light, hand carved') && !sameGift('Axolotl plush', 'Telescope'));
  assert.equal(urlKey('https://www.a.com/P/1/'), urlKey('https://a.com/p/1'));
});

test('explicit page-not-found title or h1 beats an overlapping recommendation price', async () => {
  const rec = ld(product('Brass lamp', 30));
  const pages = {
    'https://a.com/dead': `<title>Page not found</title><h1>Page not found</h1>${rec}`,
    'https://a.com/model404': `<title>Model 404 Brass desk lamp</title><h1>Model 404 Brass desk lamp</h1>${ld(product('Model 404 Brass desk lamp', 30))}`,
  };
  assert.equal((await checkLink('https://a.com/dead', { title: 'Brass desk lamp', ...web(pages) })).state, 'gone');
  assert.equal((await checkLink('https://a.com/model404', { title: 'Model 404 Brass desk lamp', ...web(pages) })).state, 'ok');
});
