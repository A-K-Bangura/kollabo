# Collabo V3 — repository audit, decisions and rollout plan

Written before any V3 code, against the repository as it actually is (V2 merged, PWA and
multi-Collabo switching merged). Where the spec and the repository disagree, the repository
governs migration compatibility and the spec governs desired behaviour (spec §2).

## 1. What the audit found

| Area | Finding | V3 consequence |
|---|---|---|
| Hosting | One Vercel Function (`api/index.ts`) behind a `vercel.json` rewrite; per-request DB handle that `handleApi` **closes when the handler returns**. No `crons` yet. | Post-commit dispatch must open its **own** DB handle and run under `waitUntil`. Cron routes must be added to the rewrite-served function, authenticated with `CRON_SECRET`. |
| DB driver | `drizzle-orm/neon-serverless` over a WebSocket `Pool` (`max: 1`), so **interactive transactions and `SELECT … FOR UPDATE` work** (already used by tasks and members). Tests use PGlite built from the real SQL migrations. | No driver change. Row locks are the concurrency tool for transfers, claims and leases. |
| Migrations | `0000_init`, `0001_v2_schema` (generated), `0002_v2_backfill` (hand-written, idempotent), `0003_v2_append_only` (triggers). Applied by drizzle in **one transaction**. | V3 follows the same three-step shape: generated schema, idempotent backfill, triggers. |
| Project identity | `projects` has **no `created_by`**. The creator is simply the first member inserted. `members` are never hard-deleted. | See decision D1 (legacy owners). |
| Sessions | One signed `collabo_session` wallet cookie (project ids + versions). Identity inside a project is the **unauthenticated** `x-member-id` header. | Owner powers cannot rely on the header; they need a separate fresh proof (D3). |
| CSRF | Project API: `SameSite=Strict` + `assertSameOrigin` (a *missing* Origin is allowed, for non-browser clients). Admin API: strict (Origin required, `Sec-Fetch-Site` checked). | All **new V3 writes** use the strict admin-style check. Existing V2 routes are left as they are. |
| Task mutations | `createTask`, `updateTask`/`applyAssignmentChange`, `setAssigneeStatus`, `reopenTask`, `deactivateMember`, `deleteTask`. Each mutation already runs in a transaction with the task row locked. `deleteTask` is a bare `DELETE` (no transaction). | These are the enqueue/cancel hook points. `deleteTask` needs a transaction. |
| ALL/ANY | Per-assignee status in `task_assignees`; ANY completion is a group decision stored on the task. | Reminder eligibility reuses the same rows (D7). |
| Admin | Better Auth (+TOTP), `adminHandler` wraps every route and runs writes in a transaction, `writeAudit` is append-only (triggers) and **scrubs any summary key matching `code|password|secret|token|hash|cookie|backup`**. | New admin routes plug into `adminHandler`. Audit summaries must avoid those key names (e.g. use `providerErrorCategory`, not `failure_code`). |
| Rate limits | Postgres fixed-window counters keyed by HMAC of IP or subject. | Reused for PIN, OTP and transfer-secret throttling; extended with per-project and per-phone keys. |
| Password hashing | None for project secrets. Node 22 has **no `crypto.argon2`**. `@noble/hashes` (Argon2id, audited, pure JS) is already installed through better-auth. | Argon2id via `@noble/hashes`, made a direct dependency (D4). |
| Env | `DATABASE_URL`, `SESSION_SECRET`, `ACCESS_CODE_PEPPER`, optional `ADMIN_AUTH_SECRET`; all validated in `server/env.ts`. | New **optional** vars so V2 keeps working with none of them set. |
| Deployment tier | Not visible from the repository. | Plan assumes the **Hobby** limit: crons run at most once a day. Prompt dispatch therefore cannot depend on cron. |

## 2. Decisions and assumptions (flagged for review)

- **D1 — Legacy owners.** Because there is no creator record, the *only* provable creator is
  the sole member of a one-member project. Those projects become
  `ownership_state = 'setup_required'` with that member as `owner_member_id`; **every other
  existing project becomes `unresolved`** and lands in the admin resolution queue. The
  "earliest member" is shown to admins as a hint only. Nothing is inferred from task activity or
  names. Nobody can claim ownership with the project code alone: an admin issues a single-use,
  expiring setup secret (D2).
- **D2 — Setup grants.** `owner_setup_grants` (hashed secret, 7-day expiry, attempt limit)
  serve three cases with one mechanism: first setup of a legacy owner, admin PIN reset, and
  admin assignment/override. They are created only by an authenticated admin, with a reason,
  and audited.
- **D3 — Owner proof.** `POST /api/owner/verify {action, pin}` returns a signed proof valid for
  5 minutes, bound to project, owner member, `credential_version` and **one action**, and
  consumed once (nonce stored). It travels in the `x-owner-proof` header of the single action
  request. Never a cookie, never elevated session state.
