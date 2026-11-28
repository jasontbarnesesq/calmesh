# CalMesh — Work Plan

> Working name. CalMesh is an original, self-hosted tool that keeps several calendars in sync. You run it for your own accounts. It offers the same _kind_ of service as commercial calendar-sync products, but it does not copy their branding, UI or code.

**Goal:** keep calendars in **Microsoft 365 (one or more tenants)**, **Google (Workspace and/or consumer)** and **iCloud** in sync. Apple Calendar on Mac, iPhone and iPad shows iCloud, Google and Exchange accounts, so syncing those sources covers Apple Calendar too.

**Status:** Planning · Repo created 2026-11-28 · Local path `C:\dev\calmesh`

---

## 1. What it must do

| #   | Capability                                                                                    | Priority |
| --- | --------------------------------------------------------------------------------------------- | -------- |
| F1  | Connect any number of accounts: M365 (multi-tenant), Google, iCloud (CalDAV)                  | Must     |
| F2  | Define **sync rules**: source calendar(s) → target calendar(s), one-way or two-way            | Must     |
| F3  | **Privacy modes** per rule: `busy-only` (title "Busy", no details), `title-only`, `full-copy` | Must     |
| F4  | Create, update and delete events and carry the change to every target                         | Must     |
| F5  | Handle recurring events, exceptions, all-day events, time zones and declined/cancelled events | Must     |
| F6  | **Loop prevention**: never re-copy an event CalMesh made itself                               | Must     |
| F7  | Filters: skip events marked private/free, skip by keyword, limit to working hours             | Should   |
| F8  | Sync window (e.g. 7 days back to 180 days ahead), configurable                                | Must     |
| F9  | Dry-run mode and an audit log of every write                                                  | Must     |
| F10 | Status view: last run, errors, counts. **iOS widget via Scriptable**                          | Should   |
| F11 | Combined "free/busy" scheduling page (booking-link style)                                     | Later    |
| F12 | Web UI to manage rules (config file at first)                                                 | Later    |

---

## 2. Platform realities (these drive the design)

### Microsoft 365 — Microsoft Graph

- API: `https://graph.microsoft.com/v1.0/me/calendars/{id}/events`, with **delta query** (`calendarView/delta`) for incremental sync.
- Auth: an **Entra ID app registration** (multi-tenant, "Accounts in any organizational directory + personal Microsoft accounts").
  - Delegated scopes: `Calendars.ReadWrite`, `offline_access`, `User.Read`.
  - Other tenants (client or partner orgs): their admin may need to **consent** to your app, or their policies may block user consent entirely. Plan for that.
  - Alternative for tenants you administer: an app-only (client-credentials) token with `Calendars.ReadWrite` **scoped by an Application Access Policy** (or RBAC for Applications) to your own mailbox only. There is no refresh token to rotate, so this is the most robust option for unattended runs.
- Refresh tokens: lifetime up to 90 days and **rotated on use**, so the newest token must be saved after each run (see §4 state store).
- Loop marker: `singleValueExtendedProperties` (a custom GUID-named property) holding the source event ID.
- Push: Graph change-notification subscriptions need a public HTTPS endpoint and expire after about 3 days. **Phase 2.** Start with polling plus delta.

### Google Calendar API

- API: `events.list` with **`syncToken`** for incremental sync. A `410 Gone` response means you must do a full resync.
- Auth: a Google Cloud project with an OAuth client (Desktop or Web) and scope `https://www.googleapis.com/auth/calendar.events` (plus `calendar.readonly` to list calendars).
  - ⚠️ **While the OAuth consent screen is in "Testing" mode, refresh tokens expire after 7 days.** Fixes: (a) mark the app _Internal_ if every Google account is in your Workspace org, or (b) set it to _In production_. For personal use, an unverified app with fewer than 100 users is fine; you just click through the "unverified app" warning once.
  - Workspace option: a service account with domain-wide delegation (admin only), which also avoids refresh tokens.
- Loop marker: `extendedProperties.private.calmeshSource`.
- Push: `events.watch` channels need an HTTPS endpoint. **Phase 2.**

### iCloud / Apple Calendar — CalDAV

