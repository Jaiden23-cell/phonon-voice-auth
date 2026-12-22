# Notes on this repository mirror

Most of the project is here. Four items are not committed to this mirror because they are generated or unchanged copies from the existing Phonon site:

- `vendor/better-auth-client.js` is generated. Run `npm run build:client` (or `npm run build`) after `npm install`.
- `package-lock.json` is generated. Run `npm install --omit=dev` on Azula instead of `npm ci --omit=dev`, or `npm install` for development.
- `fonts/fraunces.woff2` and `fonts/instrument-sans.woff2` are the existing site fonts. Run `node scripts/fetch-fonts.mjs` to download them for local runs.
- `app.js` is the existing voice player and is not changed by the auth work. Copy it from the existing Phonon site project.

The complete tested copy of the project, with all four items present, lives in the original Freebuff chat workspace.
