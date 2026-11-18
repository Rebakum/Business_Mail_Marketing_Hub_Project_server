# resurpass_backend

## Mail Hub environment configuration

The Mail Hub uses the existing server database and authenticated Super Admin session. Configure these values in the server's environment; never put mailbox or service secrets in the client environment.

| Variable | Requirement | Purpose / validation |
|---|---|---|
| `NODE_ENV` | Required | `development`, `test`, or `production`. |
| `PORT` | Required | Positive integer port from 1 through 65535. |
| `DATABASE_URL` | Required | PostgreSQL connection URL used by Prisma. |
| `BETTER_AUTH_SECRET` | Required | Better Auth secret; use a different local value from production. |
| `BETTER_AUTH_URL` | Required | Absolute HTTP(S) Better Auth base URL. |
| `FRONTEND_URL` | Required | Frontend HTTP(S) origin. |
| `CORS_ALLOWED_ORIGINS` | Optional in development/test; required in production | Comma-separated exact HTTP(S) origins; production entries must be public HTTPS origins. |
| `SUPER_ADMIN_NAME` | Optional; explicit seed operation only | Name supplied to the Super Admin seed script. |
| `SUPER_ADMIN_EMAIL` | Optional; explicit seed operation only | Email supplied to the Super Admin seed script. |
| `SUPER_ADMIN_PASSWORD` | Optional; explicit seed operation only | Password supplied to the Super Admin seed script. |
| `ACCESS_TOKEN_SECRET` | Required | Access-token signing secret. |
| `REFRESH_TOKEN_SECRET` | Required | Refresh-token signing secret. |
| `ACCESS_TOKEN_EXPIRES_IN` | Required | Access-token lifetime in the format expected by the token library. |
| `REFRESH_TOKEN_EXPIRES_IN` | Required | Refresh-token lifetime in the format expected by the token library. |
| `MAILHUB_ENCRYPTION_KEY` | Optional at server startup; required for mailbox credential encryption | AES-256-GCM key encoded as 64 hexadecimal characters. |
| `MAILHUB_ENCRYPTION_KEY_VERSION` | Optional at startup; required with the active mailbox key | Version label (1–64 letters, digits, `.`, `_`, or `-`). |
| `MAILHUB_PREVIOUS_ENCRYPTION_KEYS` | Optional | JSON object mapping prior key versions to 64-character hexadecimal keys. Do not remove keys while data still uses them. |
| `REDIS_URL` | Optional at server startup; required by the worker if no override is set | Redis/Rediss connection URL. |
| `MAILHUB_REDIS_URL` | Optional override | Redis/Rediss URL for Mail Hub; an empty value is treated as unset and falls back to `REDIS_URL`. |
| `MAILHUB_IMAP_CONNECTION_TIMEOUT` | Optional; runtime default 30000 ms | Positive integer from 1000 through 120000. |
| `MAILHUB_SMTP_CONNECTION_TIMEOUT` | Optional; runtime default 30000 ms | Positive integer from 1000 through 120000. |
| `MAILHUB_IMAP_ALLOWED_HOSTS` | Optional | When set, only comma-separated exact hostnames are permitted. When unset, validated public DNS hostnames are permitted. |
| `MAILHUB_SMTP_ALLOWED_HOSTS` | Optional | When set, only comma-separated exact hostnames are permitted. When unset, validated public DNS hostnames are permitted. |
| `MAILHUB_CURSOR_SIGNING_KEY` | Optional at startup; required for paginated mailbox reads | At least 32 bytes; signs inbox pagination cursors. |
| `MAILHUB_ALLOW_LOCAL_DEV` | Optional; local worker opt-in only | Must remain false/unset in production; enables local worker origins only when explicitly true. |
| `CAMPAIGN_WORKER_MODE` | Optional; defaults to `embedded` | `embedded` runs the worker inside the API process, `separate` runs only the standalone worker service, and `off` disables campaign processing. The separate worker process refuses to start unless this is `separate`. |
| `MAILHUB_CAMPAIGN_WORKER_CONCURRENCY` | Optional; runtime default `4` | Positive integer, maximum 20. |
| `MAILHUB_CAMPAIGN_RATE_PER_MINUTE` | Optional; runtime default `60` | Positive integer, maximum 600. |
| `MAIL_WORKER_ALLOWED_RECIPIENTS` | Optional; development default is the three approved addresses in `.env.example` | Development allows only these exact addresses; attempts to widen the development list or configure recipient domains fail closed. Production ignores this restriction. |
| `MAIL_WORKER_ALLOWED_RECIPIENT_DOMAINS` | Optional outside development | Exact domain allowlist for non-production worker environments; domains are not accepted in development. |
| `MAILHUB_UNSUBSCRIBE_TOKEN_KEY` | Optional at startup; required for campaign unsubscribe token operations | AES-256-GCM key encoded as 64 hexadecimal characters. Preserve it across restarts. |
| `MAILHUB_PUBLIC_URL` | Optional at startup; required by the campaign worker | Frontend origin for unsubscribe-page links; production worker requires HTTPS. |
| `MAILHUB_PUBLIC_API_URL` | Optional at startup; required by the campaign worker | API origin for one-click unsubscribe links; production worker requires HTTPS. |

