import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import crypto from "node:crypto";
const base = process.env.SPLITBOY_URL || "http://127.0.0.1:4198";
const output = "test-results/app";
await fs.mkdir(output, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  args: ["--use-angle=metal", "--autoplay-policy=user-gesture-required"],
});
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 1,
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const requests = [];
  page.on("request", (r) => requests.push(r.url()));
  await page.goto(base + "/app");
  await expect(page).toHaveTitle("SPLITBOY — for Mac");
  await expect(
    page.getByRole("heading", { name: "SplitBoy — open in your browser" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Get Mac app · $15 USD" })).toBeVisible();
  await expect(page.locator("body")).toHaveAttribute("data-motion", "playing");
  await page.waitForTimeout(1300);
  assert(
    !requests.some((u) => /onnx|ort-wasm|\/api\/model|\/assets\/App-/.test(u)),
    "Landing loads an audio model or app",
  );
  await page.waitForFunction(() => document.querySelector('#heading-boy').loaded, {}, {timeout:30000});
  const sound = page.locator('.sound');
  if (await sound.getAttribute('aria-pressed') !== 'true') await sound.click();
  await expect(sound).toHaveAttribute('aria-pressed', 'true');
  await expect(sound).toHaveAttribute('aria-busy', 'false');
  await sound.click();
  await expect(sound).toHaveAttribute('aria-pressed', 'false');
  await page.screenshot({ path: output + "/desktop.png" });
  await page.locator(".motion").click();
  await expect(page.locator("body")).toHaveAttribute("data-motion", "paused");
  assert(await page.locator('#heading-boy').evaluate(viewer => viewer.paused), 'Pause must stop the character');
  const frozen = await page.locator("#forest").screenshot();
  await page.waitForTimeout(500);
  assert(
    frozen.equals(await page.locator("#forest").screenshot()),
    "Pause must freeze lake and trees",
  );
  await page.mouse.click(50, 100);
  await page.waitForTimeout(700);
  assert(
    !frozen.equals(await page.locator("#forest").screenshot()),
    "Background click must regenerate",
  );
  await expect(page.locator("body")).toHaveAttribute("data-motion", "paused");
  await expect(sound).toHaveAttribute('aria-pressed', 'false');
  await page.locator(".motion").click();
  const before = await page.locator("#forest").screenshot();
  await page.mouse.move(1400, 80);
  await page.waitForTimeout(600);
  assert(
    !before.equals(await page.locator("#forest").screenshot()),
    "Camera/animation must move",
  );
  await page.locator(".motion").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(350);
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    "Phone overflows",
  );
  await page.screenshot({ path: output + "/phone.png" });
  const manifestPath = new URL("../release/macos.json", import.meta.url);
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  if (manifest.sha256) {
    await page.goto(base + '/app?session_id=cs_live_paidxxxxxxxxxxxxxxxxxxxx');
    await expect(page.locator('#installer')).toBeVisible();
    const downloading = page.waitForEvent("download");
    await page.locator("#installer").click();
    const file = await downloading;
    assert.equal(await file.failure(), null);
    const hash = crypto.createHash("sha256");
    let size = 0;
    const stream = await file.createReadStream();
    for await (const chunk of stream) {
      hash.update(chunk);
      size += chunk.length;
    }
    assert.equal(size, manifest.size);
    assert.equal(hash.digest("hex"), manifest.sha256);
    console.log("Real installer download checksum passed.");
  }
  await page.goto(base + "/app/");
  await expect(page).toHaveTitle("SPLITBOY — for Mac");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-motion", "paused");
  await page.screenshot({ path: output + "/reduced.png" });
  const fallback = await browser.newPage({
    viewport: { width: 390, height: 844 },
  });
  await fallback.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      return type === "webgl" || type === "webgl2"
        ? null
        : original.call(this, type, ...args);
    };
  });
  await fallback.goto(base + "/app");
  await expect(fallback.locator(".download")).toBeVisible();
  await expect(fallback.locator("body")).toHaveAttribute(
    "data-motion",
    "paused",
  );
  await fallback.screenshot({ path: output + "/fallback.png" });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.context().clearCookies();
  requests.length = 0;
  await page.route("**/api/model/**", (route) => route.abort());
  await page.goto(base + "/");
  await expect(page.getByRole("textbox", { name: "YouTube URL" })).toBeVisible();
  assert(!requests.some(url => url.includes("/api/billing/")), "Browser must stay free of billing requests");
  await page.getByRole("link", { name: "Download SplitBoy for Mac" }).click();
  await expect(page).toHaveTitle("SPLITBOY — for Mac");
  assert.deepEqual(errors, []);
  console.log(
    "Desktop/phone, bare/slash routes, pause, randomization, camera, reduced motion, fallback, lightweight entry and header navigation passed.",
  );
} finally {
  await browser.close();
}
