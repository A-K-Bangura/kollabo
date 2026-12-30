# Collabo V3.2 — Public enrollment and Managed projects

Two independent, optional features, built in place on V3.1: an owner-controlled **public sign-up link** with a
membership limit, and a **Managed** mode (chosen when a Collabo is created) where every person has their **own
access code** and the **server** decides who they are and what they may do. Implements
`COLLABO_PUBLIC_ENROLLMENT_AND_MANAGED_PROJECTS_V1`. Read with [`V3_HANDOVER.md`](V3_HANDOVER.md).

**Bottom line.** Both features are implemented and tested, including races on a real PostgreSQL server and a
real-browser rehearsal of both modes. **Nothing is deployed, no production migration was run, and no WhatsApp
message was sent.** Collaborative stays the default and every existing Collabo is untouched (the migration only
adds a table set and one defaulted column). Two things I could not verify from here are listed in section 9; the
release gate from the brief still applies: rehearse on a staging database before recruiting anyone.

---

## 1. Audit: what the code was, and what it needed

| Area | Found | Consequence |
| --- | --- | --- |
| Identity | One signed cookie (`collabo_session`) held the Collabos a browser had entered. *Who* was acting came from an `x-member-id` header that only had to name an active member: **attribution, not authentication**. | Managed needed identity from the session. All actor identity already flowed through one function (`requireActor`), so Managed overrides it in one place; every handler, the WhatsApp routes and the owner routes follow. |
| Authorization | Project routes were shared by members (`/api/...`) and administrators (`/api/admin/projects/:id/...`). No per-route role concept. | A reviewed **policy table** (read / self / manage) on every project route, enforced before any handler, administrators exempt. A test pins the table. |
| Owner | Owner PIN → single-use, single-action proofs; transferable with a recipient secret. | Reused as is. Three new proof actions: `enrollment.configure`, `members.add`, `credential.reset`. |
| Member creation | `POST /members` (anyone), reactivate, and `createProject`. No limit anywhere. | Capacity added to every path that can take a place, under a row lock **and** a database trigger. |
| Task semantics | ALL/ANY, per-assignee version, notes only for assignees, own progress only (`NOT_ASSIGNED`). | Already correct for Managed once the actor is verified. Unchanged. |
| Notifications | Outbox keyed on consenting members; the WhatsApp routes use `requireActor`. | Nothing sends on join. Managed participants manage only their own number (verified actor). |
| Public URL | `APP_BASE_URL` (V3.1). | The join link is shown relative to wherever the app is open; no new setting. |

