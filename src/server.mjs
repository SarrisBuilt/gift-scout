import http from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { badApiModelName, createAi, modelsSetting, AiError } from './ai.mjs';
import { createAuth, isHttps, refuse, sameSecret, visitor } from './auth.mjs';
import { calendar } from './calendar.mjs';
import { cleanDeadJobDirs } from './cli-exec.mjs';
import { ConfigError, ENV_FILE, loadDotEnv, readConfig } from './config.mjs';
import { KINDS, NEEDS_DATE, nextDate, today, validDate } from './dates.mjs';
import { dbFile, getSetting, openDb, rotateIcsToken, secretSetting, setSetting, snapshot, tx } from './db.mjs';
import { UserError, makeIdeas } from './ideas.mjs';
import { makePages } from './pages.mjs';
import { createSpend } from './pricing.mjs';
import { KICKOFF, makeProfiler } from './profiler.mjs';
import { ACTIVE, TIERS, VIBES, makeResearch } from './research.mjs';
import { checkLink as realCheck } from './shop.mjs';

const file = (name, type) => ({ body: readFileSync(new URL(`../public/${name}`, import.meta.url)), type });
const STATIC = { '/styles.css': file('styles.css', 'text/css; charset=utf-8'), '/app.js': file('app.js', 'text/javascript; charset=utf-8'), '/icon.svg': file('icon.svg', 'image/svg+xml'), '/manifest.webmanifest': file('manifest.webmanifest', 'application/manifest+json') };
const HEADERS = {
  'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' https: data:; manifest-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin', 'cache-control': 'no-store, no-transform', 'x-robots-tag': 'noindex', 'cross-origin-resource-policy': 'same-origin',
};
const PFIELDS = ['name', 'relation', 'birthday', 'age_note', 'interests', 'loves', 'avoid', 'sizes', 'allergies', 'stores', 'owns', 'notes'];
const EDITABLE = [...PFIELDS, 'budget_max'];
const FLASH = { saved: 'Saved.', removed: 'Removed. You can put it back below.', restored: 'Put back.', undone: 'Undone.', added: 'Added.', clue: 'Clue saved.', gift: 'Gift saved, with the price read from the shop.', unread: 'Gift saved, but the shop page could not be read. Check the price yourself.',
  same: 'Checked. The price has not changed.', down: 'Checked. The price dropped.', up: 'Checked. The price rose.', nocheck: 'The price could not be confirmed this time. The last known one is still shown.', token: 'New calendar link made. The old one no longer works.', cleared: 'Chat cleared. The profile stays as it is.', ai_saved: 'AI settings saved.', ai_route: 'AI provider saved, with the models last picked for it. Change them below if you like.', ai_on: 'Subscription turned on.', ai_off: 'Subscription turned off.', ai_checked: 'Checked again. What was found is below.', ai_model_added: 'Model added. You can pick it in the lists now.', ai_model_removed: 'Model removed. If it was picked, the AI pauses until you pick another one.' };
const MAX_BODY = 64_000;

const modelKey = (kind, mode, provider) => `ai_${kind}_model:${mode}:${provider}`, effortKey = (kind, route) => `ai_${kind}_effort:${route}`, subKey = (provider) => `ai_sub_enabled:${provider}`, addedKey = (provider) => `ai_api_models:${provider}`;
/** ai_mode is what earlier versions read, so going back to one keeps the choice. */
const saveRoute = (db, key) => { setSetting(db, 'ai_route', key); setSetting(db, 'ai_mode', key.split(':')[0]); }, undecided = (db) => getSetting(db, 'ai_route') === null && getSetting(db, 'ai_mode') === null;
/** Everything wired together. fetchImpl, cliEnv and checkLink are replaced in tests. */
export function compose({ config, db, fetchImpl, cliEnv, checkLink = realCheck }) {
  const { currency, country } = config;
  const spend = createSpend(db, { budgetUsd: config.monthlyBudgetUsd });
  const ai = createAi({ config: config.ai, spend, fetchImpl, dataDir: config.dataDir, env: cliEnv, savedRoute: () => getSetting(db, 'ai_route'), savedMode: () => getSetting(db, 'ai_mode'), savedModel: (...of) => getSetting(db, modelKey(...of)), savedEffort: (...of) => getSetting(db, effortKey(...of)), savedSub: (provider) => getSetting(db, subKey(provider)), savedModels: (provider) => getSetting(db, addedKey(provider)) });
  // Running on a subscription counts as a choice from the first start on. Otherwise taking it out of .env later would move everything to an API key that is also there,
  // or to another CLI. An ai_mode from an earlier version does not say which one it was, so it is not enough.
  tx(db, () => { if (getSetting(db, 'ai_route') === null && ai.wanted.startsWith('subscription:')) saveRoute(db, ai.wanted); });
  const research = makeResearch(db, { ai, spend, checkLink, currency, country });
  const parts = { config, db, spend, ai, research, ideas: makeIdeas(db, { checkLink, currency, country }), profiler: makeProfiler(db, { ai, currency }), auth: createAuth({ db, password: config.password, passwordHash: config.passwordHash }) };
  return { ...parts, app: createApp(parts) };
}

