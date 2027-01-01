const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/* Gift budget and privacy demo */

// Made-up people, clues and prices. Nothing here leaves the page.
// In a clue, {what you typed|what an AI would get instead} marks a private detail,
// with the same replacements that src/privacy.mjs makes for these texts.
const PEOPLE = {
  alex: {
    name: 'Alex',
    sent: { relation: 'Partner', age: '34 years old', interests: 'Cycling to work, pour-over coffee', sizes: 'Gloves M' },
    birthdayIn: 18,
    clues: [
      'Came home with cold hands. {Alex|them} needs new gloves.',
      'Ask {Jordan|them} ({jordan@example.com|[email]}) which grinder to get.',
      'Ship it to {18 Maple Street|[address]} by {March 14|[date]}.',
    ],
    gifts: [['Walnut pour-over stand', 58], ['Merino-lined cycling gloves', 64]],
  },
  jordan: {
    name: 'Jordan',
    sent: { relation: 'Sibling', age: '29 years old', interests: 'Birdwatching, sketching' },
    birthdayIn: 41,
    clues: [
      '{Jordan|them} keeps borrowing my field guide.',
      'Liked this one: {https://shop.example/sketchbook|[link]}',
      'Party on {May 9|[date]}, call {212-555-0142|[phone]} about the cake.',
    ],
    gifts: [['Pocket field binoculars', 69], ['Waterproof sketchbook', 24]],
  },
  sam: {
    name: 'Sam',
    sent: { relation: 'Friend', age: '41 years old', interests: 'Sourdough, board games' },
    birthdayIn: 73,
    clues: [
      'Learning to bake sourdough with {Alex|them}.',
      'Moved to {7 Harbor Lane|[address]}, with a tiny kitchen.',
      'Said on {June 3|[date]}: no more scented candles.',
    ],
    gifts: [['End-grain maple bread board', 52], ['Two-player tile game', 28]],
  },
};
const OCCASIONS = { birthday: 'Birthday', christmas: 'Christmas' };
const CHRISTMAS_IN = 96;
const PRIVATE = /\{([^|}]+)\|([^}]+)\}/g;
const KINDS = { them: 'name', '[email]': 'email', '[phone]': 'phone number', '[address]': 'address', '[date]': 'date', '[link]': 'link' };

const state = { person: 'alex', occasion: 'birthday', budget: '100' };
// What is switched on for each person: every clue, and the first gift as bought.
const kept = Object.fromEntries(Object.keys(PEOPLE).map((id) => [id, { clues: [true, true, true], gifts: [true, false] }]));

const plan = $('#plan');
const planBar = $('.plan-bar');
const outbound = $('#outbound-text');
const demoStatus = $('#demo-status');

