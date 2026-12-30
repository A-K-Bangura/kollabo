# Collabo

**Easy collaboration with men you trust.**

Collabo (short for *Collaboration*) gives a team one shared place to see what needs doing, who is on it, and what is finished. Open it, see the work, update the work, leave.

It is deliberately small: a task list, a Today view, a month calendar and a team page. No boards, no chat. Optional WhatsApp reminders exist (V3) and stay **off until an operator switches them on**.

- **No accounts for teams.** A team shares a project access code (like `K7QM-2XPA-9WTH`). Whoever has the code is trusted with that one Collabo.
- **Who are you?** After entering the code you pick your name. That only labels what you change; it is *not* a login, and nobody's name is verified.
- **Manual refresh, on purpose.** There is no live sync or polling. Press **Refresh tasks** to see teammates' changes. Stale edits are detected and rejected (HTTP 409) instead of overwriting anyone.

## What V2 adds

| Area | V2 |
| --- | --- |
| Shared tasks | A task can have **several assignees**. Choose **Everyone** (each person finishes their own part; the task is done when all have) or **Anyone** (one person finishing completes it for the group). Each person has their own progress. |
| Progress note | One shared, editable **progress note** per task. Every change is an immutable, attributed version you can read in the history; clearing is its own deliberate action. Status changes can carry an optional note (blank leaves the note alone). |
| Bigger teams | No ten-member limit. Searchable people pickers, **Select everyone**, paste a list to add many people at once, **rename**, and **remove with a decision** about their unfinished work (hand it to a teammate, or take them off where others remain). Removed people can be brought back. |
| Platform admin | A separate, locked-down area at **`/admin`** for the people who run the platform: dashboard, searchable project directory, per-project tasks and team management, suspend / recover / delete / rotate-code, administrators, and an append-only **audit log**. |
| Safety | Suspended projects are refused on the server (even with old cookies); deleted projects disappear for members but are recoverable; rotating a code kills the old code and every old session. |

