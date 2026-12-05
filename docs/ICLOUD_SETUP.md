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

## How it reads your calendar

- **Recurring events** are expanded into individual occurrences inside the sync window, with moved and cancelled occurrences applied, like Microsoft 365's calendar view.
- **Time zones:** standard names (e.g. `America/Chicago`) are converted using built-in time-zone data. Results don't depend on the computer's own zone, and daylight-saving changes are handled. Windows-style names (e.g. "Central Standard Time") use the definition embedded in the event.
- **Skipped events:** events with "floating" times (no time zone at all) or malformed data are skipped and counted, never guessed.
- **Credentials** go only to Apple's servers (`caldav.icloud.com` and its `pNN-caldav.icloud.com` partition hosts) over HTTPS. CalMesh refuses to follow a link or redirect anywhere else.

## Not built yet

- Writing busy blocks into iCloud (the next step)
- Detecting events deleted from iCloud between runs (`sync-collection`)
