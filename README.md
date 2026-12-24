# CalMesh

Self-hosted calendar sync across **Microsoft 365** (multiple tenants) and **iCloud / Apple Calendar**, including busy-only blocking for privacy.

> Status: Phase 2 (sync planner) complete. Previews work for Microsoft 365 and iCloud, and busy blocks can be written to iCloud ([iCloud setup](docs/ICLOUD_SETUP.md)). See [docs/WORK_PLAN.md](docs/WORK_PLAN.md).

## Development

Requires Node 22+.

```sh
npm install
cp config/calmesh.config.example.yaml calmesh.config.yaml   # git-ignored; edit it
npm run dev -- validate        # check your config
npm run check                  # typecheck + lint + format + tests
```

## Security

This repository is public. **Never commit credentials, tokens, `.env` files or calendar data.** Secrets belong in GitHub Actions secrets or a local `.env` (git-ignored).
