# Phonon Voice Auth

Signup and login for the Phonon voice site (`https://phonon-voice.vercel.app`).

- **Better Auth** (`better-auth` 1.7.x) mounted at `/api/auth/*` on a small Hono/Node service.
- **SQLite** on disk via `better-sqlite3` in WAL mode (`SQLITE_PATH`, default `./data/auth.db`).
- **Sign-in methods:** GitHub OAuth (`user:email` scope, verified primary email required) and email + password. No Google login.
- **Bot protection:** Cloudflare Turnstile on email signup, email login and GitHub sign-in start.
- **Rate limit:** 5 signup attempts per IP per 15 minutes, stored in SQLite (survives restarts). Applies to email signup and to starting GitHub sign-in.
- **Frontend:** `/signup` page in the same cobalt-on-paper style, plus an account state (name, email, Sign out) in the main page header.

The Rust voice server is not part of this repository and is not changed. Existing `/api/status` and `/api/speak` stay as they are.

## File layout

```
index.html, style.css, app.js, config.js   existing voice site (header gains Sign in / account state)
signup.html, signup.css, signup.js         new signup/login page served at /signup
account-nav.js                             header account state for index.html
vendor/better-auth-client.js               bundled Better Auth browser client (createAuthClient)
client/auth-client.entry.js                source for the browser bundle
fonts/                                     Fraunces + Instrument Sans (run `node scripts/fetch-fonts.mjs` to download)
scripts/fetch-fonts.mjs                   downloads the two fonts for local runs
server/
  server.js        production entry: validates env, opens DB, migrates, listens on 127.0.0.1:8091
  app.js           Hono app: /health, /auth-config.js, rate limiter, /api/auth/*, public static files
  auth-config.js   createAuthOptions(): Better Auth config (GitHub, email+password, Turnstile captcha)
  auth.js          default auth instance + authConfig export
  github.js        GitHub /user + /user/emails lookup, verified primary email check
  rate-limit.js    SQLite-backed signup rate limiter + client IP helper
  db.js            SQLite open (WAL, mkdir) + service tables
  migrate.js       Better Auth schema migration (idempotent)
  migrate-cli.js   `npm run migrate`
  env.js           env loading + validation
api/auth/[...all].js   Vercel catch-all proxy -> Azula (forwards cookies, Set-Cookie, client IP)
scripts/write-auth-config.mjs   writes auth-config.js from TURNSTILE_SITE_KEY (Vercel build step)
scripts/fetch-fonts.mjs         downloads fonts/*.woff2 for local runs
vercel.json             rewrite /signup -> /signup.html
deploy/phonon-voice-auth.service   example systemd unit for Azula
tests/                  node:test suites
.env.example            every environment variable
```

## Local development

```bash
npm install
node scripts/fetch-fonts.mjs   # only needed if fonts/*.woff2 are not present
cp .env.example .env      # fill in values (test keys below work locally)
npm run migrate           # optional: the server also migrates on start
npm start                 # http://127.0.0.1:8091 (health: /health, page: /signup)
npm test
```

