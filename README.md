# device-index

Publishes `https://device-index.pages.dev/firmware-db.json` (and `game-art.json`, `status.json`) for the kore desktop app.
Cloudflare Pages serves the `firmware-db/` folder.

## Daily pipeline

`.github/workflows/update-firmware-db.yml` runs at 04:00 UTC and on demand. It runs the tests, fetches official vendor
sources (`scripts/update-firmware-db.mjs`), runs the publish gate (`scripts/validate-db.mjs`), and commits only when
`firmware-db.json` or `status.json` changed.

- Fail closed: a failed fetch keeps that entry's previous data and logs a warning.
- `firmware-db.json` holds only the fields kore accepts (schemaVersion 3; kore rejects unknown fields). Verification
  times, beta notes and fetch errors go to `firmware-db/status.json`.
- The gate rejects invalid JSON, unknown fields, malformed versions or dates, files of 512 KiB or more, and any entry
  that disappears or loses its live version while `sources.json` still tracks it.

## Add a device

Add one entry to `sources.json` under its category and vendor:

```json
"msi": [
  { "model": "MAG B850 TOMAHAWK MAX WIFI", "code": "7E62" }
]
```

ASUS boards take `model` and `url`. AMD graphics take `model` and `series`, NVIDIA takes `model`, and AMD and Intel
chipsets take `name` or `series`. Any other vendor group takes explicit `id`, `model`, `match`, `feed` and `action`.
A new vendor key also needs its display name under `vendors`.

## Commands

```sh
npm ci && npx playwright install chromium
npm test
node scripts/update-firmware-db.mjs --dry-run
node scripts/update-firmware-db.mjs
node scripts/validate-db.mjs
```
