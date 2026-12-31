import test from 'node:test';
import assert from 'node:assert/strict';
import { outbound, outboundProfile, redact } from '../src/privacy.mjs';

const names = ["Zo\u00eb O'Test", 'Art', 'Al', 'Mom', 'Anne-Marie de Test'];
test('names go, everyday words stay', () => {
  assert.equal(redact("zo\u00eb loves art. Zo\u00eb\u2019s cat. Art and AL too, also Alpine skiing", names), "them loves art. them's cat. them and them too, also Alpine skiing");
  assert.equal(redact('Zoe\u0308 paints, zoe sings', names), 'them paints, them sings'); // another way to write the same letter, or none
  assert.equal(redact('Marie and anne-marie', names), 'them and them');
  assert.equal(redact('The cat and my dog', ['The My Family']), 'The cat and my dog');
  assert.equal(redact("O'Test (family)", names), 'them (family)');
});
test('contact details, addresses and dates go, sizes stay', () => {
  for (const [s, tag] of Object.entries({ '(631)555-0100': 'phone', 6315550100: 'phone', '+1 631.555.0100': 'phone', '+44 20 7946 0958': 'phone', '+49 (0)30 901820': 'phone', '0033 1 23 45 67 89': 'phone', '020 7946 0958': 'phone', '06 12 34 56 78': 'phone', '555-0100': 'phone',
    '2016/03/04': 'date', '2016.3.4': 'date', '3-4-2016': 'date', '04.03.16': 'date', 'March 4, 2016': 'date', '4th of March': 'date', '4-Mar-2016': 'date', '2016-03-04T10:00:00Z': 'date',
    'a.b+c@d.co.uk': 'email', 'https://x.co/a?b=1': 'link', 'www.x.org/a': 'link', 'etsy.com/listing/1': 'link', '12 Old Oak Road': 'address', '221b Baker Street': 'address', '12 rue de la Paix': 'address', 'Hauptstra\u00dfe 12': 'address', 'Calle Mayor 5': 'address', 'P.O. Box 77': 'address',
    11743: 'number', '11743-1234': 'number', 'SW1A 1AA': 'number', 'K1A 0B1': 'number', '1012 AB': 'number' })) assert.equal(redact(s, []), `[${tag}]`, s);
  for (const s of ['shoe 10.5, EU 42 43 44', 'waist 34 in, 32x34', 'loves 90s music and 3 card games', 'Node.js', '10 days in May', 'A5 paper']) assert.equal(redact(s, []), s);
});
test('a link without https:// goes whole, whatever it ends in', () => {
  for (const s of ['shop.com?token=private-secret', 'shop.com#private-secret', 'shop.xyz/private-secret', 'shop.xyz', 'my.shop.fashion/a?b=private#c', 'shop.com/a?email=a@b.co&token=private', 'shop.com:8443/private', 'shop.com./private', 'bücher.example/private', '192.168.1.5:3000/private', 'localhost:3000/private?x=1']) assert.equal(redact(`see ${s} ok`, []), 'see [link] ok', s);
  assert.equal(redact('see shop.com.', []), 'see [link].'); assert.equal(redact('mail first.last@shop.xyz now', []), 'mail [email] now');
  for (const s of ['likes Dr.Pepper?', 'no candles.no socks', 'J.Crew. or Node.js', 'and/or size 10.5', 'e.g. tea']) assert.equal(redact(s, []), s);
});

const person = { name: "Zo\u00eb O'Test", relation: 'Zo\u00eb, niece', birthday: '2016-03-04', age_note: '', interests: 'Zo\u00eb draws', loves: '', avoid: 'penguin merch', sizes: 'shoe 10.5', allergies: 'nuts', stores: '', owns: '', notes: 'Mom says O\u2019Test family', budget_max: 40 };
const clues = Array.from({ length: 30 }, (_, i) => ({ text: `clue ${i} for Zo\u00eb https://shop.com/secret/${i}` }));
test('outbound: only the allowed fields, all of them clean', () => {
  const o = outbound({ person, names, clues, occasion: { kind: 'other', label: "Zo\u00eb's recital", notes: 'call 631-555-0100', budget_max: null }, vibe: 'luxury', steer: 'for Zo\u00eb', daysLeft: 5, currency: 'EUR',
    history: [{ title: 'Zo\u00eb mug', status: 'no', reason: 'Zo\u00eb hates mugs' }, { title: 'Scarf', status: 'wrapped', reason: '' }], past: [{ title: 'x', verdict: 'Zo\u00eb cried' }] }), s = JSON.stringify(o);
  for (const bad of ['Zo', 'Test', '2016', '03-04', 'Mom', '555', 'shop.com', 'secret']) assert.ok(!s.includes(bad), `${bad} in ${s}`);
  assert.deepEqual(Object.keys(o).sort(), ['age', 'allergies_hard_exclusions', 'already_bought', 'already_owns', 'avoid_completely', 'budget', 'days_until_needed', 'do_not_repeat', 'favorite_shops_or_brands', 'gift_tier', 'gift_vibe', 'interests', 'loved_ideas', 'loves', 'notes', 'occasion', 'occasion_notes', 'past_gifts', 'recent_clues', 'rejected_ideas', 'relation', 'request_for_this_search', 'ships_to', 'sizes']);
  assert.equal(o.recent_clues.length, 25); assert.equal(o.recent_clues[0], 'clue 0 for them [link]');
  assert.deepEqual([o.budget, o.sizes, o.allergies_hard_exclusions, o.already_bought], [{ max: 40, min: null, currency: 'EUR' }, 'shoe 10.5', 'nuts', [{ gift: 'Scarf' }]]);
  assert.match(o.age, /^\d+ years old$/);
});
test('outbound profile: the chat is cleaned too', () => {
  const o = outboundProfile({ person, names, clues, occasions: [{ kind: 'birthday' }, { kind: 'other', label: 'Zo\u00eb graduates' }], past: [{ title: 'Kite from Mom', verdict: '' }],
    chat: [{ role: 'assistant', content: 'What does Zo\u00eb wear?' }, { role: 'user', content: 'Zo\u00eb, born 2016-03-04, lives at 12 Old Oak Road, mail zoe@test.com' }] }), s = JSON.stringify(o);
  for (const bad of ['Zo', '2016', 'Oak', 'test.com', 'Mom', 'shop.com']) assert.ok(!s.includes(bad), `${bad} in ${s}`);
  assert.deepEqual(o.conversation.map((m) => m.from), ['you', 'gift_giver']);
  assert.equal(o.profile.usual_budget_max, 40);
});
