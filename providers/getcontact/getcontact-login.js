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
  console.log("   👉 After you scan the QR code with your phone and see your dashboard/search page,");
  console.log("   👉 return to this terminal and press [ENTER] to save the session.\n");

  // Wait for user to press ENTER in the terminal
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  await new Promise((resolve) => {
    rl.question("👉 Press [ENTER] here once you are logged in: ", () => {
      rl.close();
      resolve();
    });
  });

  console.log("\n💾 Saving session state...");
  // Allow 2 seconds for any pending storage operations
  await page.waitForTimeout(2000);

  const state = await context.storageState();
  writeFileSync(STORAGE_STATE, JSON.stringify(state, null, 2), "utf-8");

  const cookieCount = (state.cookies || []).length;
  console.log(`✅ Saved Getcontact storageState with ${cookieCount} cookies → ${STORAGE_STATE}`);
  console.log("🎉 Getcontact Login complete! Ready to use for searches.\n");

  await browser.close();
}

main().catch((err) => {
  console.error("❌ Error during Getcontact login:", err.message);
  process.exit(1);
});
