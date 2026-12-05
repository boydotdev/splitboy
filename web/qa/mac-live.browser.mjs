// Explicit opt-in: creates one real $0 order using the existing bdwong promotion.
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import crypto from "node:crypto";
if (
  process.env.QA_STRIPE_LIVE !== "1" ||
  !process.env.QA_PURCHASE_EMAIL ||
  !process.env.QA_GOOGLE_STORAGE_STATE
)
  throw new Error(
    "Set QA_STRIPE_LIVE=1, QA_PURCHASE_EMAIL and QA_GOOGLE_STORAGE_STATE explicitly. The storage state must already be signed in with the authorized Google buyer.",
  );
const base = "https://split.boy.dev";
const output = "test-results/mac-purchase";
await fs.mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  storageState: process.env.QA_GOOGLE_STORAGE_STATE,
});
const page = await context.newPage();
let sessionId;
page.on("request", (request) => {
  if (
    request.url() === base + "/api/billing/access" &&
    request.method() === "POST"
  )
    sessionId = request.postDataJSON()?.sessionId;
});
try {
  const account = await context.request.get(base + "/api/billing/auth");
  assert.equal(
    (await account.json()).account?.email,
    process.env.QA_PURCHASE_EMAIL,
  );
  await page.goto(base + "/app");
  await expect(page.locator("#buy")).toBeEnabled();
  await page.getByText("Have a promo code?", { exact: true }).click();
  await page.getByLabel("Promo code", { exact: true }).fill("bdwong");
  await page.locator("#buy").click();
  await page.waitForURL("https://checkout.stripe.com/**", { timeout: 30000 });
  await page
    .getByText("SplitBoy for Mac", { exact: true })
    .waitFor({ timeout: 30000 });
  await expect(page.getByText("$0.00", { exact: true }).first()).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Complete order", exact: true }),
  ).toBeVisible();
  await expect(page.locator("#cardNumber")).toHaveCount(0);
  const fields = await page
    .locator("input")
    .evaluateAll((inputs) =>
      inputs.filter((i) => i.getBoundingClientRect().width).map((i) => i.name),
    );
  assert.deepEqual(fields, ["email"]);
  await page.waitForTimeout(2000);
  await page.screenshot({
    path: output + "/live-zero-checkout.png",
    fullPage: true,
  });
  await page
    .getByLabel("Email", { exact: true })
    .fill(process.env.QA_PURCHASE_EMAIL);
  await page
    .getByRole("button", { name: "Complete order", exact: true })
    .click();
  await page.waitForURL(
    (url) => url.origin === base && url.pathname === "/app",
    { timeout: 60000 },
  );
  await expect(page.locator("#installer")).toBeVisible({ timeout: 30000 });
  assert.match(sessionId, /^cs_live_/);
  const receiptFile =
    os.homedir() + "/.config/patchboy/splitboy-mac-receipt.json";
  const accountCookie = (await context.cookies(base)).find(
    (cookie) => cookie.name === "__Host-splitboy_account",
  );
  assert(accountCookie);
  await fs.writeFile(
    receiptFile,
    JSON.stringify({
      sessionId,
      accountCookie: accountCookie.name + "=" + accountCookie.value,
    }) + "\n",
    { mode: 0o600 },
  );
  await fs.chmod(receiptFile, 0o600);
  await page.screenshot({ path: output + "/live-receipt.png", fullPage: true });
  const manifest = JSON.parse(
    await fs.readFile(
      new URL("../release/macos.json", import.meta.url),
      "utf8",
    ),
  );
  const pending = page.waitForEvent("download");
  await page.locator("#installer").click();
  const download = await pending;
  assert.equal(await download.failure(), null);
  const hash = crypto.createHash("sha256");
  let size = 0;
  for await (const chunk of await download.createReadStream()) {
    hash.update(chunk);
    size += chunk.length;
  }
  assert.equal(size, manifest.size);
  assert.equal(hash.digest("hex"), manifest.sha256);
  const accountCookies = (await context.cookies()).filter(
    (cookie) => cookie.name === "__Host-splitboy_account",
  );
  await context.clearCookies();
  await context.addCookies(accountCookies);
  await page.reload();
  await expect(page.locator("#installer")).toBeVisible({ timeout: 30000 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: output + "/live-receipt-phone.png",
    fullPage: true,
  });
  console.log(
    "Real bdwong: email only, $0, no card; ownership restored without receipt cookies; exact reviewed installer downloaded. Private release receipt saved.",
  );
} catch {
  await page
    .screenshot({ path: output + "/live-failure.png", fullPage: true })
    .catch(() => {});
  throw new Error(
    "Live checkout verification failed; inspect local screenshot. Receipt URLs suppressed.",
  );
} finally {
  await browser.close();
}