`MAILHUB_REDIS_URL` takes precedence only when non-empty; otherwise the worker uses `REDIS_URL`. Mailbox and unsubscribe encryption keys are separate. The API does not automatically provision a Super Admin.

## Mail Hub email operations

Mailbox IMAP settings remain in `Mailbox.connectionConfig`. Configure SMTP in the same JSON value, using the existing encrypted mailbox credential as the SMTP password:

```json
{
  "host": "imap.example.com",
  "port": 993,
  "secure": true,
  "username": "support@example.com",
  "smtp": {
    "host": "smtp.example.com",
    "port": 465,
    "secure": true,
    "username": "support@example.com"
  }
}
```

`smtp.username` is optional and defaults to the mailbox IMAP username. Mail servers must use IMAP 993 (implicit TLS) or 143 (required STARTTLS), and SMTP 465 (implicit TLS) or 587 (required STARTTLS); all other ports are rejected. Certificate and hostname verification are always enabled. Connections resolve A and AAAA records immediately before use, reject any non-public result, and connect to a pinned resolved IP while retaining the configured DNS name for TLS verification.

The optional `MAILHUB_IMAP_ALLOWED_HOSTS` and `MAILHUB_SMTP_ALLOWED_HOSTS` settings are strict modes: if set, each protocol permits only exact listed hostnames. If unset, dynamic hostname validation permits qualifying public DNS names without a per-provider `.env` or backend-code change. Hostnames must be fully qualified DNS names; IP literals, local/reserved names, schemes, userinfo, ports, paths, and whitespace are rejected. IDN names are normalized to lowercase punycode, and a final dot is removed. DNS must resolve successfully and every answer must be public. The timeout settings default to 30 seconds and cap each connection attempt.

All Mail Hub routes require an authenticated `SUPER_ADMIN` and organization-scoped mailbox access. Available operations include:

- `POST /api/v1/mail-hub/organizations/:organizationId/mailboxes/:mailboxId/test-smtp`
- `POST /api/v1/mail-hub/organizations/:organizationId/mailboxes/:mailboxId/send`
- `PATCH` to a folder message's `/read` or `/unread` route
- `POST` to a folder message's `/move` route with `{ "destination": "Archive" }`
- `DELETE` a folder message; it is moved to the IMAP special-use Trash folder when available. If no Trash folder exists, IMAP deletion is used; a failed/unsupported Trash move returns an error and never falls back to permanent deletion.
- `GET` a message attachment by its metadata index at `/attachments/:attachmentIndex`

Send requests use JSON with `to`, optional `cc` and `bcc`, `subject`, `text` and/or `html`, and optional attachments shaped as `{ "filename", "contentType", "contentBase64" }`. A maximum of five attachments, 5 MiB per file, 10 MiB total, and 16 MiB request body are accepted. MIME types are allowlisted and checked against file signatures or safe text encoding. Successful sends report accepted/rejected recipient addresses separately, without provider diagnostic text. Reply and forward requests use `mode` (`reply`, `reply-all`, or `forward`) plus the source `folder` and `uid`; forwards preserve original message content and supported attachments, including inline content IDs and dispositions.

