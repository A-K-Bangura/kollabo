# Collabo V3 — handover

Ownership, member-managed WhatsApp contacts, and Ziph-backed notifications and reminders, built in
place on the V2 repository. Read with [`V3_AUDIT_AND_PLAN.md`](V3_AUDIT_AND_PLAN.md) (the audit and the
decisions made) and the spec, [`COLLABO_V3_OWNERSHIP_AND_NOTIFICATIONS.md`](COLLABO_V3_OWNERSHIP_AND_NOTIFICATIONS.md).

> **V3.1 (Resources and the website link in every message) is documented in
> [`V3_1_RESOURCES_AND_LINKS.md`](V3_1_RESOURCES_AND_LINKS.md).** It adds one migration (`0009`) and one setting
> (`APP_BASE_URL`), which **live sending now requires**; see step 2a of the checklist below. The counts in section 1
> are V3's; V3.1's are in its own document (43 files, 782 tests in total).

> **V3.2 (public sign-up and Managed Collabos)** is documented in
> [`V3_2_ENROLLMENT_AND_MANAGED.md`](V3_2_ENROLLMENT_AND_MANAGED.md): two more additive migrations (`0010`, `0011`), no new setting.

**Bottom line.** Everything in the spec's scope is implemented and tested. **No message has ever been
sent to a real person by this code.** No Ziph key, channel, plan or consenting recipient was available,
so the provider integration is verified against the reference's documented responses and a scripted
stand-in only. With the defaults (`ZIPH_SEND_ENABLED` unset) V3 behaves like V2 plus owners.

---

## 1. What was and was not verified

| Claim | How it was checked | Not checked |
| --- | --- | --- |
| Schema, migrations, constraints, triggers | Every test builds PGlite from the real SQL migrations. The V1 → V3 upgrade runs on seeded V1 data. | **Not run on Neon** (no access). Rehearse on a Neon branch. |
| Race safety (transfers, lockout, claims, dedupe) | `server/api/concurrency.pg.test.ts` starts a throwaway **PostgreSQL 16.15** and fires truly parallel requests. 8/8 solo runs and 3/3 full-suite runs passed. | PGlite (used by all other tests) runs one query at a time, so it proves *logic*, not locking; that is why the real-server suite exists. Neon's pooler is not exercised. |
| Rollback script | `server/db/rollback.pg.test.ts` runs `docs/V3_ROLLBACK.sql` on real PostgreSQL, checks V2 data and guards survive, and re-applies the migrations. | |
| Ziph request/response handling | `server/ziph/client.test.ts`: every status and error code in `docs/ziph-api-reference.md`, branching on codes not wording; request shape, headers, byte-exact body. | **The live service.** Nothing confirms it behaves as the reference says. **I did not fetch the live online docs, so I cannot report whether they differ from the curated file.** Do that before go-live. |
| UI | Driven in Chromium (390 px) against the real handlers on real PostgreSQL: create with PIN, weak PIN refused, hand over, wrong PIN and wrong code refused, accept, OTP enrolment with a fake provider, masked number, settings, opt-out, old owner read-only, admin sign-in with a real TOTP code, Messages, Ownership, project page. | Not every admin action was clicked (the API is covered by tests). No desktop-width or multi-browser pass. The script is not part of the repo. |
| `waitUntil` background dispatch | Unit-tested with an injected runner. | **Not exercised on Vercel.** If it misbehaves the daily cron still sends everything (just later). |

### Test results (final)

`tsc -b` clean · `oxlint` clean · `npm run build` ok · **`vitest run`: 38 files, 626 tests, all passing**
(V2 had 22 files / 315 tests; V3 adds 16 files / 311 tests). One early full-suite run showed two
failures: one was an over-narrow assertion in a race test (fixed); **the other was not identified and
did not reproduce in 14 subsequent full runs and 8 solo runs of the concurrency suite**. Treat the
suite as stable but watch for it. A separate, genuinely flaky V2 test (`session.test.ts`, a signature
"tamper" that could leave the decoded bytes unchanged about 1 time in 16) was found and fixed.

### Acceptance tests (spec §11)