function createApp({ config, db, spend, ai, research, ideas, profiler, auth }) {
  const P = makePages({ config, ai });
  const one = (sql, ...a) => db.prepare(sql).get(...a), all = (sql, ...a) => db.prepare(sql).all(...a), run = (sql, ...a) => db.prepare(sql).run(...a);
  const t = (f, k, n = 2000) => (f.get(k) ?? '').replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, n);
  const dollars = (f, k) => { const v = t(f, k, 20), n = Number(v); if (!v) return null; if (!Number.isInteger(n) || n < 1 || n > 100_000) throw new UserError('A budget should be a whole number from 1 to 100000.'); return n; };
  const need = (row) => { if (!row) throw new UserError('That page does not exist.', 404); return row; };
  const person = (id) => need(one('SELECT * FROM person WHERE id = ?', id)), occ = (id) => need(one('SELECT * FROM occasion WHERE id = ?', id));
  const active = (id) => { const o = occ(id), p = person(o.person_id); if (o.archived || p.archived) throw new UserError('That occasion was removed. Put it back first.'); return { o, p }; };
  const flash = (q) => (Object.hasOwn(FLASH, q.get('m') ?? '') ? FLASH[q.get('m')] : '');
  const vibeOf = (f) => (Object.hasOwn(VIBES, f.get('vibe') ?? '') ? f.get('vibe') : 'balanced'), tierOf = (f) => (Object.hasOwn(TIERS, f.get('tier') ?? '') ? f.get('tier') : 'any');
  const optionalId = (f, k) => { const v = t(f, k, 20); if (v && !/^\d{1,15}$/.test(v)) throw new UserError('Pick one from the list.'); return v ? Number(v) : null; };

  function personFields(f) {
    const v = Object.fromEntries(PFIELDS.map((k) => [k, t(f, k, ['name', 'relation', 'age_note'].includes(k) ? 80 : 2000)]));
    if (!v.name) throw new UserError('A name is needed.');
    if (v.birthday && (!validDate(v.birthday) || v.birthday > today())) throw new UserError('That birthday is not a real past date.');
    return { ...v, budget_max: dollars(f, 'budget_max') };
  }
  function occFields(f, kind, p) {
    const date = NEEDS_DATE.has(kind) ? t(f, 'date', 10) : '';
    if (NEEDS_DATE.has(kind) && !validDate(date)) throw new UserError('That occasion needs a date.');
    const min = dollars(f, 'budget_min'), max = dollars(f, 'budget_max'), cap = max ?? p.budget_max;
    if (min && cap && min > cap) throw new UserError('The lowest price is above the highest price (or above their usual budget).');
    return { label: kind === 'other' ? t(f, 'label', 80) : '', date, yearly: NEEDS_DATE.has(kind) ? Number(f.has('yearly')) : 1, budget_min: min, budget_max: max, notes: t(f, 'notes', 400) };
  }
  const setAll = (table, id, v) => run(`UPDATE ${table} SET ${Object.keys(v).map((k) => `${k} = ?`).join()} WHERE id = ?`, ...Object.values(v), id); // column names come from this file only
  const insert = (table, v) => Number(run(`INSERT INTO ${table} (${Object.keys(v).join()}) VALUES (${Object.keys(v).map(() => '?').join()})`, ...Object.values(v)).lastInsertRowid);
  /** Changes a person or an occasion, and moves its gifts along when that shifts a date. */
  const keepDates = (personId, fn) => tx(db, () => { const before = ideas.datesOf(personId); fn(); ideas.followDates(personId, before); });

  function interviewView(id, q, extra = {}) {
    const p = person(id), first = ideas.upcoming(id).rows.find((r) => r.when);
    return { p, thread: profiler.thread(id), opener: profiler.opener(p), done: q?.get('done') === '1', next: first ? `/search/${first.o.id}` : `/person/${id}`, ...extra };
  }
  const feedUrl = (req) => `${config.appUrl || `${isHttps(req, config) ? 'https' : 'http'}://${req.headers.host}`}/calendar.ics?token=${secretSetting(db, 'ics_token')}`;
  const IDEA = 'SELECT i.*, p.name person_name, o.kind, o.label, o.archived occasion_archived FROM idea i JOIN person p ON p.id = i.person_id LEFT JOIN occasion o ON o.id = i.occasion_id';
  const runView = (id, extra) => { const r = need(one('SELECT * FROM run WHERE id = ?', id)); return { run: r, p: person(r.person_id), o: occ(r.occasion_id), ideas: all('SELECT i.*, o.archived occasion_archived FROM idea i LEFT JOIN occasion o ON o.id = i.occasion_id WHERE i.run_id = ? ORDER BY i.rank', id), ...extra }; };
  /** The key of the route a form names. mode alone is what forms sent before there could be several providers of a kind, and counts while it can only mean one. */
  const keyIn = (f) => f.get('route') ?? ai.modes[f.get('mode')]?.key;
  /** pick: the provider whose models a browser without scripts asked to see. Nothing is saved by that. */
  async function settingsPage(q, req, extra) { await ai.probeSubscriptions(); return P.settings({ used: spend.used(), feedUrl: feedUrl(req), signOut: auth.required, pick: ai.route(q.get('route')), flash: flash(q), ...extra }); }
  /** A refused AI form is answered with the page it came from, and why on top. shown(f): the provider that page showed, when it may be another than the one in use. */
  const onSettings = (fn, shown) => async (ids, f, q, req) => { try { return await fn(ids, f, q, req); } catch (e) { if (!(e instanceof UserError) || wantsJson(req)) throw e; return { status: e.status, body: await settingsPage(q, req, { flash: '', err: e.message, ...(shown && { pick: ai.route(shown(f)) }) }) }; } };
  /** The key of the API that a form about its models names, by provider or by route. */
  const apiIn = (f) => (f.has('route') ? f.get('route') : `api:${f.get('provider')}`);
  /** Back to the page the button was on. */
  function back(req, m, id, fallback) {
    let to = fallback, show = '';
    try { const r = new URL(req.headers.referer); if (r.host === req.headers.host && /^\/(run\/\d+|person\/\d+|saved)$/.test(r.pathname)) { to = r.pathname; show = /^\w+$/.test(r.searchParams.get('show') ?? '') ? `&show=${r.searchParams.get('show')}` : ''; } } catch { /* no referer */ }
    return { to: `${to}?m=${m}${show}#i${id}` };
  }

  const routes = [
    ['GET', /^\/$/, (_, __, q) => P.home({ people: all('SELECT * FROM person WHERE archived = 0 ORDER BY name COLLATE NOCASE'), archived: all('SELECT id, name FROM person WHERE archived = 1'), upcoming: ideas.upcoming(),
      clueCounts: new Map(all('SELECT person_id p, count(*) n FROM clue WHERE archived = 0 GROUP BY 1').map((r) => [r.p, r.n])), runs: all(`SELECT id, occasion_id, status FROM run WHERE status IN ${ACTIVE}`), flash: flash(q) })],
    ['GET', /^\/saved$/, (_, __, q) => P.saved({ ideas: all(`${IDEA} WHERE i.status IN ('love','bought','wrapped') AND p.archived = 0 ORDER BY i.id DESC`), show: q.get('show') ?? '', flash: flash(q) })],
    ['GET', /^\/settings$/, (_, __, q, req) => settingsPage(q, req)],
    ['POST', /^\/settings\/ai-refresh$/, async () => { await ai.probeSubscriptions({ fresh: true }); return { to: '/settings?m=ai_checked#subs' }; }],
    // Turning on needs a CLI that is connected right now. Turning off always works.
    ['POST', /^\/settings\/ai-subs$/, onSettings(async (_, f) => {
      const provider = f.get('provider'), on = f.get('enabled'), known = () => ai.subscriptions.find((c) => c.provider === provider);
      if (!known() || !['1', '0'].includes(on)) throw new UserError('Pick a subscription from the list, and turn it on or off.');
      if (on === '1') { await ai.probeSubscriptions({ only: [provider] }); const c = known(); if (!c.connected) throw new UserError(`${c.label} cannot be turned on because it is not connected. ${c.error}`); }
      tx(db, () => {
        const key = `subscription:${provider}`, first = on === '1' && ai.status.state === 'disabled' && undecided(db);
        // The one in use stays the choice when it is turned off: without this, nothing would say so once .env does not name it any more.
        if (on === '0' && getSetting(db, 'ai_route') === null && ai.wanted === key) saveRoute(db, key);
        setSetting(db, subKey(provider), on);
        // The first thing ever to be set up is also the one to use, and so is the only one when AI_MODE asks for a subscription. After that, only a choice changes which one is.
        if (first || (undecided(db) && ai.wanted === key)) saveRoute(db, key);
        // Being the default can make the general effort in .env its own. When it does not have that one, nothing of this is kept.
        if (on === '1' && known().error) throw new UserError(`${known().label} cannot be turned on. ${known().error}`);
      });
      return { to: `/settings?m=${on === '1' ? 'ai_on' : 'ai_off'}#subs` };
    })],
    // The provider, and a model and an effort for each kind of work, saved together or not at all. What is picked here is what is billed, so it has to be usable right now,
    // and nothing takes its place. An empty effort means the one from .env, or the model's own. ai-mode is the address from earlier versions, for the provider alone.
    // models_for says that the form shows the provider and its models together. One without it is a page from before that, where saving models was no choice of who is billed.
    ['POST', /^\/settings\/ai(-mode)?$/, onSettings(async ([providerOnly], f) => {
      if (!providerOnly && !f.has('models_for')) throw new UserError('The page is out of date. Reload Settings and try again. Nothing was saved.');
      const key = keyIn(f), asked = ai.providers.find((p) => p.key === key); if (asked?.state === 'ready') await ai.probeSubscriptions({ only: [asked.provider] });
      // From here to the end everything happens at once, so two saves cannot mix.
      const { label, reason } = ai.providers.find((p) => p.key === key) ?? {}, r = ai.route(key);
      if (!r) throw new UserError(label ? `${label} cannot be used: ${reason}. Nothing was saved. Pick a provider that is set up and connected.` : 'Pick an AI provider that is set up and connected. Nothing was saved.');
      // Without scripts the lists still have the models of the provider the page was loaded with. Those mean nothing to another one, which keeps its own.
      const moved = f.get('models_for') !== r.key, sent = moved ? [] : ['plan', 'scout'].flatMap((kind) => ['model', 'effort'].map((what) => [kind, what, f.get(`${kind}_${what}`)])).filter(([, , v]) => v !== null);
      if (sent.length) try { ai.resolveRoute({ route: r.key, planModel: f.get('plan_model') ?? r.planModel, planEffort: f.get('plan_effort'), scoutModel: f.get('scout_model') ?? r.scoutModel, scoutEffort: f.get('scout_effort') }); } catch {
        throw new UserError(`Nothing was saved. Pick a model from the list, and an effort that model has. ${r.mode === 'api' ? 'Custom API models on this page' : `${modelsSetting(r.provider)} in .env`} can add more models.`);
      }
      tx(db, () => { for (const [kind, what, v] of sent) setSetting(db, what === 'model' ? modelKey(kind, r.mode, r.provider) : effortKey(kind, r.key), v); saveRoute(db, r.key); if (!ai.route(r.key)) throw new UserError(`${ai.status.error} Nothing was saved.`); });
      return { to: `/settings?m=${moved ? 'ai_route' : 'ai_saved'}#ai` };
    })],
    // Models for an API, by their names. What is built in or in .env stays. Removing one that is picked changes nothing about that choice: the AI pauses until another one is made.
    ['POST', /^\/settings\/ai-models$/, onSettings((_, f) => tx(db, () => {
      const key = apiIn(f), action = f.get('action'), model = (f.get('model') ?? '').trim(), p = ai.providers.find((x) => x.key === key && x.mode === 'api');
      if (!p || (f.has('provider') && f.get('provider') !== p.provider) || !['add', 'remove'].includes(action)) throw new UserError('Pick an API provider from the list, and a model to add or remove. Subscription CLIs have their own models. Nothing was changed.');
      if (p.reason) throw new UserError(`${p.label} cannot be used: ${p.reason}. Nothing was changed.`);
      if (badApiModelName(p.provider, model) || ai.isKey(model)) throw new UserError(`That is not a model ID ${p.label} can use. Copy it as the provider writes it: 120 characters or less, without spaces${p.provider === 'gemini' ? ', only letters, digits, dots, dashes and underscores' : ''}. Nothing was changed.`);
      const { models } = ai.route(key), has = models.find((m) => m.id === model), saved = ai.savedApiModels(p.provider), keep = (list) => setSetting(db, addedKey(p.provider), JSON.stringify(list));
      if (action === 'add') {
        if (!has && models.length >= ai.maxModels) throw new UserError(`The list is full: ${ai.maxModels} models in all, with the built-in ones and those from .env. Remove one first. Nothing was changed.`);
        if (!has) keep([...saved, model]);
      } else {
        if (has && has.source !== 'settings') throw new UserError('That model is built in or comes from .env, so it cannot be removed here. Nothing was changed.');
        if (!saved.includes(model)) throw new UserError('That model is not in the list any more. Nothing was changed.');
        keep(saved.filter((m) => m !== model));
      }
      return { to: `/settings?route=${encodeURIComponent(key)}&m=${action === 'add' ? 'ai_model_added' : 'ai_model_removed'}#models` };
    }), apiIn)],
    ['POST', /^\/settings\/calendar-token$/, () => { rotateIcsToken(db); return { to: '/settings?m=token' }; }],

    ['POST', /^\/clue$/, async (_, f) => { const r = await ideas.capture(optionalId(f, 'person_id'), t(f, 'text'), optionalId(f, 'occasion_id')); return { to: `/?m=${r.kind === 'clue' ? 'clue' : r.read ? 'gift' : 'unread'}` }; }],
    ['POST', /^\/person\/(\d+)\/clue$/, async ([id], f) => { const r = await ideas.capture(id, t(f, 'text')); return { to: `/person/${id}?m=${r.kind === 'clue' ? 'clue#clues' : `${r.read ? 'gift' : 'unread'}#i${r.id}`}` }; }],
    ['POST', /^\/clue\/(\d+)\/(archive|restore)$/, ([id, w]) => { const c = need(one('SELECT * FROM clue WHERE id = ?', id)); run('UPDATE clue SET archived = ? WHERE id = ?', Number(w === 'archive'), id); return { to: `/person/${c.person_id}?m=${w === 'archive' ? 'removed' : 'restored'}#clues` }; }],
    ['POST', /^\/person\/(\d+)\/idea$/, async ([id], f) => { const r = await ideas.addManual(id, { url: t(f, 'url'), title: t(f, 'title', 200), shop: t(f, 'shop', 80), price: t(f, 'price', 20), occasionId: optionalId(f, 'occasion_id') }); return { to: `/person/${id}?m=${r.read ? 'added' : 'unread'}#i${r.id}` }; }],

    ['GET', /^\/person\/new$/, (_, __, q) => ((q.get('mode') ?? (ai.ready ? 'chat' : 'form')) === 'chat' ? P.newChat() : P.personForm())],
    ['POST', /^\/person\/new$/, (_, f) => {
      const chat = f.get('mode') === 'chat';
      let v; try { v = personFields(f); } catch (e) { return { status: 400, body: (chat ? P.newChat : P.personForm)(Object.fromEntries(f), e.message) }; }
      const id = tx(db, () => {
        const id = insert('person', v);
        for (const kind of Object.keys(KINDS)) if (!NEEDS_DATE.has(kind) && f.has(`occ_${kind}`)) insert('occasion', { person_id: id, kind });
        return id;
      });
      return { to: chat ? `/person/${id}/interview` : `/person/${id}?m=saved` };
    }],
    ['GET', /^\/person\/(\d+)$/, ([id], _, q) => P.person({ p: person(id), upcoming: ideas.upcoming(id), goneOccasions: all('SELECT * FROM occasion WHERE person_id = ? AND archived = 1', id),
      clues: all('SELECT * FROM clue WHERE person_id = ? AND archived = 0 ORDER BY id DESC', id), goneClues: all('SELECT * FROM clue WHERE person_id = ? AND archived = 1 ORDER BY id DESC', id),
      ideas: all(`SELECT i.*, o.kind, o.label, o.archived occasion_archived FROM idea i LEFT JOIN occasion o ON o.id = i.occasion_id WHERE i.person_id = ? AND i.status IN ('love','bought','wrapped','no') ORDER BY i.id DESC`, id),
      past: all('SELECT g.*, i.currency FROM past_gift g LEFT JOIN idea i ON i.id = g.idea_id WHERE g.person_id = ? AND g.archived = 0 ORDER BY g.id DESC', id), gonePast: all('SELECT * FROM past_gift WHERE person_id = ? AND archived = 1', id),
      runs: all('SELECT r.*, o.kind, o.label, (SELECT count(*) FROM idea i WHERE i.run_id = r.id) n FROM run r JOIN occasion o ON o.id = r.occasion_id WHERE r.person_id = ? ORDER BY r.id DESC LIMIT 20', id),
      open: all(`SELECT id, occasion_id, status FROM run WHERE person_id = ? AND status IN ${ACTIVE}`, id), flash: flash(q) })],
    ['GET', /^\/person\/(\d+)\/edit$/, ([id]) => P.personForm(person(id))],
    ['POST', /^\/person\/(\d+)\/edit$/, ([id], f) => { const old = person(id);
      let v; try { v = personFields(f); } catch (e) { return { status: 400, body: P.personForm({ ...Object.fromEntries(f), id }, e.message) }; }
      keepDates(id, () => setAll('person', id, { ...v, prev_json: JSON.stringify(Object.fromEntries(EDITABLE.map((k) => [k, old[k]]))) }));
      return { to: `/person/${id}?m=saved` }; }],
    ['POST', /^\/person\/(\d+)\/undo$/, ([id], f) => { const p = person(id); if (!p.prev_json) throw new UserError('Nothing to undo.');
      const { added_past_gifts: gifts = [], ...prev } = JSON.parse(p.prev_json);
      keepDates(id, () => {
        setAll('person', id, { ...Object.fromEntries(EDITABLE.filter((k) => k in prev).map((k) => [k, prev[k]])), prev_json: null });
        for (const g of gifts) run('UPDATE past_gift SET archived = 1 WHERE id = ? AND person_id = ?', g, id);
      });
      return { to: f.get('back') === 'interview' ? `/person/${id}/interview?m=undone` : `/person/${id}?m=undone` }; }],
    ['POST', /^\/person\/(\d+)\/(archive|restore)$/, ([id, w]) => { person(id); run('UPDATE person SET archived = ? WHERE id = ?', Number(w === 'archive'), id); return { to: w === 'archive' ? '/?m=removed' : `/person/${id}?m=restored` }; }],

    ['GET', /^\/person\/(\d+)\/interview$/, ([id], _, q) => P.interview({ ...interviewView(id, q), flash: flash(q) })],
    ['POST', /^\/person\/(\d+)\/interview$/, async ([id], f, _, req) => {
      const text = t(f, 'message', 1500), json = wantsJson(req);
      person(id);
      if (!text) throw new UserError('Type an answer first.');
      try {
        const r = await profiler.turn(id, text);
        return json ? { json: { ...r, html: P.chat(interviewView(id, null, { done: r.done })).toString() } } : { to: `/person/${id}/interview${r.done ? '?done=1' : ''}` };
      } catch (e) {
        const { status, message } = explain(e); // the answer goes back into the box, so nothing has to be typed twice
        return json ? { status, json: { error: message } } : { status, body: ai.ready ? P.interview(interviewView(id, null, { err: message, draft: text === KICKOFF ? '' : text })) : P.setup('Profile chat') };
      }
    }],
    ['POST', /^\/person\/(\d+)\/interview\/reset$/, ([id]) => { person(id); profiler.reset(id); return { to: `/person/${id}/interview?m=cleared` }; }],

    ['POST', /^\/person\/(\d+)\/occasion$/, ([id], f) => { const p = person(id), kind = t(f, 'kind', 20); if (!Object.hasOwn(KINDS, kind)) throw new UserError('Pick an occasion.'); insert('occasion', { person_id: id, kind, ...occFields(f, kind, p) }); return { to: `/person/${id}?m=added` }; }],
    ['POST', /^\/occasion\/(\d+)\/edit$/, ([id], f) => { const o = occ(id), v = occFields(f, o.kind, person(o.person_id)); keepDates(o.person_id, () => setAll('occasion', id, v)); return { to: `/person/${o.person_id}?m=saved` }; }],
    ['POST', /^\/occasion\/(\d+)\/(archive|restore)$/, ([id, w]) => { const o = occ(id); run('UPDATE occasion SET archived = ? WHERE id = ?', Number(w === 'archive'), id); return { to: `/person/${o.person_id}?m=${w === 'archive' ? 'removed' : 'restored'}` }; }],
    ['POST', /^\/person\/(\d+)\/past$/, ([id], f) => { person(id); if (!t(f, 'title')) throw new UserError('Name the gift.'); insert('past_gift', { person_id: id, title: t(f, 'title', 200), occasion: t(f, 'occasion', 80), year: t(f, 'year', 20), verdict: t(f, 'verdict', 200) }); return { to: `/person/${id}?m=added#past` }; }],
    ['POST', /^\/past\/(\d+)\/(archive|restore)$/, ([id, w]) => { const g = need(one('SELECT * FROM past_gift WHERE id = ?', id)); run('UPDATE past_gift SET archived = ? WHERE id = ?', Number(w === 'archive'), id); return { to: `/person/${g.person_id}?m=${w === 'archive' ? 'removed' : 'restored'}#past` }; }],

    ['GET', /^\/search\/(\d+)$/, async ([id], _, q) => {
      const { o, p } = active(id), like = q.get('like') ?? ''; await ai.probeSubscriptions({ only: 'on', maxAgeMs: Infinity });
      const base = ai.route(q.get('route')) ?? ai.status, of = (kind) => { // what was picked before a look at the preview, as far as it goes with the provider
        const m = base.models.find((x) => x.id === q.get(`${kind}_model`)), level = q.get(`${kind}_effort`), at = m ?? base.models.find((x) => x.id === base[`${kind}Model`]);
        return { [`${kind}Model`]: at?.id, [`${kind}Effort`]: at?.efforts.includes(level) ? level : '' };
      }, both = { ...of('plan'), ...of('scout') }, route = both.planModel && both.scoutModel ? ai.resolveRoute({ route: base.key, ...both }) : base;
      const choice = { vibe: vibeOf(q), tier: tierOf(q), steer: t(q, 'steer', 400) || (/^\d{1,15}$/.test(like) ? research.likeSteer(p.id, Number(like)) : '') };
      return P.search({ p, o, ...choice, route, exact: q.has('exact'), when: nextDate(o, p.birthday), payload: research.preview(p.id, o.id, choice) });
    }],
    ['POST', /^\/search\/(\d+)$/, async ([id], f) => { await ai.probeSubscriptions({ only: 'on', maxAgeMs: Infinity }); const { o, p } = active(id); if (!ai.ready && !f.has('route')) return { status: 503, body: P.setup('Find gifts') }; return { to: `/run/${research.start(p.id, o.id, { vibe: vibeOf(f), tier: tierOf(f), steer: t(f, 'steer', 400), pauseAfterPlan: f.get('action') === 'plan', route: f.get('route'), planModel: f.get('plan_model'), planEffort: f.get('plan_effort'), scoutModel: f.get('scout_model'), scoutEffort: f.get('scout_effort') })}` }; }],
    ['GET', /^\/run\/(\d+)$/, ([id], _, q) => P.run(runView(id, { flash: flash(q) }))],
    ['GET', /^\/api\/run\/(\d+)$/, ([id]) => ({ json: P.runStatus(need(one('SELECT * FROM run WHERE id = ?', id)), one('SELECT count(*) n FROM idea WHERE run_id = ?', id).n) })],
    ['POST', /^\/run\/(\d+)\/scout$/, ([id], f) => {
      // Not cut here: resume() filters each field first and cuts it afterwards.
      const draft = [0, 1, 2, 3].map((n) => ({ use: f.has(`use_${n}`), name: t(f, `name_${n}`, Infinity), look_for: t(f, `look_for_${n}`, Infinity), where: t(f, `where_${n}`, Infinity) }));
      try { research.resume(id, draft.filter((a) => a.use && (a.name || a.look_for || a.where)).map(({ use, ...a }) => a)); } catch (e) {
        if (!(e instanceof UserError) || e.status !== 400) throw e;
        return { status: 400, body: P.run(runView(id, { draft, err: e.message })) };
      }
      return { to: `/run/${id}` };
    }],
    ['POST', /^\/run\/(\d+)\/stop$/, ([id]) => { research.stop(id); return { to: `/run/${id}` }; }],

    ['POST', /^\/idea\/(\d+)$/, ([id], f, _, req) => { const to = t(f, 'to', 10), i = to === 'undo' ? ideas.undo(id) : ideas.move(id, to, { reason: t(f, 'reason', 200), paid: t(f, 'paid', 20), storage: t(f, 'storage', 200) }); return back(req, to === 'undo' ? 'undone' : 'saved', id, i.run_id ? `/run/${i.run_id}` : `/person/${i.person_id}`); }],
    ['POST', /^\/idea\/(\d+)\/details$/, ([id], f, _, req) => { const i = ideas.details(id, { paid: t(f, 'paid', 20), storage: t(f, 'storage', 200) }); return back(req, 'saved', id, `/person/${i.person_id}`); }],
    ['POST', /^\/idea\/(\d+)\/recheck$/, async ([id], _, __, req) => { const { idea: i, link, moved } = await ideas.recheck(id); return back(req, moved || (link.state === 'ok' && link.price != null && link.currency === config.currency && i.currency === config.currency ? 'same' : 'nocheck'), id, `/person/${i.person_id}`); }],
  ];

  async function form(req) {
    const type = req.headers['content-type'] ?? '', json = /^application\/json\b/i.test(type);
    if (!json && !/^application\/x-www-form-urlencoded\b/i.test(type)) { req.resume(); return new URLSearchParams(); }
    if (Number(req.headers['content-length']) > MAX_BODY) throw new UserError('Too much text.', 413);
    const parts = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > MAX_BODY) throw new UserError('Too much text.', 413); parts.push(c); }
    const s = Buffer.concat(parts).toString('utf8');
    if (!json) return new URLSearchParams(s);
    let o; try { o = JSON.parse(s); } catch { throw new UserError('That request could not be read.'); }
    return new URLSearchParams(Object.entries(o && typeof o === 'object' ? o : {}).filter(([, v]) => ['string', 'number'].includes(typeof v)).map(([k, v]) => [k, String(v)]));
  }
  const wantsJson = (req) => /\bapplication\/json\b/.test(req.headers.accept ?? '');
  /** What went wrong, in words for the page. Anything unexpected goes to the server log instead. */
  function explain(e) {
    if (e instanceof UserError) return { status: e.status, message: e.message };
    if (e instanceof AiError) return { status: { not_configured: 503, turned_off: 503, busy: 409, cleared: 409 }[e.code] ?? 502, message: e.message };
    if (e?.code === 'budget') return { status: 429, message: e.message };
    console.error(e);
    return { status: 500, message: 'Something went wrong. Nothing was changed.' };
  }

  return http.createServer(async (req, res) => {
    const secure = isHttps(req, config);
    const send = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...HEADERS, ...(secure && { 'strict-transport-security': 'max-age=31536000' }), ...headers }); res.end(req.method === 'HEAD' ? undefined : body); };
    const sendJson = (status, body) => send(status, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8' });
    const go = (to, headers = {}) => send(303, '', { location: to, ...headers });
    let api = wantsJson(req);
    try {
      const url = URL.canParse(req.url, 'http://x') ? new URL(req.url, 'http://x') : null, path = url?.pathname ?? '', method = req.method === 'HEAD' ? 'GET' : req.method;
      api ||= path.startsWith('/api/');
      if (method !== 'GET' && method !== 'POST') return send(405, 'Not allowed');

      // Called by a scheduler, not a browser: it proves itself with the secret alone.
      const cron = path === '/api/cron/upcoming';
      if (cron && !config.cronSecret) return sendJson(404, { error: 'Not found.' });
      const no = cron ? (config.hosts.has(req.headers.host) ? null : 'This address is not served here.') : refuse(req, config);
      if (no) return api ? sendJson(config.hosts.has(req.headers.host) ? 403 : 421, { error: no }) : send(config.hosts.has(req.headers.host) ? 403 : 421, no, { 'content-type': 'text/plain; charset=utf-8' });
      if (cron) {
        if (method !== 'POST') return sendJson(405, { error: 'Use POST.' });
        if (!sameSecret(req.headers['x-cron-secret'] ?? '', config.cronSecret)) return sendJson(401, { error: 'Wrong secret.' });
        req.resume();
        return sendJson(200, research.queueUpcoming(config.autoScoutDays));
      }
      if (method === 'GET' && Object.hasOwn(STATIC, path)) return send(200, STATIC[path].body, { 'content-type': STATIC[path].type, 'cache-control': 'max-age=300' });
      if (path === '/calendar.ics' && method === 'GET') { // calendar apps cannot sign in, so the link itself is the key
        if (!sameSecret(url.searchParams.get('token') ?? '', secretSetting(db, 'ics_token'))) return send(403, 'This calendar link is not valid. Copy the current one from Settings.', { 'content-type': 'text/plain; charset=utf-8' });
        return send(200, calendar(all('SELECT o.*, p.name person_name, p.birthday FROM occasion o JOIN person p ON p.id = o.person_id WHERE o.archived = 0 AND p.archived = 0')), { 'content-type': 'text/calendar; charset=utf-8', 'content-disposition': 'inline; filename="gift-scout.ics"' });
      }

      const f = method === 'POST' ? await form(req) : null, inside = auth.signedIn(req, secure);
      if (path === '/login' && auth.required) {
        if (inside) return go('/');
        if (!f) return send(200, P.login());
        const r = auth.login(f.get('password') ?? '', visitor(req, config.trustProxy));
        return r === 'ok' ? go('/', { 'set-cookie': auth.cookie(secure) }) : send(r === 'locked' ? 429 : 401, P.login(r === 'locked' ? 'Too many tries. Wait a while, then try again.' : 'That password is not right.'));
      }
      if (!inside) return api ? sendJson(401, { error: 'Sign in first.' }) : go('/login');
      if (path === '/logout' && f && auth.required) return go('/login', { 'set-cookie': auth.clear(secure) });

      for (const [m, re, fn] of routes) {
        const hit = m === method && re.exec(path);
        if (!hit) continue;
        const r = await fn(hit.slice(1).map((x) => (/^\d+$/.test(x) ? Number(x) : x)), f, url.searchParams, req);
        return r?.to ? go(r.to) : r?.json ? sendJson(r.status ?? 200, r.json) : r?.body ? send(r.status, r.body) : send(200, r);
      }
      return api ? sendJson(404, { error: 'Not found.' }) : send(404, P.message('Not found', 'That page does not exist.'));
    } catch (e) {
      const { status, message } = explain(e);
      if (res.headersSent) return res.destroy();
      return api ? sendJson(status, { error: message }) : send(status, P.message('That did not work', message));
    }
  });
}

