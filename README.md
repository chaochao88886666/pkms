# PKMS — Local-First Personal Knowledge Management

A single-user, local-first personal knowledge base. TypeScript + Node.js +
SQLite (WAL + FTS5) + React. It listens only on `127.0.0.1`, works fully
offline, and has **no cloud sync, no accounts, no telemetry, and no external
CDN dependencies**. Your notes never leave your machine.

> Status: newly open-sourced, maintained by a single developer. All bundled
> seed/example data is fictional.

## Features

- **Notes & tags** — create, edit, pin, archive, and soft-delete notes;
  many-to-many tags with a tag sidebar.
- **Full-text search** — SQLite FTS5 index with pagination.
- **Editor safety** — autosave drafts and optimistic-concurrency conflict
  detection, so edits are not silently overwritten.
- **Trash & restore** — soft-deleted notes can be reviewed and restored.
- **Import / export** — streaming import with size limits and validation,
  plus export for portability.
- **Backup & restore** — local backups with a two-phase preview/apply flow
  (preview token bound to the plan fingerprint) and retention pruning.
- **Audit log** — local record of data operations (import, backup, restore).
- **Hardened local server** — loopback-only binding, rate limiting,
  structured errors that never leak stack traces or filesystem paths.

## Requirements

- Node.js >= 22.5 (uses the built-in `node:sqlite` module)

## Quick start

```bash
npm ci            # clean install from the lockfile
npm run build     # build server (tsc) and web UI (vite)
npm test          # run the test suite (397 tests)
npm run seed      # write fictional seed data into data/pkms.db (empty DB only)
npm start         # serve http://127.0.0.1:8765
```

If port 8765 is taken, the server picks the next free port and prints it.
Set `PKMS_PORT` to require a specific port (it exits with an error if that
port is occupied).

## Development

```bash
npm run typecheck   # tsc --noEmit for server and web
npm run lint        # eslint
npm run test:watch  # vitest in watch mode
```

Design and acceptance documents live in [`docs/`](docs/) (requirements,
architecture, data model, UX, performance/security, release readiness).
Note: most design docs are currently written in Chinese.

## Privacy

- Binds to `127.0.0.1` only; no network calls at runtime.
- No accounts, no analytics, no telemetry, no third-party CDNs.
- All data stays in a local SQLite database under `data/` (git-ignored).
- Seed data is entirely fictional and generated deterministically.

## License

[MIT](LICENSE) © chaochao88886666
