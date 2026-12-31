#!/usr/bin/env node
// Turns a password into the APP_PASSWORD_HASH line for .env. Asks for it, or reads it from a pipe.
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { hashPassword } from '../src/auth.mjs';

const stop = (why) => { console.error(why); process.exit(1); };
if (process.argv.length > 2) stop('Leave the password off the command line, where your shell would remember it. Run this without it, then type it when asked.');

async function ask() {
  if (!process.stdin.isTTY) { let s = ''; process.stdin.setEncoding('utf8'); for await (const c of process.stdin) s += c; return s.replace(/\r?\n$/, ''); }
  // What is typed is not shown, so it is asked for twice.
  const rl = createInterface({ input: process.stdin, output: new Writable({ write: (_, __, done) => done() }), terminal: true });
  rl.on('SIGINT', () => stop('\nStopped.'));
  const next = async (label) => { process.stderr.write(label); const s = await rl.question(''); process.stderr.write('\n'); return s; };
  const first = await next('Password (not shown): '), second = await next('The same again: '); rl.close();
  return first === second ? first : stop('Those two are not the same. Nothing was made.');
}

const password = await ask();
if (password.length < 8 || password.length > 200) stop('A password must have 8 to 200 characters.');
const salt = randomBytes(16).toString('hex');
console.log(`APP_PASSWORD_HASH=${salt}:${hashPassword(password, salt).toString('hex')}`);
