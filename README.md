# plent

Ent, a plant care assistant that tracks household plants and sends daily care reminders.

## Development

Requires Node 26 (see `.node-version`) and Docker (Docker Desktop or
[Colima](https://github.com/abiosoft/colima)).

```sh
npm ci
cp .env.example .env              # then adjust
```

### Local database

[Task](https://taskfile.dev) (`brew install go-task`) wraps the local Postgres setup; `task --list`
shows every task. Task is optional: CI and the npm scripts don't use it.

```sh
task db                           # start Postgres and migrate it to the latest schema
task db:stop                      # stop the containers, keeping the data
task db:reset                     # delete the database and start again empty (asks first)
```

On macOS, `task db` first starts a Colima VM when no Docker daemon is reachable, with the checkout
mounted into it. To mount a wider folder (e.g. one holding several repos), set `COLIMA_MOUNT` in
`.env`. The mount is fixed when the VM is created, so `task colima:stop` before changing it.

Without Task, the same with Docker Compose:

```sh
docker compose up -d --wait postgres
docker compose run --rm migrate   # or `npm run db:migrate` from the host
```

With Colima, start the VM yourself first and pass `--mount <folder>:w` for the checkout if it lives
outside your home folder (or behind a symlink out of it); otherwise Compose can't mount the repo.

`npm run db:migrate -- down` rolls back one migration.

| Command                    | What it does                                         |
| -------------------------- | ---------------------------------------------------- |
| `npm run lint`             | ESLint (typescript-eslint strict, type-checked)      |
| `npm run format:check`     | Prettier check (`npm run format` to fix)             |
| `npm run typecheck`        | `tsc --noEmit`                                       |
| `npm test`                 | Unit tests                                           |
| `npm run test:integration` | Integration tests against Postgres at `DATABASE_URL` |
| `npm run build`            | Compile `src/` to `dist/`                            |
| `npm run repl`             | Chat with the agent in the terminal (needs a model)  |
| `npm run eval`             | Run the eval suite against a model                   |
| `npm start`                | Run the bot (WhatsApp, pipeline, agent)              |
| `npm run seed:admin`       | Make your WhatsApp number the bot's admin            |
| `npm run wa:pair`          | Pair the bot's WhatsApp number                       |
| `npm run wa:listen`        | Connect WhatsApp and print the triggers it sees      |

Source files import each other with `.ts` extensions: Node 26 runs TypeScript directly, and `tsc`
rewrites the extensions when it builds.

## Configuration

Environment variables, validated at startup by `src/config.ts` (see `.env.example`):

- `DATABASE_URL` (required), `NODE_ENV`, `LOG_LEVEL`, `GCP_PROJECT`.
- `KMS_KEY`, for WhatsApp: the Cloud KMS key that wraps the session's data key (see below).
- The agent's model, `MODEL_PROVIDER` and `MODEL_ID`, plus an optional `MODEL_BASE_URL`:
  - `vertex-anthropic` (Claude) or `vertex-google` (Gemini) go through Vertex AI with Application Default
    Credentials and `GCP_PROJECT`. Each model is served from its own `MODEL_LOCATION`, wherever Vertex
    offers it, independent of the app's region. Only EU locations (`eu`, `europe-west1`, …) are accepted
    unless `MODEL_ALLOW_NON_EU=true`.
  - `anthropic`, `google` or `openai` call the Anthropic, Gemini or OpenAI API directly with
    `ANTHROPIC_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` or `OPENAI_API_KEY`, to test with a real model
    without GCP. They're refused in production.

  `npm run model:ping` sends the configured model one short prompt and prints the reply.

Logs are JSON lines with a Cloud Logging `severity`. They carry IDs and statuses, never message bodies:
`body`, `text`, `prompt` and similar keys are removed.

## The agent

`src/agent/` answers one trigger message at a time: it builds the context (household block with short
plant and note refs like `p1` and `n1`, the last 20 messages or 72 hours, the message and what it
quotes), lets the model call its nine tools for up to five steps, and post-processes the reply for
WhatsApp. Each tool call is recorded in `tool_calls` with its effect, so a retried trigger replays it
instead of running it twice. The system prompt is in `src/agent/prompt.ts`.

**REPL.** `npm run repl -- [--chat dev] [--as Anna] [--tz Europe/Warsaw]` chats with the agent through
the fake chat adapter, as a group household in the database at `DATABASE_URL` (activated on first
use). Type messages as the current sender; `/as <name>` switches sender, `/reply` quotes Ent's last
message with your next one, `/digest` sends today's reminder. Tool calls are shown under each reply.

**Evals.** `npm run eval` runs every scenario in `evals/scenarios/` three times on a scratch database
each; a scenario passes when two runs pass. Checks look at the database and the tool calls, never at
the wording. Options: `--model provider:id` (repeat to compare models; keys and locations come from the
usual variables), `--only name,name`, `--runs`, `--pass`, `--concurrency`. A JSON report goes to
`evals/results/`.

## WhatsApp

`src/channels/whatsapp/` connects the bot's number through [Baileys](https://github.com/WhiskeySockets/Baileys)
(the official `baileys` package, pinned to an exact version and left out of Dependabot's auto-merge). It
passes on triggers only: DMs, mentions of the bot by phone number or LID, and replies to the bot's
messages. Ordinary group messages are dropped before anything is stored. In the text, the bot's mention
is removed and other people's become `@member`, so phone numbers never reach the model. Disconnects are
retried with exponential backoff, and one that lasts 10 minutes is logged as an error
(`whatsapp_disconnected_long`). A logout (`whatsapp_logged_out`) or another session taking over
(`whatsapp_replaced`) stops the WhatsApp side until the number is paired again.

**The session** (Baileys' creds and signal keys) lives in `wa_auth_state`, with each value AES-256-GCM
encrypted under its row key with a 256-bit data key. The data key is stored only wrapped by the Cloud KMS
key `KMS_KEY` (plent-infra output `auth_state_kek`), in `crypto_keys`, and is unwrapped once at startup
with Application Default Credentials.

**Pairing.** Each environment's number is paired once, into the database it runs against, and the
session then survives restarts and deploys. Step by step, for local dev, the cloud and pairing again after
a logout: [docs/whatsapp-pairing.md](docs/whatsapp-pairing.md). In short, with `DATABASE_URL` migrated and
`KMS_KEY` set:

```sh
npm run wa:pair                     # scan the QR code: WhatsApp → Linked devices → Link a device
npm run wa:pair -- --phone <number> # or type an 8-character code on the phone instead
npm run wa:pair -- --reset          # after a logout: drop the old session, then pair again
npm run wa:listen                   # connect and print each trigger (--text, --echo)
```

## Running the bot

With the number paired, a model configured (`MODEL_*`) and `KMS_KEY` set:

```sh
npm run seed:admin -- --phone <your number>   # once per database: your DM takes admin commands
npm start
```

`npm start` migrates the database, recovers unfinished work, then connects WhatsApp. Ctrl-C (or SIGTERM)
finishes what's running before it stops. Run one at a time: the lock that keeps a second instance out
comes with the cloud setup.

**Admin commands**, in your DM with the bot: `/code` (a new activation code, valid 7 days, single use;
stored only as a hash), `/households`, `/deactivate <id>` (an id or its first characters), `/usage`
(model requests and tokens today), `/health`, `/help`. Your own DM is a household too: send it a code
from `/code` to use the bot there.

## Pipeline

`src/pipeline/` takes the adapter's triggers. The database is the queue: each trigger is stored as
`received` before anything happens (once: a redelivered message is ignored), so crashes, deploys and
disconnects lose nothing.

- **Intake**, one message at a time, in arrival order. In groups, a message without a mention counts
  only as a reply to something the bot sent. Pending chats ignore everything but a valid code and store
  none of it (5 wrong codes per chat per hour). A new DM gets the intro once. Triggers more than 12 hours
  old are marked `skipped_stale`.
- **Processing** (`src/queue/`): each household strictly in order, at most 3 at a time overall. The
  router (`src/router/`) answers its own commands without the model: the admin's, `privacy`,
  `delete our data` (confirmed by a `DELETE` reply within 10 minutes), `forget me`, photos, and the daily
  cap. Everything else goes to the agent. The reply is stored as `pending`, sent, then recorded as `sent`.
- **Sending** (`src/outbound/`): about one message a second overall, after 1 to 3 seconds of "typing…",
  retried for about two minutes if WhatsApp is down.
- **Recovery** at startup: a trigger with a `pending` reply may have been answered, so it's marked `done`
  rather than answered twice; other unfinished triggers run again (tool calls replay, so no effect
  happens twice).

**Activation** sets the time zone from the activating person's phone country code (`Europe/Warsaw` for
+48; UTC when unknown) and says so in its message, so a household can change it.
