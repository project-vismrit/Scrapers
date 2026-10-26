// providers/getcontact/getcontact.js — Playwright-based lookup provider for Getcontact Web.
//
// Exports:  async lookup(phone) → LookupResult
//
// LookupResult shape:
//   { status, data: { name, sim }, evidence: { mimeType: "image/png", base64 }, message }
//
// status values:  FOUND | NOT_FOUND | SESSION_EXPIRED | BLOCKED | ERROR

import { chromium } from "playwright";
import { existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

const SECRETS_DIR    = join(__dirname, "..", "..", ".secrets");
const STORAGE_STATE  = existsSync(join(SECRETS_DIR, "storageState-getcontact.json"))
  ? join(SECRETS_DIR, "storageState-getcontact.json")
  : join(SECRETS_DIR, "storagestate-getcontact.json");
const RESULT_TIMEOUT = 25_000; // ms

// ─── Blocker state ──────────────────────────────────────────────────────────
let blockedUntil = null; // Date | null

function isBlocked() {
  if (!blockedUntil) return false;
  if (Date.now() < blockedUntil.getTime()) return true;
  blockedUntil = null;
  return false;
}

function triggerBlock() {
  blockedUntil = new Date(Date.now() + 24 * 60 * 60 * 1000);
  console.warn(
    `[getcontact] BLOCKED — all lookups suspended until ${blockedUntil.toISOString()}`
  );
}

// ─── Phone masking ───────────────────────────────────────────────────────────
function maskPhone(phone) {
  if (phone && phone.length >= 4) return `+91 ******${phone.slice(-4)}`;
  return "+91 ******";
}

// ─── Main lookup ────────────────────────────────────────────────────────────
export async function lookup(phone) {
  if (isBlocked()) {
    return {
      status: "BLOCKED",
      data: null,
      evidence: null,
      message: `Provider is blocked until ${blockedUntil.toISOString()}`,
    };
  }

  if (!existsSync(STORAGE_STATE)) {
    return {
      status: "SESSION_EXPIRED",
      data: null,
      evidence: null,
      message: "No session found. Run npm run login:getcontact first.",
    };
  }

  const masked = maskPhone(phone);
  console.info(`[getcontact] Searching ${masked}`);

  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  try {
    const context = await browser.newContext({
      storageState: STORAGE_STATE,
      viewport: { width: 1280, height: 900 },
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    });

    const page = await context.newPage();

    // ── Navigate to Getcontact Web ──────────────────────────────────────────
    await page.goto("https://web.getcontact.com/en/", {
      waitUntil: "domcontentloaded",
      timeout: 35_000,
    });

    // ── Session expired check ──────────────────────────────────────────────
    // If the login QR code or login-page class is still active, the session is expired
    const isLoginState = await page.evaluate(() => {
      const isLoginClass = document.body && document.body.classList.contains("login-page");
      const hasQr = !!document.querySelector(".qrcode img[src*='qr']");
      return isLoginClass || hasQr;
    });

    if (isLoginState) {
      console.warn(`[getcontact] ${masked} → SESSION_EXPIRED (login QR code detected). Re-run npm run login:getcontact.`);
      return {
        status: "SESSION_EXPIRED",
        data: null,
        evidence: null,
        message: "Getcontact session expired. Run npm run login:getcontact to re-authenticate.",
      };
    }

    // ── Anti-bot / Block check ─────────────────────────────────────────────
    const pageTitle = await page.title().catch(() => "");
    if (/403|429|unusual.activity|captcha|security.check|blocked/i.test(pageTitle)) {
      triggerBlock();
      console.warn(`[getcontact] ${masked} → BLOCKED (CAPTCHA or rate limit detected)`);
      return {
        status: "BLOCKED",
        data: null,
        evidence: null,
        message: "Getcontact blocked this session (CAPTCHA/rate-limit). Suspended 24h.",
      };
    }

    // ── Find and interact with search input ────────────────────────────────
    // Look for search input field on the page
    const inputSelector = [
      "input[type='tel']",
      "input[type='search']",
      "input[name*='phone' i]",
      "input[name*='number' i]",
      "input[placeholder*='number' i]",
      "input[placeholder*='search' i]",
      "input[placeholder*='phone' i]",
      "input.search-input",
      "input.form-control",
      "input[type='text']",
    ].join(", ");

    const searchInput = page.locator(inputSelector).first();
    await searchInput.waitFor({ state: "visible", timeout: 15_000 });

    // Clear input and type phone number
    await searchInput.click();
    await searchInput.fill("");

    // Determine whether to include +91 based on country code selector presence
    const hasCountryPrefix = await page.evaluate(() => {
      const selects = document.querySelectorAll("select, .country-code, .selected-flag, .iti__selected-flag");
      for (const el of selects) {
        if (el.innerText?.includes("+91") || el.innerText?.includes("India")) return true;
      }
      return false;
    });

    const numberToType = hasCountryPrefix ? phone : `+91${phone}`;
    await searchInput.fill(numberToType);
    await page.keyboard.press("Enter");

    // Also look for a search submit button if Enter doesn't trigger navigation
    const searchBtn = page.locator(
      "button[type='submit'], button.search-btn, button.btn-search, .search-button, button:has-text('Search')"
    ).first();
    if (await searchBtn.isVisible().catch(() => false)) {
      await searchBtn.click().catch(() => {});
    }

    // ── Wait for search result or error state ──────────────────────────────
    try {
      await page.waitForResponse(
        (resp) => resp.url().includes("search") || resp.url().includes("number") || resp.url().includes("query"),
        { timeout: 10_000 }
      ).catch(() => {});
    } catch {}

    // Settle for DOM updates
    await page.waitForTimeout(2500);

    // ── Check if NOT_FOUND or BLOCKED in page content ─────────────────────
    const pageCheck = await page.evaluate(() => {
      const text = document.body ? document.body.innerText : "";
      if (/captcha|suspicious|unusual activity|forbidden|blocked/i.test(text)) {
        return "BLOCKED";
      }
      if (/no result|not found|no records|no info|could not find/i.test(text)) {
        return "NOT_FOUND";
      }
      return null;
    });

    if (pageCheck === "BLOCKED") {
      triggerBlock();
      console.warn(`[getcontact] ${masked} → BLOCKED (page content flagged)`);
      return {
        status: "BLOCKED",
        data: null,
        evidence: null,
        message: "Getcontact blocked this request or presented CAPTCHA.",
      };
    }

    if (pageCheck === "NOT_FOUND") {
      console.info(`[getcontact] ${masked} → NOT_FOUND`);
      return {
        status: "NOT_FOUND",
        data: { name: null, sim: null },
        evidence: null,
        message: "No result found for this number on Getcontact.",
      };
    }

    // ── Locate Result Card / Box ───────────────────────────────────────────
    // Look for result card element or profile box
    const cardSelectors = [
      ".profile-detail",
      ".search-result",
      ".search-result-box",
      ".result-box",
      ".user-card",
      ".contact-card",
      ".profile-card",
      ".result",
      ".card",
      "[class*='profile']",
      "[class*='result']",
      "main .box",
      "#content .box",
    ];

    let resultHandle = null;
    for (const sel of cardSelectors) {
      const loc = page.locator(sel).first();
      if (await loc.isVisible().catch(() => false)) {
        resultHandle = loc;
        break;
      }
    }

    // ── Extract Name and SIM info ──────────────────────────────────────────
    const extracted = await page.evaluate((targetPhone) => {
      function clean(str) {
        return str ? str.trim().replace(/\s+/g, " ") : null;
      }

      // Try within candidate result containers first, or full page
      const root =
        document.querySelector(".profile-detail") ||
        document.querySelector(".search-result") ||
        document.querySelector(".search-result-box") ||
        document.querySelector(".result-box") ||
        document.querySelector(".user-card") ||
        document.querySelector(".box") ||
        document.body;

      if (!root) return { name: null, sim: null };

      // 1. NAME EXTRACTION
      let name = null;
      const nameSelectors = [
        "h1",
        "h2",
        "h3",
        ".profile-name",
        ".user-name",
        ".contact-name",
        ".name",
        "[class*='name']",
        ".font-bold",
      ];

      for (const sel of nameSelectors) {
        const els = root.querySelectorAll(sel);
        for (const el of els) {
          const t = clean(el.innerText);
          if (
            t &&
            t.length >= 2 &&
            !/^(Getcontact|Search|Settings|Home|Web|Menu|Log|Privacy|Terms)/i.test(t) &&
            !/^\+?\d[\d\s\-]+$/.test(t)
          ) {
            name = t;
            break;
          }
        }
        if (name) break;
      }

      // 2. SIM / OPERATOR EXTRACTION (Only the carrier/SIM name)
      let sim = null;
      const simKeywords = [
        "airtel", "jio", "vodafone", "vi", "bsnl", "mtnl", "idea",
        "telecom", "cellular", "operator", "sim", "carrier",
      ];

      function sanitizeSim(raw) {
        if (!raw) return null;

        // Split lines in case multiple text nodes were concatenated
        const lines = raw.split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
        let candidate = null;
        for (const l of lines) {
          const lower = l.toLowerCase();
          if (simKeywords.some((k) => lower.includes(k)) && !lower.includes("getcontact") && !lower.includes("search")) {
            candidate = l;
            break;
          }
        }
        if (!candidate) candidate = raw;

        // Strip the person's name if repeated in the same element
        if (name && name.trim().length >= 2) {
          const escapedName = name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          candidate = candidate.replace(new RegExp(escapedName, "gi"), "");
        }

        // Strip phone numbers (+91..., 10+ digits, targetPhone)
        candidate = candidate.replace(/\+?\d[\d\s\-]{7,}\d/g, "");
        if (targetPhone) {
          candidate = candidate.replace(new RegExp(targetPhone, "g"), "");
        }

        // Strip leading/trailing delimiters (dashes, bullets, colons, pipes, commas)
        candidate = candidate.replace(/^[\s\-\|•·:,]+|[\s\-\|•·:,]+$/g, "").trim();
        candidate = candidate.replace(/\s+/g, " ");

        return candidate && candidate.length >= 2 ? candidate : null;
      }

      // Check specific carrier selectors first
      const specificSelectors = [
        ".carrier",
        ".operator",
        ".sim",
        ".badge",
        ".tag",
        "[class*='carrier']",
        "[class*='operator']",
        "[class*='sim']",
      ];

      for (const sel of specificSelectors) {
        const els = root.querySelectorAll(sel);
        for (const el of els) {
          const cleaned = sanitizeSim(clean(el.innerText));
          if (cleaned) {
            sim = cleaned;
            break;
          }
        }
        if (sim) break;
      }

      // Fallback: check general text containers (span, p, div)
      if (!sim) {
        const fallbackSelectors = ["span", "p", "div"];
        for (const sel of fallbackSelectors) {
          const els = root.querySelectorAll(sel);
          for (const el of els) {
            const t = clean(el.innerText);
            if (t && t.length < 80) {
              const lower = t.toLowerCase();
              if (simKeywords.some((k) => lower.includes(k)) && !lower.includes("getcontact") && !lower.includes("search")) {
                const cleaned = sanitizeSim(t);
                if (cleaned) {
                  sim = cleaned;
                  break;
                }
              }
            }
          }
          if (sim) break;
        }
      }

      return { name, sim };
    }, phone);

    if (!extracted.name && !extracted.sim) {
      // Check if page truly had no results
      const bodyText = await page.evaluate(() => document.body?.innerText ?? "");
      if (/no result|not found/i.test(bodyText)) {
        return {
          status: "NOT_FOUND",
          data: { name: null, sim: null },
          evidence: null,
          message: "No result found for this number.",
        };
      }
    }

    // ── Screenshot of Result Box (Base64) ───────────────────────────────────
    let evidence = null;
    try {
      let imgBuffer = null;
      if (resultHandle && (await resultHandle.isVisible().catch(() => false))) {
        imgBuffer = await resultHandle.screenshot();
      } else {
        // Fallback to taking page screenshot of viewport
        imgBuffer = await page.screenshot({ fullPage: false });
      }

      if (imgBuffer) {
        evidence = {
          mimeType: "image/png",
          base64: imgBuffer.toString("base64"),
        };
      }
    } catch (screenshotErr) {
      console.warn(`[getcontact] Screenshot failed: ${screenshotErr.message}`);
    }

    const status = extracted.name ? "FOUND" : "NOT_FOUND";
    console.info(`[getcontact] ${masked} → ${status}`);
    return {
      status,
      data: {
        name: extracted.name,
        sim:  extracted.sim,
      },
      evidence,
      message: null,
    };
  } catch (err) {
    console.error(`[getcontact] Lookup error for ${masked}: ${err.message}`);
    return {
      status: "ERROR",
      data: null,
      evidence: null,
      message: err.message,
    };
  } finally {
    await browser.close().catch(() => {});
  }
}