**Spec ↔ repository reconciliation** (differences I resolved, and why): the spec says "member-selection flow" for
Collaborative and "scoped member session" for Managed; the repo's session is a *per-Collabo wallet entry*, so a
Managed entry carries a signed `memberId` + credential epoch. The spec's "Day 0 backfill" is operational, not
automatic: assignment to "everyone" is a snapshot (the picker's *Select everyone*), so a late joiner is added by the
organiser (tested).

---

## 2. What was built

### Phase 1 — Public enrollment (works for either mode)
- **Owner controls** (Team → *Sign-up link*, every change needs the owner PIN): turn on, close, reopen, replace the
  link, switch off; membership limit; public title, description and participation guidelines. Shows places taken
  and left, and the link to copy.
- **Public page** `/join/<token>`: name, description, places left, status (open / closed / full / not available).
  No member names, no tasks, no resources, no codes. Guidelines must be ticked if the owner wrote any.
- **Capacity**: counts **active members, the organiser included** (so 31 = organiser + 30). Never counts removed
  members. Cannot be set below the people already in. The last place **closes the link automatically**
  (status *Full*); **reopening is the owner's explicit action**, refused while no place is free.
- **Idempotent joining**: each sign-up has an id and a secret made by the browser. A retry (a lost response, a
  reload, a double tap) returns the **same member and takes no place**, and only the browser that made the sign-up
  can ask again, for 30 minutes, and never after the member is removed or the code reset.
- **Closing is not revoking**: closing, replacing or switching off the link never signs anyone out.
- **Administrators** can close, replace or switch off a Collabo's link (reason required, audited) and see its
  state. They can never switch it on.
- **Abuse**: per-client rate limits on sign-ups and on probing for links; a link that matches nothing looks the
  same as a switched-off, suspended or rotated one.

### Phase 2 — Managed projects
- **Choose at creation** (Collaborative is the default). Fixed for life; a database trigger refuses any change.
- **Personal access codes**: `K7QM2-XPA9W-TH4RJ-8DNCE` (about 99 bits), generated by the server, shown **once**,
  kept only as a keyed hash. Issued to the creator, to people added by the owner, and to people who join through
  the link. Entered on the same front-door field as a project code (told apart by length).
- **Scoped sessions**: signing in with a code opens the Collabo **as that one person**. The session is a signed
  cookie carrying the member and the code's epoch, **re-checked against the database on every request**, so a reset
  or removal ends the session at once.
- **Permissions** (enforced on the server, mirrored in the screens):

  | | Organiser | Participant |
  | --- | --- | --- |
  | Read tasks, progress, notes, resources, members | ✔ | ✔ |
  | Create / edit / delete / reopen tasks, assign people | ✔ | ✘ |
  | Complete or change status of **own** assignments, edit **own** notes | ✔ if assigned | ✔ if assigned |
  | Change another person's progress or notes | ✘ | ✘ |
  | Create / edit / remove resources | ✔ | ✘ |
  | Add, rename, remove members; issue and reset codes | ✔ (PIN for add/bring back/reset) | ✘ |
  | Sign-up link, limit, notification settings, ownership transfer | ✔ (PIN) | ✘ |
  | Own WhatsApp number and opt-in/out | ✔ | ✔ |

- **No impersonation**: the `x-member-id` header is ignored for a Managed session unless it names the signed-in
  person; naming anyone else is refused (`403 MEMBER_MISMATCH`), not obeyed.
- **Recovery**: the organiser resets a code (PIN) → old code and all its sessions die; an administrator can reset
  any code (reason, audited) so a locked-out organiser can get back in; removing a member revokes their code at
  once (history is kept); bringing someone back issues a **new** code.
- **Logout**: *Sign out of this device* ends this browser only; the code gets back in.
- **Ownership transfer** keeps PIN + recipient acceptance, now requires a recipient who can sign in, and the old
  owner becomes an ordinary participant immediately. Administrator reassignment needs the same.
- Platform administration is unchanged and keeps full reach (it never goes through the participant policy).

### Optional WhatsApp step after joining (both modes)
After someone joins (chooses their name, joins through the sign-up link, creates a Collabo, or signs in on a new device
with a personal access code) they are offered **"Get your reminders on WhatsApp?"** at `/welcome`: the same verification
as Team → WhatsApp reminders (a code sent to their number, an explicit agreement, only a masked number shown afterwards)
with **Skip for now** always there. It is deliberately never in the way:
- it appears **only when a number can really be checked** (live sending on) and the person has **no number yet**;
  with sending off, in test mode, paused or half set up it is not a screen at all, they simply land on Today;
- it is shown **once per person per device**; skipping is final until they choose to set a number up in Team;
- joining sends **nothing** by itself; the only message is the verification code they ask for;
- in a Managed Collabo the number is saved for the signed-in participant (taken from the session, never from a name or
  header), and starting a check on someone else's behalf is refused (`MEMBER_MISMATCH`).

---

## 3. Migrations (additive; nothing dropped, no row rewritten)

| File | What it does |
| --- | --- |
| `0010_v32_enrollment_managed.sql` | Generated. `projects.mode` (`NOT NULL DEFAULT 'collaborative'`, so **every existing Collabo stays Collaborative**); new tables `project_enrollment`, `enrollment_attempts`, `member_credentials`, `project_access_events`; two enums. Composite foreign keys tie each row to a member of the **same** Collabo. |
| `0011_v32_guards.sql` | Hand-written triggers: a Collabo's mode never changes; **a Collabo can never hold more active members than its limit** (the trigger locks the Collabo's enrollment row so simultaneous inserts are counted one by one); the access log is append-only. |