Incoming raw messages are limited to 16 MiB to bound parsing memory. An incoming attachment can be downloaded or forwarded when it is an allowed type and within the same 5 MiB per-file and 10 MiB total limits used for outgoing attachments.

Attachment bytes are not stored in PostgreSQL or temporary files. Incoming attachment downloads are retrieved directly from the selected IMAP message on each authenticated request; outgoing attachment bytes are held only while the SMTP send is processed. Consequently this implementation does not require separate object storage and does not issue public attachment URLs.

Inbox and provider-folder messages remain IMAP-only. Compose autosaved drafts are stored in the additive `mailbox_draft` and `mailbox_draft_attachment` tables introduced by `20261113100000_add_mailbox_drafts`; attachments use PostgreSQL byte storage and cascade with their draft. **Review and apply this migration through the normal Prisma deployment process before deploying the draft API. It is not applied automatically.** Draft APIs are `GET/POST /organizations/:organizationId/mailboxes/:mailboxId/drafts` and `GET/PUT/DELETE /organizations/:organizationId/mailboxes/:mailboxId/drafts/:draftId`. They are protected by the existing Mail Hub authentication and `SUPER_ADMIN` middleware and scope every operation to the organization and mailbox. App-saved drafts are included in the Drafts list and count; provider-native drafts remain readable but are not editable by this API.

`GET /organizations/:organizationId/mailboxes/:mailboxId/counts` returns current totals, unread, and read counts for available Inbox, Sent, Drafts, and Trash folders. The messages list also returns counts for its selected folder. `PATCH /organizations/:organizationId/mailboxes/:mailboxId/folders/:folder/messages/:uid/read` and `/unread` require `{ "uidValidity": "..." }`; bulk variants use `/messages/read` or `/messages/unread` with `{ "uidValidity": "...", "uids": [1, 2] }`. Updates use UID-based `\Seen` flag operations, reject stale UIDVALIDITY values, and retain all other flags. These routes use the existing authenticated `SUPER_ADMIN` Mail Hub authorization and organization-scoped mailbox lookup.

Newly stored mailbox credentials use AES-256-GCM additional authenticated data bound to the mailbox and organization IDs. Existing unbound credential envelopes remain decryptable during rollout and continue to work until credentials are rotated; updated credentials use the bound format. No schema migration is required.

### Email marketing workflows

The additive migration `20261111150000_add_marketing_workflows` adds contact consent/status, lists, campaign selections, delivery state, suppression records, encrypted unsubscribe-token envelopes, and a durable campaign outbox. The migration `20261112180000_mailhub_campaign_cancellation` adds campaign and recipient cancellation states. The migration `20261115170000_add_contact_first_last_name` adds contact first/last names. `20261115220000_add_audit_and_delivery_attempts` adds the audit log and per-recipient delivery-attempt history; `20261116090000_suppression_review_notes` adds the invalid-address reason and re-opt-in audit note field. These migrations are not applied automatically. Review and apply them through the normal Prisma migration deployment process before enabling the related APIs; do not use `prisma db push`.

Compose drafts remain stored in the application database for this MVP; drafts created in webmail do not appear in Mail Hub.

After a regular compose, reply, or forward is accepted by SMTP, Mail Hub appends the same serialized RFC 822 message (including attachments) to the mailbox's IMAP Sent folder and marks it `\\Seen`. The folder is detected by its `\\Sent` special-use flag, then by common Sent folder names. If no Sent folder exists, Mail Hub skips the copy. Appending is best effort and does not change the SMTP send result. Mailboxes default to saving a copy except Gmail/googlemail and Outlook/Office365 configurations, which default off because those providers save sent mail themselves. Change this with the `saveToSent` checkbox in Email accounts.

Marketing APIs are under `/api/v1/mail-hub/organizations/:organizationId` and require `SUPER_ADMIN`:

