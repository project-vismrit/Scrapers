// providers/getcontact/getcontact-login.js — Opens Getcontact Web in a headed browser,
// waits for the user to scan the QR code with their mobile app,
// then saves ONLY the Playwright storageState (cookies + localStorage) to .secrets/.

import { chromium } from "playwright";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import readline from "readline";

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

const SECRETS_DIR   = join(__dirname, "..", "..", ".secrets");
const STORAGE_STATE = join(SECRETS_DIR, "storageState-getcontact.json");

const GETCONTACT_WEB_URL = "https://web.getcontact.com/en/";

async function main() {
  if (!existsSync(SECRETS_DIR)) {
    mkdirSync(SECRETS_DIR, { recursive: true });
  }

  console.log("🚀 Launching browser in headed mode…");
  console.log("📲 Getcontact Web Login Instructions:");
  console.log("   1. Open Getcontact app on your phone");
  console.log("   2. Go to 'Other' or 'Settings' → 'Getcontact Web'");
  console.log("   3. Point your phone camera at the QR code on the screen\n");

  const browser = await chromium.launch({
    headless: false,
    args: ["--start-maximized"],
  });

  const context = await browser.newContext({
    viewport: null,
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  });

  const page = await context.newPage();

  console.log(`🌐 Navigating to ${GETCONTACT_WEB_URL}…`);
  await page.goto(GETCONTACT_WEB_URL, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });

  console.log("⏳ Waiting for you to scan the QR code and complete login...");
  console.log("   👉 Option 1: In the browser window, click the blue floating '💾 Save & Finish Login' button.");
  console.log("   👉 Option 2: The script will auto-detect once your dashboard/search bar appears.");
  console.log("   👉 Option 3: Type 'done' or 'save' in this terminal and press Enter.\n");

  // Helper to inject a floating button into the browser page
  async function injectHelperButton() {
    try {
      await page.evaluate(() => {
        if (document.getElementById("gtc-login-btn")) return;
        const btn = document.createElement("button");
        btn.id = "gtc-login-btn";
        btn.innerText = "💾 Save & Finish Login";
        btn.style.position = "fixed";
        btn.style.top = "16px";
        btn.style.right = "16px";
        btn.style.zIndex = "99999999";
        btn.style.padding = "12px 20px";
        btn.style.backgroundColor = "#2563eb";
        btn.style.color = "#ffffff";
        btn.style.fontSize = "15px";
        btn.style.fontWeight = "bold";
        btn.style.border = "2px solid #ffffff";
        btn.style.borderRadius = "8px";
        btn.style.cursor = "pointer";
        btn.style.boxShadow = "0 4px 12px rgba(0,0,0,0.3)";
        btn.onclick = () => {
          btn.innerText = "⏳ Saving session...";
          btn.style.backgroundColor = "#16a34a";
          window.__gtcLoginDone = true;
        };
        document.body.appendChild(btn);
      });
    } catch {}
  }

  // Inject helper button on navigation / DOM ready
  await injectHelperButton();
  page.on("domcontentloaded", () => injectHelperButton().catch(() => {}));

  let isDone = false;

  // Terminal input listener (requires typing 'done', 'save', 'y', or 'ok')
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  rl.on("line", (line) => {
    const text = line.trim().toLowerCase();
    if (["done", "save", "y", "yes", "ok"].includes(text)) {
      isDone = true;
      rl.close();
    }
  });

  // Polling loop
  const maxWaitMs = 300_000; // 5 minutes
  const startTime = Date.now();

  while (!isDone && Date.now() - startTime < maxWaitMs) {
    if (page.isClosed()) break;

    // Check if user clicked the in-page button
    const clicked = await page.evaluate(() => !!window.__gtcLoginDone).catch(() => false);
    if (clicked) {
      console.log("\n🔘 'Save & Finish Login' clicked in browser!");
      isDone = true;
      break;
    }

    // Check for auto-detection: search input or profile container appears and QR code is absent
    const autoDetected = await page.evaluate(() => {
      const hasQr = !!document.querySelector(".qrcode img[src*='qr'], .qrcode canvas, [class*='qr'] img");
      const hasSearch = !!document.querySelector(
        "input[type='search'], input[type='tel'], input.search-input, .profile-detail, .box-profile, .user-detail"
      );
      const isLoginClass = document.body && document.body.classList.contains("login-page");
      return !hasQr && !isLoginClass && hasSearch;
    }).catch(() => false);

    if (autoDetected) {
      console.log("\n🎯 Auto-detected active dashboard / search page in browser!");
      isDone = true;
      break;
    }

    await injectHelperButton();
    await new Promise((r) => setTimeout(r, 1200));
  }

  rl.close();

  console.log("💾 Saving session state...");
  await page.waitForTimeout(2000);

  const state = await context.storageState();
  writeFileSync(STORAGE_STATE, JSON.stringify(state, null, 2), "utf-8");

  const cookieCount = (state.cookies || []).length;
  console.log(`✅ Saved Getcontact storageState with ${cookieCount} cookies → ${STORAGE_STATE}`);
  console.log("🎉 Getcontact Login complete! Ready to use for searches.\n");

  await browser.close().catch(() => {});
}

main().catch((err) => {
  console.error("❌ Error during Getcontact login:", err.message);
  process.exit(1);
});
