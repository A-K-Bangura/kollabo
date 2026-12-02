# Collabo V3 — Ownership, WhatsApp Notifications & Reminders

**Status:** Approved implementation specification  
**Target:** Upgrade the existing Collabo V2 repository in place  
**Updated:** 2026-11-30 (reconciled with user-curated Ziph API reference)  
**Provider:** Ziph (`https://api.ziph.dev`) — source: `docs/ziph-api-reference.md` (user-curated OpenAPI 3.1.0 / API v1.0.0)  
**Stack:** React + Vite + TypeScript; Vercel Functions; Neon PostgreSQL; Drizzle ORM

## 1. Scope and product philosophy

Collabo is a project-code-based team task board. Preserve ordinary access without accounts, V2 multi-assignee ALL/ANY completion, versioned task notes, manual refresh, and the secure platform-admin system. V3 introduces exactly one transferable project owner; an owner PIN/passphrase and recipient acceptance; project-scoped future billing readiness; member-managed, verified, consent-based WhatsApp contacts; Ziph outbound task notifications; one-off daily upcoming/overdue reminders; and platform-admin monitoring. Implement functional end-to-end workflows, not placeholders.

Do not add ordinary member accounts, chat, inbound WhatsApp commands, recurring tasks, per-hour reminder customization, payment charging, subscription checkout, or realtime task updates.

## 2. Existing repository assessment is mandatory

Before modifying code, inventory the real current implementation: Vercel routing, environment validation, project code/session middleware, members and task-assignees, statuses and transitions, concurrency handling, admin auth, admin audit logs, Drizzle tables/migrations, deployment tier, and existing project creation behavior. **Repository state governs migration compatibility; this spec governs desired V3 behavior.** Do not assume V2 has been completed precisely as previously specified. Prepare migration/backfill/rollback plans, test on a Neon branch, and avoid destructive changes to production.

## 3. Ownership invariants

1. Every non-deleted active project has exactly one current owner, who is an active member of that same project. Represent this with `projects.owner_member_id` and relational constraints plus transactional application guards. Never allow ownership to be cleared during ordinary operations.
2. Project creator becomes initial owner and sets an owner PIN/passphrase during project creation. Create project, creator member, owner reference and credential together atomically; no successful partially initialized project.
3. Owner is a normal member for task operations, with extra powers only for initiating ownership transfers, managing project-wide notification categories, and (later) billing. Merely selecting the owner name in the UI **must not** authorize sensitive operations.
4. Do not allow removing or deactivating the current owner without an atomic transfer/reassignment. Admin intervention is audited.
5. Ownership is transferable indefinitely. Exactly one pending transfer per project; the old owner retains ownership until accepted; history immutable.
6. A project subscription, when introduced later, belongs to the **project**, not a member. Transfers do not change entitlements or historical payer records. No payment gateway or plan enforcement in V3.

### 3.1 Owner credential

- The term “PIN” in the UI can mean a secret numeric PIN or stronger passphrase. Prefer a passphrase option; if numeric only, minimum 6 digits and strict online rate-limiting. Never store or log plaintext or recover it to show later.
- Hash with a current password-hashing algorithm (Argon2id preferred; a vetted alternative if constrained). Protect login attempts with per-project and per-IP throttling, progressive temporary lockouts, generic errors, and audit records without recording secrets.
- Owner-sensitive actions require a **fresh verification** of the owner secret using a server-issued, short-lived, project-scoped, action-scoped proof, not an indefinite elevated session. Verify session project and current owner state server-side; owner identity selection alone is not proof.
- PIN reset/recovery: only securely authenticated platform admins through an audited reset that invalidates old credentials/proofs. No self-service “I selected owner so reset PIN”.
- When a new owner takes over, invalidate all previous owner credentials/proofs, pending transfers and credential versions as appropriate.

### 3.2 Transfer workflow