- `/contacts` supports paginated listing, create, update, archive, and CSV import.
- `/lists` supports list CRUD, membership assignment, and membership removal.
- `/templates` supports email-template CRUD.
- `/campaigns` supports draft creation/update, preview, history, and explicit queue/schedule actions.
- `GET /dashboard` returns organization-scoped Mail Hub metrics.
- Campaign previews render `{{firstName}}`, `{{email}}`, and `{{company}}` using an eligible contact; missing values render as blank. Queueing snapshots valid-address, active, consented, unsuppressed contacts from the selected lists in the same transaction that changes campaign state and creates its durable outbox job. A campaign with no eligible recipients remains a draft.
- `Submitted` means the SMTP provider accepted the message; it does not confirm inbox delivery. Later open/click/reply statuses remain part of the submitted total.
- `POST /campaigns/:campaignId/cancel` cancels draft, scheduled, queued, or running campaigns and marks unsubmitted recipients canceled. An SMTP submission already in flight may still be accepted.
- `POST /api/v1/mail-hub/unsubscribe?token=...` is the public idempotent one-click endpoint. The human-facing confirmation page is `/unsubscribe?token=...`.
- `/dashboard` reports organization-scoped database counts, campaign delivery history, active processing, mailbox connection state, and suppression totals. Dashboard-wide unread totals and external provider daily limits remain explicitly unavailable; inbox/folder counts are retrieved directly from IMAP on demand, without a mailbox sync service.

CSV import validates headers and rows, reports invalid row numbers, and imports valid rows while skipping duplicates. It accepts `email` plus optional `name`/`first_name`, `company`, `job_title`, `marketing_consent`, and `consent_source` columns. Consent is never inferred from an address; only explicit true/yes/1 consent values enable marketing delivery.

Campaign delivery starts with the API by default through `CAMPAIGN_WORKER_MODE=embedded`. Configure `CAMPAIGN_WORKER_MODE=separate` on both API and worker services to run exactly one role of worker process per deployment; the standalone process rejects any other mode. `CAMPAIGN_WORKER_MODE=off` disables processing. All modes require Redis, the public frontend/API origins, and a dedicated 32-byte `MAILHUB_UNSUBSCRIBE_TOKEN_KEY`. Production origins must use HTTPS; local development additionally requires `MAILHUB_ALLOW_LOCAL_DEV=true`. The worker defaults to four concurrent deliveries and at most 60 per minute. Configure the key as a secret and preserve it across restarts; it encrypts recoverable one-click tokens using AES-256-GCM with organization/contact/recipient AAD, while token hashes are used for lookup. Losing or rotating the key without a token migration invalidates existing pending unsubscribe links.

#### Embedded or separate worker

With `CAMPAIGN_WORKER_MODE=embedded` (the default), `npm run dev` or `npm run start` starts the API and worker together; Redis outages are retried with capped exponential backoff. On shutdown the API stops accepting requests and closes the worker gracefully. In separate mode, set `CAMPAIGN_WORKER_MODE=separate` in both services, run the API normally, and start the worker with `npm run start:campaign-worker`. The API does not also create a worker in this mode. Before enabling either mode against a database with existing campaign data, review pending outbox work because the worker may deliver queued campaigns.

In development, the configured campaign recipient list defaults to `zajibatuba@gmail.com`, `rebakpi@gmail.com`, and `sultanakpi1122@gmail.com`. Development SMTP sends from Mail Hub are also restricted to those exact addresses. Domain allowlists or additional recipients are rejected. Production does not use this allowlist. Other non-production worker environments require an exact-address or domain allowlist.

The worker rechecks consent and suppression immediately before sending, uses deterministic outbox job IDs, and retries transient failures. BullMQ locks and atomic outbox/recipient claims prevent concurrent duplicate processing; SMTP cannot provide strict exactly-once delivery after a crash between provider acceptance and the database update, so that narrow failure window remains at-least-once. Queueing a campaign is an explicit user action. Per-process API limits are 120 requests/minute for authenticated Mail Hub calls and 30 requests/minute for public unsubscribe requests; deploy a shared rate-limit store if horizontally scaling the API.

### Global campaign queue pause