**Rollback**: [`V3_2_ROLLBACK.sql`](V3_2_ROLLBACK.sql) removes only V3.2. **Warning:** it deletes every personal
access code, so a Managed Collabo that exists then becomes an ordinary one that nobody can enter until an
administrator rotates its code. [`V3_1_ROLLBACK.sql`](V3_1_ROLLBACK.sql) now refuses to run while V3.2 is applied,
and [`V3_ROLLBACK.sql`](V3_ROLLBACK.sql) tears V3.2 down first. All three are tested on real PostgreSQL. **Rolling
the application back needs no database change** (V3.1 code ignores the new tables; Managed Collabos simply cannot
be entered, which is the safe way to fail).

`npm run db:v3:verify` now also checks: migration 0010/0011 applied; nobody over their limit; every Managed
owner can sign in (failure); members without a working code (warning); sealed codes past their time (warning).

---

## 4. API (new and changed)

Public (no session):

| Route | Purpose |
| --- | --- |
| `GET /api/enroll/:token` | `{ status: open\|closed\|full\|unavailable, name?, description?, guidelines?, remaining?, mode? }` |
| `POST /api/enroll/:token` | `{ attemptId, attemptSecret, displayName, acceptGuidelines? }` → `201` (first join) / `200` (same sign-up again) with `{ project, member, credential: {code}\|null, credentialUnavailable }`, and a session cookie |
| `POST /api/enroll/:token/confirm` | "I saved my code": erases the short-lived sealed copy |

Members (owner proof where stated):

| Route | Purpose |
| --- | --- |
| `GET /api/project/enrollment` | Owner only: state, limit, places, link token |
| `PUT /api/project/enrollment` | Owner + proof `enrollment.configure`: `{ expectedVersion, action?: open\|close\|disable\|rotate, limit?, title?, description?, guidelines? }` (`409 ENROLLMENT_CONFLICT` if stale) |
| `POST /api/projects` | now takes `mode`; Managed returns `credentials` (shown once) and `accessCode: null` |
| `POST /api/session` | now also takes a personal access code |
| `GET /api/project` | `ProjectDto` gains `mode` and `viewer: { memberId, role: owner\|participant\|collaborator, canManage }` |
| `POST /api/members`, `…/:id/reactivate` | need proof `members.add` in a Managed Collabo or one with sign-up controls; Managed responses include `credentials` |
| `POST /api/members/:id/credential/reset` | Managed only; owner proof `credential.reset`; returns `{ credential }` once |
| `GET /api/members` | owner/admin also see `hasAccessCode` per person |

Admin: `GET`/`POST /api/admin/projects/:id/enrollment` (close/disable/rotate + reason); project summaries gain `mode` and
`enrollment`; the credential-reset route above is reachable under `/api/admin/projects/:id/members/:memberId/…`.

New error codes: `ENROLLMENT_UNAVAILABLE|CLOSED|FULL|ATTEMPT_MISMATCH|CONFLICT`, `GUIDELINES_REQUIRED`, `PROJECT_FULL`,
`LIMIT_BELOW_MEMBERS`, `MANAGER_REQUIRED`, `MEMBER_MISMATCH`, `MANAGED_REQUIRED`, `CREDENTIAL_REQUIRED`.

---

## 5. Security decisions

- **The link** is `<key>.<mac>`: a stored random handle plus an HMAC under a server secret. A leaked database gives
  handles, not working links; the owner can still re-copy their link. It is separate from project codes, personal
  codes and the PIN, and grants only a place to sign up.
- **Personal codes** are never stored or logged: keyed hash only; not in URLs; not in the audit or access logs; not
  in any list (the organiser only sees *has a working code*).
- **The interrupted-response recovery** keeps a copy of a new code for **30 minutes**, encrypted under a key made
  from the sign-up's own secret (held only by that browser; the server stores its hash). A database copy is useless
  without it; it is erased on "I saved it", on expiry (daily job) and on reset. After that the way back is a reset.