Local test values (Cloudflare's documented Turnstile test keys):

```
TURNSTILE_SITE_KEY=1x00000000000000000000AA
TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA
BETTER_AUTH_URL=http://localhost:8091
```

`npm run build:client` rebuilds `vendor/better-auth-client.js`. `npm run build:web` writes `auth-config.js` from `TURNSTILE_SITE_KEY`. The Node service serves `/auth-config.js` itself, so local runs do not need the file.

## Environment variables

| Variable | Where | Notes |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Azula `.env` | Random string, 32+ characters. `openssl rand -base64 48`. Never put it in frontend code. |
| `BETTER_AUTH_URL` | Azula `.env` | `https://phonon-voice.vercel.app`. Used for OAuth callback URLs and trusted origins. |
| `GITHUB_CLIENT_ID` | Azula `.env` | From the GitHub OAuth App. |
| `GITHUB_CLIENT_SECRET` | Azula `.env` | From the GitHub OAuth App. |
| `TURNSTILE_SITE_KEY` | Azula `.env` and Vercel env | Public site key. Used by `/auth-config.js` and `signup.js`. |
| `TURNSTILE_SECRET_KEY` | Azula `.env` | Private secret. Used by Better Auth's captcha plugin. |
| `PORT` | Azula `.env` | `8091`. |
| `HOST` | Azula `.env` | `127.0.0.1` (default). |
| `SQLITE_PATH` | Azula `.env` | Default `./data/auth.db`. The directory is created automatically. |
| `AUTH_BACKEND_URL` | Vercel env | Backend base URL for the catch-all proxy. Default `https://phonon-voice.shares.zrok.io`. |
| `TRUSTED_ORIGINS` | optional | Comma-separated extra browser origins. Only needed for previews on other hostnames. |
| `TURNSTILE_VERIFY_URL` | optional / tests | Overrides the siteverify URL. Tests point it at a local mock. |
| `AUTO_MIGRATE` | optional | Default `true`. Set `false` to migrate only with `npm run migrate`. |

## What Kon must create

Do not paste any secret into chat. Put secret values only in the Azula `.env` file (and in Vercel project settings for `TURNSTILE_SITE_KEY`).

### 1. GitHub OAuth App

1. Open <https://github.com/settings/developers> -> **New OAuth App**.
2. Fill in:
   - **Application name:** `Phonon Voice` (any name is fine).
   - **Homepage URL:** `https://phonon-voice.vercel.app`
   - **Authorization callback URL:** `https://phonon-voice.vercel.app/api/auth/callback/github`
3. Click **Register application**.
4. Copy **Client ID** and generate/copy **Client secret**.
5. Put them in the Azula `.env`:
   ```
   GITHUB_CLIENT_ID=...
   GITHUB_CLIENT_SECRET=...
   ```
The app requests the `user:email` scope. A GitHub user is accepted only when they have a **verified primary email**; other GitHub accounts are rejected with a clear message. There is no account-age check.

### 2. Cloudflare Turnstile widget

1. Open <https://dash.cloudflare.com/?to=/:account/turnstile> -> **Add widget**.
2. Hostnames: `phonon-voice.vercel.app` (add `localhost` too if you want local browser tests).
3. Widget mode: **Managed** (default).
4. Copy the **Site Key** and **Secret Key**.
5. Put both in the Azula `.env`:
   ```
   TURNSTILE_SITE_KEY=...
   TURNSTILE_SECRET_KEY=...
   ```
6. Put the **Site Key** (public, not the secret) in Vercel -> Project -> Settings -> Environment Variables as `TURNSTILE_SITE_KEY` too, so the build step can write `auth-config.js`.

### 3. Values generated on Azula

Generate the Better Auth secret on Azula and add it to `.env`:

```bash
openssl rand -base64 48
```

## Deploy on Azula

The service listens on `127.0.0.1:8091`. Only the local reverse proxy on the Rust voice server should reach it.

1. Install Node.js 20 or newer on Azula.
2. Copy this repository to Azula, for example `/opt/phonon-voice-auth`.
3. Install and migrate:
   ```bash
   cd /opt/phonon-voice-auth
   npm ci --omit=dev
   cp .env.example .env
   # edit .env with the real values listed above
   npm run migrate
   ```
   The server also runs the same idempotent migration on every start (`AUTO_MIGRATE=true`), so a deploy cannot start with missing tables. The SQLite directory is created automatically and WAL mode is enabled.
4. Install the systemd unit (edit `User`, `WorkingDirectory` and paths if needed):
   ```bash
   sudo cp deploy/phonon-voice-auth.service /etc/systemd/system/phonon-voice-auth.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now phonon-voice-auth
   sudo systemctl status phonon-voice-auth
   ```
   Check it:
   ```bash
   curl -s http://127.0.0.1:8091/health
   ```
   The database lives at `SQLITE_PATH` (default `/opt/phonon-voice-auth/data/auth.db`). Back up `auth.db` (and `auth.db-wal` / `auth.db-shm` while the service runs) with normal file copies.

### Reverse-proxy route on the Rust server

Add one route to the existing Rust server that forwards `/api/auth/*` to `http://127.0.0.1:8091/api/auth/*`. Keep `/api/status`, `/api/speak` and everything else unchanged.

Forward these correctly:

- **Method, path and query string** (`/api/auth/...` -> `/api/auth/...` on 8091).
- **Request body** unchanged (JSON), with `Content-Type` and `Origin`.
- **`Cookie`** header from the browser.
- **`Set-Cookie`** response headers: pass every one back unchanged. Do not merge them into one header and do not drop attributes (`HttpOnly`, `Secure`, `SameSite`, `Path`, `Max-Age`). Redirects from OAuth callbacks (`Location`) must also pass through unchanged.
- **Client IP headers:** set `X-Forwarded-For` to the visitor IP (keep the first address as the real visitor) and `X-Real-IP` to the same IP. The app reads the first `X-Forwarded-For` address, then `X-Real-IP`. The Vercel proxy already sets these; the Rust hop must preserve them and not overwrite them with `127.0.0.1`.

Better Auth builds its public URLs (including `https://phonon-voice.vercel.app/api/auth/callback/github`) from `BETTER_AUTH_URL`, so the internal `127.0.0.1:8091` host is never exposed to visitors.

## Deploy the frontend and proxy on Vercel

The Vercel project serves the static site and forwards `/api/auth/*` to the zrok URL with `api/auth/[...all].js`.

1. Copy these files into the Vercel project root:
   - `signup.html`, `signup.css`, `signup.js`, `account-nav.js`
   - updated `index.html`, `style.css`
   - `vendor/better-auth-client.js`
   - `api/auth/[...all].js`
   - `scripts/write-auth-config.mjs`
   - `vercel.json` - if the project already has a `vercel.json`, keep it and merge only the `/signup` rewrite:
     ```json
     { "source": "/signup", "destination": "/signup.html" }
     ```
2. Vercel -> Project -> Settings -> Environment Variables:
   - `AUTH_BACKEND_URL` = `https://phonon-voice.shares.zrok.io` (or leave unset to use this default).
   - `TURNSTILE_SITE_KEY` = the public site key from the Turnstile widget.
3. Build Command: `npm run build:web` (or `npm run build` if the project installs dev dependencies; it also rebuilds the browser bundle). This writes `auth-config.js` with the site key. Output Directory stays the project root (no framework).
4. Do not change the existing `/api/status` and `/api/speak` functions or their routing.
5. Deploy, then check:
   - `https://phonon-voice.vercel.app/signup` loads with the Turnstile widget.
   - `https://phonon-voice.vercel.app/api/auth/ok` returns `{"ok":true}`.
   - `https://phonon-voice.vercel.app/health` is not required on Vercel (health lives on Azula); the proxy only covers `/api/auth/*`.

### How the catch-all proxy works

`api/auth/[...all].js` runs as a Vercel Node function:

- Rebuilds the target URL as `AUTH_BACKEND_URL + req.url` (path and query preserved).
- Sends the request body unchanged and copies all request headers except hop-by-hop headers.
- Sets `X-Real-IP` and keeps the first `X-Forwarded-For` address so the rate limiter counts real visitors.
- Copies the response status and headers, removes `Content-Encoding`/`Content-Length` (fetch already decoded the body), and forwards every `Set-Cookie` header with `res.setHeader("set-cookie", cookies)` using `headers.getSetCookie()`. Cookie clearing on sign-out sends several cookies; all are kept.
- Returns JSON `502` if the backend is unreachable. No redirects are followed, so OAuth callback redirects reach the browser.

## API overview

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/health` | `{ ok: true, service: "phonon-voice-auth", time }` |
| `GET` | `/auth-config.js` | Runtime config with the public Turnstile site key (no secrets). |
| `ALL` | `/api/auth/*` | Better Auth: signup, login, GitHub OAuth, session, sign-out. |

Better Auth endpoints used by the page: `POST /api/auth/sign-up/email`, `POST /api/auth/sign-in/email`, `POST /api/auth/sign-in/social`, `GET /api/auth/get-session`, `POST /api/auth/sign-out`, `GET /api/auth/callback/github`.

Captcha header for `sign-up/email`, `sign-in/email` and `sign-in/social`: `x-captcha-response: <turnstile token>`.

Rate limit response (6th signup or GitHub-start attempt from one IP within 15 minutes):

```json
{ "code": "TOO_MANY_REQUESTS", "message": "Too many sign-up attempts from this address. Try again in 12 minutes.", "retryAfterSeconds": 720 }
```

HTTP status `429`, plus a `Retry-After` header.

## Tests

```bash
npm test
```

Suites use `node:test`, temporary SQLite files and a local mock of the Turnstile siteverify endpoint:

- `tests/rate-limit.test.js` - 5 per IP then 429 and JSON error; window reset; separate IP unaffected; GitHub sign-in start counts; counts persist across a database reopen and across a full server process restart; `x-forwarded-for` first address and `x-real-ip`.
- `tests/github-email.test.js` - verified primary email accepted; unverified primary, non-primary only, empty and failed lookups rejected; provider config requests `user:email`, enables verified-email enforcement, and has no Google provider; callback URL is `https://phonon-voice.vercel.app/api/auth/callback/github`.
- `tests/turnstile.test.js` - missing token 400, rejected token 403, accepted token passes; covers email signup, email login and GitHub sign-in start; fails closed.
- `tests/signup-flow.test.js` - on-disk SQLite in WAL mode, idempotent migration, email signup + session, sign-out, sign-in, wrong password rejected, duplicate email rejected, session survives reopen, public pages served and private files blocked.
- `tests/vercel-proxy.test.js` - catch-all proxy forwards body, client IP, cookies and `Set-Cookie` both ways against the real app.