1. Current owner opens Team > Ownership > Transfer; chooses a different **active** project member.
2. Server validates current project session, owner state, freshly verified owner secret, selected recipient, and only-one-pending rule.
3. Create pending transfer with initiator, recipient, created-at, expiry **24 hours**, attempts limit and a cryptographically random **single-use acceptance secret**. Persist its hash only. Display once to initiating owner for **private delivery** to intended recipient. Do not place transfer secret in URLs, general project activity, logs, or visible project-wide screens.
4. Recipient enters project using normal access code, selects recipient member name, enters acceptance secret, and establishes their own owner PIN/passphrase in the acceptance flow. Important: because members lack verified accounts, this proves possession of a secret and selection of a name, **not personal identity**.
5. A single DB transaction must lock/check pending transfer, expiry, recipient, secret validity, current owner and credential version, then change `projects.owner_member_id`, rotate owner credential, mark transfer accepted, and append history/audit. Protect against racing accepts/reassignments.
6. Owner can cancel before acceptance (fresh owner verification); expired transfers cannot be accepted; invalid attempts are rate-limited; admins can cancel/override with explicit reason.
7. Recipient acceptance is not automatically granted merely because someone has selected the corresponding name; possession of separate acceptance secret is mandatory.
8. Track initiation, cancellation, expiry, acceptance, and administrative changes. Store member IDs and historical display-name snapshots.

### 3.3 Existing projects

- If existing `created_by` maps unambiguously to an active member, assign that member as owner with `owner_credential_state = setup_required`; they cannot perform owner-only actions until securely bootstrapped. **Do not let any project-code holder claim the setup unilaterally.** Require a platform-admin-authorized, single-use setup procedure (or an already established trustworthy creator proof, if one exists in the actual repository).
- If creator ownership cannot be proven, mark `ownership_setup_required` and place the project on an **admin resolution queue**; keep task board usable while blocking owner-only operations until admin resolution. This is a transitional exception to the fully initialized ownership invariant, not a permanent ownerless state. Migrations and constraints must explicitly account for this temporary legacy status.
- Never guess an owner from task activity or display-name similarity; report unresolved projects to admins.

## 4. Member-managed WhatsApp contact

- Each project member manages **their own** WhatsApp contact UI: optional E.164 phone, opt-in/out and verification. Ordinary Collabo access never requires a phone.
- Because a member's selected name is not authenticated, editing a member profile is not strong proof of identity. For initial number enrollment, send an OTP to that number, then mark the number verified and consented only after code validation **and an explicit consent checkbox**. This proves control of the destination, not a unique identity.
- **Protect existing verified numbers:** changes, revocation and re-enrollment must not permit a person with just the shared project code to silently hijack another member's contact. Require an existing-phone verification/recovery challenge for sensitive changes, or audited admin-assisted recovery if inaccessible. Opt-out must be easy and immediate; do not trap a legitimate recipient in notifications because recovery is pending. If secure self-management cannot be guaranteed with current member identity design, ship a constrained flow and document that limitation rather than claiming verified member identity.
- OTP codes: cryptographic randomness, short expiry (recommended 10 minutes), hashed at rest, limited attempts/resends, purpose-bound, no secret logging, no enumeration, rate limits on sending by member/phone/IP/project, and per-number messaging cost protection.
- Store phone values encrypted at rest using server-managed encryption if feasible, or at minimum database access restrictions and API redaction; no full phone returned in general team/member lists. Never expose Ziph credentials in frontend.
- Record consent text/version, timestamp, phone at consent, verification time, and opt-out time. An assignee does **not** automatically opt into WhatsApp notifications merely by being assigned.
- Permit phone removal and opt-out with appropriate privacy protections; revoke pending jobs promptly. Provide clear, neutral messaging when someone has not opted in.
- Store phone per project member (no global person account). `Africa/Freetown` is an initial default, not a validation requirement that all numbers start +232.

## 5. Project notification controls

Owner (with fresh owner verification) or platform admin configures categories; member consent always overrides project enabling. Defaults for newly created projects:

| Category | Default | Recipients | Trigger |
|---|---|---|---|
| Assignment | Enabled | Newly assigned, verified, opted-in members | On new assignment or newly added assignee |
| Upcoming | Enabled | Incomplete, verified, opted-in assignees | Local calendar day **before** due date |
| Overdue | Enabled | Incomplete, verified, opted-in assignees | Local calendar day **after** due date |
| Whole-task completion | Disabled | Verified, opted-in current owner | Whole task changes to completed |

Do not send messages for individual status transitions or every note edit. Do not notify existing assignees again for unrelated title/description edits. Store explicit preference/config version. Suspended/deleted projects, opt-outs and ineligible statuses suppress sends.

### 5.1 ALL / ANY semantics