- **Sessions** end on reset/removal on the very next request (epoch check), on logout (that device), and when an
  administrator rotates the Collabo's code (everyone is signed out; personal codes sign them back in).
- **CSRF**: in a Managed Collabo every write to tasks, resources and members uses the strict origin check (an `Origin` naming this site is required), on top of `SameSite=Strict`. The owner, WhatsApp and sign-up-settings routes were already strict.
- **Deadlock found and fixed by the real-PostgreSQL tests**: using up an owner proof before taking the Collabo's lock
  made two simultaneous requests deadlock. The lock is now always taken first (same order as ownership code).

---

## 6. Decisions (all eight confirmed by the owner, 30 December 2026)

1. **Counting rule: 31 = the organiser + 30 people.** Set the limit to 31 for the first programme.
2. **Adding people by hand needs the owner and their PIN** in any Collabo that is Managed or has set up sign-up
   controls (otherwise a member could bypass a closed link). A Collaborative Collabo that never touched sign-up
   behaves exactly as before.
3. **No scheduled "close before Day 1".** Closing is a button (and the last place closes it). If you want it to
   close itself at a set time, that is a small, separate addition.
4. **A taken name is reported** ("add a surname or initial") rather than silently renamed. That confirms to a
   stranger that someone has that exact name; the alternative is auto-numbering names. Rate-limited either way.
5. **Day 0 / late joiners are added to a task by the organiser** (it is a snapshot, as the spec says). The organiser
   is a member too, so they appear in *Select everyone*; untick yourself if you do not want the task.
6. **Administrators can close/replace/switch off sign-up but never turn it on**, and reset any code (reason,
   audited). Their reach otherwise is unchanged.
7. **Managed participants can see every member's name** (they are in the same programme); they cannot see codes or
   who has one.
8. **There is no CAPTCHA or approval step.** Anyone with the link can take a place until the limit. Capacity bounds
   the damage and the owner can remove people, replace the link or close it, but a bot with your link could fill 30
   places. If you will post the link publicly, watch the first hour (and consider asking me for an approval step).

---

## 7. Tests actually run

| Check | Result |
| --- | --- |
| `tsc -b`, `oxlint` | clean |
| `vitest run` | **49 files, 901 tests, all passing** (V3.1: 43 / 782) |
| Real PostgreSQL (throwaway server) | 30 simultaneous sign-ups for 5 places → exactly 5; the very last place → exactly one of 12 (4 rounds); 10 simultaneous submissions of one sign-up → 1 member; sign-ups + by-hand adds + reactivations share the limit; the trigger alone holds the limit against 20 simultaneous raw inserts; migrations 0010/0011 and all three rollback scripts. Run 3× in a row. |
| Chromium, WhatsApp step (a stand-in provider that records messages; nothing is sent) | **24/24 with live sending on** (offered after creating, choosing a name, joining through the link, and Managed code sign-in on a new device; add-and-verify works; skip is final on that device; a saved number skips it; the number is masked everywhere; only verification codes were sent, each ending with the site address) and **6/6 with sending off** (the step never appears). |
| Chromium, real handlers, real PostgreSQL | **Collaborative 25/25** (create, turn on with PIN, public page on a 360 px phone, an interrupted request retried and a reload that finishes it, each leaving exactly one member; full; reopen; replaced link) and **Managed 41/41** (creation with codes, participant sees no management controls, server refuses hand-made requests, joining shows the code once and a reload brings it back, second-device sign-in, reset ends sessions, sign-out, administrator panel). |

Acceptance table from the brief, with where each is proven: legacy Collaborative unchanged (`enrollment.test`,
all 782 earlier tests); link off/closed/rotated (`enrollment.test`); public page leaks nothing (`enrollment.test`, browser);
concurrent last place (`enrollment.pg.test`); retry same attempt (`enrollment.test`, `.pg.test`, browser); manual add
(`enrollment.test`); Managed enrollment + second device (`managed.test`, browser); reset/removal/logout
(`managed.test`); another member's id and admin routes by hand (`managed.test`, `route-policy.test`); ALL/ANY, notes,
contact settings (`managed.test`); ownership transfer (`managed.test`); notification opt-in (`managed.test`); Day 0 and
late join (`managed.test`); narrow viewport and interrupted network (browser).

