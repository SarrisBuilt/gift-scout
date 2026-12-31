#!/usr/bin/env node
// Makes a new secret for the calendar link. The old link stops working at once; no restart needed.
import { ENV_FILE, dataDirOf, loadDotEnv } from '../src/config.mjs';
import { dbFile, openDb, rotateIcsToken } from '../src/db.mjs';

if (process.platform !== 'win32') process.umask(0o077);
loadDotEnv(ENV_FILE);
const db = openDb(dbFile(dataDirOf()));
console.log(`New calendar link: <your Gift Scout address>/calendar.ics?token=${rotateIcsToken(db)}`);
db.close();