- ALL: individual assignee completion persists as V2. Remind **only** those not completed; overall task completed only when all complete.
- ANY: members may indicate in-progress; once any member completes parent task, cancel pending reminders for **all** assignees.
- Remove assignment: cancel pending reminder/assignment jobs for removed member; preserve activity history.
- Change due date, status, assignment mode, opt-in or project setting: re-evaluate eligibility and cancel/reconcile obsolete jobs before sending.
- Task reopening creates a fresh eligible occurrence only when it is a legitimate new cycle; use an explicit `task_schedule_revision` or equivalent to prevent duplicate messages while allowing valid new reminders after due-date changes. Idempotency uniqueness must incorporate task, recipient, event type and applicable revision/date.

## 6. Reminder scheduling

- One protected **daily** Vercel Cron execution by default. Initial run based on UTC and projects default to `Africa/Freetown` (UTC+0). Daily is calendar-based, **not minute-precise**.
- Upcoming: once the day before due date; overdue: once the day after due date. No recurring daily overdue spam. No notification on due date by default.
- Store IANA timezone on project and calculate dates correctly. With one global UTC daily run, **do not promise morning-local delivery in every timezone**; if supporting arbitrary timezone, document delivery window and process each project's local date safely. Prevent missing or duplicating events at day boundaries, including DST changes.
- Overdue/day-before reminders only when task incomplete at send time. A task due today on creation does not retroactively get the previous day's reminder.
- Cron endpoint must authenticate a server-only secret, be idempotent across retries/overlapping executions, process bounded batches, have safe lease/claim and resume, and expose operational counters to admins. Vercel may not retry failed invocations; overdue eligible work must remain queued for next processing, subject to stale-job rules.
- **Immediate assignment notifications:** enqueue durably in task mutation transaction; attempt prompt dispatch asynchronously or through a safe bounded dispatcher **after commit**. Daily Cron is a recovery fallback, not a guarantee of immediate delivery. Make this limitation visible in operation docs.

## 7. Ziph integration: verified reference contract and adapter requirements

