# Phonon Voice Auth

Signup and login for the Phonon voice site (`https://phonon-voice.vercel.app`).

- **Better Auth** (`better-auth` 1.7.x) mounted at `/api/auth/*` on a small Hono/Node service.
- **SQLite** on disk via `better-sqlite3` in WAL mode (`SQLITE_PATH`, default `./data/auth.db`).
- **Sign-in methods:** GitHub OAuth (`user:email` scope, verified primary email required) and email + password. No Google login.
- **Bot protection:** Cloudflare Turnstile on email signup, email login and GitHub sign-in start.
- **Rate limit:** 5 signup attempts per IP per 15 minutes, stored in SQLite (survives restarts). Applies to email signup and to starting GitHub sign-in.
- **Frontend:** `/signup` page in the same cobalt-on-paper style, plus an account state (name, email, Sign out) in the main page header.
- **API keys:** per-account `sk-phonon-...` keys on `/account` (create, name, list, revoke). Only a SHA-256 hash is stored. Usage counters: last used, requests, characters.
- **OpenAI-compatible TTS API:** `POST /v1/audio/speech` with `Authorization: Bearer sk-phonon-...`, base URL `https://phonon-voice.vercel.app/v1`. Returns MP3 (default), WAV or raw PCM. OpenAI voice names map to Phonon voices, and Phonon voice names work directly. Per-key limit: 60 requests per minute.
- **Docs:** `/docs` has copy-paste curl, OpenAI Python SDK and OpenAI Node SDK examples.

The Rust voice server is not part of this repository and is not changed. Existing `/api/status` and `/api/speak` stay as they are. The auth service calls the Rust server directly at `VOICE_BACKEND_URL` (default `http://127.0.0.1:8082`).

## File layout

```
index.html, style.css, app.js, config.js   existing voice site (header gains Sign in / account state)
signup.html, signup.css, signup.js         new signup/login page served at /signup
account.html, account.css, account.js      account page served at /account (API keys, usage, OpenAI snippet)
docs.html, docs.css, docs.js               API docs page served at /docs
voice-info.json                            37 Phonon voices (name, gender, locale, description, traits, use cases)
account-nav.js                             header account state for index.html (Docs, Account, Sign in / Sign out)
vendor/better-auth-client.js               bundled Better Auth browser client (createAuthClient)
client/auth-client.entry.js                source for the browser bundle
fonts/                                     Fraunces + Instrument Sans (run `node scripts/fetch-fonts.mjs` to download)
scripts/fetch-fonts.mjs                   downloads the two fonts for local runs
server/
  server.js        production entry: validates env, opens DB, migrates, listens on 127.0.0.1:8091
  app.js           Hono app: /health, /auth-config.js, rate limiter, /api/auth/*, /api/keys, /v1/*, static files
  auth-config.js   createAuthOptions(): Better Auth config (GitHub, email+password, Turnstile captcha)
  auth.js          default auth instance + authConfig export
  github.js        GitHub /user + /user/emails lookup, verified primary email check
  rate-limit.js    SQLite-backed signup rate limiter + client IP helper
  api-keys.js      API key generate/hash/store/revoke, lookup, usage counters, per-key SQLite rate limit
  keys-api.js      /api/keys (session + same-origin): list, create, revoke
  voices.js        Phonon voice list, OpenAI voice map, resolveVoice()
  audio.js         float32 -> PCM16, WAV header, pure-JS MP3 (lamejs), optional ffmpeg for opus/flac/aac
  v1.js            OpenAI-compatible /v1/models, /v1/voices, /v1/audio/speech + CORS + errors
  db.js            SQLite open (WAL, mkdir) + service tables (signup_attempts, api_keys)
  migrate.js       Better Auth schema migration (idempotent)
  migrate-cli.js   `npm run migrate`
  env.js           env loading + validation
api/auth/[...all].js   Vercel catch-all proxy for /api/auth/* -> Azula (cookies, Set-Cookie, client IP)
api/v1/[...all].js     Vercel catch-all proxy for /v1/* -> Azula (strips ?path, forwards audio and CORS)
scripts/write-auth-config.mjs   writes auth-config.js from TURNSTILE_SITE_KEY (Vercel build step)
scripts/fetch-fonts.mjs         downloads fonts/*.woff2 for local runs
vercel.json             rewrites: /signup, /account, /docs, /v1/:path* and /v1 -> /api/v1/[...all]
deploy/phonon-voice-auth.service   example systemd unit for Azula
tests/                  node:test suites
.env.example            every environment variable
```

