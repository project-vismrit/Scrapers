// server.js — Express microservice entry point for phone lookups.
//
// Endpoints:
//   GET  /                 — Service status check (scraper is live, no auth)
//   GET  /health           — Health check (auth required)
//   POST /lookup/:source   — Perform a phone number lookup via a single source
//   POST /lookup/all       — Run ALL registered scrapers in parallel
//
// Start:  node server.js
// Login:  node login.js

import "dotenv/config";

import express from "express";
import cors from "cors";
import { createRequire } from "module";
import { existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

import { getProvider, getAllProviders, getAllProviderNames } from "./providers/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ─── Config ──────────────────────────────────────────────────────────────────
const SERVICE_API_KEY = process.env.SERVICE_API_KEY;
const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = parseInt(process.env.PORT ?? "3000", 10);
const MIN_INTERVAL_SECONDS = parseInt(process.env.MIN_INTERVAL_SECONDS ?? "3", 10);
const DAILY_CAP = parseInt(process.env.DAILY_CAP ?? "100", 10);
const REQUEST_TIMEOUT_MS = 60_000;

const SECRETS_DIR = join(__dirname, ".secrets");
const TC_STORAGE_STATE = existsSync(join(SECRETS_DIR, "storageState-truecaller.json"))
  ? join(SECRETS_DIR, "storageState-truecaller.json")
  : join(SECRETS_DIR, "storageState.json");
const GC_STORAGE_STATE = existsSync(join(SECRETS_DIR, "storageState-getcontact.json"))
  ? join(SECRETS_DIR, "storageState-getcontact.json")
  : (existsSync(join(SECRETS_DIR, "storagestate-getcontact.json"))
    ? join(SECRETS_DIR, "storagestate-getcontact.json")
    : join(SECRETS_DIR, "storageState-getcontact.json"));

if (!SERVICE_API_KEY) {
  console.error("❌ SERVICE_API_KEY env var is required. Copy .env.example → .env and fill it in.");
  process.exit(1);
}

// ─── Rate-limiter state ───────────────────────────────────────────────────────
let lastLookupAt = null;   // Date | null
let lookupsToday = 0;
let todayDateStr = utcDateStr();
let lookupInFlight = false;

function utcDateStr() {
  return new Date().toISOString().slice(0, 10); // "YYYY-MM-DD"
}

function refreshDailyCounterIfNeeded() {
  const today = utcDateStr();
  if (today !== todayDateStr) {
    todayDateStr = today;
    lookupsToday = 0;
  }
}

// ─── Phone sanitiser ─────────────────────────────────────────────────────────
function sanitisePhone(raw) {
  if (typeof raw !== "string") return null;
  // Strip +91 country code prefix, spaces, dashes
  const cleaned = raw.replace(/^\+91/, "").replace(/[\s\-]/g, "");
  return /^\d{10}$/.test(cleaned) ? cleaned : null;
}

function maskPhone(phone) {
  if (phone && phone.length >= 4) return `+91 ******${phone.slice(-4)}`;
  return "+91 ******";
}

// ─── Standard response shape ──────────────────────────────────────────────────
// Each provider owns its own data fields — pass data through as-is.
// (Truecaller: name/carrier/address/email  |  JustDial: name/phone/address)
function buildResponse(source, result) {
  return {
    source,
    status: result.status,
    data: result.data ?? null,
    evidence: result.evidence ?? null,
    searchedAt: new Date().toISOString(),
    message: result.message ?? null,
  };
}

// HTTP status codes mapped from lookup status
const HTTP_STATUS = {
  FOUND: 200,
  NOT_FOUND: 200,
  SESSION_EXPIRED: 503,
  BLOCKED: 503,
  ERROR: 500,
};

// ─── Express app ─────────────────────────────────────────────────────────────
const app = express();
app.use(cors());
app.use(express.json());

// ── GET / ────────────────────────────────────────────────────────────────────
app.get("/", (_req, res) => {
  res.json({
    status: "ok",
    message: "Scraper is live",
    service: "phone-lookup-service",
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// ── Auth middleware (all endpoints except GET /) ─────────────────────────────
function requireApiKey(req, res, next) {
  const apiKey = req.headers["x-api-key"];
  if (!apiKey || apiKey !== SERVICE_API_KEY) {
    return res.status(401).json({ error: "Unauthorized: invalid or missing x-api-key header." });
  }
  next();
}

// ── GET /health ───────────────────────────────────────────────────────────────
app.get("/health", requireApiKey, (_req, res) => {
  refreshDailyCounterIfNeeded();
  res.json({
    sessions: {
      truecaller: existsSync(TC_STORAGE_STATE),
      getcontact: existsSync(GC_STORAGE_STATE),
    },
    sessionPresent: existsSync(TC_STORAGE_STATE) || existsSync(GC_STORAGE_STATE),
    lookupsToday,
  });
});

// ── POST /lookup/all — run every registered scraper in parallel ──────────────
app.post("/lookup/all", requireApiKey, async (req, res) => {

  // ── Body validation ───────────────────────────────────────────────────────
  const { phone: rawPhone, consentVerified } = req.body ?? {};

  if (consentVerified !== true) {
    return res.status(403).json({ error: "consentVerified must be true." });
  }

  const phone = sanitisePhone(rawPhone);
  if (!phone) {
    return res.status(400).json({
      error:
        "phone must be a 10-digit Indian mobile number (optionally prefixed with +91). " +
        "Spaces and dashes are stripped automatically.",
    });
  }

  // ── Concurrency guard (one at a time) ─────────────────────────────────────
  if (lookupInFlight) {
    return res.status(429).json({ error: "A lookup is already in progress. Try again shortly." });
  }

  // ── Interval guard ────────────────────────────────────────────────────────
  if (lastLookupAt) {
    const elapsedMs = Date.now() - lastLookupAt.getTime();
    const requiredMs = MIN_INTERVAL_SECONDS * 1000;
    if (elapsedMs < requiredMs) {
      const retryAfter = Math.ceil((requiredMs - elapsedMs) / 1000);
      res.setHeader("Retry-After", retryAfter);
      return res.status(429).json({
        error: `Rate limited. Wait ${retryAfter}s before next lookup (MIN_INTERVAL_SECONDS=${MIN_INTERVAL_SECONDS}).`,
      });
    }
  }

  // ── Daily cap ─────────────────────────────────────────────────────────────
  refreshDailyCounterIfNeeded();
  if (lookupsToday >= DAILY_CAP) {
    return res.status(429).json({
      error: `Daily cap of ${DAILY_CAP} lookups reached. Resets at UTC midnight.`,
    });
  }

  // ── Execute all lookups in parallel ────────────────────────────────────────
  lookupInFlight = true;
  lastLookupAt = new Date();
  lookupsToday += 1;

  const masked = maskPhone(phone);
  const providers = getAllProviders();
  const providerNames = Object.keys(providers);
  console.info(`[server] ALL lookup for ${masked} — sources: ${providerNames.join(", ")}`);

  // 90-second timeout for the combined lookup
  const COMBINED_TIMEOUT = 90_000;
  const timeoutId = setTimeout(() => {
    if (!res.headersSent) {
      console.warn(`[server] Combined lookup timed out for ${masked}`);
      res.status(504).json({ error: "Combined lookup timed out after 90s." });
    }
  }, COMBINED_TIMEOUT);

  try {
    // Run every provider in parallel, catching per-provider errors
    const settled = await Promise.allSettled(
      providerNames.map(async (name) => {
        const result = await providers[name].lookup(phone);
        return { source: name, ...buildResponse(name, result) };
      })
    );

    if (!res.headersSent) {
      clearTimeout(timeoutId);

      const results = settled.map((s, i) => {
        if (s.status === "fulfilled") return s.value;
        return buildResponse(providerNames[i], {
          status: "ERROR",
          data: null,
          evidence: null,
          message: s.reason?.message ?? "Unknown error",
        });
      });

      res.json({
        phone: masked,
        searchedAt: new Date().toISOString(),
        results,
      });
    }
  } catch (err) {
    if (!res.headersSent) {
      clearTimeout(timeoutId);
      console.error(`[server] Unhandled error in /lookup/all: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  } finally {
    lookupInFlight = false;
  }
});

// ── POST /lookup/:source ───────────────────────────────────────────────────────
app.post("/lookup/:source", requireApiKey, async (req, res) => {

  // ── Provider lookup ───────────────────────────────────────────────────────
  const source = req.params.source;
  const provider = getProvider(source);
  if (!provider) {
    const available = getAllProviderNames().join(", ");
    return res.status(404).json({ error: `Unknown source: "${source}". Available: ${available}` });
  }

  // ── Body validation ───────────────────────────────────────────────────────
  const { phone: rawPhone, consentVerified } = req.body ?? {};

  if (consentVerified !== true) {
    return res.status(403).json({ error: "consentVerified must be true." });
  }

  const phone = sanitisePhone(rawPhone);
  if (!phone) {
    return res.status(400).json({
      error:
        "phone must be a 10-digit Indian mobile number (optionally prefixed with +91). " +
        "Spaces and dashes are stripped automatically.",
    });
  }

  // ── Concurrency guard (one at a time) ─────────────────────────────────────
  if (lookupInFlight) {
    return res.status(429).json({ error: "A lookup is already in progress. Try again shortly." });
  }

  // ── Interval guard ────────────────────────────────────────────────────────
  if (lastLookupAt) {
    const elapsedMs = Date.now() - lastLookupAt.getTime();
    const requiredMs = MIN_INTERVAL_SECONDS * 1000;
    if (elapsedMs < requiredMs) {
      const retryAfter = Math.ceil((requiredMs - elapsedMs) / 1000);
      res.setHeader("Retry-After", retryAfter);
      return res.status(429).json({
        error: `Rate limited. Wait ${retryAfter}s before next lookup (MIN_INTERVAL_SECONDS=${MIN_INTERVAL_SECONDS}).`,
      });
    }
  }

  // ── Daily cap ─────────────────────────────────────────────────────────────
  refreshDailyCounterIfNeeded();
  if (lookupsToday >= DAILY_CAP) {
    return res.status(429).json({
      error: `Daily cap of ${DAILY_CAP} lookups reached. Resets at UTC midnight.`,
    });
  }

  // ── Execute lookup ────────────────────────────────────────────────────────
  lookupInFlight = true;
  lastLookupAt = new Date();
  lookupsToday += 1;

  const masked = maskPhone(phone);
  console.info(`[server] ${source} lookup for ${masked}`);

  // 60-second request timeout
  const timeoutId = setTimeout(() => {
    if (!res.headersSent) {
      console.warn(`[server] Lookup timed out for ${masked}`);
      res.status(504).json({ error: "Lookup timed out after 60s." });
    }
  }, REQUEST_TIMEOUT_MS);

  try {
    const result = await provider.lookup(phone);
    if (!res.headersSent) {
      clearTimeout(timeoutId);
      const body = buildResponse(source, result);
      const httpStatus = HTTP_STATUS[result.status] ?? 500;
      res.status(httpStatus).json(body);
    }
  } catch (err) {
    if (!res.headersSent) {
      clearTimeout(timeoutId);
      console.error(`[server] Unhandled provider error: ${err.message}`);
      res.status(500).json(
        buildResponse(source, { status: "ERROR", data: null, evidence: null, message: err.message })
      );
    }
  } finally {
    lookupInFlight = false;
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, HOST, () => {
  console.log(`✅ Phone lookup service listening on http://${HOST}:${PORT}`);
  console.log(`   Truecaller session present: ${existsSync(TC_STORAGE_STATE)}`);
  console.log(`   Getcontact session present: ${existsSync(GC_STORAGE_STATE)}`);
  console.log(`   Rate limit: ${MIN_INTERVAL_SECONDS}s between lookups, cap ${DAILY_CAP}/day`);
  if (!existsSync(TC_STORAGE_STATE)) {
    console.warn("   ⚠️  No Truecaller session found. Run:  npm run login:truecaller");
  }
  if (!existsSync(GC_STORAGE_STATE)) {
    console.warn("   ⚠️  No Getcontact session found. Run:  npm run login:getcontact");
  }
});