**Primary implementation reference:** `docs/ziph-api-reference.md` (the user's manually curated Ziph API Reference, API version 1.0.0 / OpenAPI 3.1.0). **Published docs:** `https://ziph.dev/docs/api#description/introduction`. **API origin:** `https://api.ziph.dev`. The source is sufficient to implement typed endpoints and mock/contract tests; still confirm that a live channel and API key function before enabling production sends. If live docs and the curated document disagree, document the difference and resolve it before changing the adapter.

### 7.1 Authentication and endpoints

- Requests use JSON and `Authorization: Bearer <api_key>` (server-only `ZIPH_API_KEY`). Store optional channel ID server-side as `ZIPH_WHATSAPP_CHANNEL_ID`; omitted `channel_id` uses the provider's default WhatsApp channel.
- `POST https://api.ziph.dev/v1/messages`: send outbound message.
- `GET https://api.ziph.dev/v1/messages/{id}`: retrieve a message and status-history events, oldest first.
- `GET https://api.ziph.dev/v1/messages`: optionally list/filter messages with cursor pagination; fields include `limit` (1–100), `before`, `status`, `channel_type`, `channel_id`, and full `recipient`. Prefer local outbox for Collabo monitoring; do not expose the provider's full-recipient filter to ordinary clients.
- The reference also documents `message.received` **inbound WhatsApp webhook deliveries** configured in the Ziph dashboard. **Do not implement inbound task control, message-response actions, or webhook receivers in V3**. They are possible future work. The documented inbound webhook does **not** include outbound delivery status notifications; use the status GET endpoint for outbound tracking.

### 7.2 Send request and payload rules

Every outbound message must include `Authorization`, `Content-Type: application/json`, and a **unique, stable** `Idempotency-Key` (1–255 chars) header. Retries of a single logical send MUST reuse **the same key AND exactly the same JSON payload** (including destination, text, and channel). Persist a canonical immutable payload snapshot before first dispatch, and use that snapshot for retries; if a job becomes ineligible after an uncertain send, stop retries and mark for reconciliation instead of silently changing the body under the same key.

```http
POST https://api.ziph.dev/v1/messages
Authorization: Bearer <server_secret>
Idempotency-Key: collabo-notification-<stable_unique_id>
Content-Type: application/json
```

```json
{
  "channel_type": "whatsapp",
  "to": "+23276123456",
  "text": "Collabo: You have a new task assignment."
}
```

- `channel_type` is `whatsapp`; `to` is a verified international destination; `text` is required when no image is provided. For V3 send **text-only WhatsApp**, max **4096 UTF-8 bytes**, and validate before enqueue/dispatch.
- Optional `channel_id` is a UUID. **Do not send** optional `image`, `actions`, or `menu` in V3. These are documented WhatsApp extensions but are outside current scope; their availability and client rendering are not reasons to expand V3.
- Do not send provider requests from React. Validate input and implement a typed server-side adapter (using native HTTPS fetch or an SDK only if its live compatibility is actually verified). Do not require an SDK merely because one was mentioned in prior discussion; the supplied source documents the HTTP API.
- Do not include project codes, owner PINs, OTPs in task notification links, or overly sensitive task descriptions. Verification OTP messages are a distinct message type and may contain only the intended short-lived challenge.

### 7.3 Response envelope and statuses

Successful responses have `{data, meta}`; errors have `{data: null, error: {code, message}, meta}`. Preserve `meta.request_id` for sanitized troubleshooting. The provider returns `data.id`, `channel_id`, `channel_type`, `recipient_masked`, `status`, `provider_message_id`, `failure_code`, `created_at`, and `updated_at`. **Provider message records do not include message bodies or full recipient numbers.** Maintain Collabo's own securely restricted delivery snapshot and recipient reference as needed.

Status values: `processing`, `accepted`, `delivered`, `read`, `failed`, `unknown`. `accepted` means accepted for sending, **not delivered**. The detail endpoint includes `events` with status and occurrence timestamps. Do not claim delivery from HTTP 201 alone.

| HTTP / provider result | Required Collabo behavior |
|---|---|
| `201` | Newly accepted submission; store provider `data.id`, mark submitted/accepted, not delivered. |
| `200` | Existing result for same idempotency key; reconcile using returned status, not a new send. |
| `202` | Still processing; retain provider ID and check `GET /v1/messages/{id}` selectively. |
| `400 VALIDATION_ERROR` | Terminal configuration/payload problem, fix input; do not blindly retry. |
| `401` / authorization failure | Disable/pause dispatch and surface sanitized credential warning to admin. |
| `402 PLAN_EXPIRED` | Pause sends; requires active WhatsApp plan/trial. |
| `409 CHANNEL_DISCONNECTED` | Pause channel-related sends until connection is restored. |
| `409 IDEMPOTENCY_CONFLICT` | Integration bug: same key but different payload; stop and alert operator. |
| `422 PROVIDER_REJECTED` or capability mismatch | Definite rejection; classify as terminal unless operator changes conditions. |
| `429 MESSAGE_QUOTA_EXCEEDED` | Pause affected sends; don't flood retry when allowance is exhausted. |
| `500 INTERNAL_SERVER_ERROR` | Uncertain/possibly incomplete operation; retry only same key and payload. |
| `502 SEND_OUTCOME_UNKNOWN` | Outcome unconfirmed: keep original key/payload, use status inspection or same-key retry, never generate a fresh key. |
| `503 SERVICE_UNAVAILABLE` / `PROVIDER_UNAVAILABLE` | Bounded retry/backoff, subject to provider/channel state. |
| `504 PROVIDER_TIMEOUT` | Timed out before dispatch according to the documented contract; bounded same-key retry is still the safe policy. |
| `RATE_LIMITED` | Apply bounded backoff and respect a supported retry indication when provided. |

Implement explicit error-code branching rather than parsing the wording of `error.message`. Separate provider operational state (`processing`/`accepted`/`delivered`) from local job dispatch state (`queued`/`leased`/`submitted`/`failed`/`cancelled`). Prevent duplicate claims through database leases/unique constraints. Record every retry and observation with redacted logs.

### 7.4 Messaging quota, cost and operational constraints

- Ziph WhatsApp requires an active trial or paid plan **and available message allowance**. Each WhatsApp message consumes one unit under the reference's documented send rules. OTPs, assignments, and reminders all have potential cost; guard against abusive resend loops.
- A disconnected WhatsApp channel can return `CHANNEL_DISCONNECTED` and must be handled without blocking task writes.
- SMS is documented as a separate channel, but **SMS fallback is explicitly out of scope for V3**.
- Ziph's documented inbound webhook (`message.received`) has HMAC-SHA256 signature verification over timestamp plus raw body and best-effort delivery without replay. This is **future capability only**; do not imply outbound status webhooks exist.
- Keep live sending behind `ZIPH_SEND_ENABLED=false` (or equivalent) by default in development and staging, with a typed mock/dry-run mode. Require test sends to consented recipients before production activation.

## 8. Transactional outbox and database shape

Design additive Drizzle migrations following actual V2 table names and conventions. Suggested schema (adapt deliberately, do not duplicate existing equivalents):

- `projects`: `owner_member_id` nullable *only during legacy migration*, `ownership_state`, `timezone`, `notification_paused_at` if needed; future subscription relationship concept only (do not implement billing).
- `project_owner_credentials`: `project_id`, `credential_hash`, `credential_version`, `created_at`, `updated_at`, `locked_until`/attempt tracking; never plaintext.
- `ownership_transfers`: `id`, `project_id`, `initiator_member_id`, `recipient_member_id`, `secret_hash`, `status`, `expires_at`, `attempts`, timestamps, `initiating_owner_version`; partial unique active constraint where practical.
- `ownership_history`: `project_id`, `from_member_id`, `to_member_id`, `actor_type`, `actor_id`, `reason`, immutable timestamps and display-name snapshots.
- `member_whatsapp_contacts` (preferred over crowding members): `project_id`, `member_id`, encrypted/controlled E.164 destination, masked display, verified_at, consent_version, consented_at, opted_out_at, updated_at`, uniqueness/ownership constraints as appropriate.
- `member_phone_verifications`: hashed OTP challenges, `purpose`, member/project binding, destination binding, expiry, max attempts and resend throttling.
- `project_notification_settings`: one row per project, category booleans, `updated_by` and timestamps.
- `notification_jobs`: id, project, member, task, event type, schedule revision, local target date, payload snapshot/redacted content, destination reference, due_at, status, idempotency key (unique), claim lease, attempts, next_attempt_at, cancellation reason, provider message ID, created/updated timestamps.
- `notification_attempts`: job, attempt number, provider response/status, sanitized error/code, request timestamp, result timestamp and status-check observations.
- Existing `admin_audit_logs` extended for ownership recovery, notification controls, contact recovery and intervention.

**Transactions:** task mutation plus outbox insert must commit together. Ownership transfer steps must commit together. Use DB-supported atomic transactions; verify which Drizzle/Neon driver mode supports needed interactive transactions (WebSocket/Pool or another properly supported server-side connection) instead of assuming `neon-http` supports interactive transactions. Keep serverless-compatible connection lifecycle.

Use SQL-level foreign keys, unique indexes, referential restrictions and row/version guards. Prevent cross-project access and missing ownership. Preserve activity history when members deactivate. Apply privacy retention rules to OTPs and message logs.

## 9. API and UI scope (conceptual, match repository conventions)

**Ordinary project UI:** owner badge in Team view, owner-only settings panel, PIN setup and verification, initiate/cancel transfer, one-time acceptance secret, accept transfer with new PIN; member self-service WhatsApp number setup, send/verify OTP, consent/opt-out, masked contact and status; notification category settings visible to all but editable only by verified owner/admin; task views remain manual refresh.

**Server endpoints (illustrative):**
- `POST /api/owner/setup`, `POST /api/owner/verify`, `POST /api/owner/transfers`, `DELETE /api/owner/transfers/:id`, `POST /api/owner/transfers/:id/accept`.
- `GET/PATCH /api/project/notification-settings` (owner proof required for PATCH).
- `POST /api/me/whatsapp/start-verification`, `POST /api/me/whatsapp/verify`, `POST /api/me/whatsapp/opt-out`, `GET /api/me/whatsapp`; adapt if existing selected-member session uses different endpoints.
- Protected `/api/internal/notifications/dispatch` and `/api/internal/notifications/daily` (cron dispatch authorization, no public browser call); implement prompt dispatch safely.
- Admin endpoints for ownership assignment/recovery, transfer cancellation, provider health, notification queue/status, opt-out/recovery and sending pause. All admin changes audited.

Every endpoint derives project from authenticated project session or authenticated platform-admin authorization; never trust client-supplied project IDs. Require CSRF protection for cookie-authenticated writes (SameSite alone is not sufficient in all deployment setups); origin checks, rate limits and server validation.

## 10. Operational controls, errors and privacy

- Platform-wide kill switch for outbound WhatsApp plus per-project sending pause; suspended projects never send. Support mock/dry-run mode.
- Protect against abuse: OTP spam, project-code guessing, enumeration, high notification volume, quota exhaustion, recipient harassment, transfer brute force, credential recovery abuse.
- Admin interface shows provider health, outbox counts (pending/processing/accepted/delivered/read/failed/uncertain/cancelled), recent jobs with masked numbers, provider quota/connection warnings if available, and manual safe retry/pause. No arbitrary broadcast messaging feature.
- Ownership and billing authority should not be confused with actual payer: future payments and payer references remain historical, attached to project.
- Soft-delete/suspend behavior consistent with V2: suppress outbound jobs and owner actions where required, retain audit history subject to data retention policy.
- Handle unavailable Ziph without blocking task creation, except verification/consent activation which cannot claim success absent a real confirmation.

## 11. Acceptance tests (minimum)

1. New project creates one owner with securely hashed credential; raw secret never returned after setup.
2. Legacy owner unambiguous: migration preserves tasks and queues admin-authorized credential setup; ambiguous: requires admin resolution; no project-code-only claim.
3. Owner-only action fails for non-owner name and for owner name without valid owner proof.
4. Transfer request requires fresh owner proof; recipient acceptance needs separate valid secret and new credential; old owner loses power after transaction.
5. Two simultaneous acceptance attempts cannot produce duplicate owners; expiry/cancel/retry/failed PIN rate limits work.
6. Cannot deactivate/remove current owner without valid transfer/admin resolution.
7. Admin override/reset audited with actor, reason, project, before/after; no plaintext recoverability.
8. Member contact requires valid OTP + explicit consent; wrong/expired OTP rejected; previously verified contact cannot be silently hijacked; opt-out halts new sends.
9. Assignment event generates exactly one durable eligible job per new opted-in assignee, and task write is successful even if provider down.
10. ALL reminder targets only unfinished assignees; ANY stops all reminders on first task completion.
11. Day-before/day-after once-only reminder semantics across duplicate Cron runs, timezone calculation and task due-date changes.
12. Task/assignment/project changes cancel stale pending jobs; dispatch rechecks current eligibility immediately before call.
13. Concurrent workers do not double-send; idempotency key stable; provider accepted != delivered; retries correctly classified.
14. Admin provider pause prevents sends; project suspension prevents sends; provider errors visible without exposing secrets.
15. Project A sessions cannot view/change Project B contacts, ownership, jobs or settings; admin routes reject project-only sessions.
16. Existing V2 tasks, notes, activity, statuses, project codes, admin auth, responsive UI and manual refresh still work.
17. Build, typecheck, lint, migrations, security-oriented tests pass; no `VITE_*` provider credentials or leaked PII.

## 12. Implementation phases and gates

1. **Audit** repository and deployment, write short risk/migration plan; create Neon branch/backup.
2. **Ownership schema and migration**, including legacy resolver and owner badge.
3. **PIN and transfer security**, atomic acceptance, histories, admin recovery.
4. **WhatsApp contact and consent**, OTP and protected contact changes.
5. **Ziph adapter and provider verification**, mock/contract tests, encrypted credentials in environment.
6. **Outbox and task integration**, eligible assignment events, cancellation/reconciliation.
7. **Daily protected worker**, reminder dates/timezone and delivery-status handling.
8. **Admin monitoring/operations**, security & acceptance tests, documentation and controlled rollout.

**Deployment gate:** Do not run production mutations without explicit approval. Do not claim live Ziph sends or correct channel connectivity until actually verified with a test recipient and authorized opt-in. Offer an operator checklist for database migrations, environment secrets, admin remediation of legacy owners, cron registration, provider billing/plan/channel setup, and first controlled send.

## 13. Required deliverables

- Additive Drizzle migrations plus rollback/recovery notes and legacy owner reconciliation report.
- Implemented owner/member/admin UI and API; secure owner transfers and contact enrollment.
- Verified Ziph adapter or clearly isolated blocked integration if schema/provider inaccessible.
- Durable notification outbox, daily job, delivery-status tracking and admin oversight.
- Tests including security, concurrency, provider faults, ALL/ANY and migration backfill.
- Updated `.env.example`, README, Vercel deployment notes, documented OTP/provider message cost risks and known limitations.
- Clear final report: implemented, tested, not tested, infrastructure dependencies, exact manual deployment steps and remaining blockers.

## 14. Reference documents and URLs

- **Local source to commit with the implementation:** `docs/ziph-api-reference.md` (manually curated Ziph API Reference; API v1.0.0, OpenAPI 3.1.0)
- Ziph API base: https://api.ziph.dev
- Ziph documentation: https://ziph.dev/docs/api#description/introduction
- Drizzle Neon driver: https://orm.drizzle.team/docs/connect-neon
- Vercel cron jobs: https://vercel.com/docs/cron-jobs