## Local development

```bash
npm install
npm run build:client          # builds vendor/better-auth-client.js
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

`npm run build:web` writes `auth-config.js` from `TURNSTILE_SITE_KEY`. The Node service serves `/auth-config.js` itself, so local runs do not need the file.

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
| `VOICE_BACKEND_URL` | Azula `.env` | Direct URL of the Rust voice server. Default `http://127.0.0.1:8082`. The auth service calls `POST /api/speak` there. Never exposed to clients. |
| `VOICE_TIMEOUT_MS` | optional | Timeout for one speech request to the Rust server. Default `120000`. |
| `API_KEY_RATE_LIMIT` | optional | Requests per API key per window. Default `60`. |
| `API_KEY_RATE_WINDOW_MS` | optional | Rate-limit window in milliseconds. Default `60000` (1 minute). |
| `FFMPEG_PATH` | optional | ffmpeg binary used for `opus`, `flac` and `aac` output. Default `ffmpeg` from `PATH`. MP3, WAV and PCM do not need ffmpeg. |
| `V1_BACKEND_URL` | Vercel env (optional) | Backend base URL for `api/v1/[...all].js`. Falls back to `AUTH_BACKEND_URL`, then `https://phonon-voice.shares.zrok.io`. |

## What Kon must create

Do not paste any secret into chat. Put secret values only in the Azula `.env` file (and in Vercel project settings for `TURNSTILE_SITE_KEY`).

### 1. GitHub OAuth App

1. Open <https://github.com/settings/developers> → **New OAuth App**.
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

1. Open <https://dash.cloudflare.com/?to=/:account/turnstile> → **Add widget**.
2. Hostnames: `phonon-voice.vercel.app` (add `localhost` too if you want local browser tests).
3. Widget mode: **Managed** (default).
4. Copy the **Site Key** and **Secret Key**.
5. Put both in the Azula `.env`:
   ```
   TURNSTILE_SITE_KEY=...
   TURNSTILE_SECRET_KEY=...
   ```
6. Put the **Site Key** (public, not the secret) in Vercel → Project → Settings → Environment Variables as `TURNSTILE_SITE_KEY` too, so the build step can write `auth-config.js`.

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
   npm install --omit=dev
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

### Reverse-proxy route on the Rust server / gateway (Azula)

The public gateway listens on `127.0.0.1:8080` (zrok exposes it). It must route:

- `/api/auth` and `/api/auth/*` -> `http://127.0.0.1:8091` (Node auth service)
- `/v1` and `/v1/*` -> `http://127.0.0.1:8091` (Node auth service, OpenAI-compatible API)
- everything else (including `/api/status` and `/api/speak`) -> `http://127.0.0.1:8082` (Rust voice server)

The Node service on 8091 calls the Rust server directly at `http://127.0.0.1:8082/api/speak` (`VOICE_BACKEND_URL`). `/v1` is never routed to the Rust server by the gateway.

For `/api/auth/*` and `/v1/*`, the proxy must forward method, path, query and body correctly. For `/api/auth/*`, forward `Cookie`, every `Set-Cookie` header and redirect `Location` unchanged. Keep the visitor IP in `X-Forwarded-For` (first address) and `X-Real-IP`. Never log `Authorization` headers.

Forward these correctly:

- **Method, path and query string** (`/api/auth/...` → `/api/auth/...` on 8091, `/v1/...` → `/v1/...` on 8091).
- **Request body** unchanged (JSON), with `Content-Type` and for `/v1/*` the `Authorization: Bearer sk-phonon-...` header. Do not log that header.
- **Response body** for `/v1/audio/speech` is binary audio. Pass it through unchanged with the upstream `Content-Type` and status.
- **`Cookie`** header from the browser.
- **`Set-Cookie`** response headers: pass every one back unchanged. Do not merge them into one header and do not drop attributes (`HttpOnly`, `Secure`, `SameSite`, `Path`, `Max-Age`). Redirects from OAuth callbacks (`Location`) must also pass through unchanged.
- **Client IP headers:** set `X-Forwarded-For` to the visitor IP (keep the first address as the real visitor) and `X-Real-IP` to the same IP. The app reads the first `X-Forwarded-For` address, then `X-Real-IP`. The Vercel proxy already sets these; the Rust hop must preserve them and not overwrite them with `127.0.0.1`.