- There is **no REST API**. Use CalDAV at `https://caldav.icloud.com` with your Apple ID and an **app-specific password** (appleid.apple.com → Sign-In & Security → App-Specific Passwords; requires 2FA). **You create and enter that password yourself.** It goes into secrets, never into the repo.
- Discovery: `PROPFIND` for the principal, then the calendar home, then the calendar collections (done once and cached).
- Incremental sync: `REPORT sync-collection` (RFC 6578) with a sync-token, falling back to ctag/ETag comparison.
- Events are iCalendar (`.ics`) text. Use `ical.js` / `tsdav` to parse and build them, and write them with `PUT` (`If-Match` an ETag).
- Loop marker: a custom `X-CALMESH-SOURCE:` property on the VEVENT.
- There is no push, so polling is the only option (every 5–15 min is reasonable).
- iCloud occasionally throttles or 5xx's, so it needs retry with backoff.

### "Apple Calendar" itself

- The macOS/iOS Calendar app is a _client_, not a data source. Any calendar shown there lives in iCloud, Google, Exchange or a local "On My Mac" store. **"On My Mac" local calendars cannot be synced from the cloud.** Move them to iCloud first.

---

## 3. Architecture

```
                 ┌──────────────── CalMesh engine (TypeScript / Node 22+) ─────────────────┐
  M365 tenants ──┤ GraphConnector  ┐                                                       │
  Google accts ──┤ GoogleConnector ├─► normalize → Canonical Event → Rule engine → diff ──┼─► writes to targets
  iCloud       ──┤ CalDavConnector ┘        (loop filter, privacy transform, filters)      │
                 │                                   ▲                                    │
                 │                     State store: tokens, sync cursors, mapping table   │
                 └───────────────────────────────────┬────────────────────────────────────┘
                                                     │ status.json (sanitized)
                                     Status endpoint ─► Scriptable iOS widget
```

### Core concepts

- **Connector interface**, one per provider: `listCalendars()`, `listChanges(cursor)`, `getEvent()`, `createEvent()`, `updateEvent()`, `deleteEvent()`, `refreshAuth()`.
- **Canonical event model**: start/end (with TZID), allDay, recurrence (RRULE/EXDATE/overrides), title, location, description, showAs (busy/free/tentative/oof), visibility, status, source reference.
- **Mapping table**: `(ruleId, sourceAccount, sourceCalendar, sourceEventId[, occurrence]) → (targetAccount, targetCalendar, targetEventId, lastHash)`.
- **Loop prevention, belt and braces:** (1) every copy carries a provider-native marker; (2) every connector skips events carrying any CalMesh marker when reading; (3) the mapping table is checked before creating.
- **Idempotency**: hash the transformed payload and write only when the hash changes.
- **Recurring events**: copy the series master with its RRULE where both sides support it. Copy exceptions as overrides. If a provider pair can't express it (rare Graph ↔ CalDAV edge cases), expand to individual instances inside the sync window.
- **Two-way sync**: two-way means two one-way rules plus conflict policy _last-writer-wins on the original_ (copies are never edited back into the original unless you turn on full two-way for that rule).

### Hosting options (decide in Phase 0)

| Option                                                            | How it runs                                            | Pros                                                  | Cons                                                                                                                                                                                      |
| ----------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. GitHub Actions cron** _(recommended to start)_               | Scheduled workflow every 10–15 min runs `npm run sync` | Free for public repos, nothing to host, logs built in | Cron is best-effort (can be late); **scheduled workflows are disabled after 60 days without repo activity**; secrets can't be updated from a run without extra setup; no inbound webhooks |
| B. Google Apps Script backend (like your Scriptable/Google guide) | Time-driven trigger every 5–15 min                     | Free, always-on, easy `doGet` endpoint for the widget | `UrlFetchApp` **cannot send CalDAV `PROPFIND`/`REPORT`**, so iCloud read sync is not feasible there; 6-min execution limit; JS-only, no npm                                               |
| C. Small cloud function / VM (Azure Functions, Cloud Run, Fly.io) | Timer plus webhook endpoints                           | Real push notifications, near-real-time               | A little cost and ops                                                                                                                                                                     |
| D. Your always-on PC / Mac                                        | Windows Task Scheduler / launchd                       | Simplest secrets story                                | Stops when the machine sleeps                                                                                                                                                             |

**Recommendation:** build one engine that runs anywhere (CLI). Run it on **GitHub Actions (A)** first. Use **Google Apps Script (B) only as the status/widget backend**, the part your Scriptable guide covers well. Move to **C** later if you want real-time push.

