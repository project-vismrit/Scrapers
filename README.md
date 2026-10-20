# truecaller-service

A standalone **Express microservice** that wraps Playwright-based phone lookups into a
secure, rate-limited HTTP API.  Currently ships with a **Truecaller** provider; additional
sources can be dropped in as new files under `providers/`.

---

## Requirements

| Dependency | Version |
|------------|---------|
| Node.js    | ≥ 18    |
| Playwright | ≥ 1.44  |
| Express    | ≥ 4.19  |

---

## Quick start

```bash
# 1. Install dependencies
cd truecaller-service
npm install
npx playwright install chromium   # only needed once

# 2. Configure environment
cp .env.example .env
# Edit .env: set SERVICE_API_KEY to a strong random secret

# 3. Capture a Truecaller login session (headed browser opens)
node login.js

# 4. Start the service
node server.js
```

The service binds to `127.0.0.1:3000` by default.

---

## Environment variables

| Variable              | Default       | Description                                          |
|-----------------------|---------------|------------------------------------------------------|
| `SERVICE_API_KEY`     | *(required)*  | Shared secret sent in `x-api-key` header             |
| `HOST`                | `127.0.0.1`   | Bind address                                         |
| `PORT`                | `3000`        | TCP port                                             |
| `MIN_INTERVAL_SECONDS`| `60`          | Minimum seconds between any two lookups              |
| `DAILY_CAP`           | `10`          | Maximum lookups per UTC calendar day                 |

---

## Login capture

Run `node login.js`. A headed Chromium window will open and navigate to
`https://www.truecaller.com/auth/sign-in`. Log in as usual (OTP, etc.).

Once the browser detects a redirect to `/search` or the homepage, it saves the
full browser storage state (cookies + localStorage) to `.secrets/storageState.json`
and closes.  **Cookie values are never printed to the terminal.**

### Re-capture on session expiry

If the service returns `SESSION_EXPIRED`, the saved session is no longer valid.
Re-run `node login.js` to capture a fresh session.  You do **not** need to restart
the service — the next lookup will automatically pick up the new file.

---

## API

### `GET /health`

No authentication required.

**Response 200:**
```json
{
  "sessionPresent": true,
  "lookupsToday": 3
}
```

---

### `POST /lookup/:source`

**Headers:**

| Header       | Required | Description          |
|--------------|----------|----------------------|
| `x-api-key`  | Yes      | Must equal `SERVICE_API_KEY` |
| `Content-Type` | Yes    | `application/json`   |

**Path parameter:** `:source` — currently only `truecaller`.

**Request body:**
```json
{
  "phone": "9876543210",
  "consentVerified": true
}
```

- `phone`: 10-digit Indian mobile number. Leading `+91`, spaces, and dashes are stripped.
- `consentVerified`: must be exactly `true` (boolean), not a string.

**Response shape (always):**
```json
{
  "source": "truecaller",
  "status": "FOUND",
  "data": {
    "name": "John Doe",
    "carrier": "M - Jio",
    "address": "Maharashtra, India",
    "email": null
  },
  "evidence": {
    "mimeType": "image/png",
    "base64": "<base64-encoded PNG of the result card>"
  },
  "searchedAt": "2026-10-20T10:00:00.000Z",
  "message": null
}
```

**Status values and HTTP codes:**

| `status`         | HTTP | Meaning                                              |
|------------------|------|------------------------------------------------------|
| `FOUND`          | 200  | Number found, `data` populated                       |
| `NOT_FOUND`      | 200  | Number not in Truecaller; `data` all-null            |
| `SESSION_EXPIRED`| 503  | Saved session is invalid — re-run `login.js`         |
| `BLOCKED`        | 503  | CAPTCHA/rate-limit detected — lookups paused 24h     |
| `ERROR`          | 500  | Unexpected scraper error — see `message`             |

**Error HTTP codes:**

| HTTP | Meaning                               |
|------|---------------------------------------|
| 400  | Phone number invalid                  |
| 401  | Missing or wrong `x-api-key`          |
| 403  | `consentVerified` not `true`          |
| 404  | Unknown `:source`                     |
| 429  | Rate limited (interval/daily cap)     |
| 504  | Lookup timed out (> 60 s)             |

---

## Example `curl`

```bash
curl -s -X POST http://127.0.0.1:3000/lookup/truecaller \
  -H "x-api-key: change_me_to_a_random_secret" \
  -H "Content-Type: application/json" \
  -d '{"phone":"9876543210","consentVerified":true}' | jq .
```

---

## Adding a new provider

1. Create `providers/<name>.js`:

```js
// providers/myservice.js
"use strict";

async function lookup(phone) {
  // phone is always a clean 10-digit string (e.g. "9876543210")
  // Must return:
  // { status, data: { name, carrier, address, email }, evidence, message }
  // status: FOUND | NOT_FOUND | SESSION_EXPIRED | BLOCKED | ERROR
}

module.exports = { lookup };
```

2. Register it in `providers/index.js`:

```js
const myservice = require("./myservice");

const registry = {
  truecaller,
  myservice,   // ← add this line
};
```

3. Call it:

```bash
POST /lookup/myservice
```

No changes to `server.js` are needed.

---

## Security notes

- The service binds to `127.0.0.1` by default — not reachable from the network without
  a reverse proxy.
- Phone numbers are masked in logs as `+91 ******XXXX`.
- No cookies, tokens, names, or full phone numbers are ever logged.
- Screenshots are taken of the **result card element only** (not the full page), returned
  as base64, and immediately deleted from disk.
- `.secrets/` and `.env` are in `.gitignore` and must never be committed.
