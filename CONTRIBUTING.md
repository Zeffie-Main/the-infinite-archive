# Contributing

Bug reports and ideas are welcome. For a larger change, open an issue first, so nobody writes code that doesn't fit.

This repository is a published copy of the project. Releases are built from the same code, but day-to-day work happens elsewhere, so an accepted pull request is copied over and appears with the next release.

## Build it

You need Node.js 24, pnpm 11.19.0 and Git. On Windows you also need the Visual Studio C++ build tools; `Install.cmd` sets all of it up. Use a short folder such as `C:\InfiniteArchive`.

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

The app opens at `http://127.0.0.1:4310`. `pnpm dev` starts it with hot reload at `http://127.0.0.1:4311`. The first card update downloads the card data from Scryfall and MTGJSON, which can take a while.

## Where things are

| Folder | What it holds |
| --- | --- |
| `apps/web` | The screens (React) |
| `apps/api` | The local server behind them (Fastify) |
| `apps/desktop` | The desktop window and installers (Electron) |
| `packages/shared` | Types and rules both sides use |
| `packages/data` | Card database, collection storage and backups (SQLite) |
| `packages/deck-kit` | The deck builder and deck checks |

## Check your change

```powershell
pnpm check:quick --base origin/main
```

This checks types, style and the tests your change affects. Browser tests need `pnpm exec playwright install chromium firefox` once, then `pnpm test:e2e`. The verification commands tidy old test output by moving it to a `Project Trash` folder on your desktop; nothing is deleted.

## A few rules

- The app stays free, local and without accounts, ads or tracking.
- Never add real collections, keys or personal data to the repository. Tests use small made-up data.
- Don't copy card lists or data from sources whose license doesn't allow it.
- Contributions are published under the project's license, GPL-3.0.
- Unknown stays unknown: the app never invents a price, a rule or a card.