const daysLeft = ({ birthdayIn }) => (state.occasion === 'birthday' ? birthdayIn : CHRISTMAS_IN);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : word.endsWith('s') ? 'es' : 's'}`;

// The block about the recipient, in the order the app sends it. Fields without anything in them are left out here.
function payload(person, { clues, gifts }) {
  const titles = (bought) => person.gifts.filter((_, i) => gifts[i] === bought).map(([gift]) => ({ gift }));
  const all = {
    ...person.sent,
    recent_clues: person.clues.filter((_, i) => clues[i]).map((clue) => clue.replace(PRIVATE, '$2')),
    occasion: OCCASIONS[state.occasion],
    days_until_needed: daysLeft(person),
    budget: { max: Number(state.budget), min: null, currency: 'USD' },
    ships_to: 'US',
    gift_vibe: 'balanced',
    gift_tier: 'any',
    loved_ideas: titles(false),
    already_bought: titles(true),
    do_not_repeat: person.gifts.map(([gift]) => gift),
  };
  return Object.fromEntries(Object.entries(all).filter(([, value]) => !Array.isArray(value) || value.length));
}

// Redraws the exhibit and returns a one-line summary for screen readers.
function renderDemo() {
  const person = PEOPLE[state.person];
  const on = kept[state.person];
  const max = Number(state.budget);
  const spent = person.gifts.reduce((sum, [, price], i) => sum + (on.gifts[i] ? price : 0), 0);

  for (const key of Object.keys(state)) {
    for (const button of $$(`[data-${key}]`)) button.setAttribute('aria-pressed', button.dataset[key] === state[key]);
  }
  $$('[data-clue]').forEach((button, i) => {
    button.setAttribute('aria-pressed', on.clues[i]);
    $('.item-state', button).textContent = on.clues[i] ? 'kept' : 'removed';
    $('.item-name', button).innerHTML = person.clues[i].replace(PRIVATE, '<mark>$1</mark>');
  });
  $$('[data-gift]').forEach((button, i) => {
    const [title, price] = person.gifts[i];
    button.setAttribute('aria-pressed', on.gifts[i]);
    $('.item-state', button).textContent = on.gifts[i] ? 'bought' : 'saved';
    $('.item-name', button).textContent = title;
    $('.gift-price', button).textContent = `$${price}`;
  });

  const title = `${person.name}, ${OCCASIONS[state.occasion]} in ${daysLeft(person)} days`;
  const sum = `$${spent} of $${max} spent, ${spent > max ? `$${spent - max} over budget` : `$${max - spent} left`}`;
  plan.classList.toggle('is-over', spent > max);
  $('#plan-title').textContent = title;
  $('.plan-total').textContent = `$${spent}`;
  $('.plan-sum').textContent = sum;
  planBar.max = max;
  planBar.value = Math.min(spent, max);

  const found = {};
  person.clues.forEach((clue, i) => {
    if (!on.clues[i]) return;
    for (const [, , sent] of clue.matchAll(PRIVATE)) found[KINDS[sent]] = (found[KINDS[sent]] ?? 0) + 1;
  });
  const total = Object.values(found).reduce((a, b) => a + b, 0);
  const list = Object.entries(found).map(([kind, n]) => plural(n, kind)).join(', ');
  const taken = total ? `${plural(total, 'private detail')} taken out` : 'Nothing private in these clues';
  $('#plan-private').innerHTML = `<strong>${taken}</strong>${total ? ` before an AI sees the clues: ${list}` : ''}. Of the birthday, only the age is sent.`;

  outbound.innerHTML = JSON.stringify(payload(person, on), null, 1).replace(/\bthem\b|\[(?:email|phone|address|date|link)\]/g, '<mark>$&</mark>');
  return `${title}: ${sum}. ${taken}.`;
}

for (const button of $$('#demo .vault-frame button')) {
  button.disabled = false;
  button.addEventListener('click', () => {
    const { clue, gift, ...choice } = button.dataset;
    const on = kept[state.person];
    if (clue) on.clues[clue] = !on.clues[clue];
    else if (gift) on.gifts[gift] = !on.gifts[gift];
    else Object.assign(state, choice);
    demoStatus.textContent = renderDemo();
  });
}

renderDemo();

/* Outbound text drawer */

const cardToggle = $('.card-toggle');
const drawer = $('#outbound');

cardToggle.addEventListener('click', () => {
  drawer.hidden = !drawer.hidden;
  cardToggle.setAttribute('aria-expanded', !drawer.hidden);
});

/* Quickstart tabs */

const tabs = $$('[role="tab"]');

function selectTab(selected) {
  for (const tab of tabs) {
    const on = tab === selected;
    tab.setAttribute('aria-selected', on);
    tab.tabIndex = on ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !on;
  }
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = {
      ArrowLeft: index - 1,
      ArrowRight: index + 1,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const target = tabs[(next + tabs.length) % tabs.length];
    selectTab(target);
    target.focus();
  });
});

/* Copy buttons */

const copyStatus = $('#copy-status');

function legacyCopy(text, button) {
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  area.style.cssText = 'position:fixed;top:0;left:-9999px;font-size:16px';
  document.body.append(area);
  area.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    // Blocked by the browser: the caller selects the text instead.
  }
  area.remove();
  button.focus({ preventScroll: true });
  return copied;
}

async function copyText(text, button) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied: try the older route.
  }
  return legacyCopy(text, button);
}

for (const button of $$('.copy')) {
  const label = $('.copy-text', button);
  const pre = $('pre', button.closest('.code'));
  let timer;

  button.addEventListener('click', async () => {
    const copied = await copyText(pre.textContent, button);
    if (!copied) getSelection().selectAllChildren(pre);

    label.textContent = copied ? 'Copied' : 'Select text';
    button.classList.toggle('is-copied', copied);
    copyStatus.textContent = copied
      ? 'Copied to clipboard.'
      : 'Copying is blocked. The text is selected, so you can copy it yourself.';

    clearTimeout(timer);
    timer = setTimeout(() => {
      label.textContent = 'Copy';
      button.classList.remove('is-copied');
      copyStatus.textContent = '';
    }, 2000);
  });
}
