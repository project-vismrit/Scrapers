# Phone Lookup Microservice 

A standalone **Express microservice** that orchestrates multi-source, Playwright-based phone number intelligence lookups behind a secure, CORS-enabled, rate-limited REST API.

It queries **three complementary providers** in parallel using `Promise.allSettled()`:
- **Truecaller** — Crowdsourced caller identity, carrier, location, and email via authenticated Playwright session.
- **Getcontact** — Community caller identity and operator metadata via authenticated Playwright session.
- **JustDial** — Nationwide business and commercial directory lookup via `playwright-extra` (Stealth) and `cheerio` (no login required).

---

## Tech Stack

| Technology | Purpose |
|---|---|
| **Node.js (ES Modules)** | Asynchronous runtime (`>= 18`) |
| **Express.js** | Lightweight REST API server with CORS support |
| **Playwright** | Headless Chromium automation for JS-rendered pages & element screenshots |
| **Playwright-Extra + Stealth** | Anti-bot evasion for strict directories (JustDial) |
| **Cheerio** | Fast server-side HTML parsing |
| **dotenv** | Environment-based configuration |

---

## Project Structure

```text
truecaller-service/
├── .env                               # Local environment variables (git-ignored)
├── .secrets/                          # Saved Playwright browser sessions (git-ignored)
│   ├── storageState-truecaller.json
│   └── storageState-getcontact.json
├── providers/
│   ├── index.js                       # Provider registry (plug-and-play architecture)
│   ├── justdial.js                    # JustDial scraper (Playwright Stealth + Cheerio)
│   ├── truecaller/
│   │   ├── truecaller.js              # Truecaller lookup provider
│   │   └── truecaller-login.js        # Interactive login script for Truecaller
│   └── getcontact/
│       ├── getcontact.js              # Getcontact lookup provider
│       └── getcontact-login.js        # Interactive QR login script for Getcontact
├── package.json
└── server.js                          # Express server, auth, rate limiter, parallel orchestration
```

---

## Requirements

| Dependency | Version |
|---|---|
| Node.js | `>= 18` |
| Playwright | `>= 1.44` |
| Express | `>= 4.19` |

---

## Quick Start

```bash
# 1. Install dependencies
cd truecaller-service
npm install
npx playwright install chromium   # only needed once

# 2. Configure environment
cp .env.example .env
# Edit .env and set SERVICE_API_KEY to a strong random secret

# 3. Capture login sessions (headed browser windows open)
npm run login:truecaller
npm run login:getcontact

# 4. Start the service
npm start
```

The service binds to `127.0.0.1:3000` by default.

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `SERVICE_API_KEY` | *(required)* | Shared secret validated via the `x-api-key` header |
| `HOST` | `127.0.0.1` | Server bind address |
| `PORT` | `3000` | TCP listening port |
| `MIN_INTERVAL_SECONDS` | `3` | Minimum cooldown in seconds between any two lookups |
| `DAILY_CAP` | `100` | Maximum lookups allowed per UTC calendar day |

---

## Session Capture & Renewal

Truecaller and Getcontact require an authenticated browser session. Login scripts launch a headed Chromium window so you can sign in once without exposing credentials in code:

- **Truecaller (`npm run login:truecaller`)**: Navigates to `https://www.truecaller.com/auth/sign-in`. Complete sign-in (OTP/Google) and the script saves cookies + `localStorage` to `.secrets/storageState-truecaller.json`.
- **Getcontact (`npm run login:getcontact`)**: Navigates to `https://web.getcontact.com/en/`. Scan the QR code using the Getcontact mobile app and click **Save & Finish Login** (or type `done` in the terminal) to save the session to `.secrets/storageState-getcontact.json`.
- **JustDial**: No login required.

> **Re-capturing expired sessions:** If a provider returns `SESSION_EXPIRED`, re-run the corresponding login script. You do **not** need to restart `server.js` — the next request automatically picks up the updated session file.

---

## API Reference

### `GET /`

Service liveness check (no authentication required).

**Response `200`:**
```json
{
  "status": "ok",
  "message": "Scraper is live",
  "service": "phone-lookup-service",
  "uptime": 124,
  "timestamp": "2026-11-20T10:00:00.000Z"
}
```

---

### `GET /health`

Returns session availability and daily lookup count (**requires `x-api-key` header**).

**Response `200`:**
```json
{
  "sessions": {
    "truecaller": true,
    "getcontact": true
  },
  "sessionPresent": true,
  "lookupsToday": 3
}
```