Better Auth builds its public URLs (including `https://phonon-voice.vercel.app/api/auth/callback/github`) from `BETTER_AUTH_URL`, so the internal `127.0.0.1:8091` host is never exposed to visitors.

## Deploy the frontend and proxy on Vercel

The Vercel project serves the static site and forwards `/api/auth/*` and `/v1/*` to the zrok URL with `api/auth/[...all].js` and `api/v1/[...all].js`.

1. Copy these files into the Vercel project root:
   - `signup.html`, `signup.css`, `signup.js`, `account-nav.js`
   - `account.html`, `account.css`, `account.js`
   - `docs.html`, `docs.css`, `docs.js`
   - updated `index.html`, `style.css`
   - `vendor/better-auth-client.js`
   - `api/auth/[...all].js`, `api/v1/[...all].js`
   - `scripts/write-auth-config.mjs`
   - `vercel.json` — if the project already has a `vercel.json`, keep it and merge these rewrites:
     ```json
     [
       { "source": "/signup", "destination": "/signup.html" },
       { "source": "/account", "destination": "/account.html" },
       { "source": "/docs", "destination": "/docs.html" },
       { "source": "/v1/:path*", "destination": "/api/v1/[...all]" },
       { "source": "/v1", "destination": "/api/v1/[...all]" }
     ]
     ```
2. Vercel → Project → Settings → Environment Variables:
   - `AUTH_BACKEND_URL` = `https://phonon-voice.shares.zrok.io` (or leave unset to use this default).
   - `TURNSTILE_SITE_KEY` = the public site key from the Turnstile widget.
3. Build Command: `npm run build:web` (or `npm run build` if the project installs dev dependencies; it also rebuilds the browser bundle). This writes `auth-config.js` with the site key. Output Directory stays the project root (no framework).
4. Do not change the existing `/api/status` and `/api/speak` functions or their routing.
5. Deploy, then check:
   - `https://phonon-voice.vercel.app/signup` loads with the Turnstile widget.
   - `https://phonon-voice.vercel.app/account` loads and signs in; `https://phonon-voice.vercel.app/docs` loads.
   - `https://phonon-voice.vercel.app/api/auth/ok` returns `{"ok":true}`.
   - `curl -s https://phonon-voice.vercel.app/v1/models -H "Authorization: Bearer sk-phonon-..."` returns the model list.
   - `https://phonon-voice.vercel.app/health` is not required on Vercel (health lives on Azula); the proxies cover `/api/auth/*` and `/v1/*`.

### How the catch-all proxy works

`api/auth/[...all].js` runs as a Vercel Node function:

- Rebuilds the target URL as `AUTH_BACKEND_URL + req.url` (path and query preserved).
- Sends the request body unchanged and copies all request headers except hop-by-hop headers.
- Sets `X-Real-IP` and keeps the first `X-Forwarded-For` address so the rate limiter counts real visitors.
- Copies the response status and headers, removes `Content-Encoding`/`Content-Length` (fetch already decoded the body), and forwards every `Set-Cookie` header with `res.setHeader("set-cookie", cookies)` using `headers.getSetCookie()`. Cookie clearing on sign-out sends several cookies; all are kept.
- Returns JSON `502` if the backend is unreachable. No redirects are followed, so OAuth callback redirects reach the browser.

`api/v1/[...all].js` is the same proxy for the speech API. It builds the target as `BACKEND + "/v1" + sub-path`, strips the `?path=...` query parameter that the Vercel rewrite adds, forwards `Authorization`, `Content-Type` and `Origin`, keeps CORS headers (`Access-Control-Allow-Origin: *`) and passes binary audio bytes back unchanged. CORS preflight `OPTIONS` requests get a `204` with the right headers.