The shared `mailhub-marketing` queue can be paused or resumed from the **Campaign worker** card in Mail Hub **Settings** by a Super Admin. This global control is separate from individual campaign statuses and affects every workspace; pausing does not cancel queued campaigns. The API also exposes Super Admin-only Mail Hub operations routes for queue status and pause/resume. The existing `npm run resume:campaign-queue` command remains available for recovery if the UI/API is unavailable.

### Better Auth security update

The server dependency and lockfile use `better-auth@1.7.20`, above the advisory's patched floor of `1.7.7` for GHSA-965c-763c-88jm / CVE-2026-114607. The upgrade was verified against the current Prisma 7 adapter and the existing email/password session configuration. No OAuth or Magic Link behavior was added, and no authentication schema, cookie, token-lifecycle, or database changes were made. Authentication regression tests passed and the current server dependency audit reports no vulnerabilities.

### Local development startup (Windows)

Start PostgreSQL and Redis first. If using Docker, open two terminals and run:

```powershell
docker run --name resurpass-postgres -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=local-only -e POSTGRES_DB=resurpass -p 5432:5432 -d postgres:16
docker run --name resurpass-redis -p 6379:6379 -d redis:7
```

From the repository root, copy `server\.env.example` to `server\.env` once if needed, set `DATABASE_URL` to `postgresql://postgres:local-only@localhost:5432/resurpass?schema=public`, and fill in the required local auth/token values. Keep `.env` private. Then apply migrations and generate Prisma Client:

```powershell
if (-not (Test-Path .\server\.env)) { Copy-Item .\server\.env.example .\server\.env }
Set-Location .\server
npx prisma migrate dev --schema prisma\schema
npx prisma generate --schema prisma\schema
```

Run the API in its own terminal with `npm run dev` from `server` (the `predev` script also runs the Super Admin seed script, so provide its seed values when needed). Start the client in another terminal with `Set-Location .\client; $env:NEXT_PUBLIC_API_URL = "http://localhost:5000"; npm run dev`.

The worker requires Redis, an unsubscribe key, and public frontend/API origins. In local development, `npm run dev` starts the embedded worker automatically; `MAILHUB_ALLOW_LOCAL_DEV=true` and the fixed recipient allowlist are configured in `.env.example`. Production requires HTTPS origins and rejects the local-development flag.

### Local campaign delivery

`npm run dev` starts the worker in embedded mode. Ensure `MAILHUB_ALLOW_LOCAL_DEV=true`, Redis, the unsubscribe key, and `MAILHUB_PUBLIC_URL`/`MAILHUB_PUBLIC_API_URL` localhost origins are configured. The three-address development allowlist is enforced even if environment settings attempt to broaden it. This setting does not relax mailbox IMAP/SMTP host validation, encryption requirements, or authorization. **Never enable `MAILHUB_ALLOW_LOCAL_DEV` in production; server and worker startup reject it.**

### Organization Mail Hub settings

The additive migration `20261114180000_add_mailhub_settings` creates per-organization settings. Apply it with `npx prisma migrate deploy` before using the endpoints. `GET` and `PUT /api/v1/mail-hub/organizations/:organizationId/settings` are available only to authenticated `SUPER_ADMIN` users; settings and default-mailbox checks are scoped to that organization. PUT requires `dailySendLimit` (1–1,000,000 or `null`), `ratePerMinute` (1–600 or `null`), and `defaultMailboxId` (an organization-owned mailbox ID or `null`). A null rate uses `MAILHUB_CAMPAIGN_RATE_PER_MINUTE`; a null daily limit does not impose a daily cap. Reached limits defer queued jobs until capacity is available (the next UTC day for a reached daily cap). Dashboard `submittedToday` and `providerDailyLimit` report the organization-scoped count and configured daily limit.

### Production release checklist

