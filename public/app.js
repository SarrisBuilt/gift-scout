// Smooths what already works without it. Loaded in the head so the chosen theme is set before anything is drawn.
const root = document.documentElement;
const paint = (theme) => {
  root.dataset.theme = theme; document.querySelector('meta[name=theme-color]')?.setAttribute('content', theme === 'light' ? '#fcfcfe' : '#0a0a0d');
  document.querySelector('[data-theme-toggle]')?.setAttribute('aria-label', `Switch to ${theme === 'light' ? 'dark' : 'light'} theme`);
};
let saved = null; try { saved = localStorage.getItem('theme'); } catch { /* storage is blocked */ }
paint(saved === 'light' ? 'light' : 'dark');

document.addEventListener('DOMContentLoaded', () => {
  const toggle = document.querySelector('[data-theme-toggle]');
  if (toggle) {
    toggle.hidden = false; paint(root.dataset.theme);
    toggle.addEventListener('click', () => { const next = root.dataset.theme === 'light' ? 'dark' : 'light'; paint(next); try { localStorage.setItem('theme', next); } catch { /* only for this page then */ } });
  }

  // Only the chosen person's occasions.
  const who = document.querySelector('[data-person-pick]'), occasions = document.querySelector('[data-occasions]');
  if (who && occasions) {
    const every = [...occasions.options];
    const fit = () => { occasions.replaceChildren(...every.filter((o) => !o.value || o.dataset.person === who.value)); occasions.value = ''; };
    who.addEventListener('change', fit); fit();
  }

  // Provider, model and effort go together: another provider brings its models and who pays for them at once, instead of the button that loads the page again, and another model its efforts.
  for (const box of document.querySelectorAll('[data-routes]')) {
    const routes = JSON.parse(box.dataset.routes), levelNames = JSON.parse(box.dataset.levels), route = box.querySelector('[data-route-select]'), list = (name) => box.querySelector(`select[name="${name}"]`), part = (name) => box.querySelector(`[data-route-${name}]`);
    const owner = box.querySelector('input[name="models_for"]'); let shown = route ? [...route.options].find((o) => o.defaultSelected)?.value : routes[0]?.key;
    const effort = (kind, r, wanted) => {
      const el = list(`${kind}_effort`), m = r.models.find((x) => x.id === list(`${kind}_model`).value), levels = m?.efforts ?? [], now = [wanted, el.value, m?.defaultEffort].find((e) => levels.includes(e));
      el.replaceChildren(...levels.map((e) => new Option(levelNames[e] ?? e, e, e === now, e === now))); el.disabled = !levels.length; el.closest('label').hidden = levels.length < 2;
    };
    const fit = () => {
      if (route) for (const el of document.querySelectorAll('[data-models-of]')) el.hidden = el.dataset.modelsOf !== route.value;
      const r = route ? routes.find((x) => x.key === route.value) : routes[0]; if (part('save')) part('save').disabled = !r; if (!r) return;
      const other = r.key !== shown; shown = r.key; if (owner) owner.value = r.key;
      if (part('note')) part('note').textContent = r.note; if (part('models')) part('models').hidden = false;
      for (const kind of ['plan', 'scout']) {
        const models = list(`${kind}_model`); models.disabled = false;
        if (other) models.replaceChildren(...(r[`${kind}Model`] ? [] : [Object.assign(new Option('Pick a model', '', true, true), { disabled: true })]), ...r.models.map((m) => new Option(m.label, m.id, m.id === r[`${kind}Model`], m.id === r[`${kind}Model`])));
        effort(kind, r, other ? r[`${kind}Effort`] : undefined);
      }
    };
    part('load')?.remove(); // not just hidden: Enter in a field would still press it
    box.addEventListener('change', fit); fit(); addEventListener('pageshow', fit); // going back to this page, the browser puts the provider back but not the models that go with it
  }

  document.querySelector('[data-copy]')?.addEventListener('focus', (e) => e.target.select());

  // Reading a shop page, or asking a program who is signed in, can take a while: say so, and take the button away so it is not sent twice. A switch has no words of its own to change.
  document.addEventListener('submit', (e) => {
    const { slow } = e.target.dataset, button = e.submitter ?? e.target.querySelector('button');
    if (slow === undefined || !button) return;
    const words = button.querySelector('[data-text]') ?? button;
    setTimeout(() => { button.dataset.label = words.textContent; if (slow) words.textContent = `${slow}...`; button.disabled = true; button.ariaBusy = 'true'; });
  });
  // Back from the browser's cache: the button works again.
  addEventListener('pageshow', (e) => { if (e.persisted) for (const b of document.querySelectorAll('button[data-label]')) { if (b.dataset.label) (b.querySelector('[data-text]') ?? b).textContent = b.dataset.label; b.disabled = false; b.ariaBusy = null; } });

  chat(document.getElementById('chat'));
  watch(document.querySelector('[data-run]'));
});

