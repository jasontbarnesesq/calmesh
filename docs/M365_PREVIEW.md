# Microsoft 365 preview

Use an enabled busy-only rule with one Microsoft 365 source and one Microsoft 365 destination. The `preview` command reads both calendars through Microsoft Graph and prints only counts. The destination read verifies access. The local mapping file supplies any known copies.

For an app account, set `auth: app`, the specific Entra tenant ID, and the mailbox email in your local configuration. Set `CALMESH_M365_<ACCOUNT>_CLIENT_ID` and `CALMESH_M365_<ACCOUNT>_CLIENT_SECRET` in your process environment. Convert the account ID to uppercase and replace dashes with underscores. Have the tenant administrator grant calendar read access scoped to the intended mailboxes. For a delegated account, supply a current Microsoft Graph access token with calendar read access in `CALMESH_M365_<ACCOUNT>_ACCESS_TOKEN`. Keep credentials out of YAML and Git.

Run `npm run dev -- -c calmesh.config.yaml preview <rule-id>`. The counts include proposed creates, updates, cancellations, and removals for deleted events. The preview skips all-day events and events with unknown availability. Events missing from the read count as deleted only when their last known time was inside the configured window and the read was complete.

- [Graph calendar view and permissions](https://learn.microsoft.com/en-us/graph/api/calendar-list-calendarview?view=graph-rest-1.0)
- [Entra client credentials](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow)
