# iCloud / Apple Calendar setup

CalMesh reaches iCloud calendars through **CalDAV**, the standard Apple Calendar itself uses. Anything synced into iCloud shows up in Calendar on your Mac, iPhone and iPad.

> "On My Mac" calendars live only on that Mac and can't be synced. Move their events to an iCloud calendar first.

## 1. Create an app-specific password

iCloud never accepts your normal Apple ID password from third-party apps.

1. Sign in at [account.apple.com](https://account.apple.com) (two-factor authentication must be on).
2. Go to **Sign-In and Security → App-Specific Passwords**, then **Generate**.
3. Name it `CalMesh`. Apple shows a password like `abcd-efgh-ijkl-mnop` **once**.

You can revoke it there at any time without affecting anything else.

## 2. Provide the credentials

CalMesh reads them from environment variables, never from the config file or Git.

| Variable              | Value                                 |
| --------------------- | ------------------------------------- |
| `ICLOUD_USERNAME`     | Your Apple ID email                   |
| `ICLOUD_APP_PASSWORD` | The app-specific password from step 1 |

Locally, put them in `.env` (git-ignored). On GitHub, add them as **Actions secrets**. To use other variable names (e.g. for a second Apple ID), set `usernameEnv` / `passwordEnv` on the account.

## 3. Configure the account

```yaml
accounts:
  - id: icloud
    provider: icloud
    # Other addresses you're invited at, so "skipDeclined" can see your RSVP:
    ownerEmails: [you@example.com]
```

## 4. Find your calendar ids

```sh
npm run dev -- list
```

This prints each iCloud calendar's id and name. Use the id in a rule, or `primary` for the calendar iCloud marks as your default. The output contains calendar names, so run it on your own machine, not in a public GitHub Actions log.

## 5. Preview a rule (read-only)

```sh
npm run dev -- preview <rule-id>
```

Works for busy-only rules from iCloud to Microsoft 365, Microsoft 365 to iCloud, or iCloud to iCloud. It reads both sides and prints counts only. Nothing is written.

## 6. Sync busy blocks into iCloud

> **Try it on a test calendar first.** Create an iCloud calendar named `CalMesh Test`, find its id with `list`, and use that id as the rule's destination. To undo everything, delete that calendar.

```sh
npm run dev -- sync <rule-id>          # follows dryRun in the config (true by default)
npm run dev -- sync <rule-id> --live   # writes busy blocks
```

Leave out the rule id to run every enabled rule. The destination must be iCloud and the rule busy-only; other rules are reported and not run. Output is counts only, and the command exits with an error if any write failed or any removal was held.

- **No duplicates:** each block's file name is derived from its rule and source event, so repeating an interrupted run, or losing `state/mappings.json`, finds the existing block.
- **Only its own events:** CalMesh confirms it created an event before changing or deleting it, and never overwrites a change made since that check.
- **No invitations:** attendees are never written, so iCloud has nobody to email.
- **Blocks you change by hand:** a block you delete or edit stays that way until its source event changes.
- **Deleted events:** when an event is deleted from the source calendar, or moved outside the sync window, its block is removed on the next run. Blocks for events that have simply passed out of the window stay as history.
- **When removal is held:** CalMesh removes nothing for a route if part of the source calendar couldn't be read and it can't tell which event was affected, or if more than 5 source events, making up more than half of those it was tracking in the window, disappear at once. The output says `HELD`; new and changed events still sync. If you really did delete them, run `sync <rule-id> --live --allow-mass-delete` once.
- **Keep `state/mappings.json`:** it records which blocks exist, using hashed event ids plus each event's start and end time. Without it, CalMesh can't remove a block whose source event was deleted or cancelled.

## How it reads your calendar

- **Recurring events** are expanded into individual occurrences inside the sync window, with moved and cancelled occurrences applied, like Microsoft 365's calendar view.
- **Time zones:** standard names (e.g. `America/Chicago`) are converted using built-in time-zone data. Results don't depend on the computer's own zone, and daylight-saving changes are handled. Windows-style names (e.g. "Central Standard Time") use the definition embedded in the event.
- **Skipped events:** events with "floating" times (no time zone at all) or malformed data are skipped and counted, never guessed.
- **Credentials** go only to Apple's servers (`caldav.icloud.com` and its `pNN-caldav.icloud.com` partition hosts) over HTTPS. CalMesh refuses to follow a link or redirect anywhere else.

## Not built yet

- Removing blocks when a rule is deleted or disabled
- Testing against a real CalDAV server; tests so far use a simulated iCloud