---

## 4. Security and privacy (public repo!)

The repo will be **public**, so:

- **No secrets, tokens, calendar data or event IDs in the repo, ever.** `.gitignore` covers `.env`, `state/`, `*.token.json`.
- Credentials live in **GitHub Actions encrypted secrets** (or a local `.env` for dev).
- **Rotating refresh tokens** (Microsoft) need persistent writable storage. Options, in order of preference:
  1. Use app-only auth (client credentials) for tenants you administer, so there's nothing to rotate.
  2. Keep an encrypted state blob (AES-GCM, key in a secret) in an external free store: Cloudflare KV, Upstash Redis, Azure Table, or a private Gist / private repo.
  3. Have the workflow update its own secret via the GitHub API using a fine-grained PAT. Works, but more moving parts.
- **Actions logs on public repos are public.** Log counts and hashes only, never titles, attendees or locations. Add a redaction helper and a test for it.
- Use **least-privilege scopes**: event read/write only, never mail or files.
- Pin action versions by SHA, and enable Dependabot and secret scanning plus push protection on the repo.
- Default privacy mode = `busy-only`.
- Professional-responsibility note: client matter details in calendar titles are confidential. `busy-only` across tenants avoids exposing one client's information inside another organization's tenant. Confirm the other tenants' IT policies allow external sync apps.

---

## 5. Tech stack

- **Language:** TypeScript on Node 22 LTS+ (Node 26 is installed locally)
- **Libraries:** `@azure/msal-node`, `@microsoft/microsoft-graph-client`, `googleapis`, `tsdav` (CalDAV), `ical.js` (iCalendar), `rrule`, `luxon` (time zones), `zod` (config validation), `pino` (logging with redaction)
- **Tests:** `vitest`; recorded HTTP fixtures via `nock`; a local CalDAV server (Radicale in Docker) for integration tests
- **Config:** `calmesh.config.yaml` (rules, no secrets) plus env vars/secrets
- **CI:** GitHub Actions: lint, typecheck and tests on PR; scheduled `sync` workflow
- **Widget:** Scriptable (iOS) script fetching a sanitized `status.json`

### Proposed layout

```
calmesh/
  src/
    core/          canonical model, rule engine, diff, mapping, redaction
    connectors/    graph/, google/, caldav/
    state/         store interface + file, KV, encrypted backends
    cli/           calmesh auth | list | sync | dry-run | status
  config/          calmesh.config.example.yaml
  widget/          scriptable/calmesh-widget.js, apps-script/Code.gs
  .github/workflows/  ci.yml, sync.yml
  docs/            WORK_PLAN.md, SETUP-*.md, ARCHITECTURE.md
  test/
```

---

## 6. Phased work plan

Size estimates assume focused part-time work. "Done when" = acceptance criteria.

### Phase 0 — Decisions and accounts (0.5–1 day)