- **D4 — Hashing.** PIN/passphrase: Argon2id (m=19 MiB, t=2, p=1), per-secret salt, versioned
  PHC-style string, so parameters can be raised later. Numeric-only PINs need ≥ 8 digits here
  (stricter than the spec's 6); passphrases ≥ 12 characters. Transfer/setup secrets and OTPs
  are high-entropy random values stored as keyed hashes (HMAC-SHA256), not slow hashes.
- **D5 — Phone storage.** E.164 numbers are encrypted with AES-256-GCM under a new
  `CONTACT_ENCRYPTION_KEY` (key-id prefixed for rotation) and indexed by an HMAC blind index. Only
  a masked form is ever returned or listed. A new key is needed (not `SESSION_SECRET`) because
  rotating a session secret must never destroy stored contacts.
- **D6 — Outbox payloads.** The exact request body (including the recipient and text) is
  encrypted into `payload_ciphertext` **before the first attempt** and never altered afterwards
  (a trigger enforces it). Retries re-send those bytes with the same `Idempotency-Key`.
- **D7 — Reminder dates.** One daily cron at 08:00 UTC. Each project's local date comes from its
  IANA timezone. *Upcoming* fires only on local `due_date − 1`; *overdue* fires once, from local
  `due_date + 1` up to a 3-day staleness window, then expires unsent. Idempotency key =
  task + recipient + type + `schedule_revision`, where `tasks.schedule_revision` increments
  when the due date changes or a completed task is reopened. An assignee assigned on or after the
  reminder day gets no extra upcoming reminder (the assignment message already carries the date).
- **D8 — Who is notified of assignment.** Everyone newly assigned who is verified and opted in,
  including the person who made the change (literal reading of the spec).
- **D9 — Opt-out.** Anyone holding the project code and selecting the name can opt a member
  *out* (that only stops messages); opting back in, changing or removing a verified number
  requires an OTP to the **existing** number, or an admin-assisted recovery.
- **D10 — Task deletion.** Delivery records outlive tasks, so `notification_jobs.task_id` has no
  foreign key (documented exception); `deleteTask` cancels pending jobs in the same transaction.

## 3. Migration plan (additive only)

| File | Kind | Content |
|---|---|---|
| `0004_v3_ownership` | generated | `projects`: `owner_member_id` (composite FK to `members`), `ownership_state`, `owner_credential_version`, `timezone`, `notifications_paused_at`; `tasks.schedule_revision`; owner credentials, setup grants, transfers, immutable ownership history, used proof nonces. |
| `0005_v3_ownership_backfill` | hand-written, idempotent | D1 owner resolution (only a sole member is provable); every other existing Collabo stays `unresolved`. |
| `0006_v3_ownership_guards` | hand-written | Append-only ownership history; owner must be an active member of that Collabo and cannot be deactivated while owner. |
| `0007_v3_notifications` | generated | Contacts, phone-check challenges, append-only consent log, per-Collabo settings, the outbox (`notification_jobs`, incl. `maybe_sent`), `notification_attempts`, the single-row platform switch. |
| `0008_v3_notifications_guards` | hand-written | Default settings for every existing Collabo and the platform row; append-only attempts and consents; a trigger making a frozen message body immutable (erasable only once finished). |

> **As built.** The plan above originally listed three migrations; it grew to five as the work was done in phases.
> The outcome, what was and was not verified, the rollout and the rollback are in [`V3_HANDOVER.md`](V3_HANDOVER.md).

`ownership_state` defaults to `unresolved`, so a project created by an *older* app version after
the migration is queued for admin resolution rather than left ownerless and invisible. Existing
V2 code ignores every new column and table.

**Before production:** create a Neon branch from production, apply 0004–0008 there, run
`npm run db:v3:verify` and `npm run db:v3:report`, and only then run `npm run db:migrate` on
production. **Rollback:** redeploy the previous application version (V2 code works unchanged on the
migrated schema, apart from the owner-stays-active trigger, which rejects deactivating an owner);
for the database use Neon point-in-time restore or the branch backup. `docs/V3_ROLLBACK.sql`
drops the V3 objects in reverse order for an intentional full revert (it destroys V3-only data:
contacts, consents, jobs); it is tested against a real PostgreSQL.

## 4. Risks

1. **Messaging cost and abuse** — OTP and reminder messages cost provider allowance. Mitigations:
   per-number, per-member, per-IP, per-project and global OTP limits; one open challenge per
   number; platform kill switch and per-project pause; quota errors pause sending.
2. **Duplicate sends** — claim by row lease (`FOR UPDATE SKIP LOCKED`), stable idempotency key,
   frozen payload; uncertain outcomes are retried with the same key or reconciled, never re-keyed.
3. **Identity is a selected name** — owner powers use a secret and fresh proof; contacts prove
   control of the *number*, not the person. Both limitations are stated in the UI and README.
4. **Background work lost when a function freezes** — `waitUntil` plus the daily cron as recovery.
5. **Provider outage** must never block task writes — enqueue is a local insert; dispatch errors are
   caught and recorded.
6. **Live behaviour unverified** — no Ziph credentials or test recipient are available in this
   environment. The adapter is verified against contract fixtures only; nothing is claimed live.

## 5. Phases

Follow spec §12: (1) this audit; (2) ownership schema, backfill, legacy queue, owner badge;
(3) PIN, proofs, transfers, admin recovery; (4) WhatsApp contact and consent; (5) Ziph adapter;
(6) outbox and task integration; (7) daily worker and status reconciliation; (8) admin
monitoring, security tests, documentation. Each phase ends with typecheck, lint and tests green.
