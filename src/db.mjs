import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

// One entry per schema version. Add to the end; never change one that has shipped.
const MIGRATIONS = [`
CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE person (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, relation TEXT NOT NULL DEFAULT '', birthday TEXT NOT NULL DEFAULT '',
  age_note TEXT NOT NULL DEFAULT '', interests TEXT NOT NULL DEFAULT '', loves TEXT NOT NULL DEFAULT '',
  avoid TEXT NOT NULL DEFAULT '', sizes TEXT NOT NULL DEFAULT '', allergies TEXT NOT NULL DEFAULT '',
  stores TEXT NOT NULL DEFAULT '', owns TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
  budget_max INTEGER, archived INTEGER NOT NULL DEFAULT 0, prev_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))) STRICT;
CREATE TABLE occasion (
  id INTEGER PRIMARY KEY, person_id INTEGER NOT NULL REFERENCES person(id), kind TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
  date TEXT NOT NULL DEFAULT '', yearly INTEGER NOT NULL DEFAULT 1, budget_min INTEGER, budget_max INTEGER,
  notes TEXT NOT NULL DEFAULT '', archived INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX occasion_person ON occasion(person_id);
CREATE TABLE clue (
  id INTEGER PRIMARY KEY, person_id INTEGER NOT NULL REFERENCES person(id), text TEXT NOT NULL, url TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now'))) STRICT;
CREATE INDEX clue_person ON clue(person_id);
CREATE TABLE profile_chat (
  id INTEGER PRIMARY KEY, person_id INTEGER NOT NULL REFERENCES person(id), role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))) STRICT;
CREATE INDEX profile_chat_person ON profile_chat(person_id);
CREATE TABLE run (
  id INTEGER PRIMARY KEY, person_id INTEGER NOT NULL REFERENCES person(id), occasion_id INTEGER NOT NULL REFERENCES occasion(id),
  occasion_date TEXT NOT NULL DEFAULT '', vibe TEXT NOT NULL DEFAULT 'balanced', steer TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'queued',
  -- Exactly what outbound() let through when the search was started. Every AI call of the run gets this text.
  outbound_json TEXT NOT NULL DEFAULT '',
  angles_json TEXT NOT NULL DEFAULT '[]', log TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')), finished_at TEXT) STRICT;
CREATE INDEX run_person ON run(person_id);
CREATE INDEX run_status ON run(status);
-- Money is in cents of the row's own currency.
CREATE TABLE idea (
  id INTEGER PRIMARY KEY, run_id INTEGER REFERENCES run(id), source TEXT NOT NULL DEFAULT 'ai' CHECK (source IN ('ai','manual')),
  person_id INTEGER NOT NULL REFERENCES person(id), occasion_id INTEGER REFERENCES occasion(id), occasion_date TEXT NOT NULL DEFAULT '',
  rank INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', shop TEXT NOT NULL DEFAULT '',
  price INTEGER, price_high INTEGER, prev_price INTEGER, prev_price_high INTEGER, price_changed_at TEXT NOT NULL DEFAULT '',
  shipping INTEGER, currency TEXT NOT NULL DEFAULT 'USD', price_state TEXT NOT NULL, price_note TEXT NOT NULL DEFAULT '',
  stock TEXT NOT NULL, arrival TEXT NOT NULL DEFAULT 'unknown', arrival_note TEXT NOT NULL DEFAULT '', image TEXT NOT NULL DEFAULT '',
  why TEXT NOT NULL DEFAULT '', unusual TEXT NOT NULL DEFAULT '', watch_out TEXT NOT NULL DEFAULT '',
  confirmed INTEGER NOT NULL DEFAULT 0, checked_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','love','bought','wrapped','no')),
  -- bought_price: the price on the day it was bought, which later price checks leave alone.
  reason TEXT NOT NULL DEFAULT '', paid_cents INTEGER, bought_price INTEGER, storage_note TEXT NOT NULL DEFAULT '',
  -- The state before the last change, for one Undo. prev_past_json is the past gift that change took away.
  prev_status TEXT, prev_reason TEXT, prev_paid_cents INTEGER, prev_bought_price INTEGER, prev_storage_note TEXT, prev_past_json TEXT,
  CHECK ((source = 'ai' AND run_id IS NOT NULL) OR (source = 'manual' AND run_id IS NULL))) STRICT;
CREATE INDEX idea_person_status ON idea(person_id, status);
CREATE INDEX idea_run ON idea(run_id);
CREATE INDEX idea_occasion ON idea(occasion_id, occasion_date);
CREATE TABLE past_gift (
  id INTEGER PRIMARY KEY, person_id INTEGER NOT NULL REFERENCES person(id), idea_id INTEGER REFERENCES idea(id), title TEXT NOT NULL,
  occasion TEXT NOT NULL DEFAULT '', year TEXT NOT NULL DEFAULT '', verdict TEXT NOT NULL DEFAULT '', paid_cents INTEGER,
  archived INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX past_gift_person ON past_gift(person_id);
-- One row per AI call, written before it is sent. Counts at est_usd until actual_usd is known.
CREATE TABLE spend (
  id INTEGER PRIMARY KEY, call_id TEXT NOT NULL UNIQUE, month TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('plan','scout','pick','profile')), est_usd REAL NOT NULL, actual_usd REAL,
  run_id INTEGER REFERENCES run(id), created_at TEXT NOT NULL DEFAULT (datetime('now'))) STRICT;
CREATE INDEX spend_month ON spend(month);
`, `
ALTER TABLE run ADD COLUMN tier TEXT NOT NULL DEFAULT 'any';
ALTER TABLE run ADD COLUMN pause_after_plan INTEGER NOT NULL DEFAULT 0;
-- The angles in full, as the scouts get them. angles_json is the short form for the progress list.
ALTER TABLE run ADD COLUMN plan_angles_json TEXT NOT NULL DEFAULT '[]';
-- The AI mode, provider and models chosen when the search was started. Empty only for one queued before this column existed.
ALTER TABLE run ADD COLUMN route_json TEXT NOT NULL DEFAULT '';
`];