| # | Where |
| --- | --- |
| 1 | `api/ownership.test.ts` (hashed credential, nothing returned or stored in clear) |
| 2 | `db/migrations.test.ts` (backfill on V1 data), `admin/ownership.test.ts` (legacy, no code-only claim) |
| 3 | `api/owner-proof.test.ts` |
| 4, 5 | `api/transfers.test.ts`; races in `api/concurrency.pg.test.ts` |
| 6 | `api/ownership.test.ts` (API and database), `admin/ownership.test.ts` (admin reassign) |
| 7 | `admin/ownership.test.ts` (actor, reason, before/after; no secret anywhere) |
| 8 | `api/contacts.test.ts` |
| 9 | `api/notifications.test.ts` (one job per consenting assignee; task write succeeds with the provider down) |
| 10, 11 | `api/reminders.test.ts` (ALL/ANY, duplicate and overlapping runs, due-date change, time zones, DST sweep) |
| 12, 13 | `api/notifications.test.ts` (re-check before send, leases, takeover, frozen body, stable key), `ziph/client.test.ts` |
| 14 | `admin/notifications.test.ts` |
| 15 | cross-Collabo cases in `ownership`, `transfers`, `contacts`, `notifications` tests; admin/project boundary tests |
| 16 | the 315 V2 tests, unchanged except fixtures for the now-required owner secret and `isOwner` |
| 17 | build/typecheck/lint; bundle scanned: only the *name* `ZIPH_API_KEY` appears (in an admin help sentence), no value, key or URL; no `VITE_*` provider variable |

---

## 2. What changed

**Server (`server/`)**: `ownership/` (credentials, proofs, transfers, setup grants, history, guard),
`security/` (`secret-hash.ts` Argon2id, `tokens.ts` keyed hashes, `contact-crypto.ts` AES-256-GCM),
`ziph/` (typed client, payload builder, transports), `notifications/` (outbox, dispatcher, daily job,
settings, platform switch, messages, internal cron routes), `contacts/` (WhatsApp enrolment),
`admin/` (ownership and messaging operations), edits to project creation, members, task services
(`saveTask`, `applyAssignmentChange`, `createTask`, `deleteTask`) and the router.
**Shared (`shared/`)**: owner-secret rules, one-time secrets, phone and consent text, constants, schemas, DTOs.
**Database**: five additive migrations `0004`–`0008`.
**UI (`src/`)**: Team page Ownership / WhatsApp / "What this Collabo sends"; create form with owner PIN;
admin Ownership queue, per-Collabo ownership and messaging panels, Messages page.
**Operations**: `db:v3:verify`, `db:v3:report`, `docs/V3_ROLLBACK.sql`, `vercel.json` (cron + function duration), `.env.example`, README.
**Dependencies added**: `@noble/hashes` (Argon2id; already installed via Better Auth, now direct), `@vercel/functions` (`waitUntil`), and `pg` + `@types/pg` (dev only, for the real-PostgreSQL tests).

Counts: 126 files changed, ~31.5k lines added (a large part is generated migration snapshots).

---

## 3. Decisions you should know about

(All D1–D10 are in the plan; these are the ones with consequences.)

- **Legacy owners (D1).** V2 recorded no creator. The *only* provable creator is the sole member of a
  one-member Collabo, so only those get an owner (`setup_required`). **Every other existing Collabo is
  `unresolved`** and needs an administrator. This is stricter than "created_by maps to a member", which
  does not exist here. Expect most of your existing Collabos to land in the queue.
