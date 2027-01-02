// Every page, as HTML that works without scripts. public/app.js only makes it smoother.
import { html } from './html.mjs';
import { KINDS, KIND_HINT, NEEDS_DATE, ageOn, daysBetween, nextDate, occName, pretty, today } from './dates.mjs';
import { budgetOf } from './db.mjs';
import { TIERS, VIBES } from './research.mjs';
import { LABELS, KICKOFF, lastChanges } from './profiler.mjs';
import { BOUGHT, HORIZON, MOVES, priceMove, spentOn } from './ideas.mjs';
import { EFFORTS, NOT_CONFIGURED, effortsSetting } from './ai.mjs';
import { AS_OF } from './pricing.mjs';

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const inDays = (n) => (n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : `In ${n} days`);
const urgency = (n) => (n <= 7 ? 'urgent' : n <= 30 ? 'soon' : '');
const dayOf = (sqlTime) => pretty(today(new Date(sqlTime.includes('T') ? sqlTime : `${sqlTime.replace(' ', 'T')}Z`)));
const STATE = { new: 'New', love: 'Saved', bought: 'Bought', wrapped: 'Wrapped', no: 'Ruled out' };
const RUN_STATE = { queued: 'Waiting', planning: 'Planning angles', review: 'Review angles', queued_scout: 'Queued to scout', running: 'Searching', done: 'Done', failed: 'Did not finish', stopped: 'Stopped' };
/** The program is at work, or will be without anyone doing anything. public/app.js has the same list. */
const BUSY = ['queued', 'planning', 'queued_scout', 'running'];
/** What the effort levels are called on a page. */
const LEVELS = { '': 'Automatic', default: 'Provider default', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };
/** An example of a model ID for each API. */
const MODEL_ID = { gemini: 'gemini-2.5-pro', openai: 'gpt-5.4', anthropic: 'claude-opus-4-6', 'openai-compatible': 'llama3.2-vision:11b' };
const REJECTS = ['Too cheap', 'Too generic', 'Wrong style', 'Already has similar', 'Too weird'];