---

### `POST /lookup/all`

Executes **all registered providers (`truecaller`, `getcontact`, `justdial`) in parallel** using `Promise.allSettled()` with a combined 90-second timeout. Individual provider failures or `NOT_FOUND` results do not block results from other providers.

**Headers:**

| Header | Required | Description |
|---|---|---|
| `x-api-key` | Yes | Must match `SERVICE_API_KEY` |
| `Content-Type` | Yes | `application/json` |

**Request Body:**
```json
{
  "phone": "9876543210",
  "consentVerified": true
}
```

- `phone`: 10-digit Indian mobile number (leading `+91`, spaces, and dashes are stripped automatically).
- `consentVerified`: Must be boolean `true`.

**Response `200`:**
```json
{
  "phone": "+91 ******3210",
  "searchedAt": "2026-11-20T10:00:05.000Z",
  "results": [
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
      "searchedAt": "2026-11-20T10:00:04.120Z",
      "message": null
    },
    {
      "source": "getcontact",
      "status": "FOUND",
      "data": {
        "name": "John Doe",
        "sim": "Jio"
      },
      "evidence": {
        "mimeType": "image/png",
        "base64": "<base64-encoded PNG of the result card>"
      },
      "searchedAt": "2026-11-20T10:00:04.850Z",
      "message": null
    },
    {
      "source": "justdial",
      "status": "NOT_FOUND",
      "data": {
        "name": null,
        "phone": null,
        "address": null
      },
      "evidence": null,
      "searchedAt": "2026-11-20T10:00:03.900Z",
      "message": "No results found for this number on JustDial."
    }
  ]
}
```

---

### `POST /lookup/:source`

Queries a single provider directly (`truecaller`, `getcontact`, or `justdial`) with a 60-second timeout. Uses the same headers and request body as `POST /lookup/all`.

**Status Values & HTTP Codes:**

| `status` | HTTP | Meaning |
|---|---|---|
| `FOUND` | `200` | Number found, `data` populated |
| `NOT_FOUND` | `200` | Number not found in this source |
| `SESSION_EXPIRED` | `503` | Saved session is invalid — re-run the provider's login script |
| `BLOCKED` | `503` | Anti-bot / rate-limit detected — provider paused for 24h |
| `ERROR` | `500` | Unexpected scraper error — see `message` |

**Request Error HTTP Codes:**

| HTTP | Meaning |
|---|---|
| `400` | Invalid phone number format |
| `401` | Missing or invalid `x-api-key` header |
| `403` | `consentVerified` is not `true` |
| `404` | Unknown `:source` |
| `429` | Concurrent lookup in flight, interval cooldown active, or daily cap reached |
| `504` | Lookup timed out |

---

## Example `curl`

```bash
# Lookup across all providers in parallel
curl -s -X POST http://127.0.0.1:3000/lookup/all \
  -H "x-api-key: your_service_api_key" \
  -H "Content-Type: application/json" \
  -d '{"phone":"9876543210","consentVerified":true}' | jq .

# Lookup via a single provider
curl -s -X POST http://127.0.0.1:3000/lookup/truecaller \
  -H "x-api-key: your_service_api_key" \
  -H "Content-Type: application/json" \
  -d '{"phone":"9876543210","consentVerified":true}' | jq .
```

---

## Adding a New Provider

1. Create `providers/<name>.js` exporting an async `lookup(phone)` function:

```js
// providers/myservice.js
export async function lookup(phone) {
  // phone is a clean 10-digit string (e.g. "9876543210")
  // Return { status, data, evidence, message }
  // status: FOUND | NOT_FOUND | SESSION_EXPIRED | BLOCKED | ERROR
}
```

2. Register it in `providers/index.js`:

```js
import * as myservice from "./myservice.js";

const registry = {
  truecaller,
  getcontact,
  justdial,
  myservice, // ← add this line
};
```

3. Query it immediately via `POST /lookup/myservice` or `POST /lookup/all` — no changes to `server.js` are required.

---

## Security & Privacy Notes

- **API Key Protection**: All endpoints except `GET /` require a valid `x-api-key` header; CORS is enabled for authorized client applications.
- **PII Masking**: Phone numbers are masked in server logs as `+91 ******XXXX`, and scraped names/cookies are never logged.
- **Visual Evidence**: Screenshots capture only the result card element (where available) and are returned inline as base64 rather than persisted for end users.
- **Secret Isolation**: `.secrets/` and `.env` are excluded via `.gitignore` and must never be committed.