function main() {
  if (process.platform !== 'win32') process.umask(0o077); // on Windows, who may read a file is up to the folder it is in
  const stop = (why) => { console.error(`Gift Scout did not start.\n${why}`); process.exit(1); };
  let config, db;
  try { loadDotEnv(ENV_FILE); config = readConfig(); } catch (e) { stop(e instanceof ConfigError ? e.message : `The .env file could not be read (${e.message}).`); }
  try { db = openDb(dbFile(config.dataDir)); } catch (e) { stop(`It cannot use its data folder ${config.dataDir} (${e.message}).`); }
  const { app, research, ai } = compose({ config, db });
  app.keepAliveTimeout = 120_000; app.headersTimeout = 10_000; app.requestTimeout = 20_000;
  // The port first: a second copy started by mistake stops here, before it touches the first one's searches.
  app.on('error', (e) => stop(`It cannot listen on ${config.host}:${config.port}: ${e.code}`));
  app.listen(config.port, config.host, () => {
    cleanDeadJobDirs(config.dataDir).catch((e) => console.error('Clearing up after an earlier run failed:', e.message)); // only what belongs to servers that are gone, so nothing has to wait for it
    research.recover(); research.pump();
    const daily = () => { try { snapshot(db, config.dataDir, today()); } catch (e) { console.error('The daily copy of the database failed:', e.message); } };
    daily(); setInterval(daily, 24 * 3600e3).unref();
    console.log(`Gift Scout is running. Open ${config.appUrl || [...config.hosts].map((h) => `http://${h}/`).join(' or ')}`);
    const { label, planModel, scoutModel, error } = ai.status;
    console.log(ai.ready ? `AI: ${label}, ${planModel} and ${scoutModel}` : error || 'AI is off. Everything else works. See the README to add a key.');
  });
  for (const s of ['SIGTERM', 'SIGINT', ...(process.platform === 'win32' ? [] : ['SIGHUP'])]) process.on(s, () => process.exit(0)); // SQLite in WAL mode needs no goodbye; a cut-off search is marked at the next start
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
