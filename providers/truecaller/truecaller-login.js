// login.js — Opens Truecaller in a headed browser, waits for the user to log in,
// then saves ONLY the Playwright storageState (cookies + localStorage) to .secrets/.
// Cookie *values* are never printed to the terminal.

import { chromium } from "playwright";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

const SECRETS_DIR   = join(__dirname, "..", "..", ".secrets");
const STORAGE_STATE = join(SECRETS_DIR, "storageState-truecaller.json");

async function main() {
  // Make sure .secrets/ exists
  if (!existsSync(SECRETS_DIR)) {
    mkdirSync(SECRETS_DIR, { recursive: true });
  }

  console.log("🚀 Launching browser in headed mode…");
  console.log("📝 Please log in to your Truecaller account in the browser window.\n");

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

  await page.goto("https://www.truecaller.com/auth/sign-in", {
    waitUntil: "domcontentloaded",
  });

  console.log("⏳ Waiting for you to complete the login…");
  console.log("   (The script will auto-detect when you reach the dashboard / search page)\n");

  try {
    await page.waitForURL(
      (url) => {
        const href = url.toString();
        return (
          href.includes("/search") ||
          href.includes("/dashboard") ||
          href.includes("/profile") ||
          href.includes("/result") ||
          (href === "https://www.truecaller.com/" && !href.includes("/auth"))
        );
      },
      { timeout: 300_000 } // 5 minutes
    );
  } catch {
    console.log("\n⚠️  Timeout waiting for login redirect.");
    console.log("   Saving session state from current page anyway…\n");
  }

  // Give the page a moment to settle so cookies/localStorage are written
  await page.waitForTimeout(3000);

  // Save ONLY the storageState — never print cookie values
  const state = await context.storageState();
  writeFileSync(STORAGE_STATE, JSON.stringify(state, null, 2), "utf-8");

  const cookieCount = (state.cookies || []).length;
  console.log(`\n✅ Saved storageState with ${cookieCount} cookies → ${STORAGE_STATE}`);
  console.log("   (Cookie values are not displayed for security.)\n");
  console.log("🎉 Login complete! Start the service with:  node server.js\n");

  await browser.close();
}

main().catch((err) => {
  console.error("❌ Error:", err.message);
  process.exit(1);
});
