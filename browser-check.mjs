import { chromium } from "playwright";
import { serve } from "@hono/node-server";
import {
  createTestContext,
  startMockTurnstile,
  startMockVoiceBackend,
  signupUser,
} from "./tests/helpers.js";
import { loadVoices } from "./server/voices.js";

const PORT = 8091;
const BASE = `http://localhost:${PORT}`;

const mockTurnstile = await startMockTurnstile();
const voiceBackend = await startMockVoiceBackend();
const ctx = await createTestContext({
  mockTurnstile,
  env: { VOICE_BACKEND_URL: voiceBackend.url },
});

const voices = loadVoices();
const fetchHandler = (req) => {
  const url = new URL(req.url);
  if (url.pathname === "/api/status") {
    return Response.json({
      ok: true,
      ready: true,
      state: "ready",
      defaultVoice: "Delia",
      voices,
    });
  }
  return ctx.app.fetch(req);
};

const server = serve({ fetch: fetchHandler, hostname: "127.0.0.1", port: PORT });
await new Promise((resolve) => server.once("listening", resolve));

const account = await signupUser(ctx.app, { email: "browser@example.com", name: "Browser User" });
const cookiePair = account.cookie.split("; ")[0].split("=");
const cookieName = cookiePair[0];
const cookieValue = cookiePair.slice(1).join("=");

const browser = await chromium.launch({ headless: true });
const consoleErrors = [];
const pageErrors = [];

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([
    { name: cookieName, value: cookieValue, domain: "localhost", path: "/" },
  ]);
  const page = await context.newPage();
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  // Desktop signed-in voice page.
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await page.waitForSelector("#speak:not([disabled])");
  await page.waitForSelector("#historySignedIn:not([hidden])");
  if (!(await page.locator("#historyEmpty").isVisible())) throw new Error("empty history state not visible");
  const initialUsage = await page.locator("#historyUsageText").innerText();
  if (!initialUsage.includes("0.00 MB of 200 MB")) throw new Error(`initial usage was ${initialUsage}`);

  await page.click("#speak");
  await page.waitForSelector("#historyList .clip-item", { timeout: 20000 });
  const clipCount = await page.locator("#historyList .clip-item").count();
  if (clipCount !== 1) throw new Error(`expected 1 clip, got ${clipCount}`);
  const clipVoice = await page.locator("#historyList .clip-voice").innerText();
  if (clipVoice !== "Delia") throw new Error(`clip voice was ${clipVoice}`);
  const clipText = await page.locator("#historyList .clip-text").innerText();
  if (!clipText.includes("birch canoe")) throw new Error(`clip text was ${clipText}`);
  const downloadHref = await page.locator("#historyList .clip-btn[download]").first().getAttribute("href");
  if (!downloadHref || !downloadHref.includes("?download=1")) throw new Error(`download href was ${downloadHref}`);
  const fillWidth = await page.locator("#historyUsageFill").evaluate((el) => el.style.width);
  if (!fillWidth || fillWidth === "0%") throw new Error(`usage fill was ${fillWidth}`);
  const afterUsage = await page.locator("#historyUsageText").innerText();
  if (afterUsage.includes("0.00 MB")) throw new Error(`usage did not update: ${afterUsage}`);

  // Play control does not raise a history error.
  await page.locator("#historyList .clip-btn.play").first().click();
  await page.waitForTimeout(300);
  if (await page.locator("#historyError").isVisible()) {
    throw new Error(`history play error: ${await page.locator("#historyError").innerText()}`);
  }

  // Account page shows storage usage and the recent clip.
  await page.goto(`${BASE}/account`, { waitUntil: "networkidle" });
  await page.waitForSelector("#accountPanel:not([hidden])");
  await page.waitForSelector("#accountUsage:not([hidden])");
  const accountUsage = await page.locator("#accountUsageText").innerText();
  if (!accountUsage.includes("MB of 200 MB")) throw new Error(`account usage was ${accountUsage}`);
  const accountClips = await page.locator("#accountClipList .clip-item").count();
  if (accountClips !== 1) throw new Error(`expected 1 account clip, got ${accountClips}`);
  const accountOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  if (accountOverflow) throw new Error("account page overflows horizontally on desktop");

  // Delete with confirmation returns history to the empty state and frees space.
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await page.waitForSelector("#historyList .clip-item");
  page.once("dialog", (dialog) => dialog.accept());
  await page.click("#historyList .clip-item .clip-btn.delete");
  await page.waitForSelector("#historyEmpty:not([hidden])");
  const finalUsage = await page.locator("#historyUsageText").innerText();
  if (!finalUsage.includes("0.00 MB")) throw new Error(`usage after delete was ${finalUsage}`);

  // Mobile layout checks.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await page.waitForSelector("#historySignedIn:not([hidden])");
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  if (mobileOverflow) throw new Error("voice page overflows horizontally at 390px");
  await page.goto(`${BASE}/account`, { waitUntil: "networkidle" });
  await page.waitForSelector("#accountPanel:not([hidden])");
  const accountMobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  if (accountMobileOverflow) throw new Error("account page overflows horizontally at 390px");

  // Signed-out prompt.
  const anon = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const anonPage = await anon.newPage();
  await anonPage.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await anonPage.waitForSelector("#historySignedOut:not([hidden])");
  if (!(await anonPage.locator("#historySignedOut a").isVisible())) throw new Error("sign-in link not visible");
  const anonOverflow = await anonPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  if (anonOverflow) throw new Error("signed-out voice page overflows at 390px");
  await anon.close();

  console.log("BROWSER_CHECK_OK");
  console.log("desktop usage:", initialUsage, "->", afterUsage);
  console.log("account usage:", accountUsage);
  console.log("final usage:", finalUsage);
  if (consoleErrors.length) console.log("console errors:", JSON.stringify(consoleErrors));
  if (pageErrors.length) console.log("page errors:", JSON.stringify(pageErrors));
  if (consoleErrors.length || pageErrors.length) process.exitCode = 1;
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  ctx.close();
  await mockTurnstile.close();
  await voiceBackend.close();
}
