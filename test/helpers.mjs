// Shared by the tests. Nothing here or in any test touches the network, a real key or the data folder.
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from '../src/config.mjs';
import { openDb } from '../src/db.mjs';
import { compose } from '../src/server.mjs';
import { codexSignIn } from './cli-stubs.mjs';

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
/** A folder that is gone again when the test ends. */
export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gift-scout-')); t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}
export async function until(ok, ms = 10_000) { for (const end = Date.now() + ms; Date.now() < end;) { if (await ok()) return; await new Promise((r) => setTimeout(r, 5)); } throw new Error('waited too long'); }
export const okLink = (o = {}) => ({ state: 'ok', url: 'https://shop.com/p/1', matched: true, title: 'A real thing', pageTitle: '', price: 2000, priceHigh: 2000, currency: 'USD', stock: 'in', shipping: null, image: '', ...o });

/** Settings looks for these programs by itself. The real ones, if this machine has them, are none of a test's business. */
const NO_CLI = Object.fromEntries(['AGY_BIN', 'CLAUDE_BIN', 'CODEX_BIN'].map((k) => [k, '/nowhere/tool']));
/** The whole app on a free loopback port, with a small browser: it keeps cookies and sends what a real one sends. before(db) is what earlier starts left in the database. */
export async function start({ env = {}, fetchImpl = async () => { throw new Error('no network in tests'); }, checkLink = async (url) => okLink({ url }), before } = {}) {
  const probe = http.createServer().listen(0, '127.0.0.1'); await once(probe, 'listening');
  const { port } = probe.address(); probe.close(); await once(probe, 'close');
  const dataDir = mkdtempSync(join(tmpdir(), 'gift-scout-')), db = openDb(':memory:'), config = readConfig({ PORT: String(port), DATA_DIR: dataDir, ...NO_CLI, ...env });
  codexSignIn(dataDir); before?.(db); // the sign-in files of whoever runs the tests are never read
  const parts = compose({ config, db, fetchImpl, checkLink, cliEnv: { PATH: process.env.PATH, HOME: dataDir, CODEX_HOME: dataDir } });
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
  return { ...parts, dataDir, origin, port, jar, go, row: (sql, ...a) => db.prepare(sql).get(...a), rows: (sql, ...a) => db.prepare(sql).all(...a), stop: () => { parts.app.close(); parts.app.closeAllConnections(); rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }); } };
}
/** The run once the program is done with it: ended, or waiting in review. */
export async function settled(db, id) {
  for (let i = 0; i < 2000; i++) { const r = db.prepare('SELECT * FROM run WHERE id = ?').get(id); if (!['queued', 'planning', 'queued_scout', 'running'].includes(r.status)) return r; await new Promise((x) => setTimeout(x, 5)); }
  throw new Error('the search never ended');
}
