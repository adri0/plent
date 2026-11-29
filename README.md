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

**Pairing.** Use the environment's own number, never a personal one. With `DATABASE_URL` migrated and
`KMS_KEY` set:

```sh
npm run wa:pair                     # scan the QR code: WhatsApp → Linked devices → Link a device
npm run wa:pair -- --phone 48600…   # or enter an 8-character code on the phone instead
npm run wa:pair -- --reset          # after a logout: drop the old session, then pair again
```

The first run also creates the data key. `npm run wa:listen` then connects and prints each trigger
(`--text` adds the text, `--echo` answers each one, quoting it after "typing…"). Restarting it shouldn't
ask for pairing again. The session belongs to the database it was paired into, so resetting the local
database means pairing again.