`server/api/route-policy.test.ts` pins the whole authorization map: if a route is added, removed or its policy
changes, it fails until the reviewed table is edited on purpose.

---

## 8. Trying it locally (a disposable database, never production)

1. Use a **Neon branch or a local database** in `.env` (`DATABASE_URL`), then `npm ci` and `npm run db:migrate`
   (applies `0010` and `0011`). **Skipping this gives `500` on `/api/session`**: the code needs the new column.
2. `npm run dev`, open the address it prints. Use a **private window** (or a second browser) as the second person.
3. **Collaborative**: *Create a Collabo* (default). Team → *Sign-up link* → *Turn on sign-up* (PIN) → set a limit
   of 3, add a description → copy the link. In the private window open the link, join. Join with a third and fourth
   person: the last place closes the link ("Full"); raise the limit, then *Open sign-up again*.
4. **Managed**: *Create a Collabo* → choose **Managed** → save your personal code. Create a task assigned to
   yourself. Team → *Sign-up link* → turn on → join from the private window: you get a code once; tick *I've saved
   it*. Check that this person has no New task, Edit, Delete, resource or member controls. Open a third window, enter
   the code on the front page: same person. Team → the key icon next to them → *Issue a new code* (PIN): their first
   window signs out, the old code is refused.
5. **Interrupted network**: in the browser's developer tools set the network to *Offline* just after pressing *Join*,
   then back online and press *Try again* (or reload): one member, not two.
6. **WhatsApp step**: it only appears when live sending is configured on that database (otherwise people go straight to Today, by design). To see it you need `ZIPH_SEND_ENABLED=true` with a Ziph key and `CONTACT_ENCRYPTION_KEY`: use a number of your own, never a participant's.
7. **One-day rehearsal**: create "Day 0" for everyone (*Select everyone*), have two people mark their own part done
   (the task is done only when all are), join one more person, then add them to Day 0 from *Edit*.

---

## 9. Not verified, and open issues

- **Not run against Neon or Vercel** from this environment (as with V3/V3.1). Run the migrations on a Neon branch first.
- **Real phones and real carriers were not used** (a 360 px emulation and a dropped-connection simulation were).
- No CAPTCHA/approval (decision 8); no scheduled close (decision 3); no in-place Collaborative → Managed conversion (by
  design: it would mean issuing codes to people who never asked).
- A personal code proves possession of the code, not who someone is. Sharing it lets someone act as that member (the
  screens say so).
- A removed person's sign-up record keeps their (already public-to-members) name; sealed code copies are erased
  within a day by the daily job.
- Joining a WhatsApp group can expose a phone number to other members: say so where you share the group link
  (Resources). Notification opt-in stays separate and optional; nothing is sent on joining.

---

## 10. Deploying (when you decide to; none of this has been done)

1. **Snapshot** the production database (a Neon branch).
2. **Rehearse on a staging copy first**: apply the migrations there, run section 8's steps, run `npm run db:v3:verify`.
3. **Production**: `DATABASE_URL=<prod> npm run db:migrate` (applies `0010`, `0011`; additive), then
   `DATABASE_URL=<prod> npm run db:v3:verify` → "No blocking problems found".
4. **Merge to `master`** (Vercel deploys). No new environment variable.
5. **Smoke test**: create a Managed Collabo yourself and a Collaborative one; join each through a link from your
   phone; reset a code; check Admin → the project shows *Managed* and its sign-up state.
6. **Only then** put the link in front of the public: set the limit to 31, write the description and guidelines, and
   keep Admin → Messages (and the Collabo's Team page) open for the first hour.

**If something goes wrong**: close sign-up (Team → *Close sign-up*, or Admin → the project → *Switch off*); redeploy the
previous Vercel build (no database change needed); `V3_2_ROLLBACK.sql` only if you must, after reading its warning.
