// providers/truecaller.js — Playwright-based lookup provider for Truecaller.
//
// Exports:  async lookup(phone) → LookupResult
//
// LookupResult shape:
//   { status, data: { name, carrier, address, email }, evidence, message }
//
// status values:  FOUND | NOT_FOUND | SESSION_EXPIRED | BLOCKED | ERROR
//
// Card selector discovery (diagnose.js confirmed):
//   The result card is a <section data-astro-cid-vtzuftsq>
//   which is ancestor[2] of the "Save contact" button.
//   No stable data-testid or class name exists — we locate via the
//   "Save contact" text and walk up the DOM.

import { chromium } from "playwright";
import { existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

const SECRETS_DIR    = join(__dirname, "..", "..", ".secrets");
const STORAGE_STATE  = existsSync(join(SECRETS_DIR, "storageState-truecaller.json"))
  ? join(SECRETS_DIR, "storageState-truecaller.json")
  : join(SECRETS_DIR, "storageState.json");
const RESULT_TIMEOUT = 20_000; // ms — wait for result card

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
    `[truecaller] BLOCKED — all lookups suspended until ${blockedUntil.toISOString()}`
  );
}

// ─── Phone masking ───────────────────────────────────────────────────────────
function maskPhone(phone) {
  if (phone.length >= 4) return `+91 ******${phone.slice(-4)}`;
  return "+91 ******";
}