/** ai.status is read on every page, never kept: Settings can change it while the server runs. */
export function makePages({ config, ai }) {
  const { currency, country } = config;
  const cash = (c, cur = currency) => new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, ...(c % 100 === 0 && { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }).format(c / 100);
  const whole = (n) => cash(n * 100);
  const budget = ({ min, max }) => (max ? (min ? `${whole(min)} to ${whole(max)}` : `up to ${whole(max)}`) : min ? `from ${whole(min)}` : 'no budget set');
  const about = (p) => [p.relation, ageOn(p.birthday) != null ? `${ageOn(p.birthday)} years old` : p.age_note].filter(Boolean).join(', ');

  function layout(title, body, { path = '', nav = true, flash = '', refresh = false } = {}) {
    const tab = (href, label) => html`<a href="${href}" ${path === href && html`aria-current="page"`}>${label}</a>`;
    return html`<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="theme-color" content="#0a0a0d">
<title>${title} | Gift Scout</title><link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials"><link rel="stylesheet" href="/styles.css"><script src="/app.js"></script>
${refresh && html`<noscript><meta http-equiv="refresh" content="6"></noscript>`}</head><body><a class="skip" href="#main">Skip to content</a>
<header class="top"><a class="brand" href="/"><svg viewBox="0 0 32 32" aria-hidden="true"><path d="M5 14h22v13H5zM3 9h26v5H3zM16 9v18M16 9c-3-6-9-6-8-2 .6 2 5 2 8 2zm0 0c3-6 9-6 8-2-.6 2-5 2-8 2z"/></svg>Gift Scout</a>
${nav && html`<nav aria-label="Main">${tab('/', 'Home')}${tab('/saved', 'Tracker')}${tab('/settings', 'Settings')}</nav>`}
<button class="theme" type="button" data-theme-toggle hidden aria-label="Switch between dark and light"><svg class="sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg><svg class="moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9z"/></svg></button></header>
<main id="main">${flash && html`<p class="flash" role="status">${flash}</p>`}${body}</main></body></html>`.toString();
  }

  const post = (action, label, { cls = 'link', name, value, slow } = {}) => html`<form method="post" action="${action}" ${slow && html`data-slow="${slow}"`}><button class="${cls}" ${name && html`name="${name}" value="${value}"`}>${label}</button></form>`;
  const field = (name, label, { hint, value = '', type = 'text', max = 400, required, placeholder } = {}) => html`<label>${label}${hint && html`<small>${hint}</small>`}<input type="${type}" name="${name}" value="${value ?? ''}" maxlength="${max}" ${required && html`required`} ${placeholder && html`placeholder="${placeholder}"`}></label>`;
  const area = (name, label, hint, value, max = 2000) => html`<label>${label}<small>${hint}</small><textarea name="${name}" rows="3" maxlength="${max}">${value ?? ''}</textarea></label>`;
  /**
   * A model and its effort for one kind of work. The effort list has every level any of the models knows, so that it works without scripts too: the server
   * refuses a pair that does not go together. app.js, from data-routes, leaves only those of the chosen model. Nothing is shown where there is nothing to choose.
   * A model that was picked and is no longer there leaves the list without a choice, never with another one.
   */
  function modelSelect(kind, label, { models = [], ...route }) {
    const now = route[`${kind}Model`], level = route[`${kind}Effort`], levels = EFFORTS.filter((e) => models.some((m) => m.efforts.includes(e)));
    return html`<div class="pair"><label>${label} model<select name="${kind}_model" ${!models.length && html`disabled`}>${models.length > 0 && !now && html`<option value="" selected disabled>Pick a model</option>`}${models.map((m) => html`<option value="${m.id}" ${m.id === now && html`selected`}>${m.label}</option>`)}</select></label>
<label ${levels.length < 2 && html`hidden`}>${label} effort<select name="${kind}_effort" ${!levels.length && html`disabled`}><option value="" ${!level && html`selected`}>${LEVELS['']}</option>${levels.map((e) => html`<option value="${e}" ${e === level && html`selected`}>${LEVELS[e]}</option>`)}</select></label></div>`;
  }
  const modelRows = (route) => [modelSelect('plan', 'Planning', route ?? {}), modelSelect('scout', 'Searching', route ?? {})];
  const openRoutes = () => ai.providers.map((p) => ai.route(p.key)).filter(Boolean);
  /** Can a search start at all: on the route from Settings, or on another one that is picked for it? */
  const canSearch = () => ai.ready || openRoutes().some((r) => r.state === 'ready');
  /** Who pays, and whether it can search the web. One line, for the provider that is picked. */
  const billing = ({ mode, label, web }) => (mode === 'subscription' ? `Uses your plan through the ${label}, never an API key. Billing is not tracked here. Web search is built in, but slower.`
    : web ? `Billed to your own API key, ${config.monthlyBudgetUsd > 0 ? 'guarded by MONTHLY_BUDGET_USD' : 'with no monthly limit set'}. Web search is built in.`
      : 'Runs on the server in AI_BASE_URL, which may bill you for it. No web search: it suggests from memory, and its links are still checked.');
  /**
   * Providers by how each one is paid for. all: also those that cannot be picked now, greyed, and why. Without scripts the button next to the list loads the
   * models of the one picked there; app.js does that by itself, from data-routes.
   */
  function providerSelect(label, now, { all = false, load, exact = false }) {
    const shown = ai.providers.filter((p) => all || !p.reason), group = (mode, title) => { const list = shown.filter((p) => p.mode === mode); return list.length > 0 && html`<optgroup label="${title}">${list.map((p) => html`<option value="${p.key}" ${p.key === now?.key && html`selected`} ${p.reason && html`disabled`}>${p.label}${p.reason && ` (${p.reason})`}</option>`)}</optgroup>`; };
    return html`<div class="inline"><label class="grow">${label}<select name="route" ${(all || !now?.key) && html`required`} data-route-select>${!now?.key && html`<option value="" disabled selected>Pick a provider</option>`}${group('subscription', 'Subscription')}${group('api', 'API key or own server')}</select></label>
<button class="link" formmethod="get" ${exact ? html`name="exact" value="1"` : html`formaction="/settings"`} formnovalidate data-route-load>${load}</button></div>`;
  }
  /** The models added in Settings for one API, as they are saved and not as the list above has them: one that the limit leaves no room for can still be removed. What is built in or in .env by now is theirs. fits: is it on offer? */
  const removable = ({ mode, provider, models }) => (mode !== 'api' ? [] : ai.savedApiModels(provider).map((id) => ({ id, source: models.find((m) => m.id === id)?.source })).filter((m) => !m.source || m.source === 'settings').map(({ id, source }) => ({ id, fits: !!source })));
  /** What app.js needs to know to fit the lists above to each other. Nothing in here is secret. */
  const forScript = (routes, more = () => ({})) => JSON.stringify(routes.map((r) => ({ key: r.key, label: r.label, note: billing(r), planModel: r.planModel, planEffort: r.planEffort, scoutModel: r.scoutModel, scoutEffort: r.scoutEffort, models: r.models, ...more(r) })));
  const dollars = (name, label, value) => html`<label>${label} (${currency})<input type="number" name="${name}" min="1" max="100000" step="1" inputmode="numeric" value="${value ?? ''}"></label>`;
  const removed = (what, rows, line) => rows.length > 0 && html`<details><summary>Removed ${what} (${rows.length})</summary><ul class="plain">${rows.map(line)}</ul></details>`;
  const occasionSelect = (rows, { withPerson = false } = {}) => html`<label>Occasion<select name="occasion_id" ${withPerson && html`data-occasions`}><option value="">Any time</option>${rows.map(({ o, when }) => html`<option value="${o.id}" data-person="${o.person_id}">${withPerson && `${o.person_name}: `}${occName(o)}${when && `, ${pretty(when)}`}</option>`)}</select></label>`;
  const bar = (spent, max, label) => (max ? html`<div class="bar ${spent > max ? 'over' : ''}"><progress max="${max}" value="${Math.min(spent, max)}" aria-label="${label}"></progress><span class="data">${cash(spent)} of ${cash(max)}</span></div>` : spent > 0 && html`<p class="data">${cash(spent)} spent</p>`);

  /** searching: the route that a search is about to use. While the one from Settings is paused, a search can still go to another one that is picked for it. */
  function aiNote(searching) {
    const { state, error } = ai.status, can = searching && canSearch(), route = searching ?? ai.status;
    if (state !== 'ready' && !(can && route.state === 'ready')) return html`<div class="note"><strong>${can ? 'Your default AI is paused' : state === 'unavailable' ? 'AI is paused' : 'AI is not set up yet'}</strong><p>${error || NOT_CONFIGURED} ${can ? 'For this search you can pick another provider below.' : 'Clues, links, prices, the tracker and the calendar all work without it.'}</p></div>`;
    return route.key && !route.web && html`<div class="note"><strong>Brainstorm only</strong><p>${route.planModel} on your own server cannot browse the web, so it suggests from memory. Any link it gives is still checked against the shop's page.</p></div>`;
  }

  // --- pieces -----------------------------------------------------------------
  function occasionRow(r, { onPerson = false, runs = [] } = {}) {
    const { o, when, days } = r, run = runs.find((x) => x.occasion_id === o.id);
    const counts = [r.love && `${r.love} saved`, r.bought && `${r.bought} bought`, r.wrapped && `${r.wrapped} wrapped`].filter(Boolean);
    return html`<li class="surface-card occ"><div class="when"><span class="badge ${when ? urgency(days) : ''}">${when ? inDays(days) : 'No date'}</span><span class="data">${when ? pretty(when) : o.kind === 'birthday' ? 'Add their birthday' : 'Already passed'}</span></div>
<div class="what"><strong>${onPerson ? occName(o) : html`<a href="/person/${o.person_id}">${o.person_name}</a>`}</strong><span class="muted">${[!onPerson && occName(o), `${budget(r)}`, onPerson && o.notes].filter(Boolean).join(', ')}</span>
${bar(r.spent, (r.max ?? 0) * 100, `Spent for ${occName(o)}`)}${counts.length > 0 && html`<p class="counts">${counts.map((c) => html`<span>${c}</span>`)}</p>`}
${onPerson && html`<details><summary>Change</summary>${occasionForm(o.person_id, o)}${post(`/occasion/${o.id}/archive`, 'Remove this occasion', { cls: 'link danger' })}</details>`}</div>
<div class="do">${run ? html`<a class="btn ${run.status === 'review' ? 'primary' : ''}" href="/run/${run.id}">${run.status === 'review' ? 'Review angles' : 'Searching now'}</a>` : html`<a class="btn ${days != null && days <= 45 ? 'primary' : ''}" href="/search/${o.id}">Find gifts</a>`}</div></li>`;
  }
  function occasionForm(personId, o) {
    const free = !o || NEEDS_DATE.has(o.kind);
    return html`<form method="post" action="${o ? `/occasion/${o.id}/edit` : `/person/${personId}/occasion`}" class="stack"><div class="two">
${!o && html`<label>Occasion<select name="kind">${Object.entries(KINDS).map(([k, l]) => html`<option value="${k}">${l}${KIND_HINT[k] && ` (${KIND_HINT[k]})`}</option>`)}</select></label>`}
${(!o || o.kind === 'other') && field('label', 'Name', { hint: 'Only for Something else', value: o?.label, max: 80 })}
${free && field('date', 'Date', { hint: 'For an anniversary or something else', type: 'date', value: o?.date })}
${dollars('budget_min', 'Lowest price', o?.budget_min)}${dollars('budget_max', 'Highest price', o?.budget_max)}</div>
${free && html`<label class="check"><input type="checkbox" name="yearly" ${(!o || o.yearly) && html`checked`}>Every year</label>`}
${field('notes', 'Notes', { value: o?.notes })}<button class="btn">${o ? 'Save' : 'Add occasion'}</button></form>`;
  }

  function priceLine(i) {
    if (i.price == null) return 'Price not found';
    const range = i.price_high && i.price_high !== i.price ? `${cash(i.price, i.currency)} to ${cash(i.price_high, i.currency)}` : cash(i.price, i.currency);
    return i.price_state === 'checked' ? range : `About ${range}`;
  }
  function moveBadge(i) {
    const way = priceMove(i); if (!way) return '';
    const top = i.prev_price === i.price; // only the dearest version moved
    return html`<p class="moved ${way}">Price ${way === 'down' ? 'dropped' : 'rose'} ${cash(top ? i.prev_price_high ?? i.prev_price : i.prev_price, i.currency)} to ${cash(top ? i.price_high : i.price, i.currency)} <span class="muted">${dayOf(i.price_changed_at)}</span></p>`;
  }
  /** occasionId: where More like this goes when the gift has no occasion of its own that is still there. */
  function ideaCard(i, occasionId = null) {
    const search = i.occasion_id && !i.occasion_archived ? i.occasion_id : occasionId;
    const to = (s, label, cls = 'btn') => MOVES[i.status].includes(s) && post(`/idea/${i.id}`, label, { cls, name: 'to', value: s });
    const have = BOUGHT.includes(i.status);
    const tags = [i.confirmed ? ['Verified', 'ok'] : ['Confirm before buying', 'warn'], { in: ['In stock', 'ok'], later: ['Made to order or preorder', ''], out: ['Sold out', 'warn'] }[i.stock],
      i.shipping != null && [i.shipping === 0 ? 'Free shipping' : `${cash(i.shipping, i.currency)} shipping`, ''], i.arrival === 'yes' ? ['Likely in time', 'ok'] : i.arrival === 'no' ? ['May arrive late', 'warn'] : null, i.source === 'manual' && ['Added by you', '']].filter(Boolean);
    return html`<li class="surface-card idea ${i.status}" id="i${i.id}">${i.image ? html`<img src="${i.image}" alt="" loading="lazy" referrerpolicy="no-referrer">` : html`<div class="noimg" aria-hidden="true"></div>`}
<div class="body">${i.person_name && html`<p class="for"><a href="/person/${i.person_id}">${i.person_name}</a>${i.kind && `, ${occName(i)}`}</p>`}
<h3>${i.url ? html`<a href="${i.url}" target="_blank" rel="noopener noreferrer">${i.title}</a>` : i.title}</h3>
<p class="price"><strong class="data">${priceLine(i)}</strong> <span class="muted">${i.shop}</span></p>${moveBadge(i)}
${!have && tags.length > 0 && html`<p class="tags">${tags.map(([t, c]) => html`<span class="tag ${c}">${t}</span>`)}</p>`}
${i.why && html`<p>${i.why}</p>`}${i.unusual && html`<p class="muted">${i.unusual}</p>`}${i.watch_out && html`<p class="watch">Check first: ${i.watch_out}</p>`}
${!have && (i.price_note || i.arrival_note) && html`<p class="fine">${[i.price_note && `Price: ${i.price_note}.`, i.arrival_note && `Delivery: ${i.arrival_note}`].filter(Boolean).join(' ')}</p>`}
${have && html`<form method="post" action="/idea/${i.id}/details" class="inline"><label>Paid (${i.currency})<input name="paid" inputmode="decimal" maxlength="12" value="${i.paid_cents == null ? '' : (i.paid_cents / 100).toFixed(2)}" placeholder="${i.bought_price == null ? '' : (i.bought_price / 100).toFixed(2)}"></label><label>Hiding spot or note<input name="storage" maxlength="200" value="${i.storage_note}"></label><button class="btn">Save</button></form>`}
<div class="actions">${i.status !== 'new' && html`<span class="state">${STATE[i.status]}${i.reason && `: ${i.reason}`}</span>`}
${to('love', have ? 'Back to saved' : 'Save', have ? 'link' : 'btn')}${i.status === 'wrapped' ? to('bought', 'Unwrap', 'link') : to('bought', 'Bought it')}${to('wrapped', i.status === 'bought' ? 'Wrapped it' : 'Bought and wrapped', i.status === 'bought' ? 'btn' : 'link')}
${MOVES[i.status].includes('no') && html`<details class="no"><summary>Not for them</summary><form method="post" action="/idea/${i.id}" class="chips" aria-label="Rule it out with one tap"><input type="hidden" name="to" value="no">${REJECTS.map((r) => html`<button class="chip" name="reason" value="${r}">${r}</button>`)}</form>
<form method="post" action="/idea/${i.id}" class="stack"><input type="hidden" name="to" value="no">${field('reason', 'Or in your own words. Optional, it teaches the next search', { max: 200 })}<button class="btn">Rule it out</button></form></details>`}
${search && i.status !== 'no' && html`<a href="/search/${search}?like=${i.id}">More like this</a>`}${i.url && i.status !== 'no' && post(`/idea/${i.id}/recheck`, 'Re-check price & stock', { slow: 'Checking the shop' })}${i.prev_status && post(`/idea/${i.id}`, 'Undo', { name: 'to', value: 'undo' })}</div>
<p class="fine">${i.url ? `Checked ${dayOf(i.checked_at)}` : ''}</p></div></li>`;
  }
  const cards = (list, occasionId) => html`<ul class="ideas">${list.map((i) => ideaCard(i, occasionId))}</ul>`;

  // --- pages ------------------------------------------------------------------
  const login = (err) => layout('Sign in', html`<section class="narrow surface-card"><h1>Sign in</h1>${err && html`<p class="err" role="alert">${err}</p>`}
<form method="post" action="/login" class="stack"><input type="text" name="username" value="gift-scout" autocomplete="username" hidden><label>Password<input type="password" name="password" required autofocus maxlength="200" autocomplete="current-password"></label><button class="btn primary">Sign in</button></form></section>`, { nav: false });
  const message = (title, text) => layout(title, html`<section class="narrow surface-card"><h1>${title}</h1><p>${text}</p><p><a class="btn" href="/">Back to Home</a></p></section>`);
  const setup = (title) => layout(title, html`<section class="narrow"><h1>${title}</h1>${aiNote()}<div class="actions"><a class="btn" href="/settings">Settings</a><a class="btn" href="/">Home</a></div></section>`);

  function home({ people, archived, upcoming: { rows, near }, clueCounts, runs, flash }) {
    const dated = rows.filter((r) => r.when);
    if (!people.length) return layout('Home', html`<section class="hero"><h1>Gifts they will actually love</h1><p class="lead">Keep what you know about your people in one private place: hints they drop, dates, sizes, budgets. ${ai.status.state === 'ready' ? 'Then let the scout find real gifts and check every price.' : 'Paste a link and the price is read for you.'}</p><p><a class="btn primary" href="/person/new">Add the first person</a></p></section>${aiNote()}
${removed('people', archived, (p) => html`<li>${p.name} ${post(`/person/${p.id}/restore`, 'Put back')}</li>`)}`, { path: '/', flash });
    return layout('Home', html`<h1 class="sr">Home</h1>
<section class="surface-card capture" aria-labelledby="drop"><h2 id="drop">Drop a clue</h2><form method="post" action="/clue" data-slow="Saving"><label>Who<select name="person_id" data-person-pick>${people.map((p) => html`<option value="${p.id}">${p.name}</option>`)}</select></label>
<label class="grow">A hint or a product link<input name="text" required maxlength="2000" autocomplete="off" placeholder="Mentioned cold hands on the bike, or https://"></label>${occasionSelect(dated, { withPerson: true })}<button class="btn primary">Save</button></form></section>
${near.count > 0 && html`<section class="surface-card horizon"><div class="head"><h2>Next ${HORIZON} days</h2><span class="data">${plural(near.count, 'occasion')}</span></div>${near.budget ? bar(near.spent, near.budget, `Spent on occasions in the next ${HORIZON} days`) : html`<p class="data">${cash(near.spent)} spent, no budgets set</p>`}
${near.budget > 0 && near.open > 0 && html`<p class="fine">${plural(near.open, 'occasion')} without a budget: counted in what is spent only.</p>`}</section>`}
<h2>Coming up</h2>${dated.length ? html`<ul class="list">${dated.map((r) => occasionRow(r, { runs }))}</ul>` : html`<p class="empty">No dates yet. Open a person to add an occasion.</p>`}
<div class="head"><h2>People</h2><a class="btn" href="/person/new">+ Add person</a></div>
<ul class="people">${people.map((p) => { const next = dated.find((r) => r.o.person_id === p.id), n = clueCounts.get(p.id) ?? 0; return html`<li><a class="surface-card" href="/person/${p.id}"><strong>${p.name}</strong><span class="muted">${about(p) || 'No details yet'}</span><span class="data">${next ? `${occName(next.o)} ${inDays(next.days).toLowerCase()}` : 'No date'}</span>${n > 0 && html`<span class="tag">${plural(n, 'clue')}</span>`}</a></li>`; })}</ul>
${removed('people', archived, (p) => html`<li>${p.name} ${post(`/person/${p.id}/restore`, 'Put back')}</li>`)}`, { path: '/', flash });
  }

  const occasionChecks = () => html`<fieldset><legend>Occasions</legend><div class="checks">${Object.entries(KINDS).filter(([k]) => !NEEDS_DATE.has(k)).map(([k, l]) => html`<label class="check"><input type="checkbox" name="occ_${k}" ${['christmas', 'birthday'].includes(k) && html`checked`}>${l}</label>`)}</div><small>Others can be added after saving.</small></fieldset>`;
  const newTabs = (mode) => html`<nav class="tabs" aria-label="How to add">${[['chat', 'Chat with AI'], ['form', 'Fill in a form']].map(([m, l]) => html`<a href="/person/new?mode=${m}" ${m === mode && html`aria-current="page"`}>${l}</a>`)}</nav>`;
  /** The quick start: a name is enough, the chat asks the rest. */
  const newChat = (v = {}, err = '') => layout('Add a person', html`<h1>Add a person</h1>${newTabs('chat')}${err && html`<p class="err" role="alert">${err}</p>`}
${ai.status.state !== 'ready' ? aiNote() : html`<p class="muted">A name is enough. The profiler asks a question or two at a time and fills in the rest. Names, contact details and birthdays are taken out before anything is sent.</p>
<form method="post" action="/person/new" class="stack surface-card"><input type="hidden" name="mode" value="chat"><div class="two">${field('name', 'Name', { value: v.name, max: 80, required: true })}${field('relation', 'Relationship', { hint: 'Optional', value: v.relation, max: 80 })}${field('birthday', 'Birthday', { hint: 'Optional, only the age is ever sent', type: 'date', value: v.birthday })}${dollars('budget_max', 'Usual budget', v.budget_max)}</div>${occasionChecks()}<button class="btn primary">Start the chat</button></form>`}`);

  function personForm(p = {}, err = '') {
    const isNew = !p.id;
    return layout(isNew ? 'Add a person' : `Edit ${p.name}`, html`<h1>${isNew ? 'Add a person' : `Edit ${p.name}`}</h1>${isNew && newTabs('form')}${err && html`<p class="err" role="alert">${err}</p>`}
<form method="post" action="${isNew ? '/person/new' : `/person/${p.id}/edit`}" class="stack surface-card">
<div class="two">${field('name', 'Name', { value: p.name, max: 80, required: true })}${field('relation', 'Relationship', { value: p.relation, max: 80 })}${field('birthday', 'Birthday', { type: 'date', value: p.birthday })}${field('age_note', 'Age or stage', { hint: 'Only if you skip the birthday', value: p.age_note, max: 80 })}</div>
${area('interests', 'Interests and hobbies', 'What they do with free time, and how deep they are into it', p.interests)}
${area('loves', 'Style and things they love', 'Brands they wear, colors, shows, foods, a gift that landed well', p.loves)}
${area('avoid', 'Never buy', 'Dislikes, banned categories, too much of already', p.avoid)}
<div class="two">${field('sizes', 'Sizes', { hint: 'Shirt, shoe, ring', value: p.sizes, max: 2000 })}${field('allergies', 'Allergies or limits', { hint: 'Treated as absolute', value: p.allergies, max: 2000 })}${field('stores', 'Favorite shops or brands', { value: p.stores, max: 2000 })}${dollars('budget_max', 'Usual budget', p.budget_max)}</div>
${area('owns', 'Already has', 'So nothing gets suggested twice', p.owns)}${area('notes', 'Anything else', 'A habit, a running joke, something they mentioned once', p.notes)}
${isNew && occasionChecks()}<div class="actions"><button class="btn primary">Save</button><a class="btn" href="${isNew ? '/' : `/person/${p.id}`}">Cancel</a></div></form>`);
  }

  function person({ p, upcoming: { rows }, goneOccasions, clues, goneClues, ideas, past, gonePast, runs, open, flash }) {
    const of = (...s) => ideas.filter((i) => s.includes(i.status)), lane = (title, list) => list.length > 0 && html`<h3 class="lane">${title} <span class="data">${list.length}</span></h3>${cards(list, rows.find((r) => r.when)?.o.id)}`;
    return layout(p.name, html`<div class="head"><div><h1>${p.name}</h1><p class="muted">${[about(p), p.budget_max && `usually up to ${whole(p.budget_max)}`].filter(Boolean).join(', ')}</p></div>
<div class="actions"><a class="btn primary" href="/person/${p.id}/interview">Deepen with AI</a><a class="btn" href="/person/${p.id}/edit">Edit manually</a>${p.prev_json && post(`/person/${p.id}/undo`, 'Undo last edit')}</div></div>
${['interests', 'loves', 'avoid', 'sizes', 'allergies', 'stores', 'owns', 'notes'].some((k) => p[k]) ? html`<dl class="surface-card facts">${['interests', 'loves', 'avoid', 'sizes', 'allergies', 'stores', 'owns', 'notes'].filter((k) => p[k]).map((k) => html`<div class="${k}"><dt>${LABELS[k]}</dt><dd>${p[k]}</dd></div>`)}</dl>` : html`<p class="empty">Nothing on file yet. The more you add, the better the gifts.</p>`}

<h2 id="clues">Clues</h2><form method="post" action="/person/${p.id}/clue" class="inline" data-slow="Saving"><label class="grow">Something they said or looked at<input name="text" required maxlength="2000" autocomplete="off"></label><button class="btn">Add clue</button></form>
${clues.length > 0 && html`<ul class="plain">${clues.map((c) => html`<li><span>${c.text}${c.url && html` <a href="${c.url}" target="_blank" rel="noopener noreferrer">Open link</a>`} <span class="data">${dayOf(c.created_at)}</span></span>${post(`/clue/${c.id}/archive`, 'Remove')}</li>`)}</ul>`}
${removed('clues', goneClues, (c) => html`<li>${c.text} ${post(`/clue/${c.id}/restore`, 'Put back')}</li>`)}

<h2>Occasions</h2>${rows.length > 0 && html`<ul class="list">${rows.map((r) => occasionRow(r, { onPerson: true, runs: open }))}</ul>`}
<details ${!rows.length && html`open`}><summary>Add an occasion</summary>${occasionForm(p.id)}</details>
${removed('occasions', goneOccasions, (o) => html`<li>${occName(o)} ${post(`/occasion/${o.id}/restore`, 'Put back')}</li>`)}

<h2 id="gifts">Gifts</h2><details ${!of('love', 'bought', 'wrapped').length && html`open`}><summary>Add a gift idea</summary><form method="post" action="/person/${p.id}/idea" class="stack" data-slow="Reading the shop page"><p class="muted">Paste a link and the title, price and stock are read from the shop. Or type it in.</p>
${field('url', 'Product link', { type: 'url', max: 2000, placeholder: 'https://' })}<div class="two">${field('title', 'Title', { hint: 'Optional with a link', max: 160 })}${field('shop', 'Shop', { hint: 'Optional', max: 80 })}${field('price', `Price (${currency})`, { hint: 'Optional', max: 12 })}${occasionSelect(rows.filter((r) => r.when))}</div><button class="btn">Add gift idea</button></form></details>
${lane('Saved', of('love'))}${lane('Bought', of('bought'))}${lane('Wrapped', of('wrapped'))}
${of('no').length > 0 && html`<details><summary>Ruled out (${of('no').length})</summary>${cards(of('no'))}</details>`}

<h2 id="past">Past gifts</h2>${past.length > 0 && html`<ul class="plain">${past.map((g) => html`<li><span>${g.title} <span class="muted">${[g.occasion, g.year, g.verdict].filter(Boolean).join(', ')}</span>${g.paid_cents != null && html` <span class="data">${cash(g.paid_cents, g.currency ?? currency)}</span>`}</span>${post(`/past/${g.id}/archive`, 'Remove')}</li>`)}</ul>`}
<details><summary>Add a past gift</summary><form method="post" action="/person/${p.id}/past" class="stack"><div class="two">${field('title', 'Gift', { required: true, max: 200 })}${field('occasion', 'Occasion', { max: 80 })}${field('year', 'Year', { max: 20 })}${field('verdict', 'How it went', { hint: 'Loved it, never used it', max: 200 })}</div><button class="btn">Add</button></form></details>
${removed('past gifts', gonePast, (g) => html`<li>${g.title} ${post(`/past/${g.id}/restore`, 'Put back')}</li>`)}
${runs.length > 0 && html`<h2>Search history</h2><ul class="plain">${runs.map((r) => html`<li><a href="/run/${r.id}">${occName(r)}, ${dayOf(r.created_at)}</a> <span class="muted">${[VIBES[r.vibe]?.label, r.status === 'done' ? plural(r.n, 'idea') : RUN_STATE[r.status], r.steer && `"${r.steer}"`].filter(Boolean).join(', ')}</span></li>`)}</ul>`}
<div class="foot">${post(`/person/${p.id}/archive`, `Remove ${p.name} from the list`, { cls: 'link danger' })}</div>`, { flash });
  }

  /** The part of the chat page that changes with every answer. app.js swaps it in place. */
  function chat({ p, thread, opener, done = false, draft = '', err = '', next }) {
    const changes = lastChanges(p);
    return html`<ol class="talk" aria-live="polite">${(thread.length ? thread : [{ role: 'assistant', content: opener }]).map((m) => html`<li class="${m.role}"><span class="sr">${m.role === 'user' ? 'You' : 'Profiler'}:</span>${m.content}</li>`)}</ol>
${changes.length > 0 && html`<div class="updated"><details><summary><strong>Updated:</strong> ${changes.map((c) => c.label).join(', ')}</summary><dl>${changes.map((c) => html`<div><dt>${c.label}</dt><dd>${c.before && html`<del>${c.before}</del> `}<ins>${c.after || 'emptied'}</ins></dd></div>`)}</dl></details><form method="post" action="/person/${p.id}/undo"><input type="hidden" name="back" value="interview"><button class="link">Undo</button></form></div>`}
${err && html`<p class="err" role="alert">${err}</p>`}
${done && html`<div class="surface-card ready"><p><strong>That is a profile to work with.</strong></p><a class="btn primary" href="${next}">Looks great, find gifts</a></div>`}
<form method="post" action="/person/${p.id}/interview" class="say" data-chat><label class="grow"><span class="sr">Your answer</span><textarea name="message" rows="2" maxlength="1500" required placeholder="Type your answer">${draft}</textarea></label><button class="btn primary">Send</button></form>
<div class="actions">${!thread.length && html`<form method="post" action="/person/${p.id}/interview" data-chat><button class="link" name="message" value="${KICKOFF}">${KICKOFF}</button></form>`}${!done && html`<a href="${next}">Find gifts now</a>`}<a href="/person/${p.id}">See the profile</a>${thread.length > 0 && post(`/person/${p.id}/interview/reset`, 'Clear this chat')}</div>`;
  }
  const interview = (v) => layout(`Profile chat: ${v.p.name}`, html`<h1>${v.p.name}</h1><p class="muted">Answer in your own words. Names, contact details and dates are taken out before anything is sent, and every change can be undone.</p>${ai.status.state !== 'ready' ? html`${aiNote()}<div class="actions"><a class="btn" href="/person/${v.p.id}/edit">Edit manually</a></div>` : html`<section id="chat">${chat(v)}</section>`}`, { flash: v.flash });

  /** Provider and models for one search. */
  function searchModels(route) {
    const { status, ready } = ai, routes = openRoutes(), several = routes.length > 1 || (!ready && canSearch());
    if (!several && !(ready && status.models.some((m, i) => i || m.efforts.length))) return '';
    const changed = ['key', 'planModel', 'planEffort', 'scoutModel', 'scoutEffort'].some((k) => route[k] !== status[k]);
    return html`<details${(changed || !ready) && ' open'} data-routes="${forScript(routes)}" data-levels="${JSON.stringify(LEVELS)}"><summary>Model for this search</summary>${several && providerSelect('Provider', route, { load: 'Load models for this provider', exact: true })}
<p data-route-note aria-live="polite">${route.key && billing(route)}</p><div class="stack">${modelRows(route)}</div><p class="fine">${several ? 'For this search only.' : `On ${route.label}, for this search only.`} Settings has the ones used otherwise.</p></details>`;
  }
  /** route: with the models and efforts picked before a look at the preview, else those from Settings. */
  const search = ({ p, o, when, payload, vibe, tier, steer, route, exact }) => layout('Find gifts', html`<h1>Find gifts for ${p.name}</h1><p class="muted">${occName(o)}${when && `, ${pretty(when)} (${inDays(daysBetween(today(), when)).toLowerCase()})`}, ${budget(budgetOf(o, p))}.</p>${aiNote(route)}
<form method="post" action="/search/${o.id}" class="stack"><fieldset class="vibes"><legend>What kind of gift?</legend>${Object.entries(VIBES).map(([k, v]) => html`<label class="vibe"><input type="radio" name="vibe" value="${k}" ${k === vibe && html`checked`}><span><strong>${v.label}</strong><small>${v.hint}</small></span></label>`)}</fieldset>
<fieldset class="vibes"><legend>How big a gift?</legend>${Object.entries(TIERS).map(([k, v]) => html`<label class="vibe"><input type="radio" name="tier" value="${k}" ${k === tier && html`checked`}><span><strong>${v.label}</strong><small>${v.hint}</small></span></label>`)}</fieldset>
${field('steer', 'Anything to aim for this time?', { hint: 'Optional. For example: something to do together, or nothing that plugs in.', value: steer })}
${searchModels(route)}
<div class="actions"><button class="btn primary" name="action" value="plan" ${!canSearch() && html`disabled`}>Plan 4 angles first</button><button class="btn" name="action" value="run" ${!canSearch() && html`disabled`}>Find gifts now</button><button class="link" formmethod="get" formnovalidate name="exact" value="1">Show exactly what will be sent</button></div>
<p class="fine">Plan 4 angles first shows you where the scout wants to look, so you can change it before it searches. Find gifts now goes straight through.</p></form>
<details ${exact && html`open`}><summary>What the AI will see</summary><p class="muted">${exact ? 'With your choices above, this is the whole text about them that gets sent.' : 'This gets sent, plus your choices above.'} Names on your list are taken out, and so are the links, emails, phone numbers, addresses and dates it recognizes. Glance over it: anything still identifying here will be sent.</p><pre>${JSON.stringify(payload, null, 1)}</pre></details>
<p><a href="/person/${p.id}">Back to ${p.name}</a></p>`);

  const lines = (run) => run.log.trim().split('\n').filter(Boolean);
  /** draft: what was in the form when it was refused, so that nothing has to be typed twice. */
  function review(r, draft, err) {
    const angles = draft ?? JSON.parse(r.plan_angles_json).map((a) => ({ ...a, use: true }));
    return html`<section class="surface-card review"><h2>Review angles</h2><p class="muted">These are the directions the scout will search, one search each. Change anything, or untick what does not fit. Names, links and contact details are taken out again before anything is sent.</p>${err && html`<p class="err" role="alert">${err}</p>`}
<form method="post" action="/run/${r.id}/scout" class="stack">${[0, 1, 2, 3].map((n) => { const a = angles[n] ?? { use: true }; return html`<fieldset class="stack"><legend>Angle ${n + 1}</legend><label class="check"><input type="checkbox" name="use_${n}" ${a.use && html`checked`}>Search this one</label>
${field(`name_${n}`, 'Name', { value: a.name, max: 80 })}${area(`look_for_${n}`, 'What to look for', angles[n] ? 'The kind of thing' : 'An empty angle is skipped', a.look_for, 1000)}${field(`where_${n}`, 'Where to look', { hint: 'Kinds of shops or makers. Optional.', value: a.where, max: 1000 })}</fieldset>`; })}<button class="btn primary">Scout these angles</button></form>
${post(`/run/${r.id}/stop`, 'Stop', { cls: 'btn' })}</section>`;
  }
  function run({ run: r, p, o, ideas, flash, draft, err }) {
    const busy = BUSY.includes(r.status), inReview = r.status === 'review', live = !o.archived && !p.archived ? o.id : null, log = lines(r), angles = JSON.parse(r.angles_json), sure = ideas.filter((i) => i.confirmed), maybe = ideas.filter((i) => !i.confirmed);
    const logList = html`<ul class="log" data-log>${log.map((l) => html`<li>${l}</li>`)}</ul>`;
    return layout(`Gifts for ${p.name}`, html`<h1>Gifts for ${p.name}</h1><p class="muted">${[occName(o), r.occasion_date && pretty(r.occasion_date), VIBES[r.vibe]?.label, r.tier !== 'any' && TIERS[r.tier]?.label, budget(budgetOf(o, p)), r.steer && `"${r.steer}"`].filter(Boolean).join(', ')}</p>
${busy && html`<section class="surface-card busy" data-run="${r.id}"><p role="status"><strong data-status>${RUN_STATE[r.status]}</strong></p><p class="muted">You can leave this page and come back. A search usually takes a few minutes.</p>
<ul class="angles" data-angles>${angles.map((a) => html`<li class="${a.state}"><strong>${a.name}</strong><span class="data">${a.state === 'done' ? `${a.found} found` : a.state}</span></li>`)}</ul>${logList}${post(`/run/${r.id}/stop`, 'Stop', { cls: 'btn' })}</section>`}
${inReview && review(r, draft, err)}
${r.status === 'failed' && html`<p class="err" role="alert">The search did not finish. ${r.error}</p>`}${r.status === 'stopped' && html`<p class="empty">You stopped this search.</p>`}
${r.status === 'done' && !ideas.length && html`<p class="empty">Nothing passed the checks. Try another kind of gift, a hint, or a wider budget.</p>`}
${sure.length > 0 && html`<h2>Price and stock verified</h2><p class="muted">Read from the shop's own page and inside your budget. Tax is extra, and so is shipping unless it is listed.</p>${cards(sure, live)}`}
${maybe.length > 0 && html`<h2>Confirm before buying</h2><p class="muted">The price, stock or arrival could not be confirmed, so these may not fit the budget.</p>${cards(maybe, live)}`}
${!busy && html`<div class="actions">${!inReview && html`<a class="btn" href="/search/${o.id}">Search again</a>`}<a class="btn" href="/person/${p.id}">Back to ${p.name}</a></div>${log.length > 0 && html`<details><summary>What the search did</summary>${logList}<p class="data">${r.provider} ${r.model.split(', ').map((m) => (ai.isKey(m) ? '[hidden]' : m)).join(', ')}</p></details>`}
${r.outbound_json && html`<details><summary>What the AI was told</summary><pre>${r.outbound_json}</pre></details>`}`}`, { refresh: busy, flash });
  }
  /** For the polling script: the same facts, no gift titles and no names. */
  const runStatus = (r, ideas) => ({ id: r.id, status: r.status, label: RUN_STATE[r.status], angles: JSON.parse(r.angles_json), log: lines(r), error: r.error, ideas });

  const FILTERS = { '': ['All active', ['love', 'bought', 'wrapped']], saved: ['Saved', ['love']], bought: ['Bought', ['bought']], wrapped: ['Wrapped', ['wrapped']] };
  function saved({ ideas, show, flash }) {
    const key = Object.hasOwn(FILTERS, show) ? show : '', list = ideas.filter((i) => FILTERS[key][1].includes(i.status));
    const have = ideas.filter((i) => BOUGHT.includes(i.status) && i.currency === currency), spent = have.reduce((s, i) => s + spentOn(i), 0);
    return layout('Gift tracker', html`<h1>Gift tracker</h1><div class="surface-card totals"><div><span class="data big">${cash(spent)}</span><span class="muted">spent on ${plural(have.length, 'gift')}</span></div><div><span class="data big">${ideas.filter((i) => i.status === 'bought').length}</span><span class="muted">still to wrap</span></div><div><span class="data big">${ideas.filter((i) => i.status === 'love').length}</span><span class="muted">saved</span></div></div>
<nav class="tabs" aria-label="Show">${Object.entries(FILTERS).map(([k, [l, s]]) => html`<a href="/saved${k && `?show=${k}`}" ${k === key && html`aria-current="page"`}>${l} <span class="data">${ideas.filter((i) => s.includes(i.status)).length}</span></a>`)}</nav>
${list.length ? cards(list) : html`<p class="empty">Nothing here yet. Save a gift from a search, or paste a link on Home.</p>`}`, { path: '/saved', flash });
  }

  const BADGE = { disabled: ['Off (optional)', ''], invalid: ['Needs a fix', 'warn'], unavailable: ['Pick a provider', 'warn'], ready: ['Configured', 'ok'] };
  const API_BADGE = { configured: ['Configured', 'ok'], excluded: ['Excluded', ''], invalid: ['Needs a fix', 'warn'], not_set: ['Not set', ''] };
  const badge = ([text, cls]) => html`<span class="badge ${cls}">${text}</span>`;
  /** Every CLI there is, whether it is connected, and a switch for it. One that is not connected can be turned off, not on. */
  const aiSubs = () => html`<div class="head"><h3 id="subs">Connected subscription CLIs</h3><form method="post" action="/settings/ai-refresh" data-slow="Checking"><button class="btn small"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.3-4L3 10M3 4v6h6M4 13a8 8 0 0 0 14.3 4L21 14M21 20v-6h-6"/></svg><span data-text>Refresh</span></button></form></div>
<ul class="surface-raised rows">${ai.subscriptions.map(({ provider, label, on, connected, error }) => html`<li><form method="post" action="/settings/ai-subs" class="row" data-slow=""><input type="hidden" name="provider" value="${provider}"><span class="who"><strong class="${!connected && !on ? 'faint' : ''}">${label}</strong> ${badge(connected ? ['Connected', 'ok'] : ['Not connected', on ? 'warn' : ''])}</span><span class="onoff" aria-hidden="true">${on ? 'On' : 'Off'}</span>
<button class="switch" role="switch" aria-checked="${on ? 'true' : 'false'}" aria-label="Use ${label}" ${error && html`aria-describedby="why-${provider}"`} name="enabled" value="${on ? '0' : '1'}" ${!on && !connected && html`disabled`}></button></form>${error && html`<p class="fine" id="why-${provider}">${error}</p>`}</li>`)}</ul>
<p class="fine">Off until you turn one on here or name it in <code>.env</code>. What you set here counts, whatever <code>.env</code> says. Checking only asks each program who is signed in, never the AI. A subscription never falls back to an API key or to another CLI.</p>`;
  /** What .env has for each API. Never the key itself. */
  const aiApis = () => html`<h3>API keys &amp; local servers</h3><ul class="surface-raised rows">${ai.providers.filter((p) => p.mode === 'api').map(({ label, state, note }) => html`<li><span class="who"><strong class="${state === 'configured' ? '' : 'faint'}">${label}</strong> ${badge(API_BADGE[state])}</span>${note && html`<p class="fine">${note}</p>`}</li>`)}</ul>
<p class="fine">These come from <code>.env</code>. Restart Gift Scout after a change. Their connection is not tested here, and a key is never shown.</p>`;
  /** One form for everything: who runs the AI, and a model with its effort for each kind of work. Nothing is picked while no provider is, because the provider decides who pays. pick: see settingsPage. */
  function aiForm(pick) {
    const open = openRoutes(), now = pick ?? (ai.status.key ? ai.status : null); // also while only its model is missing
    return html`<form method="post" action="/settings/ai" class="stack" data-slow="Saving" data-routes="${forScript(open, (r) => ({ removable: removable(r) }))}" data-levels="${JSON.stringify(LEVELS)}"><input type="hidden" name="models_for" value="${now?.key ?? ''}">${providerSelect('Active provider', now, { all: true, load: 'Show its models' })}
${!open.length && html`<p>None can be picked yet. Turn on a connected subscription CLI, or set up an API provider.</p>`}<p data-route-note aria-live="polite">${now && billing(now)}</p>
<div class="stack" data-route-models ${!now && html`hidden`}>${modelRows(now)}</div>
<div class="actions"><button class="btn primary" data-route-save ${!open.length && html`disabled`}>Save</button></div></form>
<p class="fine">Planning also chooses the gifts and runs the profile chat. What you save counts from the next chat turn or search on. A search that is running, waiting or in review finishes on what it started with, unless you turn that off or remove its model. More effort takes longer and uses more of your plan or budget. Models for an API can be added under Custom API models when it is the active provider above, or in <code>.env</code>. For a subscription CLI, set <code>AGY_MODELS</code>, <code>CLAUDE_MODELS</code> or <code>CODEX_MODELS</code> in <code>.env</code>.</p>
${customModels(open, now)}`;
  }
  /** Models added by their ID, for the API that the form above shows. Forms of their own, one block for each API: app.js shows the one that goes with the list, and without scripts it is the one the page was loaded with. */
  const customModels = (open, now) => html`<div id="models">${open.filter((r) => r.mode === 'api').map((r) => { const { key, provider, label } = r, added = removable(r), own = html`<input type="hidden" name="provider" value="${provider}">`; return html`<section data-models-of="${key}" aria-label="Custom API models for ${label}" ${key !== now?.key && html`hidden`}><h3>Custom API models</h3>
<form method="post" action="/settings/ai-models" class="inline" data-slow="Adding">${own}<input type="hidden" name="action" value="add"><label class="grow">Add a model by its ID<input name="model" required maxlength="120" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="${MODEL_ID[provider]}"></label><button class="btn">Add</button></form>
${added.length > 0 && html`<ul class="surface-raised rows">${added.map((m) => html`<li><form method="post" action="/settings/ai-models" class="row">${own}<input type="hidden" name="action" value="remove"><input type="hidden" name="model" value="${m.id}"><span class="who data">${m.id}</span><button class="link danger" aria-label="Remove ${m.id}">Remove</button></form>${!m.fits && html`<p class="fine">Currently unavailable: the ${ai.maxModels}-model limit is full.</p>`}</li>`)}</ul>`}
<p class="fine">For ${label}. Whether it has that model is only known once it is asked. A model without a known price counts at a high estimate under <code>MONTHLY_BUDGET_USD</code>: a guard on this computer, not your bill.${provider === 'openai-compatible' ? html` If your server is free, <code>MONTHLY_BUDGET_USD=0</code> turns the guard off.` : ''} An unknown model starts at Provider default${provider === 'openai-compatible' ? html`; the other efforts only work if your server knows them. <code>${effortsSetting(provider)}</code> in <code>.env</code> can say which.` : html`, and has no other effort unless <code>${effortsSetting(provider)}</code> in <code>.env</code> names them.`}</p></section>`; })}</div>`;
  const aiState = ({ state, error }) => (state === 'disabled' ? html`<p><strong>AI is not set up yet.</strong> Clues, links, prices, the tracker and the calendar all work without it. To plan and search with AI, turn on a connected subscription below, or set up your own API key or a local server such as Ollama.</p>`
    : state !== 'ready' && html`<p class="watch" role="alert"><strong>${state === 'invalid' ? 'AI is off until this is corrected.' : 'AI is paused.'}</strong> ${error}</p>`);

  const settings = ({ used, feedUrl, signOut, flash, pick, err }) => layout('Settings', html`<h1>Settings</h1>${err && html`<p class="err" role="alert">${err}</p>`}
<section class="surface-card ai" id="ai" aria-labelledby="ai-title"><div class="head"><h2 id="ai-title">AI provider</h2>${badge(ai.status.key && !ai.ready ? ['Pick a model', 'warn'] : BADGE[ai.status.state])}</div>${aiState(ai.status)}${aiSubs()}${aiApis()}${aiForm(pick)}</section>
<section class="surface-card"><h2>Estimated this month</h2>${config.monthlyBudgetUsd > 0 ? html`<div class="bar"><progress max="${config.monthlyBudgetUsd}" value="${Math.min(used, config.monthlyBudgetUsd)}" aria-label="Estimated AI spend this month"></progress><span class="data">$${used.toFixed(2)} of $${config.monthlyBudgetUsd}</span></div>` : html`<p class="data">$${used.toFixed(2)}, no limit set</p>`}
<p class="fine">A careful estimate made on this computer from public prices of ${AS_OF}, not a bill. It stops new API calls at <code>MONTHLY_BUDGET_USD</code>. Set a hard limit with your provider too.${ai.routes.some((r) => r.mode === 'subscription') && ' What runs on your subscription is not counted here.'}</p></section>
<section class="surface-card"><h2>Calendar feed</h2><p>Subscribe to this link in Apple Calendar, Google Calendar or Outlook to see every occasion, with reminders 14 and 3 days before. It never mentions a gift.</p><label>Private link<input readonly value="${feedUrl}" data-copy></label>
<p class="fine">Anyone with this link can read names and dates, so keep it to yourself. A new link stops the old one at once.</p>${post('/settings/calendar-token', 'Rotate calendar token', { cls: 'btn' })}</section>
<section class="surface-card"><h2>This server</h2><dl class="facts"><div><dt>Currency</dt><dd class="data">${currency}</dd></div><div><dt>Shops must ship to</dt><dd class="data">${country}</dd></div><div><dt>Time zone</dt><dd class="data">${config.tz}</dd></div><div><dt>Automatic searches</dt><dd>${config.cronSecret ? `On when your scheduler calls /api/cron/upcoming, for occasions within ${config.autoScoutDays} days` : 'Off. Set CRON_SECRET in .env to use them.'}</dd></div></dl><p class="fine">These come from .env. Restart Gift Scout after a change.</p></section>
${signOut && post('/logout', 'Sign out', { cls: 'btn' })}`, { path: '/settings', flash });

  return { login, message, setup, home, newChat, personForm, person, chat, interview, search, run, runStatus, saved, settings };
}
