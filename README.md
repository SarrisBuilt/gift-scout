# Gift Scout

**A private, self-hosted gift list that remembers the hints, finds real gifts and checks every price.**

[![Node >= 24](https://img.shields.io/badge/Node-%3E%3D24-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Zero npm dependencies](https://img.shields.io/badge/npm%20dependencies-0-1E7E28)](#development-and-tests)
[![Docker ready](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)](#run-with-docker)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Someone mentions in March that their gloves have a hole. Gift Scout still knows in December. It keeps people, hints, dates, sizes, budgets and hiding spots in one SQLite file on your own machine. Add an AI key, or use a subscription you already have, if you want a scout that searches the web for you. It never buys anything.

![Gift Scout mobile interface: clues, occasions and budgets, a saved gift with a verified price and a hiding spot, and the scout's search angles in review](docs/images/ui-strip.jpg)

## What it does

**Without any AI, for $0:**

- **Drop a clue:** type a hint or paste a product link from the box on Home. A link becomes a saved gift, with title, picture, price and stock read from the shop's page.
- **Tracker:** Saved, Bought, Wrapped, with what you paid and where you hid it. Every step has an Undo.
- **Budgets:** spent against planned per occasion, and for the next 60 days together.
- **Re-check price & stock:** one tap opens the shop page again and shows "Price dropped $45 to $38".
- **Calendar feed:** occasions with reminders in Apple Calendar, Google Calendar or Outlook. It never mentions a gift.

**With your own AI key, or your Antigravity, Claude or ChatGPT subscription:**

- **Gift profiler:** start with a name and chat. It asks one or two sharp questions at a time and fills in the profile as you talk. Every update is shown, with one-tap Undo.
- **Gift scout:** plans four angles, searches the web for each, opens every shop page itself, and ranks what survives. Pick the kind of gift: balanced, everyday luxury, sentimental, shared experience, or unexpected.
- **You see the angles first:** **Plan 4 angles first** stops after planning. Reword, drop or add angles (up to four), then send the scout out. Other searches go on meanwhile. **Find gifts now** skips this.
- **Size of the gift:** any price, main centerpiece, mid-tier, or small add-on. The scout aims for that part of your budget and never outside it.
- **Teach it with one tap:** **More like this** on any gift starts a search in the same spirit. **Not for them** offers quick reasons (Too cheap, Too generic, Wrong style, Already has similar, Too weird) that the next search takes into account.
- **Verified means verified:** a price in your currency read from the shop's own page, matching product, in stock, every version inside the budget. Everything else is listed under "Confirm before buying".

## Quickstart

```bash
git clone https://github.com/SarrisBuilt/gift-scout.git
cd gift-scout
cp .env.example .env
npm start
```

Open **http://localhost:3030**. There is no `npm install` and no build step. It needs [Node 24](https://nodejs.org) or newer.

This works natively on **Linux, macOS and Windows**, with API keys and with subscription CLIs. On Windows use PowerShell or a command prompt, and `copy` instead of `cp`. WSL2 is not needed.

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

Use API keys, subscription CLIs, or both, one or [several at once](#several-at-once). Nothing is used until you turn it on in Settings or name it in `.env`.

**Settings > AI provider** always shows all of them: the three CLIs with a switch each, and the four kinds of API with what `.env` has for them (Configured, Excluded or Not set, never the key). Below is one form for who runs the AI, a model with its effort for planning and for searching, and **Custom API models** to add or remove API model IDs without restarting. What cannot be picked now is greyed and says why.

![Gift Scout AI provider Settings card showing all three connected subscription CLIs with toggles, all four API and local server options, planning and searching model/effort menus, and Custom API models](docs/images/settings-ui.png)

### With an API key

Fill in **one** key in `.env` and restart. With more than one, set `AI_PROVIDER` too, or list them in `AI_API_PROVIDERS`: Gift Scout refuses to guess which account to bill.

| Provider | Setting | Default model | Web search |
|---|---|---|---|
| Google Gemini | `GEMINI_API_KEY` | `gemini-3.5-flash-lite` | Google Search |
| OpenAI | `OPENAI_API_KEY` | `gpt-6-luna` | Built in |
| Anthropic | `ANTHROPIC_API_KEY` | `claude-sonnet-4-6`, and `claude-haiku-4-5` for searching | Built in |
| Any OpenAI-compatible server (Ollama, LM Studio, vLLM, OpenRouter) | `AI_BASE_URL` and `AI_MODEL`, `AI_API_KEY` if it needs one | none | **No: brainstorm only** |

**Brainstorm only** means the model suggests from memory. Links it gives are still opened and checked. A link that does not work is dropped and the idea is kept, marked as not confirmed.

### With a subscription

If one of these is installed and signed in on the same machine, under the same user, Gift Scout can run on it without an API key. **Connected subscription CLIs** in Settings lists all three, says which are connected, and has an on/off switch for each. No `.env`, no restart.

| CLI | Name in `.env` | Default model | Sign in with |
|---|---|---|---|
| [Antigravity CLI](https://antigravity.google) | `agy` | `Gemini Helium (High)` | `agy` |
| [Claude Code](https://claude.com/claude-code) | `claude` | `sonnet` | `claude auth login` |
| [OpenAI Codex CLI](https://github.com/openai/codex) | `codex` | `gpt-6-astra` | `codex login` |

- **Off until you say so.** A CLI is never used just because it is installed.
- **The switch wins.** Once you set it, on or off, it counts over `.env`, also after a restart. Until then, a CLI named in `.env` is on (`AI_PROVIDER=claude`, for example) and the others are off.
- **Only one that is connected can be turned on.** The first one you turn on, with no other AI set up, is used at once. After that you pick the default provider yourself.
- **Turning one off stops what was going to use it.** If it was your default, the AI pauses until you pick another. A search that waits for it ends with a message, one in review waits, and one that is running stops at its next question.
- **Looking costs nothing.** Settings asks each program for its options and who is signed in, and Antigravity for its models. No question goes to an AI. The result is kept for 15 seconds; **Refresh** asks at once.
- **What runs on your subscription is not counted here.** It uses the limits of your plan. `MONTHLY_BUDGET_USD` does not see it.
- **Only a subscription will do.** Whatever Settings showed, before every question Gift Scout checks how the CLI is signed in. When that is an API account, or not clear, nothing is sent.
- **A failure never moves to an API key.** At the limit of your plan, or signed out, the question ends with a message.
- **Neither does a change to `.env`.** Once Gift Scout has run on a subscription, that counts as your choice. Take the CLI out of `.env`, and the AI pauses until you pick something else in Settings, even if an API key is there.
- **What the CLI prints stays private.** The server log gets an exit code or a short reason, never the program's own words.
- **It gets no keys, files or settings.** None of the keys or passwords from `.env` reach it, and its own tools, MCP servers, hooks and rules are turned off. During a search it may use its web search, nothing else. If another tool starts anyway, it is stopped at once.
- **It has to know the options for that.** Before the first question, Gift Scout reads the CLI's own `--help`. When an option it relies on is missing, nothing is sent. Update the CLI, then try again.
- Searches are slower: each of the four may take up to 15 minutes.
- If the command is not found, set `AGY_BIN`, `CLAUDE_BIN` or `CODEX_BIN` to its full path. [On Windows](#subscription-clis-on-macos-and-windows) that is the `.exe` file or the Node script. The bundled Docker image contains none of them, so run Gift Scout with Node directly.

**Codex** runs in a private, temporary home folder that holds only a checked copy of your `auth.json`, so your `AGENTS.md` and `config.toml` stay out of it. The copy is deleted after every question.

- `auth.json` has to be a regular file that belongs to you and that nobody else can read (`chmod 600`; on Windows your user profile sees to that). Neither it nor a folder above it may be a link.
- A sign-in that is only in the system keyring, such as the macOS keychain, is not supported. Put `cli_auth_credentials_store = "file"` in Codex's `config.toml` and run `codex login` again.
- A sign-in that could run out during the question, or that does not say how long it lasts, is refused, because a renewal inside the copy would be lost. Run `codex login` again when Gift Scout asks for it.

**Antigravity** has to show that it runs on a plan, before every question:

- Its `settings.json` may not set `modelProvider`, which would move it to an API key or another service. Neither that file nor a folder above it may be a link.
- `agy usage` has to list the limits for Gemini models, and the plan has to be one that Gift Scout knows as a subscription. The server log names a plan it does not know.
- Gift Scout stops when 3% of the plan's limit is left (`AGY_QUOTA_RESERVE`), and uses Gemini models only.

### Subscription CLIs on macOS and Windows

They run natively on both, and never through a shell.

- **macOS:** Codex may keep its sign-in in the keychain, where Gift Scout cannot read it. Put `cli_auth_credentials_store = "file"` in `~/.codex/config.toml`, then run `codex login` again.
- **Windows, finding the CLI:** the folders in `PATH` are searched in order, and `.exe` comes before `.cmd`. A `.cmd` file is never run itself. When npm, pnpm or yarn wrote it for a Node program, Gift Scout starts that program directly. One that sets variables such as `NODE_PATH`, as pnpm often does, or that stands for an `.exe` file is not accepted.
- **Windows, when Settings asks for it:** set `AGY_BIN`, `CLAUDE_BIN` or `CODEX_BIN` to the full path of the `.exe` file or of the Node script (`.js`, `.mjs` or `.cjs`), such as `CLAUDE_BIN='C:\Program Files\Claude\claude.exe'`. Use single quotes or none, because in double quotes `\n` and `\t` mean something else. Network folders (`\\server\share`) are not accepted.
- **Windows, keeping hold of the CLI:** each one runs in a Windows job object, so that whatever it starts ends with it. Node cannot make one. So Gift Scout starts one hidden Windows PowerShell, which comes with Windows, and compiles a small helper in it (`Add-Type`) when a CLI is first used. Where an antivirus program or a policy blocks that, no CLI is started: Settings says so, and the server log says why. Allow it for Gift Scout, or use an API key.
- **Windows, who can read your files:** there is no `chmod 600` there. Your sign-ins and the database are protected by the permissions of the folder they are in, so keep Gift Scout and its data inside your own user profile, on an NTFS drive.
- **Windows, `agy`:** the folders of Gift Scout and of Node may not have `%`, `!`, `&` or `^` in their path. The check that keeps the tools of `agy` turned off cannot be started safely from there, so nothing is sent.
- **When a CLI cannot be ended,** or cannot be shown to be the one Gift Scout started, the folder of that question stays in `data/tmp` and is looked at again at the next start. So does the one of a question that was cut off by stopping Gift Scout. One that stays for good can hold a copy of the Codex sign-in: once no CLI is running any more, you can delete it.

### Both together

Set up the API key as above, and name the CLI in `AI_SUB_PROVIDER`:

```env
GEMINI_API_KEY=your-key
AI_SUB_PROVIDER=codex
```

Or leave out `AI_SUB_PROVIDER` and turn the CLI on in Settings. Switch between Subscription and API there at any time, without a restart. A search keeps the way and the models it was started with, also while it waits or is in review. If you take those out of `.env` meanwhile, it stops with a message. `AI_MODE=api` says that it starts with the API.

`AI_MODE=subscription` says more: a key that is merely there is left out. Settings shows it as Excluded, and it cannot be picked, for a search either. To have it on offer, name it in `AI_PROVIDER` or `AI_API_PROVIDERS`. Without a CLI in `.env`, the one you turned on in Settings is used. While none is on, nothing runs.

If you take the one you chose out of `.env`, or turn it off, the AI pauses. It does not move to the other one until you choose that in Settings. **Save** in Settings counts as choosing the provider it shows, also when it is the only one.

`CLAUDE_CLI_ENABLED=1` from earlier versions still works. It means `AI_SUB_PROVIDER=claude`.

### Several at once

Turn on as many subscriptions in Settings as you like. Or list every subscription and every API you want on offer:

```env
AI_SUB_PROVIDERS=agy,claude,codex
AI_API_PROVIDERS=gemini,anthropic
GEMINI_API_KEY=your-key
ANTHROPIC_API_KEY=your-other-key
AI_DEFAULT_ROUTE=subscription:claude
```

- **Settings** shows them all. The one you pick there is used from the next chat turn or search on.
- **Model for this search** on the search page has a provider list too, for that one search. Settings stay as they are.
- **Which one it starts with:** `AI_DEFAULT_ROUTE` (`subscription:` or `api:`, then the provider), or just the name in `AI_PROVIDER`. `AI_MODE` is enough when only one of that kind is set up. If none of them decides it, the AI waits until you pick one in Settings.
- **Models:** each provider has its own settings: `AGY_`, `CLAUDE_`, `CODEX_`, `GEMINI_`, `OPENAI_`, `ANTHROPIC_` or `COMPATIBLE_` (for `AI_BASE_URL`), followed by `MODEL`, `PLAN_MODEL`, `SCOUT_MODEL`, `MODELS`, `EFFORT` or `CUSTOM_EFFORTS`. With two or more subscriptions in `.env`, `AI_SUB_MODEL` and the like are refused, and with two or more APIs `AI_MODEL` and the like, because a model name belongs to one provider.
- **Every listed API needs its key.** All of them share the one monthly limit.
- **Nothing takes over for another one.** A provider that fails, or that you take out of `.env`, ends the question with a message.
- Settings that contradict each other turn the AI off and say which line to change. `AI_PROVIDER=claude` without `AI_SUB_PROVIDERS` still means that CLI and no API at all.

### Choosing a model and its effort

Settings has one list for planning, which also chooses the gifts and runs the profile chat, and one for searching. Next to each is the effort: how hard the model thinks. Each provider keeps its own choice. `AI_MODELS` (for an API) and `AI_SUB_MODELS` (for the CLI) add models to the lists, up to 50 in all. So does the provider's own setting, such as `GEMINI_MODELS`, which also works with several. **Model for this search** on the search page picks others for one search only.

**Custom API models** in Settings adds a model to an API by its ID, without `.env` and without a restart. Pick the API under **Active provider**, type the ID as the provider writes it (`gemini-2.5-pro`, `llama3.2-vision:11b`), and press **Add**. It is then in the lists. **Remove** takes it out again.

- This is for APIs and your own server. A subscription CLI has its own models.
- Gift Scout does not ask the provider whether it has that model. If it does not, the first question ends with its message.
- Models that are built in or come from `.env` cannot be removed there, and they count first towards the 50.
- **A model that is picked and then goes away is never replaced.** The AI pauses until you pick another one in Settings. A search that waits, or has questions left to ask, sends nothing more to that model. A request that is already on its way is not called back.

| Provider | Models on offer | Effort |
|---|---|---|
| Antigravity | every Gemini model your plan lists, except Orchestrator | part of the name, such as `Gemini Neon (High)` |
| Claude Code | `opus`, `sonnet`, `haiku` | `low` to `max`, `high` unless you choose. None for `haiku` |
| Codex | what Codex has on file for your account, else `gpt-6-astra` and `gpt-5.6-luna` | `low` to `max`, and `ultra` for `gpt-6-astra`. `medium` unless you choose |
| Google Gemini | `gemini-3.5-flash-lite`, `gemini-3.8-flash` | `low` to `high`, and `minimal` for `gemini-3.5-flash-lite` |
| OpenAI | `gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.2-sol` | `low` to `xhigh` |
| Anthropic | Sonnet and Opus 5.5 and 5.6, `claude-sonnet-4-6`, `claude-haiku-4-5` | `low` to `max`, without `xhigh` for `claude-sonnet-4-6`. None for `claude-haiku-4-5` |
| OpenAI-compatible server | the ones you name | `low` to `xhigh`, if the server knows `reasoning_effort` |

- Every model with an effort also has `default`: nothing about it is sent, and the provider decides. With an API key that is the start.
- A model you add yourself, in Settings or in `.env`, has only `default`, because Gift Scout does not guess what it can do. On your own server it has the levels in the table, and starts at `default`. List its levels in `AI_CUSTOM_EFFORTS` (or `AI_SUB_CUSTOM_EFFORTS`, or `CODEX_CUSTOM_EFFORTS` and the like), such as `low,medium,high`. Full Claude names, such as `claude-opus-5-6`, are known.
- From `high` up, answers get more room and more time, because thinking counts as output. On an API key the monthly limit reserves more for them.
- `AI_EFFORT` in `.env` sets it for the API, `AI_SUB_EFFORT` for the CLI, `CLAUDE_EFFORT` and the like for one provider.
- Without a CLI in `.env`, the `AI_SUB_` settings are for the one you turn on in Settings, and without an API the `AI_` ones are too. A model or effort that belongs to another CLI is left out, and the provider's own settings come first.
- A level that the provider itself refuses ends the question with its message.

### What an API key costs

You pay the provider directly. One search is one planning call, up to four web searches (one per angle) and one choosing call.

`MONTHLY_BUDGET_USD` (10 by default, 0 turns it off) stops new AI calls once the month's estimate would pass it. How it works:

- Before every request it reserves a high estimate: the full answer, a generous allowance for search results, and five web searches.
- When the answer says what was used, that replaces the reservation, whether it is lower or higher. If the answer never comes, or the app crashes, the reservation stays.
- OpenAI and Anthropic are told to stop at five searches. **Gemini has no such setting:** Google decides how many searches a request makes, so one request can cost more than was reserved. The next ones are then stopped sooner.
- Models that are not in the price table in `src/pricing.mjs`, such as most of those you add in Settings, count at a high price: $10 for a million tokens in and $50 for a million out. That is a guess on the safe side, not what the provider charges, so the limit may stop you early. For a free local model, set `MONTHLY_BUDGET_USD=0`.

**It is a conservative guard based on local estimates, not a cap on your bill.** It cannot see other uses of the key, and providers change prices. Set a hard limit with your provider as well.

## Privacy

- Everything lives in `./data`: the database and a daily copy, 14 kept. No analytics, no other server.
- Two functions in `src/privacy.mjs` decide what an AI provider sees: `outbound()` for searches and `outboundProfile()` for the chat.
- They take out the names of everyone on your list, links, emails, phone numbers, street addresses, postal codes and dates. An age is sent, never the birthday.
- **Show exactly what will be sent** on the search page prints that text before you send it. The finished search keeps a copy.
- The filter works on patterns. A name that is not on your list, or an unusual address, can get through, so glance over the preview.
- On a subscription, the CLI gets the same text as an API would, and searches the web with its own search tool. It knows about the recipient only what the preview shows.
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
| `AI_PROVIDER` | empty | `gemini`, `openai`, `anthropic` or `openai-compatible`: needed when more than one is set up. `agy`, `claude` or `codex`: start on that subscription, and use no API. |
| `AI_API_PROVIDERS` | empty | Several API providers to switch between in the app, comma separated (`gemini,anthropic`). Each needs its key. |
| `AI_SUB_PROVIDERS` | empty | Several subscription CLIs to start turned on, comma separated (`agy,claude,codex`). Settings switches win over it. |
| `AI_DEFAULT_ROUTE` | empty | Starting route when multiple providers are configured (`subscription:claude`, `api:openai`, etc.). |
| `AI_BASE_URL`, `AI_API_KEY` | empty | An OpenAI-compatible server, up to and including `/v1`. |
| `AI_OUTPUT_MODE` | `auto` | For that server: `auto`, `json_schema`, `json_object` or `prompt`. |
| `AI_MODEL` | per provider | One model for everything `AI_PROVIDER` does. |
| `AI_PLAN_MODEL`, `AI_SCOUT_MODEL` | per provider | A model for planning, choosing and chat, and one for searching. |
| `AI_MODELS` | empty | More models to choose from in Settings, separated by commas. For an API, Settings can add them too. |
| `AI_EFFORT` | per model | How hard the model thinks, see [Choosing a model and its effort](#choosing-a-model-and-its-effort). `default` sends nothing. |
| `AI_CUSTOM_EFFORTS` | `default` | The levels of models Gift Scout does not know, separated by commas. |
| `AI_SUB_PROVIDER` | empty | `agy`, `claude` or `codex` next to an API key. The switch in Settings wins over it. |
| `AI_SUB_MODEL`, `AI_SUB_PLAN_MODEL`, `AI_SUB_SCOUT_MODEL`, `AI_SUB_MODELS`, `AI_SUB_EFFORT`, `AI_SUB_CUSTOM_EFFORTS` | per CLI | The same, for the subscription CLI. |
| `AI_MODE` | `api` | With both set up: `api` or `subscription`, until you choose in Settings or it has run on a subscription. `subscription` also leaves out a key that `AI_PROVIDER` or `AI_API_PROVIDERS` does not name. |
| `AGY_BIN`, `CLAUDE_BIN`, `CODEX_BIN` | `agy`, `claude`, `codex` | The command, or its full path. On Windows the full path of the `.exe` file or of the Node script. |
| `AGY_QUOTA_RESERVE` | `0.03` | For agy: the share of the plan's limit to leave alone. `0` leaves nothing. |
| `AGY_REQUIRE_TIER` | empty | For agy: run only on a plan whose name contains this. |
| `CLAUDE_EFFORT` | `high` | For claude: `default`, `low`, `medium`, `high`, `xhigh` or `max`. Not used for haiku. |
| `CLAUDE_CLI_ENABLED`, `CLAUDE_PLAN_MODEL`, `CLAUDE_SCOUT_MODEL` | empty | From earlier versions, still read. |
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
| `DATA_DIR` | `./data` | Where the database lives. A relative path counts from the folder you start Gift Scout in. |

Mother's Day and Father's Day follow the US dates (second Sunday of May, third Sunday of June). If yours fall on other days, add them as "Something else".

## Security

- Strict `Host` list against DNS rebinding, same-origin check on every form, strict Content Security Policy.
- Password hashed with scrypt, 8 wrong tries per visitor in 15 minutes and 60 an hour for everybody.
- Links are opened only over HTTPS on public addresses. The address is checked after the name is looked up and again after every redirect, so a link cannot reach into your network.
- AI keys go out in one header to one host, never through a redirect, and are removed from every error message. So are sign-in tokens, email addresses and file paths.

**Backup and restore:** copies are in `data/snapshots`. To go back, stop Gift Scout, delete `data/gift-scout.db-wal` and `data/gift-scout.db-shm`, copy a snapshot over `data/gift-scout.db`, and start it again.

## Development and tests

```bash
npm test
```

Runs on Node's built-in test runner with made-up shops and AI answers: no key, no subscription, no network, no cost. GitHub runs it on Linux, macOS and Windows for every push to `main` (`.github/workflows/ci.yml`).

| File | Holds |
|---|---|
| `src/privacy.mjs` | What may leave the app |
| `src/ai.mjs`, `src/validate.mjs`, `src/pricing.mjs` | Settings, API providers, answer checks, spend limit |
| `src/cli-providers.mjs`, `src/agy-gate.mjs` | Subscription CLIs: sign-in checks, no tools |
| `src/cli-exec.mjs`, `src/windows-jobs.mjs`, `src/paths.mjs` | Finding, starting and ending them on each system, and clean-up |
| `src/research.mjs`, `src/profiler.mjs` | The search and the chat, with their prompts |
| `src/shop.mjs` | Opening and reading shop pages safely |
| `src/ideas.mjs` | Clues, gifts, budgets, undo |
| `src/server.mjs`, `src/pages.mjs`, `public/` | Routes, pages, styles |

## License

[MIT](LICENSE). Not affiliated with Google, OpenAI, Anthropic or any shop.