// ─── Find the result card element handle ─────────────────────────────────────
// Strategy: wait for "Save contact" (the most reliable signal of a found result),
// then walk 2 levels up to reach the <section> card element.
async function findCardHandle(page) {
  // "Save contact" appears only when a result exists
  const saveBtn = page.getByText("Save contact", { exact: true });
  await saveBtn.waitFor({ state: "visible", timeout: RESULT_TIMEOUT });

  // Walk up 2 ancestors to the <section> card — confirmed by diagnose.js
  const handle = await saveBtn.evaluateHandle((el) => {
    let node = el;
    for (let i = 0; i < 2; i++) {
      node = node.parentElement;
      if (!node) return null;
    }
    return node;
  });

  // Verify we got something real
  const tagName = await handle.evaluate((el) => el?.tagName ?? "").catch(() => "");
  if (!tagName) return null;

  return handle.asElement();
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
      message: "No session found. Run login.js first.",
    };
  }

  const masked = maskPhone(phone);
  console.info(`[truecaller] Searching ${masked}`);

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

    // ── Navigate ──────────────────────────────────────────────────────────
    await page.goto(`https://www.truecaller.com/search/in/${phone}`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });

    // ── Immediate session-expired check ───────────────────────────────────
    const initialUrl = page.url();
    if (initialUrl.includes("/auth") || initialUrl.includes("sign-in")) {
      return {
        status: "SESSION_EXPIRED",
        data: null,
        evidence: null,
        message: "Session expired. Re-run login.js to capture a fresh session.",
      };
    }

    // ── Block / CAPTCHA signals in page title ─────────────────────────────
    const pageTitle = await page.title().catch(() => "");
    if (/403|429|unusual.activity|captcha/i.test(pageTitle)) {
      triggerBlock();
      return {
        status: "BLOCKED",
        data: null,
        evidence: null,
        message: "Truecaller blocked this session (CAPTCHA/rate-limit). Lookups suspended 24h.",
      };
    }

    // ── Wait for result card or detect NOT_FOUND / BLOCKED ────────────────
    let cardHandle = null;
    try {
      cardHandle = await findCardHandle(page);
    } catch {
      // "Save contact" never appeared — check why
      const currentUrl = page.url();
      if (currentUrl.includes("/auth") || currentUrl.includes("sign-in")) {
        return {
          status: "SESSION_EXPIRED",
          data: null,
          evidence: null,
          message: "Session expired mid-request. Re-run login.js.",
        };
      }

      const bodyText = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
      if (/unusual.activity|captcha|blocked/i.test(bodyText)) {
        triggerBlock();
        return {
          status: "BLOCKED",
          data: null,
          evidence: null,
          message: "Truecaller blocked this session. Lookups suspended 24h.",
        };
      }

      // No result card, no block signal → number not found
      return {
        status: "NOT_FOUND",
        data: { name: null, carrier: null, address: null, email: null },
        evidence: null,
        message: "No result found for this number.",
      };
    }

    // ── Late session-redirect check ────────────────────────────────────────
    const finalUrl = page.url();
    if (finalUrl.includes("/auth") || finalUrl.includes("sign-in")) {
      return {
        status: "SESSION_EXPIRED",
        data: null,
        evidence: null,
        message: "Session expired during lookup. Re-run login.js.",
      };
    }

    // ── Extract data from the result card (DOM-based, no OCR) ─────────────
    // cardHandle is the <section> element; all queries scoped to it.
    const data = await cardHandle.evaluate((card) => {
      function textOf(el) {
        return el ? el.innerText.trim() : null;
      }

      // ── NAME ──────────────────────────────────────────────────────────
      let name =
        textOf(card.querySelector(".font-bold.break-all")) ||
        textOf(card.querySelector('[class*="font-bold"][class*="break-all"]'));

      if (!name) {
        const lines = card.innerText.split("\n").map((l) => l.trim()).filter(Boolean);
        const saveIdx = lines.findIndex((l) => l === "Save contact");
        if (saveIdx > 0) name = lines[saveIdx - 1];
      }

      // ── ADDRESS ───────────────────────────────────────────────────────
      let address = null;
      const addrCandidates = [
        ...card.querySelectorAll(".flex.gap-2.text-sm.font-semibold"),
        ...card.querySelectorAll('[class*="gap-2"][class*="font-semibold"]'),
      ];
      for (const el of addrCandidates) {
        const t = el.innerText.trim();
        if (t.includes(", India") || t.includes("India")) {
          address = t
            .replace(/[\u00b7\u22c5\u2027\u2022\u2e31\s]\s*\d{1,2}:\d{2}.*$/, "")
            .trim();
          break;
        }
      }
      if (!address) {
        const lines = card.innerText.split("\n").map((l) => l.trim()).filter(Boolean);
        const addrIdx = lines.findIndex((l) => l.toLowerCase() === "address");
        if (addrIdx !== -1 && lines[addrIdx + 1]) {
          address = lines[addrIdx + 1]
            .replace(/[\u00b7\u22c5\u2027\u2022\u2e31]\s*\d{1,2}:\d{2}.*$/, "")
            .trim();
        }
      }

      // ── EMAIL — scoped to result card only ────────────────────────────
      let email = null;
      const emailRegex = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/;
      for (const a of card.querySelectorAll('a[href^="mailto:"]')) {
        const m = a.href.match(/mailto:(.+)/);
        if (m) { email = m[1].trim(); break; }
      }
      if (!email) {
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const m = node.textContent.match(emailRegex);
          if (m) { email = m[0].trim(); break; }
        }
      }

      // ── CARRIER — between "Mark as spam" and "Address" ────────────────
      let carrier = null;
      const lines = card.innerText.split("\n").map((l) => l.trim()).filter(Boolean);
      const spamIdx  = lines.findIndex((l) => l === "Mark as spam");
      const addrIdx2 = lines.findIndex((l) => l.toLowerCase() === "address");
      if (spamIdx !== -1) {
        const sliceEnd = addrIdx2 > spamIdx ? addrIdx2 : spamIdx + 5;
        for (const l of lines.slice(spamIdx + 1, sliceEnd)) {
          if (l.length < 40 && !/^\d[\d\s]+$/.test(l)) { carrier = l; break; }
        }
      }

      return { name, carrier, address, email };
    });

    // ── Screenshot only the result card element (cropped, smaller image) ──
    let evidence = null;
    try {
      const imgBuffer = await cardHandle.screenshot();
      evidence = {
        mimeType: "image/png",
        base64: imgBuffer.toString("base64"),
      };
    } catch (screenshotErr) {
      console.warn(`[truecaller] Screenshot failed: ${screenshotErr.message}`);
    }

    console.info(`[truecaller] ${masked} → FOUND (name: ${data.name ? "[redacted]" : "null"})`);
    return { status: "FOUND", data, evidence, message: null };

  } catch (err) {
    console.error(`[truecaller] Lookup error for ${masked}: ${err.message}`);
    return { status: "ERROR", data: null, evidence: null, message: err.message };
  } finally {
    await browser.close().catch(() => {});
  }
}
