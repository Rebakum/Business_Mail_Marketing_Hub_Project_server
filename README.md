# resurpass_backend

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

`smtp.username` is optional and defaults to the mailbox IMAP username. Configure `MAILHUB_SMTP_ALLOWED_HOSTS` as a comma-separated exact host allowlist; SMTP hosts must resolve only to public IP addresses. `MAILHUB_SMTP_CONNECTION_TIMEOUT` is optional and defaults to 30 seconds. Non-implicit TLS SMTP connections require STARTTLS.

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

Newly stored mailbox credentials use AES-256-GCM additional authenticated data bound to the mailbox and organization IDs. Existing unbound credential envelopes remain decryptable during rollout and continue to work until credentials are rotated; updated credentials use the bound format. No schema migration is required.

### Email marketing workflows

The additive migration `20261111150000_add_marketing_workflows` adds contact consent/status, lists, campaign selections, delivery state, suppression records, encrypted unsubscribe-token envelopes, and a durable campaign outbox. It has not been applied automatically. Review and apply it through the normal Prisma migration deployment process before enabling these APIs; do not use `prisma db push`.

Marketing APIs are under `/api/v1/mail-hub/organizations/:organizationId` and require `SUPER_ADMIN`:

- `/contacts` supports paginated listing, create, update, archive, and CSV import.
- `/lists` supports list CRUD, membership assignment, and membership removal.
- `/templates` supports email-template CRUD.
- `/campaigns` supports draft creation/update, preview, history, and explicit queue/schedule actions.
- `POST /api/v1/mail-hub/unsubscribe?token=...` is the public idempotent one-click endpoint. The human-facing confirmation page is `/unsubscribe?token=...`.

Campaign delivery is not started by the API process. Run `npm run start:campaign-worker` as a separate production process only after configuring Redis, `MAILHUB_CAMPAIGN_WORKER_ENABLED=true`, the HTTPS public frontend/API origins, and a dedicated 32-byte `MAILHUB_UNSUBSCRIBE_TOKEN_KEY`. The worker defaults to four concurrent deliveries and at most 60 per minute. Configure the key as a secret and preserve it across restarts; it encrypts recoverable one-click tokens using AES-256-GCM with organization/contact/recipient AAD, while token hashes are used for lookup. Losing or rotating the key without a token migration invalidates existing pending unsubscribe links.

The worker rechecks consent and suppression immediately before sending, uses deterministic outbox job IDs, and retries transient failures. SMTP cannot provide strict exactly-once delivery after a process crash between provider acceptance and database update, so delivery is at-least-once. Queueing a campaign is an explicit user action; no campaign is sent by tests or by default in development. Per-process API limits are 120 requests/minute for authenticated Mail Hub calls and 30 requests/minute for public unsubscribe requests; deploy a shared rate-limit store if horizontally scaling the API.

### Better Auth security update

The server dependency and lockfile use `better-auth@1.7.20`, above the advisory's patched floor of `1.7.7` for GHSA-965c-763c-88jm / CVE-2026-114607. The upgrade was verified against the current Prisma 7 adapter and the existing email/password session configuration. No OAuth or Magic Link behavior was added, and no authentication schema, cookie, token-lifecycle, or database changes were made. Authentication regression tests passed and the current server dependency audit reports no vulnerabilities.
