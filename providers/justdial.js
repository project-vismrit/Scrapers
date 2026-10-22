// providers/justdial.js — Playwright + Cheerio lookup provider for JustDial.
//
// Exports:  async lookup(phone) → LookupResult
//
// LookupResult shape:
//   { status, data: { name, phone, address }, evidence, message }
//
// status values:  FOUND | NOT_FOUND | BLOCKED | ERROR
//
// Features:
//   - Uses playwright-extra with StealthPlugin for anti-bot / anti-detection evasion.
//   - Disables HTTP/2 to prevent ERR_HTTP2_PROTOCOL_ERROR.
//   - Uses national search URL with company_list search type.
//   - Waits for React/Next.js hydration (handles JustDial shimmerwrap skeletons).
//   - Takes a cropped screenshot of the result card element (drastically smaller size).

import { chromium } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import * as cheerio from "cheerio";

// Apply stealth plugin globally
chromium.use(StealthPlugin());

const RESULT_TIMEOUT = 20_000; // ms

// ─── Search URL generator ───────────────────────────────────────────────────
// Using /India/search with company_list ensures JustDial doesn't redirect
// to homepage and searches nationwide for the company / owner associated with the number.
function getSearchUrl(phone) {
  return `https://www.justdial.com/India/search?q=${encodeURIComponent(phone)}&stype=company_list&term=${encodeURIComponent(phone)}`;
}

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
    `[justdial] BLOCKED — all lookups suspended until ${blockedUntil.toISOString()}`
  );
}

// ─── Phone masking ───────────────────────────────────────────────────────────
function maskPhone(phone) {
  if (phone.length >= 4) return `+91 ******${phone.slice(-4)}`;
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

  const masked = maskPhone(phone);
  console.info(`[justdial] Searching ${masked}`);

  const browser = await chromium.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-http2", // fixes net::ERR_HTTP2_PROTOCOL_ERROR
      "--disable-blink-features=AutomationControlled",
    ],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1366, height: 768 },
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      locale: "en-IN",
      timezoneId: "Asia/Kolkata",
      extraHTTPHeaders: {
        "Accept-Language": "en-IN,en;q=0.9",
        "Accept":
          "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      },
    });

    const page = await context.newPage();

    // ── Navigate ──────────────────────────────────────────────────────────
    const searchUrl = getSearchUrl(phone);
    try {
      await page.goto(searchUrl, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
    } catch (navErr) {
      console.error(`[justdial] Navigation failed: ${navErr.message}`);
      return {
        status: "ERROR",
        data: null,
        evidence: null,
        message: `Navigation failed: ${navErr.message}`,
      };
    }

    // ── CAPTCHA / Block detection ─────────────────────────────────────────
    const pageTitle = await page.title().catch(() => "");
    const bodyText = await page
      .evaluate(() => document.body?.innerText ?? "")
      .catch(() => "");

    if (
      /403|429|captcha|blocked|access.denied|unusual.activity/i.test(pageTitle) ||
      /captcha|blocked|access.denied|unusual.activity/i.test(bodyText)
    ) {
      triggerBlock();
      return {
        status: "BLOCKED",
        data: null,
        evidence: null,
        message:
          "JustDial blocked this request (CAPTCHA / rate-limit). Lookups suspended 24h.",
      };
    }

    // ── Wait for card hydration (wait until shimmer skeleton replaced with text) ───
    let hasResult = false;
    try {
      await page.waitForFunction(
        () => {
          const titles = document.querySelectorAll(
            ".resultbox_title, .resultbox_title_anchor"
          );
          for (const t of titles) {
            if (
              t.innerText &&
              t.innerText.trim().length > 0 &&
              !t.classList.contains("shimmerwrap")
            ) {
              return true;
            }
          }
          // Also check for explicit "No results found" or similar empty messages
          const b = document.body ? document.body.innerText : "";
          if (/no results found|no exact match/i.test(b)) {
            return "NO_RESULTS";
          }
          return false;
        },
        { timeout: RESULT_TIMEOUT }
      );

      // Verify whether it resolved with actual titles or empty page
      const foundTitle = await page.evaluate(() => {
        const titles = document.querySelectorAll(
          ".resultbox_title, .resultbox_title_anchor"
        );
        for (const t of titles) {
          if (
            t.innerText &&
            t.innerText.trim().length > 0 &&
            !t.classList.contains("shimmerwrap")
          ) {
            return true;
          }
        }
        return false;
      });

      hasResult = !!foundTitle;
    } catch {
      // Timeout waiting for card hydration
      hasResult = false;
    }

    if (!hasResult) {
      console.info(`[justdial] ${masked} → NOT_FOUND`);
      return {
        status: "NOT_FOUND",
        data: { name: null, phone: null, address: null },
        evidence: null,
        message: "No results found for this number on JustDial.",
      };
    }

    // ── Parse DOM with Cheerio ────────────────────────────────────────────
    const html = await page.content();
    const $ = cheerio.load(html);

    const firstCard = $(".resultbox").first();

    // 1. Name:
    const name =
      firstCard
        .find(".resultbox_title_anchor, .resultbox_title")
        .first()
        .text()
        .trim() || null;

    // 2. Address:
    let address =
      firstCard.find("address, .locatcity").first().text().trim() || null;
    if (!address) {
      address =
        firstCard.find(".resultbox_address").first().text().trim() || null;
    }

    // 3. Phone:
    let resultPhone = null;
    const phoneText = firstCard
      .find(".callNowAnchor, .callbutton, .callcontent")
      .first()
      .text()
      .trim();
    const digits = phoneText.replace(/\D/g, "");
    if (digits.length >= 10) {
      resultPhone = digits.slice(-10);
    } else if (phone) {
      resultPhone = phone;
    }

    const data = {
      name,
      phone: resultPhone,
      address,
    };

    // ── Screenshot the result card (cropped, ~30KB) ─────────────────────────
    let evidence = null;
    try {
      const cardLocator = page.locator(".resultbox").first();
      const imgBuffer = await cardLocator.screenshot();
      evidence = {
        mimeType: "image/png",
        base64: imgBuffer.toString("base64"),
      };
    } catch (screenshotErr) {
      console.warn(`[justdial] Screenshot failed: ${screenshotErr.message}`);
    }

    console.info(
      `[justdial] ${masked} → FOUND (name: ${name ? "[redacted]" : "null"})`
    );

    return {
      status: "FOUND",
      data,
      evidence,
      message: null,
    };
  } catch (err) {
    console.error(`[justdial] Lookup error for ${masked}: ${err.message}`);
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