## API overview

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/health` | `{ ok: true, service: "phonon-voice-auth", time }` |
| `GET` | `/auth-config.js` | Runtime config with the public Turnstile site key (no secrets). |
| `ALL` | `/api/auth/*` | Better Auth: signup, login, GitHub OAuth, session, sign-out. |
| `GET` | `/api/keys` | Session + same-origin. Lists the user's active API keys with metadata only (no secret, no hash). |
| `POST` | `/api/keys` | Session + same-origin. Body `{ "name": "..." }`. Returns `{ key, apiKey }`; the full `sk-phonon-...` key is returned only once. |
| `DELETE` | `/api/keys/:id` | Session + same-origin. Revokes the key immediately. `POST /api/keys/:id/revoke` does the same. |
| `GET` | `/v1/models` | Bearer key. OpenAI-style model list (`phonon-31m`, `tts-1`, `tts-1-hd`, `gpt-4o-mini-tts`). |
| `GET` | `/v1/voices` | Bearer key. All 37 Phonon voices + OpenAI voice map + default voice. |
| `POST` | `/v1/audio/speech` | Bearer key. OpenAI Speech API request shape; returns MP3 (default), WAV, PCM, or opus/flac/aac when ffmpeg exists. |

### Speech API quick reference

- Base URL: `https://phonon-voice.vercel.app/v1`
- Auth: `Authorization: Bearer sk-phonon-...`. Missing, invalid or revoked keys get `401` JSON `{ error: { message, type, param, code } }`.
- Request JSON: `model` (accepted: `phonon-31m`, `tts-1`, `tts-1-hd`, `gpt-4o-mini-tts`; ignored), `input` (required, 1 to 1600 characters), `voice` (OpenAI name or Phonon name, case-insensitive; default `Delia`), `response_format` (`mp3` default, `wav`, `pcm`, plus `opus`, `flac`, `aac` when ffmpeg is available), `speed` (0.5 to 2.0, default 1.0), `instructions` (ignored).
- Response: audio bytes with `audio/mpeg`, `audio/wav`, `audio/pcm`, `audio/ogg`, `audio/flac` or `audio/aac`. PCM is raw 24 kHz mono signed 16-bit little-endian. WAV is a RIFF header around the same PCM16.
- OpenAI voice map: alloy→Harper, ash→Miles, ballad→Delia, balloon→Zoey, cedar→Preston, coral→Everly, echo→Easton, fable→Maeve, onyx→Russell, nova→Juniper, sage→Hadley, shimmer→Pippa, verse→Micah.
- Rate limit: 60 requests per minute per key (stored in SQLite). Returns `429` with `Retry-After` and `type: "requests"`, `code: "rate_limit_exceeded"`.
- Usage counters update only after audio is produced successfully. Revoked keys fail immediately. Deleting a Better Auth user removes its keys (`ON DELETE CASCADE`).
- Errors never include the backend URL or zrok URL.
- MP3 is encoded in-process with the pure-JS `@breezystack/lamejs` package. `opus`, `flac` and `aac` use ffmpeg when it is on `PATH` or `FFMPEG_PATH` is set; otherwise they return `400` with `code: "unsupported_value"` and the message lists `mp3`, `wav`, `pcm`.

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

- `tests/rate-limit.test.js` — 5 per IP then 429 and JSON error; window reset; separate IP unaffected; GitHub sign-in start counts; counts persist across a database reopen and across a full server process restart; `x-forwarded-for` first address and `x-real-ip`.
- `tests/github-email.test.js` — verified primary email accepted; unverified primary, non-primary only, empty and failed lookups rejected; provider config requests `user:email`, enables verified-email enforcement, and has no Google provider; callback URL is `https://phonon-voice.vercel.app/api/auth/callback/github`.
- `tests/turnstile.test.js` — missing token 400, rejected token 403, accepted token passes; covers email signup, email login and GitHub sign-in start; fails closed.
- `tests/signup-flow.test.js` — on-disk SQLite in WAL mode, idempotent migration, email signup + session, sign-out, sign-in, wrong password rejected, duplicate email rejected, session survives reopen, public pages served and private files blocked.
- `tests/vercel-proxy.test.js` — auth catch-all proxy forwards body, client IP, cookies and `Set-Cookie` both ways against the real app.
- `tests/api-keys.test.js` — `sk-phonon-` key generation, SHA-256 hashing, plaintext never stored or listed, multiple named keys, name validation, session + same-origin required, foreign revoke rejected, revoke hides key, user deletion removes keys.
- `tests/v1-speech.test.js` — bearer auth (missing/bad/revoked), CORS preflight, OpenAI request shape (`model`, `input`, `voice`, `speed`, `response_format`, `instructions`), MP3 default and WAV/PCM conversion, OpenAI voice mapping and direct Phonon names, 400/401/404/502 error shapes, usage counters, per-key 429 with `Retry-After`, `/v1/models` and `/v1/voices`.
- `tests/v1-proxy.test.js` — `/v1` catch-all proxy rewrites paths, strips `?path`, forwards audio, errors, CORS and preflight against the real app.