- **Where "PIN" is concerned:** numeric PINs need **8** digits (the spec's minimum is 6), passphrases 12 characters.
- **Strict origin checks apply to V3 writes only.** Existing V2 project routes keep their older check
  (a missing `Origin` is allowed). Tightening those is a separate change.
- **Switching messages off needs no code** (anyone with the project code and a chosen name can do it);
  turning on, changing or removing a number needs a code to the number on file.
- **`ZIPH_SEND_ENABLED=false` keeps jobs queued** (it does not discard them); they expire by their own rules.
- **A new env var, `CONTACT_ENCRYPTION_KEY`,** is needed for WhatsApp features, because rotating
  `SESSION_SECRET` must never be able to destroy stored contacts.

---

## 4. Rollout

Everything below is **manual and needs your approval; nothing was applied to any shared or production system.**

### Migrations
```bash
# 1. Back up first: create a Neon branch from production (that is also your fast rollback).
# 2. Rehearse on that branch:
DATABASE_URL="<branch url>" npm run db:migrate
DATABASE_URL="<branch url>" npm run db:v3:verify     # exits 1 on a broken invariant
DATABASE_URL="<branch url>" npm run db:v3:report     # the legacy-owner reconciliation report
# 3. Only then, production:
DATABASE_URL="<production url>" npm run db:migrate
DATABASE_URL="<production url>" npm run db:v3:verify
```
Migrations apply in one transaction; a failure leaves the database as it was.

### Rollback
1. **Application only (usual case):** redeploy the previous version. V2 code runs on the V3 schema (it ignores the new columns and
   tables). The one difference is the trigger that refuses to deactivate an owner (drop it if V2 code must remove one).
2. **Database:** a Neon point-in-time restore or your branch backup is preferred.
3. **Schema revert on purpose:** `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/V3_ROLLBACK.sql`. **Destroys V3-only data** (contacts,
   consents, outbox, credentials, history). V2 data is untouched. `npm run db:migrate` afterwards re-applies V3.

### Legacy-owner reconciliation
1. `npm run db:v3:report` lists every live Collabo that is not fully set up and its state.
2. In **Admin → Ownership**, open each. **`setup_required`** (one member): **Issue a setup code**. **`unresolved`**: **Choose the owner**
   (the earliest member is shown as a *hint only*; confirm with the team), which issues a setup code.
3. Hand the code to the owner **privately**. It is shown once, works once, lasts 7 days, and allows five tries.
4. The owner opens Team → **Finish setup**, enters the code and chooses a PIN or passphrase.
5. Re-run `npm run db:v3:report` until it is empty. Until then those Collabos work normally; only owner-only actions wait.

---

## 5. Configuration

| Variable | Needed for | Notes |
| --- | --- | --- |
| `CONTACT_ENCRYPTION_KEY` | Any WhatsApp feature | Base64, 32 bytes or more (`openssl rand -base64 32` or `48`). **Permanent**: losing it loses stored numbers. Rotation: new key here, old in `CONTACT_ENCRYPTION_KEY_PREVIOUS`. |
| `CRON_SECRET` | The daily job and dispatch endpoint | 16+ random characters. Vercel Cron sends it automatically. |
| `ZIPH_API_KEY` | Live sending | Server only. |
| `ZIPH_BASE_URL` | Optional | Default `https://api.ziph.dev`; must be `https`. |
| `ZIPH_WHATSAPP_CHANNEL_ID` | Optional | Unset = the account's default WhatsApp channel. |
| `ZIPH_SEND_ENABLED` | The live switch | `false` (default) / `dry-run` / `true`. |

All are optional at deploy time. None use `VITE_`. Empty strings count as unset, and spaces or quotes around a pasted value are forgiven. **A set-but-unusable messaging variable is ignored, never fatal:** it switches off only its own feature (sending is forced off if the base URL, channel or switch is the broken one), is named once in the log, and is listed in Admin → Messages. (An early V3 build validated these together with the core settings, so one bad value, for example a channel id that was not a strict UUID, returned 500 from every route, admin included. Fixed; see `server/env.test.ts`.)

### Cron
`vercel.json` registers one cron: `/api/internal/notifications/daily` at **08:00 UTC**, and raises the API function's `maxDuration` to 60 s.
- **Hobby plan:** one run per day, with an imprecise start (within the hour). Reminders are therefore *calendar* reminders, not minute-precise.
- Vercel does not retry a failed invocation. The job is idempotent and resumable (a cursor over Collabos for the same UTC day); **Admin → Messages → Run the daily job now** re-runs it safely.
- "The day before" is the Collabo's **local** date (`projects.timezone`, default `Africa/Freetown`; an administrator changes it in Admin → a Collabo → WhatsApp messages → Change time zone, with a reason). There is no promise of morning-local delivery in every zone.
- `/api/internal/notifications/dispatch` is the recovery fallback for sending only. Add a second, more frequent cron on a paid plan if you want one.
- An overdue reminder is sent at most **3 days** late and a day-before reminder only on its own local day; later, they expire unsent.

### Costs and abuse
Every message, **including each verification code**, uses Ziph allowance. Code sends are limited per person (5/hour), per number across *all* Collabos (4/hour), per client (10/hour),
per Collabo (30/hour) and for the whole service (**500/day**; edit `OTP_GLOBAL_POLICY` in `server/security/rate-limit.ts` to change). Kill switches: **Admin → Messages → Pause all
sending**, the per-Collabo pause, and `ZIPH_SEND_ENABLED=false`.

---

## 6. Operator checklist (first live send)

Do these in order. Stop at the first thing that does not match.

1. **Back up** (Neon branch) and **rehearse the migration** there (section 4). Run `db:v3:verify`.
2. Deploy with the new env vars set but `ZIPH_SEND_ENABLED` **unset**. Then open **Admin → Messages → Test the connection**: it proves the key and address work (one read, nothing sent) even while sending is off. Confirm: the app works; `/api/internal/notifications/daily` returns `401` without the secret and `200` with it; Admin → Messages says "Off: nothing is sent".
2a. **Set `APP_BASE_URL`** (V3.1) to the address people use, e.g. `https://collabo.example.com` (no path or query). Every message ends with it; without it nothing is sent and Admin → Messages says so. Redeploy after setting it.
3. **Resolve the legacy owners** (section 4) at least for the Collabos you will test with.
4. **Ziph account:** active WhatsApp trial/plan with allowance; a connected channel; an API key. Create the key in the Ziph dashboard and set `ZIPH_API_KEY` (+ `ZIPH_WHATSAPP_CHANNEL_ID` if not default).
5. **Compare the live API docs (https://ziph.dev/docs/api) with `docs/ziph-api-reference.md`.** Any difference must be resolved before changing the adapter.
6. Set `ZIPH_SEND_ENABLED=dry-run`. Create a task for a consenting test person in a staging Collabo; Admin → Messages should show it moving to "accepted" with a `dry-run:` id and **no WhatsApp message arriving**.
7. **First controlled send, to a person who has agreed to it** (you): set `ZIPH_SEND_ENABLED=true`, enrol *your own* number through Team → WhatsApp reminders (a real code arrives), then assign yourself a task. Confirm: one message arrives; Admin → Messages shows `submitted → accepted`, and after the next status check `delivered`; re-running the daily job sends nothing twice.
8. Try the failure paths once on purpose if you can: an invalid key (expect a **provider hold** and a clear admin message, then Resume), and Pause all sending.
9. Check `npm run db:v3:verify` once more, then tell teams. Watch Admin → Messages for the first few days (queue age, uncertain, failed).

**Do not** send to anyone who has not opted in through the app, and do not use production numbers for tests.

---

## 7. Remaining risks and blockers

- **Live Ziph behaviour unverified** (above). The most likely surprises: status strings, how `Retry-After` is expressed, whether channel IDs are required in your account.
- **Neon and Vercel runtime unverified** (`waitUntil`, 60 s functions, cron start jitter, WebSocket pool behaviour under many parallel requests).
- **One unexplained test failure** early on, not reproduced (see section 1).
- **Identity is a selected name.** A verified number proves control of a phone, a transfer proves possession of a secret; neither proves who someone is. Stated in the UI and README.
- **Anyone with the project code can switch another member's messages off** (they cannot take over or read the number). A teammate could annoy another this way; an administrator can see it in the consent record.
- **Reminders are daily and calendar-based**, so a deadline created and due on the same day gets no "day before", and a missed cron day is not made up beyond the rules above.
- **Owner secret loss needs an administrator** by design.
- **IP-based throttling trusts `x-real-ip` / `x-forwarded-for`** as set by Vercel; behind a different proxy configure it accordingly.
- **Bundle:** the main chunk grew by ~25 kB gzip (the new Team sections); the warning limit was raised to 760 kB rather than splitting the Team page.
- **V3.1:** see [`V3_1_RESOURCES_AND_LINKS.md`](V3_1_RESOURCES_AND_LINKS.md#6-not-verified-and-known-limitations).
- **Not built (out of scope by spec):** inbound webhooks, replies/buttons/menus, SMS fallback, payments, member accounts, chat, realtime.
