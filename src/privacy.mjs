// The only place that decides what text leaves this app for an AI provider. Every search gets its payload from
// outbound(), every profile chat from outboundProfile(); nothing else may read a person row into a prompt.
import { ageOn, KINDS } from './dates.mjs';
import { budgetOf } from './db.mjs';

// Names that are also everyday words are only removed when capitalised, so "loves art" survives when someone is called Art.
const WORDS = new Set(('will rose may art joy grace hope faith mark bill jack dawn amber ruby violet lily daisy iris holly ivy june april august ' +
  'summer autumn jade pearl hunter mason cooper chase drew rob pat sandy gene frank max ray dean guy nick penny ginger olive robin victor grant miles ' +
  'wade rich skip buddy cliff heath rusty sunny star sky river brook stone reed ash mom dad mum mother father grandma grandpa nana papa wife husband son daughter ' +
  'brother sister baby aunt uncle cousin niece nephew partner friend boss neighbor neighbour teacher coach little big old miss van').split(' '));
// Parts of a name that say nothing about anyone.
const FILLER = new Set('the and my our of from for in on at to mr mrs ms dr'.split(' '));
const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const plain = (s) => String(s ?? '').normalize('NFC').replace(/[\u2018\u2019]/g, "'");
const bare = (s) => s.normalize('NFD').replace(/\p{M}/gu, '');

