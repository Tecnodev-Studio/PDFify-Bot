# Security

PDFify is a public Telegram bot: anyone can send it files, and its source
is public, so it is designed assuming attackers read the code.

## Reporting a vulnerability

Use the bot's `/report` command, or open a GitHub issue. Please do not
include other users' files or any tokens/secrets in a report.

## Threat model and protections

An adversarial audit was performed before the v3 open-source release.
Findings and the fixes now in place:

- **Image decompression bombs:** dimensions are checked from file
  headers before decoding (max 12000px per side, 36 megapixels);
  resize output, scan cleanup and logos are bounded too.
- **PDF bombs:** max 500 pages per PDF, 1000 pages per merge, combined
  jobs capped at 60MB total, embedded-image streams size-checked before
  decompression, extracted images verified as real JPEGs.
- **ZIP/Office bombs:** guarded unzip — entry count, per-entry and total
  uncompressed size, compression ratio, path-traversal stripping, and
  executable extensions are never extracted back to users.
- **Rate limiting:** per-user job budget (120/hour), decrypt attempts
  (10/hour), one report per 15 minutes, one active job per user, batch
  byte cap (120MB), output size cap at Telegram's 50MB limit.
- **Passwords:** PDF passwords are never written to Durable Object or KV
  storage; they travel only in the in-memory chain of internal step
  calls for that job. Owner passwords are random. Prompt messages are
  delete-attempted and users are warned they may remain in chat.
- **Groups:** the bot only works in private chats, so queues and outputs
  cannot leak into groups and it cannot spam them.
- **Authentication:** webhook secret, a dedicated internal-step secret
  (separate from the webhook secret), bridge key for management
  endpoints, constant-time comparisons, fail-closed when secrets are
  missing. Internal step fallback only ever calls our own workers.dev
  origin. Job IDs are UUIDs; job claims carry tokens.
- **SSRF:** the bridge send-file endpoint only fetches public HTTPS
  URLs (no IP literals, localhost, or metadata hosts), does not follow
  redirects, and caps download size.
- **Replay/duplicates:** Telegram update IDs are deduplicated per user;
  album files are deduplicated by message ID; callback data is
  whitelist-validated.
- **Prompt state:** awaiting-input state expires after 5 minutes and is
  bound to the chat that started it.
- **Data retention:** queues prune after 24 hours; idle user state is
  deleted after 30 days; `/forgetme` wipes a user's state immediately;
  the Hugging Face helper deletes temp files after each job.
- **Error hygiene:** user-facing errors are sanitized (no tokens, no
  stack traces, no internal URLs).
- **Repository hygiene:** no secrets in the repo (`.gitignore` covers
  `.env*`, `.dev.vars`, `node_modules`, build output and backups);
  dependencies are pinned by lockfile.

## Known limitations

- The Hugging Face helper, when enabled, receives the files for heavy
  jobs over HTTPS with a shared secret. Self-hosters should use their
  own Space.
- Converted PDFs preserve the source document's content; use the
  "تنظيف الخصوصية" (sanitize) tool to strip metadata, links,
  JavaScript and attachments.
- `npm audit` could not be run in the build environment used for v3
  (registry policy); dependency versions were reviewed manually.
  Dependabot is recommended for forks.