V1 behaviour, URLs and data are preserved. See [Upgrading from V1](#upgrading-an-existing-v1-deployment).

## What V3 adds

| Area | V3 |
| --- | --- |
| Ownership | Every Collabo has **exactly one owner**, an active member shown with an *Owner* badge. The owner sets a **PIN or passphrase** (Argon2id) and needs it again, fresh, for each sensitive action. Choosing the owner's *name* proves nothing. Ownership can be **transferred**, only with a separate one-time secret the recipient must present. See [Ownership](#ownership-v3). |
| WhatsApp reminders | Members can switch on messages for **themselves**: a verified number (a code is sent to it), an explicit consent tick, masked everywhere, opt-out at any time. Messages: new assignment, the day before a deadline, the day after a missed one, and (off by default) whole-task completion to the owner. See [WhatsApp reminders](#whatsapp-reminders-v3). |
| Operations | Administrators get an **Ownership** queue (legacy Collabos waiting for an owner) and a **Messages** page (provider health, outbox counts, recent messages with masked numbers, pause/resume, safe retry). Everything privileged needs a reason and is audited. |

Nothing is sent until an operator configures a provider **and** sets `ZIPH_SEND_ENABLED`; with the defaults V3 behaves like V2 plus owners. The rollout is in [`docs/V3_HANDOVER.md`](docs/V3_HANDOVER.md).

## What V3.1 adds

| Area | V3.1 |
| --- | --- |
| Resources | Every Collabo gets a **Resources** page: a shared list of links to things that live elsewhere (a Google Doc or Drive folder, a WhatsApp group invitation, a GitHub repository, a tutorial, a form). Any active member can add, edit, open and remove them; administrators can manage them from **Admin → project → Resources**. Collabo stores only the address, a title and an optional description. It never fetches, previews or hosts anything, and adding a link does **not** give anyone access to it (the form says so). See [Resources](#resources-v31). |
| WhatsApp links | Every WhatsApp message Collabo sends now ends with the website's address on its own line, so people can come straight back. The address is one setting, `APP_BASE_URL`. See [WhatsApp reminders](#whatsapp-reminders-v3). |

One additive migration (`0009`, a single new table). Nothing else changes, nothing is sent without the same switches as before, and **live sending now also needs `APP_BASE_URL`**. The deploy steps are in [`docs/V3_1_RESOURCES_AND_LINKS.md`](docs/V3_1_RESOURCES_AND_LINKS.md).

## What V3.2 adds

| Area | V3.2 |
| --- | --- |
| Public sign-up | The owner can turn on a **public link** (`/join/…`) with a **membership limit**. Strangers see only a name, description and places left, enter a display name (and agree to guidelines if the owner wrote any), and are in. The last place closes the link; reopening is the owner's explicit choice. Closing never signs anyone out. Works for either mode. Capacity is enforced under a row lock and again by a database trigger; a retried sign-up never makes a second member. |
| Managed Collabos | Chosen **when a Collabo is created** (Collaborative stays the default and never changes). Every person has a **personal access code** (shown once, kept only as a hash). The server, not a picked name, decides who is acting; participants can read everything and change only their own progress and notes, the organiser manages. Reset, removal, logout and ownership transfer are covered. |

After joining (either mode) people are offered an **optional, skippable WhatsApp step** to add and verify their number; it only appears when live sending is on and they have no number yet, and it is shown once per person per device.

No new environment variable. Two additive migrations (`0010`, `0011`). Everything is in [`docs/V3_2_ENROLLMENT_AND_MANAGED.md`](docs/V3_2_ENROLLMENT_AND_MANAGED.md), including what to confirm before the first public programme.

## How it fits together

```
Browser (React + Vite + TS + Tailwind v4)
   │  fetch /api/*   (HttpOnly cookies: collabo_session | collabo_admin.*)
   ▼
ONE Vercel Function  (api/index.ts → server/router.ts → handlers)
   │  Drizzle ORM
   ▼
Neon serverless Postgres
```

One Vercel project serves the static app and the API. **All of `/api` is a single function** with an internal router: Vercel's Hobby plan allows 12 functions and V2 has far more routes than that, and a single function also means fewer cold starts. The admin and sign-in routes are loaded lazily, so ordinary project traffic never loads the authentication library.

`vercel.json` sends every `/api/...` URL to that function with an explicit rewrite (`/api/:route*` → `/api?__route=:route*`), and the router puts the real path back before doing anything else. This is deliberate: a catch-all *file name* (`api/[...path].ts`) is only dependable for a single path segment outside Next.js, which made every nested route 404 in production.

| Concern | Choice |
| --- | --- |
| UI | React 19, React Router, TanStack Query, React Hook Form, Zod, Tailwind CSS v4, Lucide, Sonner, date-fns |
| API | Vercel Functions (Web-standard `export const GET/POST/…` handlers) |
| Admin sign-in | [Better Auth](https://www.better-auth.com) (self-hosted, in your own database): email + password, mandatory TOTP two-factor, sign-up disabled |
| Database | Neon Postgres via `@neondatabase/serverless` (WebSocket pool, per request) |
| ORM / migrations | Drizzle ORM + Drizzle Kit (SQL migrations are committed) |
| Tests | Vitest, with the real route handlers running on in-process Postgres (PGlite) |

## Prerequisites

- Node.js **22 or newer** (`node -v`)
- npm
- A free [Neon](https://neon.tech) account (for the database)
- A [Vercel](https://vercel.com) account (only to deploy)

## Quick start

```bash
git clone <this repository>
cd kollabo
npm install
cp .env.example .env      # then fill in the values (see below)
npm run db:migrate        # create / upgrade the tables in your Neon database
npm run admin:create -- --email you@example.com --name "Your Name"   # optional: first platform admin
npm run dev               # http://localhost:5173  (admin at /admin)
```

`npm run dev` serves both the app **and** the `/api` function from Vite, so you do not need the Vercel CLI to develop. (`vercel dev` also works.)

### Environment variables

Copy `.env.example` to `.env` (git-ignored). Real values are never committed.

| Variable | Required | What it is |
| --- | --- | --- |
| `DATABASE_URL` | yes | Neon Postgres connection string. Server-side only. |
| `SESSION_SECRET` | yes | 32+ random characters. Signs the project session cookie. |
| `ACCESS_CODE_PEPPER` | yes | 32+ random characters, different from `SESSION_SECRET`. Keys the hash of access codes. **Treat it as permanent:** changing it invalidates every existing access code. |
| `ADMIN_AUTH_SECRET` | **new, optional** | 32+ random characters, different from the other two. Signs administrator sessions and encrypts their authenticator secrets. Without it `/admin` answers `503 ADMIN_NOT_CONFIGURED` and everything else works as before. |
| `CONTACT_ENCRYPTION_KEY` | **V3, optional** | Base64, **32 bytes or more** (`openssl rand -base64 32` or `-base64 48` both work). Encrypts stored WhatsApp numbers and message bodies (AES-256-GCM). **Permanent:** losing it makes stored numbers unreadable. Without it, WhatsApp setup answers `503` and everything else works. `CONTACT_ENCRYPTION_KEY_PREVIOUS` holds the old key during a rotation. |
| `ZIPH_API_KEY` | **V3, optional** | Ziph API key (server only, never `VITE_`). |
| `ZIPH_BASE_URL` | V3, optional | Defaults to `https://api.ziph.dev`. Must be `https://`. |
| `ZIPH_WHATSAPP_CHANNEL_ID` | V3, optional | The channel's id (a UUID, from the Ziph dashboard). Unset uses the account's default WhatsApp channel. |
| `ZIPH_SEND_ENABLED` | V3, optional | **The only way a message leaves the server.** `false` (default): nothing is sent or dispatched, messages stay queued and expire. `dry-run`: the whole pipeline runs against a mock that sends nothing. `true`: live. |
| `CRON_SECRET` | V3, optional | 16+ random characters (Vercel's own minimum). Protects the scheduled endpoints; Vercel Cron sends it as `Authorization: Bearer …`. Without it the cron endpoints answer `401`. |
| `APP_BASE_URL` | **V3.1, needed for sending** | The website's public address, e.g. `https://collabo.example.com`: just the site (`https`, a host, optional port), **no path, query or password**. It is added to every WhatsApp message. Unset or unusable: **nothing is sent** (messages wait; tasks and teams are unaffected) and Admin → Messages says why. `http://localhost` is accepted for local rehearsal but refused for live sending. |

```bash
openssl rand -base64 48     # run once per secret
```

None use the `VITE_` prefix (which would bundle them into the browser). The server validates them at first use. If a **core** variable (`DATABASE_URL`, `SESSION_SECRET`, `ACCESS_CODE_PEPPER`, `ADMIN_AUTH_SECRET`) is missing, weak or duplicated it answers `500` with a generic message and logs only the *names* of the offending variables. The **optional V3 messaging variables never do that**: one that is set but unusable is ignored (its feature stays off, and sending is forced off if the destination or channel is the broken one), the log names it once, and **Admin → Messages** lists it. Spaces or quotes pasted around a value are forgiven.

## Database and migrations

Schema lives in [`server/db/schema.ts`](server/db/schema.ts); generated SQL lives in [`server/db/migrations`](server/db/migrations) and **is committed**. Production schema changes only happen by running migrations; nothing mutates the schema automatically (no `push`, nothing in the build).

| Command | What it does |
| --- | --- |
| `npm run db:generate` | Turn schema changes into a new SQL migration (works offline) |
| `npm run db:migrate` | Apply pending migrations to the database in `DATABASE_URL` |
| `npm run db:v2:verify` | **Read-only** health report after migrating to V2 |
| `npm run db:v3:verify` | **Read-only** health report for V3: owner invariants, database safeguards, stuck or unresolved messages |
| `npm run db:v3:report` | **Read-only** legacy-owner reconciliation report (`-- --json` for a machine-readable one) |
| `npm run db:studio` | Browse the database in Drizzle Studio |

### The V2 migrations

All three are additive and non-destructive: no table is dropped, no column is dropped, no data is rewritten destructively.

| File | What it does |
| --- | --- |
| `0001_v2_schema.sql` | Generated. Adds `task_assignees`, `task_note_revisions`, `admin_audit_logs`, `rate_limits`, the Better Auth tables (`admin_users`, `admin_sessions`, `admin_auth_accounts`, `admin_verifications`, `admin_two_factors`) and `admin_accounts`; new nullable/defaulted columns on `projects`, `members`, `tasks`, `task_activity`; relaxes `created_by`/`updated_by` to "member **or** admin" with CHECK constraints. |
| `0002_v2_backfill.sql` | One-off data step, safe to read in full: creates one `task_assignees` row for every V1 task that had an assignee (same status and completion), and copies each activity entry's actor name onto the row (so history survives renames). It does not invent assignees for tasks that had none. |
| `0003_v2_append_only.sql` | Database triggers that refuse `UPDATE` on task activity and note revisions, and `UPDATE`/`DELETE`/`TRUNCATE` on the admin audit log (error `23001`). History cannot be edited even by a bug or by the application's own database user. |

### The V3 migrations

Also additive: nothing is dropped and no V2 row is rewritten.

| File | What it does |
| --- | --- |
| `0004_v3_ownership.sql` | Generated. `projects.owner_member_id` (a composite foreign key, so the owner must belong to the same Collabo), `ownership_state`, `owner_credential_version`, `timezone`, `notifications_paused_at`; `tasks.schedule_revision`; tables for owner credentials, setup grants, transfers, the immutable ownership history and used proof nonces. |
| `0005_v3_ownership_backfill.sql` | Hand-written, idempotent. V2 recorded **no creator**, so the only creator that can be proven is the sole member of a one-member Collabo: it becomes owner in `setup_required`. **Every other existing Collabo stays `unresolved`** for an administrator. Nothing is guessed from activity or names. |
| `0006_v3_ownership_guards.sql` | Triggers: ownership history is append-only; an owner must be an active member of that Collabo and cannot be deactivated while owner. |
| `0007_v3_notifications.sql` | Generated. Contacts, phone-check challenges, the append-only consent log, per-Collabo settings, the outbox (`notification_jobs`), `notification_attempts` and the single-row platform switch. |
| `0008_v3_notifications_guards.sql` | Default settings for every existing Collabo and the platform row; append-only triggers for attempts and consents; a trigger that makes a message's request body **immutable once frozen**. |

Rolling back is covered in [`docs/V3_HANDOVER.md`](docs/V3_HANDOVER.md#rollback).

### The V3.1 migration

| File | What it does |
| --- | --- |
| `0009_v31_resources.sql` | Generated, **purely additive**: one new table, `project_resources`, with its keys, checks and one index. No existing table or row is touched. Each resource belongs to exactly one Collabo (`ON DELETE CASCADE`); who added or last changed it is exactly one of a member or an administrator (composite keys, so it can never name a member of another Collabo, and members are never hard-deleted, so the creator stays known after they leave); the database itself refuses an empty title or any address that is not `http(s)://`. |

To undo only this release: [`docs/V3_1_ROLLBACK.sql`](docs/V3_1_ROLLBACK.sql) (drops that one table; V3 stays as it is).

### The V3.2 migrations

| File | What it does |
| --- | --- |
| `0010_v32_enrollment_managed.sql` | Generated, additive: `projects.mode` (default `collaborative`, so every existing Collabo is unchanged) and the tables `project_enrollment`, `enrollment_attempts`, `member_credentials`, `project_access_events`. |
| `0011_v32_guards.sql` | Triggers: a Collabo's mode never changes; a Collabo never holds more active members than its limit (simultaneous inserts take turns); the access log is append-only. |

To undo only this release: [`docs/V3_2_ROLLBACK.sql`](docs/V3_2_ROLLBACK.sql). **It deletes every personal access code**, so read its warning first; V3.1 code runs fine on the V3.2 schema, so rolling the *application* back needs no database change.

Drizzle applies every pending migration in **one transaction**, so a failure rolls the whole upgrade back and leaves the database exactly as it was.

`tasks.assigned_to_member_id` (V1's single assignee) is **kept** and mirrored to the first active assignee, purely so that rolling the application back to V1 still shows sensible data. Drop it in a later release.

## Upgrading an existing V1 deployment

The order matters: **database first, then application**. V1 code keeps working against the V2 schema, so there is no window where the live site is broken.

1. **Make a restore point.** In the Neon console create a **branch** from production (instant, copy-on-write). It is your rollback and your rehearsal ground. (Rehearse first: point a copy of `.env` at the branch, run steps 2–3 there, and check the app against it.)
2. **Migrate** (from your machine, with the *production* `DATABASE_URL`; migrations are deliberately not part of the Vercel build):
   ```bash
   DATABASE_URL="<production connection string>" npm run db:migrate
   ```
3. **Verify the backfill** (read-only; also needs `SESSION_SECRET` and `ACCESS_CODE_PEPPER` in the environment):
   ```bash
   npm run db:v2:verify
   ```
   It prints row counts to compare with what you noted before, and flags: V1 tasks missing their assignee row (**FAIL**, the backfill did not run), status/assignee disagreements (**FAIL**), broken note history (**FAIL**), missing append-only triggers (**FAIL**), and warnings such as *tasks with nobody assigned* (these were unassigned in V1 too; an administrator can assign them from the project page). It exits non-zero on any FAIL.
4. **Add the new environment variable** `ADMIN_AUTH_SECRET` in Vercel (Production, and Preview if used) if you want the admin area.
5. **Deploy** this version.
6. **Create the first administrator** (see below), sign in at `/admin/login`, and set up two-factor.

### Rolling back

- *Application only:* redeploy the previous Vercel deployment. The V2 schema is additive and V1 code keeps working against it (a test applies V1-shaped writes to the migrated schema). Caveats: V1 shows only the first assignee of a shared task and cannot see per-person progress, and V1's status edits do not update assignee rows, so run `npm run db:v2:verify` before upgrading again.
- *Only V3.2 (sign-up and Managed):* run [`docs/V3_2_ROLLBACK.sql`](docs/V3_2_ROLLBACK.sql) (deletes every personal access code; any Managed Collabo becomes unreachable). Redeploying the previous version needs no database change.
- *Only V3.1's Resources:* run [`docs/V3_1_ROLLBACK.sql`](docs/V3_1_ROLLBACK.sql) (deletes every saved link; V3 is untouched). V3 code runs unchanged on the V3.1 schema, so redeploying the previous version needs no database change at all.
- *Everything:* restore from the Neon branch you made in step 1 (this discards changes made after it).

## Platform administration

Administrators are **not** project members and are never derived from project or member names. They are real accounts with their own sign-in at **`/admin/login`**; the page is `noindex` and separate from the project-code front door.

### Creating administrators

There is **no public sign-up** (the library's sign-up endpoint is disabled and not even routed). Administrators exist only because:

1. **The operator ran the bootstrap command** (needs the production `DATABASE_URL`, e.g. after `vercel env pull .env.local`):
   ```bash
   npm run admin:create -- --email you@example.com --name "Your Name"
   ```
   It asks for a password (hidden, 12+ characters) or, if you leave it empty, generates a one-time password and prints it once. Non-interactive use: set `ADMIN_BOOTSTRAP_PASSWORD`.
2. **An existing administrator added them** under *Admins → Add administrator*. They get a one-time password that must be replaced at first sign-in.

### Signing in

Email + password, then a 6-digit code from an authenticator app (or a one-time backup code). A new administrator is walked through choosing their own password (if they were given a temporary one) and scanning a QR code to enrol two-factor; until both are done, **every admin API call is refused on the server** (`403 PASSWORD_CHANGE_REQUIRED` / `MFA_REQUIRED`), whatever the browser shows.

- **Lost authenticator?** Use a backup code. If those are gone too, an operator runs `npm run admin:create -- --reset-mfa --email them@example.com`, which removes the authenticator and signs them out everywhere; they enrol a new one at next sign-in.
- Sessions last at most 8 hours, can be revoked immediately (deactivating an administrator ends their sessions on the spot and blocks new ones), and are all replaced when the password changes.
- You cannot deactivate yourself, and the last active administrator can never be deactivated.

### What administrators can do

Overview metrics · searchable, filterable, paginated project directory (by project name, **any member's name**, or id prefix) · any project's tasks and team through the **same screens members use** (change assignments, override someone's progress, edit notes, add/rename/remove people, delete tasks) · **suspend / reactivate** · **delete (soft) / recover** · **rotate the access code** (the new code is shown once, never stored or logged in readable form) · rename · manage administrators · browse the **audit log**.

Privileged actions need a **reason** where it matters (suspend, delete, rotate, overriding someone's progress, reopening or deleting a task). Project members only ever see "**Collabo admin**" as the actor, never the administrator's name or reason.

### Audit log

Every privileged action writes a row to `admin_audit_logs` **in the same database transaction** as the change, so a change and its record succeed or fail together. A row holds who (id, name and email as they were), what, which project, the reason and a small before/after summary. Rows can't be changed or deleted (database triggers). Secrets are never recorded: a scrubber drops any summary key that looks like a code, password, token or hash, and tests assert that rotated codes, passwords and backup codes appear nowhere in the log. Sign-ins, two-factor enrolment, password changes and sign-outs are logged; *failed* sign-ins are throttled but not individually recorded.

## How shared tasks behave

| | **Everyone (ALL)** | **Anyone (ANY)** |
| --- | --- | --- |
| Meaning | each assignee completes their own part | one assignee can complete the task for the group |
| Task status | derived from the parts: all To Do → To Do; any started or done → In Progress; all done → Done | In Progress while open; **Done as soon as one assignee marks done** (their name and time are recorded). Others' own statuses stay as they were. |
| Adding an assignee to a Done task | reopens it (their part isn't done) | stays Done |
| Reopening | a person reopens their own part | **explicit only**: nothing implicit reopens a group-completed task; an assignee (or admin) uses **Reopen**. Whoever had completed returns to In Progress. |
| Removing an assignee | status recomputed from who remains | stays Done if already completed |
| Last assignee | cannot be removed (a task always has someone), `422 LAST_ASSIGNEE` | same |

**Switching modes** on a task that already has progress needs confirmation (`409 MODE_CHANGE_NEEDS_CONFIRMATION` until `confirmModeChange: true`), is atomic, and is logged. The rules are deterministic:

- *Done, ALL → ANY:* stays Done; the completer is the person who finished most recently.
- *In progress, ALL → ANY:* becomes Done if anyone has finished their part (that completes it for the group), otherwise stays as it is.
- *Done, ANY → ALL:* recomputed from the parts: only people who explicitly marked themselves done count, so a task finished by one person among several becomes In Progress.
- *In progress, ANY → ALL:* recomputed from the parts.

The confirmation dialog states what will change before you agree. All the rules live in one pure module, [`shared/task-progress.ts`](shared/task-progress.ts), used by the server and the UI, with its own tests.

Only the assigned person changes their own progress; an administrator may change anyone's (with a reason). Concurrency uses **three separate version checks** so unrelated edits don't collide: the task's `version` (edits, reopen), each assignee's own `version` (their progress; teammates progressing at the same time never conflict), and the note's version. Any stale write is `409` (`TASK_CONFLICT`, `ASSIGNEE_CONFLICT`, `NOTE_CONFLICT`); in the UI a stale note edit keeps what you typed and offers **Refresh**.

## Ownership (V3)

- **One owner, always an active member of that Collabo.** The database enforces it (a composite foreign key plus triggers): the owner cannot be cleared, cannot belong to another Collabo, and cannot be deactivated while owner.
- **The creator sets the owner secret when creating the Collabo**; the Collabo, its members, the owner reference and the credential are created in one transaction. The secret is hashed (Argon2id, parameters stored with each hash) and is never returned, logged or recoverable. A numeric PIN needs 8+ digits; a passphrase 12+ characters.
- **A fresh proof for every sensitive action.** `POST /api/owner/verify` trades the secret for a proof that is valid for **one action**, **one Collabo**, **one owner**, **one credential version**, **five minutes**, and works **once**. It travels in an `x-owner-proof` header, never a cookie. Wrong secrets are throttled by an atomic counter (five tries per round, then a lockout that grows from a minute to a day) and per client.
- **Transfers.** The owner picks an active member (fresh proof). A single-use acceptance secret (≈99 bits) is shown **once** to the owner, for *private* delivery; only a keyed hash is stored. The recipient must present it **and** choose their own owner secret. The change is one locked transaction (it re-checks the offer, expiry, owner, credential version and that the recipient is still active), so simultaneous acceptances, a cancellation, or a removal racing it cannot produce two owners or a removed owner. Offers last 24 hours, allow five wrong tries, and are cancellable. The old owner's secret and any proofs die with the handover.
- **Honest limitation.** Members are unverified names, so a transfer proves *possession of a secret*, not who a person is.
- **Existing Collabos (legacy).** A one-member Collabo gets that member as owner in `setup_required`; every other Collabo is `unresolved`. Both keep working fully; only owner-only actions wait. An administrator resolves them in **Admin → Ownership**: they name the owner (with a reason), which issues a **single-use setup code shown once**, and the owner then sets their secret. Holding the project code never claims anything. `npm run db:v3:report` lists what is waiting.
- **Forgotten secret.** Nobody can recover it (only a hash exists). An administrator resets it: the credential is destroyed, the version moves on, any offer is cancelled, and a setup code lets the owner choose a new one. All audited, with the reason.

## WhatsApp reminders (V3)

**A member's number**
- Optional and per Collabo. The member enters an international number (`+23276123456`; nothing assumes Sierra Leone), receives a 6-digit code **on that number**, enters it, and ticks an explicit consent box. The consent text, its version and the time are stored. Until a real code has reached a real person, nothing is marked verified, and with live sending off the screen says so instead.
- **Stored encrypted** (AES-256-GCM, `CONTACT_ENCRYPTION_KEY`), found only through a keyed fingerprint, shown **masked** (`+232•••••210`) and never in a list, an API reply, a log or a message record.
- **Nobody can take over, or probe, a contact** just by knowing the project code and picking a name: *changing* a number sends the code to the number **already on file** first; *removing* it needs the same; switching messages *back on* needs a code to the number on file. Switching **off** needs nothing and is immediate (it can only stop things), and withdraws what is waiting. A number that already belongs to someone else in the Collabo gets an identical-looking answer and no message.
- Codes are random, hashed, ten-minute, five guesses, three resends, one minute apart, and limited per person, per number (across all Collabos), per client, per Collabo and per day for the whole service. Finished checks are deleted after a week.
- Being assigned never opts anyone in.

**What is sent** (only to people who have opted in, only for Collabos that allow it, never for a suspended, deleted or paused one)

| Message | When | Who |
| --- | --- | --- |
| Assignment | A person is newly assigned | That person. Editing a title or adding someone else does not re-notify existing assignees. |
| Upcoming | The Collabo's **local day before** the due date | Assignees who still have work (ALL: only those who haven't finished their own part; ANY: nobody once anyone has finished) |
| Overdue | The local day **after** the due date, **once**, up to three days late, then dropped | Same |
| Completion | A whole task is completed (**off by default**) | The owner, if they opted in |

The owner (with their PIN) or an administrator switches categories on or off; a member's own consent always wins. There is no message for individual status changes or note edits, none on the due date itself, and no retroactive reminder for a task that was due today when created. A deadline change or a reopened task starts a new "cycle" (`tasks.schedule_revision`), so a reminder can be sent again for a genuinely new date but never twice for the same one. Messages carry the Collabo name and the task title and date, never a description, note or code.

**The way back (V3.1).** Every message, verification codes included, ends with a blank line, `Visit Collabo:` and the website's address on a line of its own (which WhatsApp makes tappable). The address is the single setting `APP_BASE_URL`, validated as a bare site address, so there is nowhere to put a project code, PIN, token or any parameter, and it never links into a Collabo. One composer adds it (`server/notifications/footer.ts`), idempotently, before the body is frozen, and the 4096-byte limit counts it. Without a usable address nothing is sent at all: messages wait, tasks and teams carry on, verification codes are unavailable, and Admin → Messages says what to fix. A message that was already attempted keeps its original body and idempotency key, and a delivered one is never sent again.

**How sending works.** Changes write messages into a **transactional outbox** in the same transaction, so the provider being down can never fail a task write. A worker claims each message with a lease (`FOR UPDATE SKIP LOCKED`), **re-checks eligibility immediately before sending**, freezes the exact request body before the first attempt (a database trigger forbids changing it), and uses one stable `Idempotency-Key` for every retry. Uncertain answers (a 502, a dropped connection) are retried with the same key and body or reconciled, **never re-keyed**; a message that might already be out is never silently cancelled. `accepted` is not `delivered`: the provider documents no outbound status webhooks, so statuses are read back with `GET /v1/messages/{id}`. Provider answers that stop everything (bad key, expired plan, disconnected channel, no allowance) put a **hold** on sending until an administrator resumes.

**Timing.** Assignment messages are attempted right after the change commits (in the background, on their own connection) and by the daily job as a fallback. **Reminders go out once a day**, from a Vercel Cron at 08:00 UTC; "the day before" is the *Collabo's* local calendar day (`projects.timezone`, default `Africa/Freetown`). There is no promise of morning-local delivery in every time zone, and Vercel's Hobby plan allows one cron run per day with an imprecise start time.

**Privacy.** The text of finished messages is erased after 30 days; verification codes are removed as soon as they are used or expire.

**Cost.** Each WhatsApp message, including each verification code, uses allowance on your Ziph plan. See the limits above, the platform kill switch (**Admin → Messages → Pause all sending**) and the per-Collabo pause.

## Resources (V3.1)

A shared, lightweight list of links. It follows the same trust model as tasks: **the project code is the key**; there are no roles and the owner PIN is not needed.

- **What it is.** A title, a web address and an optional description, plus who added it and when. Titles and descriptions are plain text everywhere they are shown. The list shows the website's name (`docs.google.com`), never the path or query, and a small icon chosen from the *text* of the address (document, folder, community, video, code, form, or website). Nothing is fetched to find that out.
- **Who can do what.** Any active member can add, edit, open and remove. Removing asks for a simple confirmation and only removes the link. An administrator can do the same from the project's **Resources** tab and must give a reason to remove (audited, like deleting a task). Edits carry the version they were made from, so two people editing at once get a clear "refresh" message rather than overwriting each other.
- **What is accepted.** Only absolute `http://` or `https://` addresses with a real host, no username or password, no spaces, up to 2048 characters. `javascript:`, `data:`, `file:` and every other scheme are refused (in the form, by the API, and by the database). Links open in a new tab with `rel="noopener noreferrer"`, and the address is checked again before it becomes a link.
- **What it does not do.** It does not grant access: if you add a private Google Doc, people still need to be given access on Google. No uploads, previews, folders, comments, per-resource permissions, and no notification when a resource changes.
- **Isolation and state.** A Collabo only ever sees its own resources (the Collabo comes from the session, never the request). A suspended Collabo refuses every member request (423) like the rest of the app; an administrator can still tidy it. A deleted one cannot be changed by anyone until it is recovered, and its links come back with it.
- **Audit.** Administrator actions are logged (`resource.create|update|delete`) with the title and the website's *name* only, never the address, because a link can itself be a secret (a group invitation, an "anyone with the link" token).

## Switching between Collabos

Open the **Collabo name** at the top of the app (the sidebar on a computer, the top bar on a phone) to see **Your Collabos**: every Collabo you've joined on this device. **Tap one and you're in; no code.** Someone in several teams enters each code once, ever, on each device. From the same sheet you can join another Collabo with a code or create a new one, and the **✕** beside a name removes it from this device (after asking). If you leave a Collabo, or its access ends, the front door lists the others to tap.

How it works, and what it deliberately doesn't do:

- **Per device, not per person.** There are no accounts, so the list lives in this browser's signed cookie and doesn't follow anyone to another phone or computer. The sheet says so. (A Collabo added to the iPhone Home Screen keeps its own list, separate from Safari.)
- **Codes are never shown or stored for this.** Switching needs no code because the browser *already proved* it had the code when it joined. The list shows names only. Nothing about it weakens how codes are stored (hash only).
- **You can only switch to a Collabo your browser really entered a code for.** The cookie is signed, so it can't be edited to add one, and a request for any other id is "not found" whether or not that Collabo exists. Which Collabo a request is about is still taken only from that verified cookie, never from the request.
- **Each Collabo's access is independent.** Each entry carries its own 30 days (switching does *not* renew it) and the code version it was issued under. A regenerated or rotated code ends that one entry and leaves the others signed in; a suspended Collabo stays in the list marked *Paused*; a deleted one disappears. At most 20 are kept per browser (the least recently used is forgotten).
- **Nothing leaks between Collabos on screen.** Every cached screen is keyed by its Collabo and dropped when you switch, and "who are you" is remembered separately for each Collabo (so switching back doesn't ask again).
- **Shared devices:** anyone using the same browser can open any Collabo in its list. Remove the ones you don't want others to open (✕), exactly as you would sign out of an app.
- Sessions issued before this existed keep working: the old cookie format is still honoured.

## Install as an app (PWA)

Collabo can be installed like an app: **Chrome/Edge** (address-bar install icon or menu → *Install Collabo*), **Android** (menu → *Install app*), **iPhone/iPad** (Share → *Add to Home Screen*). It then opens in its own window with no browser bars and has a home-screen icon, with shortcuts to Today and Tasks.

**Collabo offers this itself.** Browsers don't announce installability on their own (Chrome shows only a small icon in the address bar, and Safari on iPhone shows nothing), so the app shows a dismissible **Install Collabo** card on the front door and at the top of the app. On Chrome, Edge and Android its **Install** button opens the browser's own install dialog; on iPhone/iPad, where no such button can exist, it explains *Share → Add to Home Screen*. **Not now** silences it for two weeks, and the Team page keeps a permanent **Install Collabo** button for anyone who dismissed it. Nothing is shown inside the installed app, or in browsers that can't install. If you never see it, your browser doesn't consider the site installable: check DevTools → Application → Manifest for the reason.

What the offline support does, and deliberately doesn't do:

- **The app opens without a network.** The page shell and the built scripts and styles are saved, so launching with no signal shows Collabo (and says "Can't reach Collabo…" when you try to do something) instead of the browser's dinosaur page.
- **No task data is ever saved on the device by the service worker.** Nothing from `/api` is cached, ever. Tasks, notes, names and codes can be private to a team and may sit on a shared phone, and Collabo's rule is that what you see is what you last refreshed, never a silent stale copy. This is checked by a test and a browser run: after using the app, no cache contains an API response, and a signed-in person who goes offline sees an error, not their tasks.
- **No offline editing or queued changes, and no push notifications.** Those would need sync and conflict handling (and consent for notifications) designed as their own phase.
- **Updates are offered, not forced.** When a new version is deployed the installed app (or any open tab) shows *"A new version of Collabo is ready"* with a **Reload** button. It never reloads by itself, so nobody loses a half-written note. New versions are looked for whenever the app comes back to the foreground.
- **iPhone/iPad caveat:** an app added to the Home Screen keeps its own storage, separate from Safari, so you enter the project code again the first time you open it there. The cookie is still per-device and per-Collabo.

How it's built: [`public/manifest.webmanifest`](public/manifest.webmanifest) and the icons in `public/icons/` (the logo mark, plus a padded maskable version for Android), a hand-written worker in [`pwa/sw.js`](pwa/sw.js) (no Workbox dependency; about 100 lines), and a small build step ([`pwa/build-sw.ts`](pwa/build-sw.ts)) that writes `dist/sw.js` with the exact list of built files and a version that changes with any of them. The worker only runs in production builds (never under `npm run dev`). `vercel.json` serves `/sw.js` with `Cache-Control: no-cache` so a deploy is noticed promptly. The admin area is not part of the install download (it is online-only), but is kept for next time once opened.

## Security model

Collabo uses a shared secret instead of accounts for teams, so that secret is handled carefully, and the admin side is kept entirely separate.

**Project access**
- **Codes** come from the OS CSPRNG: 12 characters from a 31-symbol alphabet with no look-alikes (≈59 bits).
- **Only a keyed hash is stored** (HMAC-SHA-256 under `ACCESS_CODE_PEPPER`), compared in constant time. The raw code is shown once (creation, regeneration, or admin rotation) and never persisted or logged.
- **Sessions** are one HttpOnly, `SameSite=Strict` (`Secure` in production) cookie carrying a signed list of the Collabos this browser has entered, the one in use, and for each its own expiry and `session_version`. Regenerating or rotating a code bumps that Collabo's version and ends every session for it, without touching the browser's other Collabos. See [Switching between Collabos](#switching-between-collabos).
- **Project state is enforced on every request:** `suspended` → `423 PROJECT_SUSPENDED` even with a valid cookie; `deleted` → the session is invalid and the code looks wrong.
- **Isolation:** the project always comes from the verified session or the admin route, never the request body; every query filters on it, and composite foreign keys make the database refuse cross-project links. Tests cover every task, member, activity, note and admin route.
- **Rate limiting** in Postgres (works across serverless instances): wrong access codes (10 per 15 min per client), new Collabos, wrong admin passwords (per client **and** per account, so guessing spread over many IPs is still limited), and wrong authenticator codes (per client, plus the library's per-account lockout).

**Administrator access**
- A maintained library does the hard parts (password hashing, sessions, TOTP); Collabo adds no hand-written crypto. It runs in your own database, with telemetry off and IP-address storage off.
- Cookies: `collabo_admin.*`, HttpOnly, `SameSite=Strict`, `Secure` in production, 8-hour sessions, completely separate from the project cookie (neither opens the other's API).
- **Every admin endpoint** passes one guard, checked in a test that walks the whole route table: valid session → active account → personal password chosen → two-factor enrolled → then the handler. Identity comes from the session, never from anything the client sends.
- **CSRF:** on top of `SameSite=Strict`, every state-changing admin request must carry an `Origin` naming this host (a missing one is refused), a reported `Sec-Fetch-Site` must be same-origin, and bodies must be JSON.
- Only an allow-list of sign-in endpoints is reachable; everything else the library offers (sign-up, email/password reset, social login, two-factor *disable*, session listing, user updates) is not routed.
- Failed sign-ins look identical whether the email exists, is deactivated, or the password is wrong.

**Ownership and messaging (V3)**
- Every V3 write uses the **strict origin check** (an `Origin` naming this host is *required*, `Sec-Fetch-Site` must be same-origin, bodies must be JSON), on top of `SameSite=Strict`. The older V2 project routes keep their existing check.
- Owner proofs, transfer secrets, setup secrets and verification codes are random, short-lived, bound to what they were issued for, attempt-limited, and stored only as hashes.
- Provider credentials, the encryption key and the cron secret are server-only environment variables. No `VITE_*` variable carries any of them.
- Scheduled endpoints (`/api/internal/notifications/*`) need the cron secret (constant-time check) and give one plain `401` for every failure.

**Everything else:** validated input on every mutation (Zod), parameterised SQL via Drizzle, JSON-only bodies with a 128 KB cap, `Cache-Control: no-store` on every API response, a strict Content-Security-Policy and other headers in `vercel.json`, and logs that never include codes, hashes, names, query text or connection strings.

**Impersonation:** the "who are you" choice is trust between teammates, not security. Anyone with the code can act as anyone, and the app says so. If a code leaks: **Team → Collabo access → Regenerate Code** (or ask an administrator to rotate it).

## API

All responses are JSON. Errors always look like `{ "error": { "code": "TASK_CONFLICT", "message": "…" } }` (validation errors add per-field `details`). Project routes need the session cookie; routes that attribute a change also need the acting member in an `x-member-id` header.

**Ownership and WhatsApp (members)**

| Route | Purpose |
| --- | --- |
| `GET /api/owner` | Who owns the Collabo and any pending offer (never a secret) |
| `POST /api/owner/verify` | Owner secret → one-action proof (`x-owner-proof`) |
| `POST /api/owner/setup` · `PUT /api/owner/secret` | Finish setup with an administrator's code / change the owner secret |
| `POST /api/owner/transfers` · `DELETE /api/owner/transfers/:id` · `POST /api/owner/transfers/:id/accept` | Offer (proof) / cancel (proof) / accept (the secret) |
| `GET` / `PATCH /api/project/notification-settings` | Read / change what the Collabo sends (owner proof) |
| `GET /api/me/whatsapp` · `POST …/start-verification` · `…/verify` · `…/resend` · `…/start-removal` · `…/opt-out` | A member's own number |
| `GET/POST /api/internal/notifications/daily` · `…/dispatch` | Scheduled jobs (cron secret only) |

**Project (members)**

| Route | Purpose |
| --- | --- |
| `POST /api/projects` · `POST /api/session` · `GET /api/project` · `POST /api/project/regenerate-code` | Create / enter a code (adds to this browser's Collabos and opens it) / read the open one / new code |
| `GET /api/session` | The Collabos this browser has joined (names and status only; an empty list, not an error, without a cookie) |
| `POST /api/session/switch` | Open another Collabo this browser already joined (`{ projectId }`; no code) |
| `DELETE /api/session` · `DELETE /api/session/:projectId` | Leave the open Collabo / forget any one on this browser (others stay) |
| `GET` / `POST /api/members` | List (including removed) / add one (`name`) or many (`names`) |
| `PATCH /api/members/:id` | Rename |
| `POST /api/members/:id/deactivate` | Remove, with `reassignToMemberId` (a member, or `null` = just take them off). `409 MEMBER_HAS_OPEN_TASKS` lists what is at stake. |
| `POST /api/members/:id/reactivate` · `DELETE /api/members/:id` | Bring back / V1-style removal (refused while they hold open tasks) |
| `GET` / `POST /api/tasks` | List / create (`assigneeIds`, `assignmentMode`) |
| `GET` / `PATCH` / `DELETE /api/tasks/:id` | Read / edit (needs `expectedVersion`) / delete |
| `PUT /api/tasks/:id/assignees/:memberId/status` | One person's progress (needs `expectedAssigneeVersion`, optional `note`) |
| `POST /api/tasks/:id/reopen` | Explicitly reopen a group-completed task |
| `PUT` / `DELETE /api/tasks/:id/note`, `GET …/note/revisions` | Edit / clear / read the shared note and its history |
| `GET /api/tasks/:id/activity` | History |

**Public sign-up and Managed (V3.2)**

| Route | Purpose |
| --- | --- |
| `GET /api/enroll/:token` · `POST /api/enroll/:token` · `POST …/confirm` | Public: what the link shows / join (idempotent per sign-up, returns the personal code once in a Managed Collabo) / "I saved my code" |
| `GET` / `PUT /api/project/enrollment` | Owner: state, limit, link / open, close, switch off, replace the link, limit, public words (owner proof) |
| `POST /api/session` | now also accepts a Managed member's personal access code |
| `POST /api/members/:id/credential/reset` | Managed: a new personal code (owner proof; an administrator gives a reason) |
| `GET` / `POST /api/admin/projects/:id/enrollment` | Administrators: look, and close / switch off / replace the link (reason) |

**Resources (members)**

| Route | Purpose |
| --- | --- |
| `GET /api/resources` | The Collabo's links, newest first |
| `POST /api/resources` | Add (`title`, `url`, optional `description`) |
| `PATCH /api/resources/:id` | Edit (needs `expectedVersion`; `409 RESOURCE_CONFLICT` if it moved on) |
| `DELETE /api/resources/:id` | Remove the link (`404 RESOURCE_NOT_FOUND` if already gone). Administrators add `?reason=…`. |

**Admin** (all behind the guard above): `GET /api/admin/me`, `/overview`, `/projects`, `/projects/:id`, `/audit`, `/admins`; `PATCH /api/admin/projects/:id`; `POST …/suspend|reactivate|delete|restore|rotate-code`; `POST /api/admin/admins`, `…/:id/deactivate|reactivate`; and **every project route above again** under `/api/admin/projects/:projectId/…`. Sign-in lives at `POST /api/auth/sign-in/email`, `…/two-factor/verify-totp`, `…/two-factor/verify-backup-code`, `…/two-factor/enable`, `…/two-factor/generate-backup-codes`, `…/change-password` and `…/sign-out`.

**Breaking changes from V1 (the web app is updated to match):** `PATCH /api/tasks/:id` no longer accepts `status` (status follows the assignees; use the progress route); a task needs at least one assignee (V1's `assignedToMemberId` is still accepted as a one-person list); removing a member who holds open tasks needs a decision instead of silently orphaning them.

## Development commands

| Command | What it does |
| --- | --- |
| `npm run dev` | App + API with hot reload |
| `npm run build` | Type-check everything, then build (the admin area is a separate lazy chunk) |
| `npm run typecheck` | `tsc -b` across the browser, server and tooling projects |
| `npm run lint` | Oxlint |
| `npm test` | Run the test suite once |
| `npm run admin:create` | Create an administrator / reset their authenticator |
| `npm run db:v2:verify` | Read-only post-migration health report (V2) |
| `npm run db:v3:verify` | Read-only health report for V3 (owners, safeguards, stuck messages) |
| `npm run db:v3:report` | Read-only legacy-owner reconciliation report |

```
api/index.ts       the one Vercel Function (just hands requests to the router)
server/            everything it uses
  router.ts          route table, per-request database connection, error contract
  project-routes.ts  members + tasks, shared by members and admins
  admin/             sign-in (Better Auth), guard, admin API, audit log, accounts
  tasks/ members/ projects/   service.ts (database logic) + handlers.ts (HTTP)
  db/                schema, client, migrations, post-migration verify
  security/          access codes, sessions, rate limiting
shared/            Zod schemas, DTOs, error codes, and the pure task-progress rules
pwa/               the service worker and the build step that generates it
scripts/           operator commands (admin:create, db:v2:verify)
src/               the React app (features/admin is lazy-loaded)
```

## Tests

```bash
npm test
```

The server tests call the real exported handlers with real `Request`s and a cookie jar on an in-process Postgres (PGlite) built from the actual SQL migrations, so constraints, triggers and transactions behave as in production. They cover, among much else: every V1 rule; **ALL/ANY semantics and every mode-switch case**; per-assignee, task and note concurrency (409s, and simultaneous saves with one winner); note immutability and ordering; member rename/removal/bring-back with resolution; project isolation across all new endpoints and tables; **the V1 → V2 migration run on seeded V1 data** (every task, member and activity row survives; statuses and completion preserved; no invented assignees; V1-shaped writes still accepted); the post-migration health check catching deliberate corruption; admin sign-in, mandatory two-factor, forced password change, deactivation mid-session, throttling per client and per account, CSRF, forged cookies; **a route-table walk proving every admin endpoint refuses strangers, project members, half-set-up admins and accepts a complete admin**; suspension/deletion/recovery/rotation enforced against old cookies; audit completeness, atomicity (a failed request leaves no change and no audit row), append-only enforcement, and no secrets in the log.

**V3** adds: Argon2id hashing and token primitives; owner proofs (action-scoped, single-use, expiring, forged or cross-Collabo rejected); atomic lockout under parallel guessing; transfers (secret, expiry, cancel, attempt limit, removal and credential-version races); legacy backfill on seeded V1 data and the admin resolution queue; OTP enrolment, hijack protection, enumeration resistance and rate limits; **contract tests against every response in the Ziph reference** (by code, never wording); the outbox, eligibility re-checks, frozen bodies, stable keys, leases and takeover; ALL/ANY, deadline-change, reopen, time-zone and **daylight-saving** reminder behaviour; duplicate and overlapping cron runs; bounded, resumable batches; retention; the cron endpoints' authentication; and the admin controls. A separate suite (`concurrency.pg.test.ts`) runs the race tests against a **real PostgreSQL server** when one is installed (it starts a throwaway one; it skips itself otherwise), because PGlite runs one query at a time and cannot show real lock behaviour.

**V3.1** adds: the address validator (accepted and refused forms, including `javascript:`/`data:`/`file:`, credentials, whitespace and repaired hosts); the Resources API as a member and as an administrator (the whole add/edit/open/remove cycle, attribution that survives a member leaving, stale edits, no-op saves, isolation between Collabos, suspended and deleted Collabos, audit entries that never carry an address, and the database's own refusal of bad rows); the footer on **every** message category (assignment, someone added later, completion, day-before, overdue, verification code), exactly once and last; that the link is exactly the configured site with no secret anywhere; that **an already-attempted message is sent again byte for byte under its original key** even after the address changes, and a delivered one is not re-sent; that a missing, invalid or insecure address holds sending without affecting tasks, edits, completion or members; and a guard that nothing but the composer may build a message body.

**V3.2** adds: owner-only, PIN-gated sign-up controls and the public page's contents; joining (guidelines, name rules, signing the browser in); **capacity** across sign-up, adding by hand, bringing people back and the database trigger, with **real-PostgreSQL race tests** (30 simultaneous sign-ups for 5 places, the last place, the same sign-up submitted ten times at once, sign-ups racing manual adds); retries, replays, stale and borrowed sign-ups; link rotation and tampering; Managed creation, personal-code sign-in (rate-limited, generic failures), identity taken from the session (a spoofed header, a forged or altered cookie), the participant/organiser permission boundary on **every project route** (`route-policy.test.ts` pins the whole table and the public routes), ALL/ANY with real actors, notes and WhatsApp settings, reset/removal/logout, ownership transfer, the Day 0 / late-joiner roster, notifications only to people who opted in, administrators, and the V3.2 rollback and health checks.

The browser flows (multi-assignee creation, notes and a note conflict, ANY completion and reopen, mode-change confirmation, removal with hand-over, admin sign-in with real TOTP enrolment, override with reason, suspend/reactivate seen from a member's browser, code rotation, delete/recover, adding an administrator, phone and desktop layouts) were driven in Chromium against the running app and database during development; those scripts are not part of the repository.

## Deploy to Vercel

1. Push to GitHub and **import in Vercel**. `vercel.json` sets the build, output folder, the single-page-app rewrite (everything except `/api/*` serves `index.html`) and security headers.
2. **Settings → Environment Variables:** `DATABASE_URL`, `SESSION_SECRET`, `ACCESS_CODE_PEPPER` and (for the admin area) `ADMIN_AUTH_SECRET`, plus, for V3 messaging, `CONTACT_ENCRYPTION_KEY`, `CRON_SECRET` and (V3.1, needed before anything can be sent) `APP_BASE_URL` (and `ZIPH_*` only when you are ready: see [`docs/V3_HANDOVER.md`](docs/V3_HANDOVER.md)), for Production (and Preview, ideally pointing at a Neon branch). Use freshly generated secrets.
3. **Run the migrations** against the production database ([steps above](#upgrading-an-existing-v1-deployment)). They are not part of the build.
4. **Create the first administrator** with `npm run admin:create`.
5. In **Settings → Functions**, set the region closest to your Neon region. Use Node.js 22+. `vercel.json` raises the API function's `maxDuration` to 60 seconds and registers one daily cron (`/api/internal/notifications/daily`, 08:00 UTC).

### Troubleshooting

- **`500 SERVER_ERROR` on every API call:** open the function logs. A configuration problem logs `Invalid server environment: …` naming the variables. A database problem logs only the error name and Postgres code.
- **Every nested API call is a 404 (`/api/admin/me`, member removal, task history) while `/api/tasks` works:** the rewrite in `vercel.json` isn't being applied (or an old deployment is live). After deploying, `curl -i https://<your-site>/api/admin/me` should return JSON (`401 ADMIN_REQUIRED`, or `503` without `ADMIN_AUTH_SECRET`), never an HTML 404.
- **`500` on `/api/session` right after deploying V3, with the log line `DATABASE SCHEMA IS BEHIND THIS DEPLOYMENT`:** the migrations were not run on that database. Run `npm run db:migrate` against it (V3 code needs the new columns for every project query), then `npm run db:v3:verify`.
- **`500` on `/api/session` (or every project call) right after pulling new code locally or deploying:** the database has not been migrated to this version. Run `npm run db:migrate` against *that* database, then `npm run db:v3:verify`. The server log says `DATABASE SCHEMA IS BEHIND THIS DEPLOYMENT`.
- **A personal access code "doesn't match":** codes are shown once and cannot be recovered. The organiser can issue a new one (Team → the key icon next to the person), or an administrator can from the project's Members tab.
- **Messages stay `queued` with a `NETWORK_…` code (or `REQUEST_HEADER_INVALID`) in Admin → Messages:** the call to Ziph failed before any answer came back. Open **Admin → Messages → Test the connection**; it checks your key and address *without sending anything* and explains the result. The usual causes: `NETWORK_DNS` / `NETWORK_REDIRECT` (`ZIPH_BASE_URL` is wrong; leave it unset or use exactly `https://api.ziph.dev`), `REQUEST_HEADER_INVALID` (the API key has a curly quote or hidden character from pasting; re-enter it as plain text), `AUTH_REQUIRED` (the key is rejected), `PLAN_EXPIRED`, `CHANNEL_DISCONNECTED`. Setup problems (wrong address, an unsendable key) hold all sending until you fix them and press **Resume sending**. Messages waiting to retry are only picked up when something triggers a dispatch (a new change, the daily job, or **Send what's due now**), so after fixing the cause press that button.
- **Messages wait, and Admin → Messages says `APP_BASE_URL` is not set (or unusable):** every message must end with the website's address. Set `APP_BASE_URL` in Vercel to your site (for example `https://collabo.example.com`, no path or query), **redeploy**, then press **Send what's due now**. Tasks, teams and resources are not affected while it is missing.
- **Messages say "unusable settings" in Admin → Messages:** a WhatsApp variable is set but invalid (named there). Fix it in Vercel → Environment Variables and **redeploy** (changes only apply to new deployments).
- **`/admin` says administration isn't set up:** `ADMIN_AUTH_SECRET` is missing on that deployment.
- **Can't enter a code that should work:** check you ran `npm run db:migrate` on *that* database and that `ACCESS_CODE_PEPPER` matches the value the project was created with. `423` means an administrator suspended it.
- **Locked out after typos:** wait for the `Retry-After` period (≤ 15 minutes).
- **Admin 2FA stopped working after changing `ADMIN_AUTH_SECRET`:** reset with `npm run admin:create -- --reset-mfa --email …`.

## Known limitations

- **Not tested against real Neon or Vercel by the author of this change.** The sandbox it was built in could not reach either service. Everything was verified against real Postgres (PGlite), a real browser, and Vite's dev server, but the migration commands, the Neon WebSocket driver in the operator scripts, and Vercel's runtime have not been exercised here. Rehearse the upgrade on a Neon branch first.
- Tasks that were unassigned in V1 stay unassigned; nobody can progress them until someone assigns people (the verify script lists the count).
- Failed admin sign-ins are rate-limited but not individually audit-logged; sign-ins that succeed are.
- The "Your Collabos" list belongs to a browser, not a person (there are no accounts). A new device or cleared cookies means entering each code once again.
- The authenticator and backup-code flow relies on the library's TOTP; there is no SMS/email fallback by design (no email provider is configured).
- **WhatsApp is verified against the provider's documented contract only.** No live Ziph key, channel or consenting recipient was available when V3 was built, so the adapter is tested against the reference's responses (fixtures) and a scripted stand-in, not the live service. Do the first controlled send before relying on it ([checklist](docs/V3_HANDOVER.md#operator-checklist)).
- A member's number proves control of **a phone**, not a person: Collabo has no accounts, so the project code plus a chosen name is all that identifies someone. The protections above stop that from being used to take over or discover a number, but cannot make a name a login.
- Anyone with the project code can switch another member's messages **off** (it only stops messages; turning them back on needs a code to their number).
- Reminders are calendar-based and run once a day. They are not minute-precise, and a day the cron does not run is not made up for past three days (overdue) or at all (day-before).
- Only the owner secret is slow-hashed; a forgotten one can only be reset by an administrator.
- `notification_jobs.task_id` has no foreign key on purpose (delivery records must outlive a deleted task).
- Public sign-up has **no CAPTCHA or approval step**: anyone holding the link can take a place until the limit. Capacity, rate limits, removing people and replacing or closing the link bound the damage; watch it the first hour you post a link publicly.
- A personal access code proves possession of the code, not who someone is; sharing it lets someone act as that member. A Collabo's mode cannot be changed after it is created, and a Managed Collabo has no shared code.
- Resources are links only: there is no check that a link still works or that the people you share it with can open it, no cap on how many a Collabo keeps, and anyone with the project code can edit or remove any of them (the same shared-code trust as tasks). Each resource shows who added and last changed it, and administrator actions are audited, but there is no history of earlier versions or of removed links.
- Messages keep their existing wording and simply gain the website footer. Existing messages already frozen for sending are never rewritten, so a retry of a message from before V3.1 goes out without the address.
- Project-wide "plan" and "billing status" columns exist and are shown to administrators, but nothing enforces or bills against them.

## What is intentionally not here

Public sign-up, passwords for team members, OAuth, email, SMS, inbound WhatsApp (replies, buttons, menus, webhooks), realtime sync or polling, offline editing, push notifications, comments, attachments, subtasks, recurring tasks, payments or subscriptions, per-hour reminder settings, labels, per-project roles, custom statuses or priorities, integrations, analytics. Collabo is a task list; everything else supports the task list.