export const dbFile = (dataDir) => join(dataDir, 'gift-scout.db');
/** Nobody else may read it. On Windows that is up to the folder it is in. */
const onlyMine = (file) => { if (process.platform !== 'win32') chmodSync(file, 0o600); };

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  if (file !== ':memory:') onlyMine(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  // The version is read inside the write lock, so two copies starting together cannot both create the tables.
  tx(db, () => {
    const { user_version: at } = db.prepare('PRAGMA user_version').get();
    for (let i = at; i < MIGRATIONS.length; i++) { db.exec(MIGRATIONS[i]); db.exec(`PRAGMA user_version = ${i + 1}`); }
  });
  return db;
}
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
export const getSetting = (db, k) => db.prepare('SELECT value FROM setting WHERE key = ?').get(k)?.value ?? null;
export const setSetting = (db, k, v) => db.prepare('INSERT INTO setting(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
/** A random secret kept in the database, made the first time it is asked for. */
export function secretSetting(db, k) {
  db.prepare('INSERT OR IGNORE INTO setting(key,value) VALUES(?,?)').run(k, randomBytes(32).toString('base64url'));
  return getSetting(db, k);
}
export const rotateIcsToken = (db) => { setSetting(db, 'ics_token', randomBytes(32).toString('base64url')); return getSetting(db, 'ics_token'); };

/** The budget that applies: the occasion's own, else the person's usual one. A floor above the ceiling is ignored. */
export function budgetOf(o, p) {
  const max = o?.budget_max ?? p.budget_max ?? null, min = o?.budget_min ?? null;
  return { max, min: min && max && min > max ? null : min };
}

/** One copy a day, 14 kept. VACUUM INTO is safe while the app is running. */
export function snapshot(db, dataDir, day) {
  const dir = join(dataDir, 'snapshots'), file = join(dir, `gift-scout-${day}.db`), part = `${file}.part`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  rmSync(part, { force: true });
  db.prepare('VACUUM INTO ?').run(part);
  onlyMine(part);
  renameSync(part, file); // the earlier copy of today stays until the new one is complete
  for (const f of readdirSync(dir).filter((f) => /^gift-scout-\d{4}-\d\d-\d\d\.db$/.test(f)).sort().slice(0, -14)) rmSync(join(dir, f));
}
