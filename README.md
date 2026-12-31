# Gift Scout

**A private, self-hosted gift list that remembers the hints, finds real gifts and checks every price.**

[![Node >= 24](https://img.shields.io/badge/Node-%3E%3D24-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Zero npm dependencies](https://img.shields.io/badge/npm%20dependencies-0-1E7E28)](#development-and-tests)
[![Docker ready](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)](#run-with-docker)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Someone mentions in March that their gloves have a hole. Gift Scout still knows in December. It keeps people, hints, dates, sizes, budgets and hiding spots in one SQLite file on your own machine. Add an AI key, or use your Claude subscription, if you want a scout that searches the web for you. It never buys anything.

## What it does

**Without any AI, for $0:**

- **Drop a clue:** type a hint or paste a product link from the box on Home. A link becomes a saved gift, with title, picture, price and stock read from the shop's page.
- **Tracker:** Saved, Bought, Wrapped, with what you paid and where you hid it. Every step has an Undo.
- **Budgets:** spent against planned per occasion, and for the next 60 days together.
- **Re-check price & stock:** one tap opens the shop page again and shows "Price dropped $45 to $38".
- **Calendar feed:** occasions with reminders in Apple Calendar, Google Calendar or Outlook. It never mentions a gift.

**With your own AI key or Claude subscription:**

- **Gift profiler:** start with a name and chat. It asks one or two sharp questions at a time and fills in the profile as you talk. Every update is shown, with one-tap Undo.
- **Gift scout:** plans four angles, searches the web for each, opens every shop page itself, and ranks what survives. Pick the kind of gift: balanced, everyday luxury, sentimental, shared experience, or unexpected.
- **Verified means verified:** a price in your currency read from the shop's own page, matching product, in stock, every version inside the budget. Everything else is listed under "Confirm before buying".

## Quickstart

```bash
git clone https://github.com/SarrisBuilt/gift-scout.git
cd gift-scout
cp .env.example .env
npm start
```

Open **http://localhost:3030**. There is no `npm install` and no build step. It needs [Node 24](https://nodejs.org) or newer.

### Run with Docker

A container listens on the network, so it needs a password and the address you will type. Put these in `.env`:

```env
APP_PASSWORD='choose-a-strong-password'
ALLOWED_HOSTS=localhost:3030
```

The container runs as the non-root user `1000`, which must be able to write to `./data`:

```bash
mkdir -p data && sudo chown 1000:1000 data
docker compose up -d --build
```

After every change to `.env`, run `docker compose up -d --force-recreate`. A plain `restart` keeps the old values.

## Add AI

Use an API key, your Claude subscription, or both.

### With an API key

Fill in **one** key in `.env` and restart. With more than one, set `AI_PROVIDER` too: Gift Scout refuses to guess which account to bill.

| Provider | Setting | Default models | Web search |
|---|---|---|---|
| Google Gemini | `GEMINI_API_KEY` | `gemini-3.5-flash-lite` | Google Search |
| OpenAI | `OPENAI_API_KEY` | `gpt-6-luna` | Built in |
| Anthropic | `ANTHROPIC_API_KEY` | `claude-sonnet-4-6`, and `claude-haiku-4-5` for searching | Built in |
| Any OpenAI-compatible server (Ollama, LM Studio, vLLM, OpenRouter) | `AI_BASE_URL` and `AI_MODEL`, `AI_API_KEY` if it needs one | none | **No: brainstorm only** |

**Brainstorm only** means the model suggests from memory. Links it gives are still opened and checked. A link that does not work is dropped and the idea is kept, marked as not confirmed.

### With your Claude subscription

If [Claude Code](https://claude.com/claude-code) is installed and signed in on the same machine, under the same user, Gift Scout can run on it without an API key:

```env
CLAUDE_CLI_ENABLED=1
```

- It uses your plan's usage limits, so there is no API bill and `MONTHLY_BUDGET_USD` does not count it.
- Before every request, Gift Scout checks `claude auth status`. It refuses to run in this mode unless the CLI is signed in to a Claude.ai subscription account, so it cannot bill an API account by mistake. To sign in, run `claude auth login`.
- Searches are slower: each of the four may take up to 15 minutes.
- The CLI gets no access to your files, no settings or plugins, and none of the keys or passwords from `.env`. It can only search and open web pages, and only during a search.
- If the command is not found, set `CLAUDE_BIN` to its full path. The bundled Docker image does not contain it, so run Gift Scout with Node directly.

**With both set up,** switch between Subscription and API in Settings at any time, without a restart. A running search finishes on what it started with. `AI_MODE` says which one is used until you choose.

### What an API key costs

You pay the provider directly. One search is one planning call, four web searches and one choosing call.

`MONTHLY_BUDGET_USD` (10 by default, 0 turns it off) stops new AI calls once the month's estimate would pass it. How it works:

- Before every request it reserves a high estimate: the full answer, a generous allowance for search results, and five web searches.
- When the answer says what was used, that replaces the reservation, whether it is lower or higher. If the answer never comes, or the app crashes, the reservation stays.
- OpenAI and Anthropic are told to stop at five searches. **Gemini has no such setting:** Google decides how many searches a request makes, so one request can cost more than was reserved. The next ones are then stopped sooner.
- Models that are not in the price table in `src/pricing.mjs` count at a high price. For a free local model, set `MONTHLY_BUDGET_USD=0`.

**It is a conservative guard based on local estimates, not a cap on your bill.** It cannot see other uses of the key, and providers change prices. Set a hard limit with your provider as well.

## Privacy

- Everything lives in `./data`: the database and a daily copy, 14 kept. No analytics, no other server.
- Two functions in `src/privacy.mjs` decide what an AI provider sees: `outbound()` for searches and `outboundProfile()` for the chat.
- They take out the names of everyone on your list, links, emails, phone numbers, street addresses, postal codes and dates. An age is sent, never the birthday.
- **Show exactly what will be sent** on the search page prints that text before you send it. The finished search keeps a copy.
- The filter works on patterns. A name that is not on your list, or an unusual address, can get through, so glance over the preview.
- On a subscription, the Claude CLI opens web pages from your machine during a search, by its own rules. It knows about the recipient only what the preview shows.
- Shops see a normal page visit from your server when a link is checked. Product pictures load from the shop in your browser.

## On your phone

By default only this computer can reach Gift Scout, and no password is needed. As soon as other devices can, it insists on a password, unless you set `ALLOW_UNAUTHENTICATED_LAN=1`.

To keep the password itself out of `.env`, run `npm run hash-password`, type it, and put the `APP_PASSWORD_HASH=...` line it prints in `.env` instead of `APP_PASSWORD`. You still sign in with the password.

### Trusted home Wi-Fi

```env
HOST=192.168.1.50
APP_PASSWORD='choose-a-strong-password'
```

Open **http://192.168.1.50:3030**. This is plain HTTP, so only use it on a network you trust. With `HOST=0.0.0.0`, list your addresses in `ALLOWED_HOSTS`.

### HTTPS through a proxy on the same machine (recommended)

```env
HOST=127.0.0.1
APP_URL=https://gifts.example.com
APP_PASSWORD='choose-a-strong-password'
TRUST_PROXY=xff
```

- **Caddy:** `gifts.example.com { reverse_proxy 127.0.0.1:3030 }`
- **nginx:** pass on `Host`, `X-Forwarded-For` and `X-Forwarded-Proto`.
- **Tailscale Serve:** `tailscale serve --bg 3030`, with your tailnet name in `APP_URL`.
- **Cloudflare Tunnel:** `TRUST_PROXY=cloudflare`, so the visitor's address comes from `CF-Connecting-IP`.

`TRUST_PROXY` believes those headers **only from a proxy that connects from this same machine** (`127.0.0.1` or `::1`). They decide who gets locked out after wrong passwords and whether a visit counts as HTTPS.

**Docker behind a proxy:** with the bundled `docker-compose.yml`, the proxy reaches the container over a bridge network, not from `127.0.0.1`, so its headers are ignored. Either run Gift Scout with Node directly, or edit `docker-compose.yml`: add `network_mode: host`, change `HOST` to `127.0.0.1` and remove `ports`.

With an `https://` `APP_URL`, sign in at that address. The cookie is marked Secure, so signing in over plain HTTP does not stick.

Then open it on your phone and choose **Add to Home screen**.

## Calendar feed

Settings shows a private link to subscribe to. Your calendar app has to be able to reach that address. Google Calendar fetches it from the internet, so it needs a public one.

Anyone with the link can read names and dates. **Rotate calendar token** in Settings makes a new link and stops the old one. From a terminal: `npm run reset-ics-token`.

## Automatic searches

Set `CRON_SECRET` to 16 characters or more, and let any scheduler call this once a day:

```bash
curl -X POST -H "x-cron-secret: $CRON_SECRET" http://127.0.0.1:3030/api/cron/upcoming
```

It starts a search for every occasion in the next `AUTO_SCOUT_DAYS` days (30 by default) that has had no search for that date and has nothing bought or wrapped. It stops when the monthly limit has no room for another one.

## Settings

Real environment variables always win over `.env`. Put values with spaces, `#` or `$` in single quotes. Restart after a change.

| Variable | Default | What it does |
|---|---|---|
| `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | empty | Your AI key. One is enough. |
| `AI_PROVIDER` | empty | `gemini`, `openai`, `anthropic` or `openai-compatible`. Needed when more than one is set up. |
| `AI_BASE_URL`, `AI_API_KEY` | empty | An OpenAI-compatible server, up to and including `/v1`. |
| `AI_OUTPUT_MODE` | `auto` | For that server: `auto`, `json_schema`, `json_object` or `prompt`. |
| `AI_MODEL` | per provider | One model for everything. |
| `AI_PLAN_MODEL`, `AI_SCOUT_MODEL` | per provider | A model for planning, choosing and chat, and one for searching. |
| `CLAUDE_CLI_ENABLED` | `0` | `1` lets Gift Scout use the Claude CLI on this machine. |
| `CLAUDE_BIN` | `claude` | The command, or its full path. |
| `CLAUDE_PLAN_MODEL`, `CLAUDE_SCOUT_MODEL` | `sonnet` | For the CLI: a model for planning, choosing and chat, and one for searching. |
| `CLAUDE_EFFORT` | empty | For the CLI: `low`, `medium`, `high` or `max`. Not used for haiku. |
| `AI_MODE` | `api` | With a key and the CLI: `api` or `subscription`, until you choose in Settings. |
| `MONTHLY_BUDGET_USD` | `10` | Stops new API calls when this month's local estimate would pass it. An estimate, not a cap on the bill. `0` turns it off. |
| `APP_TZ` | `America/New_York` | Time zone for dates. |
| `COUNTRY`, `CURRENCY` | `US`, `USD` | Where shops must ship to, and the currency prices are checked in. |
| `HOST`, `PORT` | `127.0.0.1`, `3030` | Where the server listens. |
| `ALLOWED_HOSTS` | empty | The addresses you type in the browser, separated by commas. |
| `APP_PASSWORD` | empty | 8 to 200 characters. Changing it signs out every device. |
| `APP_PASSWORD_HASH` | empty | Instead of `APP_PASSWORD`, made with `npm run hash-password`. A new hash signs out every device. |
| `ALLOW_UNAUTHENTICATED_LAN` | `0` | `1` skips the password on a network. Not recommended. |
| `APP_URL` | empty | The full address behind an HTTPS proxy. |
| `TRUST_PROXY` | `0` | `xff` or `cloudflare` for a proxy on this machine. |
| `CRON_SECRET`, `AUTO_SCOUT_DAYS` | empty, `30` | Automatic searches. |
| `DATA_DIR` | `./data` | Where the database lives. |

Mother's Day and Father's Day follow the US dates (second Sunday of May, third Sunday of June). If yours fall on other days, add them as "Something else".

## Security

- Strict `Host` list against DNS rebinding, same-origin check on every form, strict Content Security Policy.
- Password hashed with scrypt, 8 wrong tries per visitor in 15 minutes and 60 an hour for everybody.
- Links are opened only over HTTPS on public addresses. The address is checked after the name is looked up and again after every redirect, so a link cannot reach into your network.
- AI keys go out in one header to one host, never through a redirect, and are removed from every error message.

**Backup and restore:** copies are in `data/snapshots`. To go back, stop Gift Scout, delete `data/gift-scout.db-wal` and `data/gift-scout.db-shm`, copy a snapshot over `data/gift-scout.db`, and start it again.

## Development and tests

```bash
npm test
```

Runs on Node's built-in test runner with made-up shops and AI answers: no key, no subscription, no network, no cost.

| File | Holds |
|---|---|
| `src/privacy.mjs` | What may leave the app |
| `src/ai.mjs`, `src/validate.mjs`, `src/pricing.mjs` | Providers, Claude CLI, answer checks, spend limit |
| `src/research.mjs`, `src/profiler.mjs` | The search and the chat, with their prompts |
| `src/shop.mjs` | Opening and reading shop pages safely |
| `src/ideas.mjs` | Clues, gifts, budgets, undo |
| `src/server.mjs`, `src/pages.mjs`, `public/` | Routes, pages, styles |

## License

[MIT](LICENSE). Not affiliated with Google, OpenAI, Anthropic or any shop.
