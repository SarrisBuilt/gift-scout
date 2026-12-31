import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { KICKOFF, lastChanges, makeProfiler, merge } from '../src/profiler.mjs';
import { AiError } from '../src/ai.mjs';

const turn = (o = {}) => ({ message: 'Nice. What do they wear?', done: false, updates: {}, suggested_past_gifts: [], ...o });
function setup(answers, ready = true) {
  const db = openDb(':memory:'), asked = []; db.exec("INSERT INTO person (id, name, birthday) VALUES (1, 'Zoe Tester', '2016-03-04'), (2, 'Bob Other', '')");
  const ai = { ready, status: { error: '' }, ask: async (q) => { asked.push(q); const a = answers[asked.length - 1]; if (a instanceof Error) throw a; return { data: await a }; } };
  return { db, asked, p: makeProfiler(db, { ai }), row: () => db.prepare('SELECT * FROM person WHERE id = 1').get(), sent: (i) => JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(asked[i].user)[1]) };
}

test('adding to a field never loses or repeats what was there', () => {
  assert.equal(merge('', 'tea, hiking'), 'tea, hiking'); assert.equal(merge('Tea, cats', 'tea, hiking; cats'), 'Tea, cats, hiking'); assert.equal(merge('Hates mugs.', 'candles'), 'Hates mugs. candles');
  assert.equal(merge('a', 'see [link], [date]'), 'a, see'); assert.equal(merge('x'.repeat(1995), 'too long to fit, ok'), `${'x'.repeat(1995)}, ok`);
});
test('a turn: redacted out, facts in, one undo step', async () => {
  const s = setup([turn({ updates: { loves: 'Patagonia, linen', avoid: 'penguin statues', budget_max: 60, notes: null, relation: 'aunt' }, suggested_past_gifts: [{ title: 'Pour over kettle', verdict: 'uses it daily' }] }), turn({ message: 'Got it \u2014 all set.', done: true, updates: { sizes: 'M' } })]);
  s.db.exec("UPDATE person SET loves = 'Bob Other cooks for Zoe', relation = 'sister' WHERE id = 1");
  const r = await s.p.turn(1, 'Zoe wears Patagonia. Born 2016-03-04, zoe@x.com. Bob gave her a kettle.');
  assert.ok(!/Zoe|Bob|Tester|2016|x\.com/.test(s.asked[0].user + s.asked[0].system)); assert.deepEqual([s.asked[0].kind, s.asked[0].web], ['profile', undefined]);
  assert.equal(s.row().loves, 'Bob Other cooks for Zoe, Patagonia, linen'); // the real text stays, although the AI only saw a redacted copy
  assert.deepEqual([s.row().avoid, s.row().budget_max, s.row().relation, s.row().birthday], ['penguin statues', 60, 'sister', '2016-03-04']);
  assert.deepEqual(r.changes.map((c) => c.label), ['Style and loves', 'Never buy', 'Budget', 'Past gifts']);
  assert.deepEqual(JSON.parse(s.row().prev_json), { loves: 'Bob Other cooks for Zoe', avoid: '', budget_max: null, added_past_gifts: [1] });
  assert.equal(s.db.prepare('SELECT title FROM past_gift').get().title, 'Pour over kettle');
  const two = await s.p.turn(1, 'Medium'); assert.deepEqual([two.message, two.done], ['Got it, all set.', true]); assert.deepEqual(lastChanges(s.row()), [{ field: 'sizes', label: 'Sizes', before: '', after: 'M' }]);
  assert.deepEqual(s.p.thread(1).map((m) => m.role), ['user', 'assistant', 'user', 'assistant']); assert.equal(s.sent(1).conversation.length, 3);
});
test('the opening question is part of the thread, clearing it keeps the profile', async () => {
  const s = setup([turn({ updates: { interests: 'chess' } }), turn(), turn()]); await s.p.turn(1, 'chess'); assert.deepEqual(s.p.thread(1).map((m) => m.role), ['assistant', 'user', 'assistant']);
  assert.deepEqual(s.sent(0).conversation.map((m) => m.from), ['you', 'gift_giver']);
  s.p.reset(1); assert.equal(s.p.thread(1).length, 0); assert.equal(s.row().interests, 'chess'); await s.p.turn(1, KICKOFF); assert.equal(s.p.thread(1).length, 2);
  await s.p.turn(2, 'hello'); assert.equal(s.p.thread(1).length, 2); // threads do not mix
});
test('an edit made while the AI was thinking survives', async () => {
  let go; const s = setup([new Promise((r) => { go = r; })]), p = s.p.turn(1, 'chess'); await assert.rejects(s.p.turn(1, 'again'), { code: 'busy' });
  s.db.exec("UPDATE person SET interests = 'typed by hand' WHERE id = 1"); go(turn({ updates: { interests: 'chess' } })); await p; assert.equal(s.row().interests, 'typed by hand, chess');
});
test('a budget typed while the AI was thinking wins over the one it proposes', async () => {
  const say = () => turn({ updates: { budget_max: 60, sizes: 'M' } }); let go; const s = setup([new Promise((r) => { go = r; }), say()]); s.db.exec('UPDATE person SET budget_max = 100 WHERE id = 1');
  const p = s.p.turn(1, 'about 60'); s.db.exec('UPDATE person SET budget_max = 250 WHERE id = 1'); go(say()); const r = await p;
  assert.deepEqual([s.row().budget_max, s.row().sizes, r.changes.map((c) => c.field)], [250, 'M', ['sizes']]);
  await s.p.turn(1, 'no, 60'); assert.equal(s.row().budget_max, 60); assert.deepEqual(JSON.parse(s.row().prev_json), { budget_max: 250 }); // nobody touched it this time
});
test('an answer that arrives after the chat was cleared is thrown away', async () => {
  let go; const s = setup([new Promise((r) => { go = r; }), turn({ updates: { interests: 'chess' } })]), late = s.p.turn(1, 'likes golf'); s.p.reset(1);
  await s.p.turn(1, 'likes chess'); // a new chat can start at once
  go(turn({ updates: { interests: 'golf', budget_max: 5 }, suggested_past_gifts: [{ title: 'Golf balls', verdict: '' }] })); await assert.rejects(late, { code: 'cleared' });
  assert.deepEqual([s.row().interests, s.row().budget_max, s.db.prepare('SELECT count(*) n FROM past_gift').get().n], ['chess', null, 0]); assert.ok(!JSON.stringify(s.p.thread(1)).includes('golf')); assert.equal(s.p.thread(1).length, 3);
});
test('clearing the chat over another database connection counts too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gift-scout-')), one = openDb(join(dir, 'x.db')), two = openDb(join(dir, 'x.db'));
  try {
    one.exec("INSERT INTO person (id, name) VALUES (1, 'Zoe Tester')"); let go; const answers = [turn({ updates: { interests: 'chess' } }), new Promise((r) => { go = r; })];
    const first = makeProfiler(one, { ai: { ready: true, status: {}, ask: async () => ({ data: await answers.shift() }) } }), second = makeProfiler(two, { ai: { ready: false, status: {} } });
    await first.turn(1, 'chess'); assert.equal(second.thread(1).length, 3); const late = first.turn(1, 'golf'); second.reset(1); go(turn({ updates: { interests: 'golf' }, suggested_past_gifts: [{ title: 'Golf balls', verdict: '' }] }));
    await assert.rejects(late, { code: 'cleared' });
    for (const db of [one, two]) assert.deepEqual([db.prepare('SELECT interests FROM person').get().interests, db.prepare('SELECT count(*) n FROM profile_chat').get().n, db.prepare('SELECT count(*) n FROM past_gift').get().n], ['chess', 0, 0]);
  } finally { one.close(); two.close(); rmSync(dir, { recursive: true, force: true }); }
});
test('a failure saves nothing; no AI is said plainly', async () => {
  const s = setup([new AiError('down'), turn()]); await assert.rejects(s.p.turn(1, 'chess'), /down/); assert.equal(s.p.thread(1).length, 0); assert.equal(s.row().prev_json, null); await s.p.turn(1, 'chess'); // and it is not stuck
  const off = setup([], false); await assert.rejects(off.p.turn(1, 'x'), { code: 'not_configured' }); assert.equal(off.asked.length, 0);
});
