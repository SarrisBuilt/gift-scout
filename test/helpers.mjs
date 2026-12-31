// Shared by the tests. Nothing here or in any test touches the network, a real key or the data folder.
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { readConfig } from '../src/config.mjs';
import { openDb } from '../src/db.mjs';
import { compose } from '../src/server.mjs';

export const reply = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/** A stand-in for fetch: answers from a list or a function, and keeps what was sent. */
export function fakeFetch(answers) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init, headers: init.headers, body: JSON.parse(init.body) });
    const a = typeof answers === 'function' ? await answers(calls.at(-1), calls.length - 1) : answers[calls.length - 1];
    if (a instanceof Error) throw a;
    if (a === undefined) throw new Error('unexpected call');
    return a instanceof Response ? a : reply(a);
  };
  return Object.assign(f, { calls });
}
export const gemini = (data, extra = {}) => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: typeof data === 'string' ? data : JSON.stringify(data) }] }, ...extra }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200 } });
export const PLAN = { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' };
/** A stand-in for spawn: a Claude CLI that answers what `answers` returns, and keeps how it was started. auth is what its "auth status" says; those calls are kept apart. */
export function fakeSpawn(answers, { auth = PLAN, authCode = 0 } = {}) {
  const calls = [], checks = [];
  const f = (bin, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill() {} }), call = { bin, args, options, input: '' }, check = args[0] === 'auth';
    (check ? checks : calls).push(call); child.stdin.on('data', (d) => { call.input += d; });
    child.stdin.on('end', async () => { const a = check ? auth : await answers(call, calls.length - 1); child.stdout.end(typeof a === 'string' ? a : JSON.stringify(a)); child.stderr.end(); child.stdout.on('end', () => child.emit('close', check ? authCode : 0)); });
    return child;
  };
  return Object.assign(f, { calls, checks });
}
export const okLink = (o = {}) => ({ state: 'ok', url: 'https://shop.com/p/1', matched: true, title: 'A real thing', pageTitle: '', price: 2000, priceHigh: 2000, currency: 'USD', stock: 'in', shipping: null, image: '', ...o });

/** The whole app on a free loopback port, with a small browser: it keeps cookies and sends what a real one sends. */
export async function start({ env = {}, fetchImpl = async () => { throw new Error('no network in tests'); }, spawnImpl = () => { throw new Error('no programs in tests'); }, checkLink = async (url) => okLink({ url }), remote } = {}) {
  const probe = http.createServer().listen(0, '127.0.0.1'); await once(probe, 'listening');
  const { port } = probe.address(); probe.close(); await once(probe, 'close');
  const db = openDb(':memory:'), config = readConfig({ PORT: String(port), ...env }), parts = compose({ config, db, fetchImpl, spawnImpl, checkLink });
  parts.app.listen(port, '127.0.0.1'); await once(parts.app, 'listening');
  const origin = `http://127.0.0.1:${port}`, jar = { cookie: '' };
  /** body: an object is posted as a form. Header values of null leave that header out. */
  const go = (path, body, headers = {}) => new Promise((resolve, reject) => {
    const payload = body && (typeof body === 'string' ? body : new URLSearchParams(body).toString());
    const h = { host: `127.0.0.1:${port}`, ...(jar.cookie && { cookie: jar.cookie }), ...(body && { origin, 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(payload) }), ...headers };
    for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
    const req = http.request({ host: '127.0.0.1', port, path, method: body ? 'POST' : 'GET', headers: h, setHost: false }, async (res) => {
      let t = ''; res.setEncoding('utf8'); for await (const c of res) t += c;
      resolve({ s: res.statusCode, to: res.headers.location, set: res.headers['set-cookie']?.[0], h: res.headers, t, json: () => JSON.parse(t) });
    });
    req.on('error', reject); req.end(payload || undefined);
  });
  return { ...parts, origin, port, jar, go, row: (sql, ...a) => db.prepare(sql).get(...a), rows: (sql, ...a) => db.prepare(sql).all(...a), stop: () => { parts.app.close(); parts.app.closeAllConnections(); } };
}
export async function settled(db, id) {
  for (let i = 0; i < 400; i++) { const r = db.prepare('SELECT * FROM run WHERE id = ?').get(id); if (!['queued', 'running'].includes(r.status)) return r; await new Promise((x) => setTimeout(x, 5)); }
  throw new Error('the search never ended');
}