- [ ] Confirm the app name and GitHub owner (personal or org) for the public repo
- [ ] List every calendar to sync, which direction, and which privacy mode
- [ ] Decide hosting (A/B/C/D) and the state store
- [ ] Share the Scriptable + Google backend guide (didn't come through) so the widget phase follows it
- **Done when:** the §9 decisions table is filled in.

### Phase 1 — Scaffold (1 day)

- [ ] `npm init`, TypeScript, ESLint/Prettier, vitest
- [ ] Config schema (zod) plus example config
- [ ] Logger with redaction, and the CLI skeleton (`calmesh --help`)
- [ ] CI workflow (lint/test), Dependabot, branch protection
- **Done when:** CI is green on an empty-but-real project.

### Phase 2 — Canonical model and rule engine (2–3 days)

- [ ] Canonical event types, privacy transforms, filters
- [ ] Diff/reconcile algorithm (create/update/delete plan) with a pure-function core
- [ ] Mapping table plus state-store interface (file backend first)
- [ ] Unit tests: recurrence, all-day, TZ, deletes, loop prevention
- **Done when:** given two in-memory calendars, the engine produces the right plan for 30+ test scenarios.

### Phase 3 — Google connector (2 days)

- [ ] OAuth desktop flow (`calmesh auth google`) that stores the refresh token
- [ ] List calendars, incremental sync via `syncToken`, 410 handling
- [ ] Create/update/delete with `extendedProperties`
- **Done when:** one-way Google → Google busy-blocking works between two of your accounts in dry-run, then live.

### Phase 4 — Microsoft 365 connector (2–3 days)

- [ ] Entra app registration (multi-tenant) and setup doc
- [ ] Device-code or auth-code flow (`calmesh auth m365`), token rotation persisted
- [ ] `calendarView/delta`, create/update/delete with extended properties
- [ ] Optional app-only mode for tenants you administer
- **Done when:** M365 ⇄ Google busy-blocking works both ways, including recurring meetings and cancellations.

### Phase 5 — iCloud CalDAV connector (3–4 days, the hardest part)

- [ ] App-specific password setup doc
- [ ] Discovery and caching of calendar URLs
- [ ] `sync-collection` REPORT with ETag fallback
- [ ] iCalendar build/parse with VTIMEZONE, RRULE, RECURRENCE-ID overrides
- [ ] Integration tests against Radicale, then live iCloud
- **Done when:** iCloud ⇄ M365 ⇄ Google all sync, and events appear correctly in Apple Calendar on Mac and iPhone.

### Phase 6 — Unattended operation on GitHub (1–2 days)

- [ ] Create the public repo, push, and enable secret scanning and push protection
- [ ] Add secrets; `sync.yml` scheduled every 15 min plus `workflow_dispatch`
- [ ] Encrypted external state store; concurrency group so runs never overlap
- [ ] Keep-alive (avoid the 60-day auto-disable) and failure notifications (email/Teams)
- **Done when:** a full week of unattended runs with no duplicates, no missed changes and no sensitive data in the logs.

### Phase 7 — Status and Scriptable widget (1–2 days)

- [ ] Engine writes sanitized `status.json` (last run, per-rule counts, errors; no event details)
- [ ] Backend per your guide (likely Google Apps Script `doGet` with a shared-secret key)
- [ ] Scriptable widget: last-sync time, health dot, next three "busy" blocks (optional, private only)
- **Done when:** the iPhone home-screen widget shows live status.

### Phase 8 — Hardening and nice-to-haves (ongoing)

- [ ] Push notifications (Graph subscriptions, Google watch) on hosting option C for near-real-time sync
- [ ] Web UI for rules; free/busy booking page
- [ ] `calmesh doctor` (check tokens, scopes, clock skew); `calmesh cleanup` (remove all CalMesh-created events, a safety valve)

**Rough total to a usable v1 (Phases 0–7): about 3–4 weeks part-time.**

---

## 7. Testing strategy

- Pure unit tests on the reconcile engine (most of the logic and bugs live here)
- Recorded API fixtures per connector
- Live "sandbox" calendars named `CalMesh Test` in each account for end-to-end runs
- **Always dry-run first on real calendars**; the first live run is limited to a sandbox calendar
- Scenario checklist: new event, time change, title change, delete, recurring series edit, single-occurrence edit, single-occurrence delete, all-day, multi-day, cross-time-zone, DST boundary, declined invite, event moved between calendars

## 8. Risks

| Risk                             | Mitigation                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------- |
| Duplicate/ping-pong events       | Triple loop guard (§3), idempotent hashes, `cleanup` command                 |
| Token expiry stops sync silently | Failure alerts, `doctor` command, Google app in Production/Internal          |
| Other tenant blocks consent      | Ask the admin for consent, or use that tenant's published ICS feed read-only |
| Public logs leak client info     | Redaction by default plus a test that fails on leaked titles                 |
| GitHub cron delays/disable       | Keep-alive, or move to option C/D                                            |
| iCloud CalDAV quirks             | Retry/backoff, ETag checks, test against Radicale first                      |

## 9. Decisions to make (Phase 0)

| Decision               | Options                         | Choice               |
| ---------------------- | ------------------------------- | -------------------- |
| App name / repo name   | `calmesh` or other              |                      |
| GitHub owner           | personal / org                  |                      |
| Calendars + directions | list                            |                      |
| Default privacy mode   | busy-only / title / full        | busy-only (proposed) |
| Hosting                | A / B / C / D                   | A (proposed)         |
| State store            | KV / private gist / Azure Table |                      |
| M365 auth per tenant   | delegated / app-only            |                      |
| Widget backend         | Apps Script / other             | per guide            |