// Order matters: a link can hold an email, a phone number can look like a date.
const PATTERNS = [
  [/\b[a-z][a-z0-9+.-]*:\/\/\S+|\bwww\.\S+/gi, '[link]'],
  // Without https://: any name.ending followed by a path, a query or a fragment goes, all of it. This holds whatever the ending is.
  [/(?<![\p{L}\p{N}_@.-])(?:[\p{L}\p{N}][\p{L}\p{N}-]*\.)+\p{L}[\p{L}\p{N}-]+\.?(?::\d+)?(?:\/\S*|[?#]\S+)/giu, '[link]'],
  [/(?<![\d.+])\d{1,3}(?:\.\d{1,3}){3}(?!\.?\d)(?::\d+)?(?:[/?#]\S*)?|\blocalhost(?::\d+)?[/?#]\S*/gi, '[link]'],
  [/[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+/g, '[email]'],
  // On its own, only endings that are not also the start of a sentence after a missing space ("candles.no socks").
  [/(?<![\p{L}\p{N}_@.-])(?:[\p{L}\p{N}][\p{L}\p{N}-]*\.)+(?:com|net|org|io|co|shop|store|app|dev|info|biz|me|uk|ca|au|de|fr|es|it|nl|ie|nz|eu|us|xyz|online|site|gifts?|club|cloud|boutique|ai|tv|cc|gg|ch|se|dk|fi|pl|pt|cz|jp|kr|cn|br|mx|sg|hk|ru|za|xn--[a-z0-9-]+)(?::\d+)?(?![\p{L}\p{N}_@-])/giu, '[link]'],
  [/(?:\+|\b00)\d(?:[\s()./-]{0,3}\d){6,14}/g, '[phone]'], // international
  [/(?:\b1[-. ]?)?(?:\(\d{3}\)|\b\d{3})[-. ]?\d{3}[-. ]?\d{4}\b/g, '[phone]'], // US and Canada
  [/(?:\(0\d{1,4}\)|\b0\d)(?:[\s.-]?\d){7,10}\b/g, '[phone]'], // written with a leading 0
  [/\b\d{3}[-.]\d{4}\b/g, '[phone]'],
  [/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:T[\d:.]+Z?)?\b|\b\d{1,2}[/.-]\d{1,2}[/.-](?:\d{4}|\d{2})\b/g, '[date]'],
  [new RegExp(`\\b${MONTH}\\.?[ -]\\d{1,2}(?:st|nd|rd|th)?(?:,? ?-?\\d{4})?\\b|\\b\\d{1,2}(?:st|nd|rd|th)?[ -](?:of )?${MONTH}\\b(?:[,. -]{1,2}\\d{4}\\b)?`, 'gi'), '[date]'],
  [/\bP\.? ?O\.? Box \d+/gi, '[address]'],
  [/\b\d{1,6}[a-z]?,? (?:[NSEW]\.? )?(?:[\p{L}\d'.-]+ ){1,3}(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|court|ct|boulevard|blvd|place|pl|way|terrace|circle|close|crescent|parkway|highway|square|gardens)\b\.?/giu, '[address]'],
  [/\b\d{1,5}(?: ?(?:bis|ter))?,? (?:rue|avenue|boulevard|place|chemin|impasse|quai|all\u00e9e)(?: (?:de|du|des|la|le|les|d'|l'))*(?: ?[\p{L}'-]+){1,3}/giu, '[address]'],
  [/(?<!\p{L})(?:calle|via|viale|piazza|rua|avenida|plaza|carrer|paseo)(?: [\p{L}'.-]+){1,4},? \d{1,5}\b/giu, '[address]'],
  [/(?<!\p{L})\p{L}+(?:stra\u00dfe|strasse|str\.|weg|platz|allee|gasse|laan|straat|plein|gade|gatan|vej)\.? \d{1,4}[a-z]?\b/giu, '[address]'],
  [/\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b/gi, '[number]'], // UK
  [/\b[A-Z]\d[A-Z][ -]?\d[A-Z]\d\b/gi, '[number]'], // Canada
  [/\b(?:NSW|VIC|QLD|ACT|TAS|WA|SA|NT) \d{4}\b|\b\d{4} ?[A-Z]{2}\b/g, '[number]'], // Australia, Netherlands
  [/\b\d{5}(?:-\d{4})?\b|\b\d{6,}\b/g, '[number]'],
];

export function redact(text, names) {
  let s = plain(text);
  const full = names.map((n) => plain(n).trim()).filter(Boolean);
  const parts = full.flatMap((n) => [n, ...n.split(/[\s,"()]+/), ...n.split(/[\s,"()-]+/)].filter((p) => !FILLER.has(p.toLowerCase())));
  const all = [...new Set(parts.flatMap((p) => [p, bare(p)]))].filter((p) => p.length > 1).sort((a, b) => b.length - a.length);
  for (const p of all) {
    const common = WORDS.has(p.toLowerCase());
    const body = common ? `(?:${esc(p[0].toUpperCase() + p.slice(1).toLowerCase())}|${esc(p.toUpperCase())})` : esc(p);
    s = s.replace(new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, common ? 'gu' : 'giu'), 'them');
  }
  for (const [re, to] of PATTERNS) s = s.replace(re, to);
  return s.trim();
}

const makeR = (names) => (t, max = 1500) => redact(t, names).slice(0, max);
// Never the birthday itself, only the age it gives.
function profile(person, r) {
  const age = ageOn(person.birthday);
  return {
    relation: r(person.relation, 60), age: age != null ? `${age} years old` : r(person.age_note, 60),
    interests: r(person.interests), loves: r(person.loves), avoid_completely: r(person.avoid), sizes: r(person.sizes, 400),
    allergies_hard_exclusions: r(person.allergies, 400), favorite_shops_or_brands: r(person.stores, 400), already_owns: r(person.owns), notes: r(person.notes),
  };
}
const pastGifts = (past, r) => past.slice(0, 40).map((g) => ({ gift: r(g.title, 150), how_it_went: r(g.verdict, 200) || undefined }));
const recentClues = (clues, r) => clues.slice(0, 25).map((c) => r(c.text, 300)).filter(Boolean);
/** Dropping the undefined keys here means the preview, the stored copy and the request are the same text. */
const settle = (o) => JSON.parse(JSON.stringify(o));

/** clues, history and past come newest first. */
export function outbound({ person, occasion, names, vibe = 'balanced', tier = 'any', steer = '', history = [], past = [], clues = [], daysLeft = null, currency = 'USD', country = 'US' }) {
  const r = makeR(names);
  const pick = (...status) => history.filter((h) => status.includes(h.status)).slice(0, 25).map((h) => ({ gift: r(h.title, 150), reason: r(h.reason, 200) || undefined }));
  return settle({
    ...profile(person, r), recent_clues: recentClues(clues, r),
    occasion: occasion.kind === 'other' ? r(occasion.label, 80) || 'A gift' : KINDS[occasion.kind], occasion_notes: r(occasion.notes, 500),
    days_until_needed: daysLeft, budget: { ...budgetOf(occasion, person), currency }, ships_to: country,
    gift_vibe: vibe, gift_tier: tier, request_for_this_search: r(steer, 500),
    past_gifts: pastGifts(past, r), loved_ideas: pick('love'), rejected_ideas: pick('no'), already_bought: pick('bought', 'wrapped'),
    do_not_repeat: history.slice(0, 80).map((h) => r(h.title, 120)),
  });
}

/** What the profile chat may see: the same redacted profile, plus the conversation so far. */
export function outboundProfile({ person, names, occasions = [], past = [], clues = [], chat = [], currency = 'USD' }) {
  const r = makeR(names);
  return settle({
    profile: { ...profile(person, r), usual_budget_max: person.budget_max ?? null, currency },
    occasions: [...new Set(occasions.map((o) => (o.kind === 'other' ? r(o.label, 80) || 'A gift' : KINDS[o.kind])))],
    recent_clues: recentClues(clues, r), past_gifts: pastGifts(past, r),
    conversation: chat.slice(-30).map((m) => ({ from: m.role === 'user' ? 'gift_giver' : 'you', text: r(m.content) })),
  });
}