- [ ] Set `NODE_ENV=production`, `PORT`, `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `FRONTEND_URL`, `ACCESS_TOKEN_SECRET`, `REFRESH_TOKEN_SECRET`, `ACCESS_TOKEN_EXPIRES_IN`, and `REFRESH_TOKEN_EXPIRES_IN`. Set `CORS_ALLOWED_ORIGINS` to the exact public HTTPS client origin(s). The server rejects missing required values, malformed URLs, absent production CORS origins, non-HTTPS production origins, and `MAILHUB_ALLOW_LOCAL_DEV=true` during environment loading.
- [ ] Set `MAILHUB_ENCRYPTION_KEY` to a protected 64-hex-character 32-byte key and `MAILHUB_ENCRYPTION_KEY_VERSION` to its version. Preserve old versions in `MAILHUB_PREVIOUS_ENCRYPTION_KEYS` during key rotation.
- [ ] Optionally set `MAILHUB_IMAP_ALLOWED_HOSTS` and `MAILHUB_SMTP_ALLOWED_HOSTS` to exact hostnames for strict mode (comma-separated, no wildcard, port, or scheme); leave unset for dynamic public-host validation. Set `MAILHUB_CURSOR_SIGNING_KEY` to at least 32 bytes and `MAILHUB_UNSUBSCRIBE_TOKEN_KEY` to a separate protected 64-hex-character key.
- [ ] Set `MAILHUB_IMAP_CONNECTION_TIMEOUT` and `MAILHUB_SMTP_CONNECTION_TIMEOUT` to 1000–120000 ms if overriding the 30000 ms defaults.
- [ ] For separate deployment, set `CAMPAIGN_WORKER_MODE=separate` on both API and worker services; keep `MAILHUB_ALLOW_LOCAL_DEV=false`, and configure `REDIS_URL` or `MAILHUB_REDIS_URL`, `MAILHUB_UNSUBSCRIBE_TOKEN_KEY`, and HTTPS origin-only `MAILHUB_PUBLIC_URL` and `MAILHUB_PUBLIC_API_URL`. Configure `MAILHUB_CAMPAIGN_WORKER_CONCURRENCY` (1–20) and `MAILHUB_CAMPAIGN_RATE_PER_MINUTE` (1–600) as needed. Redis reconnects with capped backoff; validate worker status from Mail Hub Settings.
- [ ] Keep `BETTER_AUTH_SECRET`, JWT signing keys, mailbox encryption keys, unsubscribe key, Redis credentials, and mailbox credentials in the deployment secret store. Do not copy production secrets into a client-prefixed environment variable.
- [ ] Production access/refresh and Better Auth cookies are `HttpOnly`, `Secure`, `SameSite=None`, and path `/`; use HTTPS for both client and API. CORS credentials are enabled only for the configured exact trusted origins; ensure the edge proxy preserves HTTPS forwarding and configure `trust proxy` correctly for the deployment topology.
- [ ] Configure the Render API and campaign worker as separate services. Deploy the API first so its `preDeployCommand` runs `npx prisma migrate deploy`; then deploy/enable the worker against the same database and Redis. The worker is enabled independently and must not run as a second API process.
- [ ] Review the production audit results for both packages and complete [the Mail Hub smoke checklist](../docs/mailhub-smoke-test.md) before enabling real campaign traffic.

The campaign worker imports the shared production environment loader, so use the same optional strict host policy on the worker service and API when strict mode is desired. The worker sends through the same validated and pinned SMTP service as API sends.

### Origin protection and cookie policy

Cookie-authenticated POST, PUT, PATCH, and DELETE requests require an allowed `Origin` or `Referer`; a missing header is rejected when cookies are present. Supplied foreign origins are rejected. The public unsubscribe POST is exempt from the missing-header rule only when it has no cookies, because its signed token is its sole credential. Development allowlists include `http://localhost:3000` and `http://127.0.0.1:3000`. Production cookies are `HttpOnly; SameSite=None; Secure`; the origin check is necessary because `SameSite=None` permits cross-site cookie transmission.

### Audit and delivery-history retention

Mail Hub audit records and campaign delivery-attempt history are retained without an automatic time-based purge. Organization deletion cascades audit records; campaign and recipient deletion cascade delivery attempts. Apply a reviewed retention job if a shorter legal or organizational retention period is required. Activity-log metadata is restricted to identifiers and counts; re-opt-in notes are stored separately and redact obvious addresses and secrets.

The current endpoint inventory is in [the API reference](../docs/API.md), and the architecture/operations guide is in [the handover](../docs/HANDOVER.md).