/** The profile chat, without a page load per answer. The server sends the new panel, already escaped. */
function chat(box) {
  if (!box) return;
  const end = () => box.querySelector('.talk')?.lastElementChild?.scrollIntoView({ block: 'nearest' });
  const bubble = (cls, text) => { const li = document.createElement('li'); li.className = cls; li.textContent = text; box.querySelector('.talk').append(li); end(); return li; };
  box.addEventListener('keydown', (e) => { if (e.target.name === 'message' && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); e.target.form.requestSubmit(); } });
  box.addEventListener('submit', async (e) => {
    const form = e.target;
    if (!('chat' in form.dataset)) return;
    e.preventDefault();
    const text = new FormData(form, e.submitter).get('message')?.trim();
    if (!text || box.ariaBusy === 'true') return;
    box.ariaBusy = 'true'; box.querySelector('.err')?.remove();
    const area = box.querySelector('textarea'), draft = area.value; area.value = '';
    const mine = bubble('user', text), wait = bubble('assistant wait', 'Thinking');
    try {
      const res = await fetch(form.action, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ message: text }) });
      if (res.status === 401) return location.reload();
      const reply = await res.json();
      if (!res.ok) throw new Error(reply.error);
      box.innerHTML = reply.html; end(); box.querySelector('textarea')?.focus({ preventScroll: true });
    } catch (err) {
      mine.remove(); wait.remove(); area.value = draft || (form.querySelector('textarea') ? text : '');
      const p = document.createElement('p'); p.className = 'err'; p.role = 'alert';
      p.textContent = err instanceof TypeError || err instanceof SyntaxError ? 'The server could not be reached. Your answer is still in the box.' : err.message;
      box.querySelector('.say').before(p); area.focus();
    } finally { box.ariaBusy = 'false'; }
  });
}

/** A search at work: new angles and log lines appear in place. Once it needs the buyer or has ended, the page is loaded again. */
function watch(box) {
  if (!box) return;
  const log = box.querySelector('[data-log]'), angles = box.querySelector('[data-angles]'), status = box.querySelector('[data-status]');
  const item = (text) => { const li = document.createElement('li'); li.textContent = text; return li; };
  // One missed answer is nothing to worry about. From the second in a row on it is said, until one comes through again.
  let missed = 0; const lost = document.createElement('p'); lost.className = 'note'; lost.role = 'alert'; lost.textContent = 'Connection lost. Retrying...';
  const tick = async () => {
    try {
      const res = await fetch(`/api/run/${box.dataset.run}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
      if (res.status === 401) return location.reload();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const run = await res.json(); missed = 0; lost.remove();
      if (!['queued', 'planning', 'queued_scout', 'running'].includes(run.status)) return location.reload();
      if (status.textContent !== run.label) status.textContent = run.label;
      for (const line of run.log.slice(log.children.length)) log.append(item(line));
      run.angles.forEach((a, i) => {
        let li = angles.children[i];
        if (!li) { li = document.createElement('li'); li.append(document.createElement('strong'), document.createElement('span')); li.lastChild.className = 'data'; angles.append(li); }
        const now = a.state === 'done' ? `${a.found} found` : a.state;
        if (li.className !== a.state) li.className = a.state;
        if (li.firstElementChild.textContent !== a.name) li.firstElementChild.textContent = a.name;
        if (li.lastElementChild.textContent !== now) li.lastElementChild.textContent = now;
      });
    } catch { if (++missed === 2) box.prepend(lost); }
    setTimeout(tick, 2500);
  };
  setTimeout(tick, 2500);
}
