# Pairing the WhatsApp number

The bot logs in to WhatsApp as a linked device of its own number, like WhatsApp Web. Pairing links it
once; after that the session lives in the database and the bot reconnects on its own, across restarts and
deploys.

## Before you start

- **A number of its own per environment** (dev and prod), on its own SIM in a spare phone with WhatsApp
  installed. Never a personal number, and never one session for two environments.
- **Two-step verification on** in WhatsApp on that phone (Settings → Account → Two-step verification),
  with the PIN kept somewhere safe.
- **The database** the bot will run against, migrated (`npm run db:migrate`), at `DATABASE_URL`.
- **`KMS_KEY`**: the Cloud KMS key that wraps the session's data key, the plent-infra output
  `auth_state_kek` for that environment
  (`projects/<project>/locations/<region>/keyRings/plent/cryptoKeys/auth-state-kek`).
- **Application Default Credentials** allowed to encrypt and decrypt with that key
  (`gcloud auth application-default login`, or impersonating a service account that has the role).

## Where the session lives

`wa_auth_state` holds Baileys' creds and signal keys, each value encrypted with a data key. The data key is
in `crypto_keys`, wrapped by `KMS_KEY`; the first pairing creates it. So:

- **A session belongs to the database it was paired into.** Pairing the dev number into local Postgres
  does nothing for the cloud, and resetting the local database (`task db:reset`) means pairing again.
- **It can't be copied** to another database: the data key differs, and the app refuses a data key
  wrapped by another KMS key than the one configured.
- **One connection at a time.** If a second process connects with the same session, WhatsApp closes the
  first one, which then stops for good (`whatsapp_replaced` in the logs). Stop the app before pairing, and
  don't run `wa:listen` against a database the deployed bot is using.

## Local (dev)

With the database up (`task db`) and `.env` holding `DATABASE_URL` and `KMS_KEY`:

1. Run `npm run wa:pair`. It prints a QR code.
2. On the bot phone: WhatsApp → Settings → Linked devices → Link a device, and scan it.

   Or, if a QR code is awkward (e.g. over a remote terminal), run
   `npm run wa:pair -- --phone <number>`, the number in international format with digits only, and on
   the phone choose Link a device → **Link with phone number instead**, then type the 8-character code
   it prints.

3. Wait for `Paired: …` and `Session stored.`; the script closes the connection by itself.
4. Check it: `npm run wa:listen`, then DM the bot, or mention it or reply to it in the test group. Each
   trigger prints one line (`--text` adds the text, `--echo` answers it, quoting it after "typing…").
   Ordinary group messages print nothing.
5. Stop it with Ctrl-C and start it again: it should reconnect without asking to pair.

## Cloud (prod)

The same script, run from your machine against Cloud SQL. The deployed service (Phase 8, not built yet)
must not be connected meanwhile:

1. Scale the worker pool to 0 instances and wait until its instance has stopped.
2. Start the [Cloud SQL Auth Proxy](https://cloud.google.com/sql/docs/postgres/sql-proxy) locally with
   IAM database authentication, and point `DATABASE_URL` at it, with your IAM database user:

   ```sh
   cloud-sql-proxy --auto-iam-authn --port 5433 <instance connection name>
   ```

3. Set `KMS_KEY` to prod's `auth_state_kek`, and pair as above with the prod phone.
4. Scale the worker pool back to 1 instance, check its logs for `whatsapp_connected`, and run `/health`
   in your DM with the bot (an admin command, Phase 5).

## Pairing again

The app logs `whatsapp_logged_out` and stops its WhatsApp side when the session ends: the device was
removed on the phone, WhatsApp revoked it, or the phone stayed offline for about two weeks (WhatsApp then
logs out linked devices). It doesn't retry. To recover:

1. Stop the app (or scale the worker pool to 0).
2. Run `npm run wa:pair -- --reset`. Without `--reset`, the script refuses to touch a stored session
   (`Already paired as …`). `--reset` drops the session, not the data key.
3. Pair as above, then start the app again.

To keep this rare: keep the bot phone charged and online, with WhatsApp up to date.

## Troubleshooting

- **`WhatsApp is not paired: run npm run wa:pair first`** when starting the app or `wa:listen`: this
  database has no session yet (or it was reset).
- **`no data key 'wa-auth-dek' in crypto_keys`**: nothing was ever paired into this database.
- **`data key … is wrapped by <key>, but the configured key is <key>`**: `KMS_KEY` points at another
  environment's key.
- **KMS permission errors**: the credentials in use lack encrypt/decrypt on `KMS_KEY`
  (`roles/cloudkms.cryptoKeyEncrypterDecrypter`).
- **`whatsapp_replaced`**: another process connected with the same session. Find and stop it, then
  restart the one you want; the session itself is still valid.
