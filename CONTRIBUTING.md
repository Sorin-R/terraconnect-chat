# Contributing

Thanks for helping improve Terraconnect Chat.

## Before you start

- For a bug, open an issue with the steps to reproduce it, what you expected, and the output of `docker compose logs server --tail 100` (remove any secrets first).
- For a bigger change or a new feature, open an issue first so we can agree on the approach.
- Security problems: see [SECURITY.md](SECURITY.md), not a public issue.

## Development setup

You need Node 22, pnpm 10 and PostgreSQL 16 with the `vector` extension.

```bash
pnpm install
pnpm --filter @tc/shared build
cp apps/server/.env.example apps/server/.env   # then edit DATABASE_URL
pnpm dev:server                                # API on http://localhost:4000
pnpm dev:admin                                 # console on http://localhost:5173/app
```

## Pull requests

- Keep each pull request to one change, and explain what it does and why.
- Run the checks before you push:

  ```bash
  pnpm typecheck
  pnpm lint
  TEST_DATABASE_URL=postgres://postgres@localhost:5432/tc_test pnpm test   # wipes that database
  ```

- Add or update tests for behaviour you change. Database changes go in a new numbered file in `apps/server/src/db/migrations`; never edit one that has been released.
- Keep the user-facing text plain and short, and update `INSTALL.md` and `docs/` when setup steps change.

By contributing, you agree that your contribution is licensed under the project's licence (see [LICENSE](LICENSE)).
