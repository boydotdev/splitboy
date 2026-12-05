import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, extname } from "node:path";
const split = true;
const origin = split ? "https://split.boy.dev" : "https://patch.boy.dev";
const entry = split ? "/app" : "/vst";
const prefix = split ? "/api/billing" : "/api";
const out = "test-results/google-account";
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const mime = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".webp": "image/webp",
  ".glb": "model/gltf-binary",
  ".mp3": "audio/mpeg",
};
try {
  for (const width of [1440, 390]) {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
    });
    let signedIn = false,
      owned = false,
      outage = false,
      checkoutError = false,
      loginCount = 0,
      checkoutCount = 0;
    const json = (route, status, data) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(data),
      });
    await context.route(origin + "/**", async (route) => {
      const request = route.request(),
        path = new URL(request.url()).pathname;
      if (path === prefix + "/auth")
        return json(route, 200, {
          nonce: "n".repeat(32),
          account: signedIn ? { email: "buyer@gmail.com" } : null,
        });
      if (path === prefix + "/auth/login") {
        assert.equal(
          request.postDataJSON().credential,
          "fixture-google-credential",
        );
        loginCount++;
        signedIn = true;
        return json(route, 200, { account: { email: "buyer@gmail.com" } });
      }
      if (path === prefix + "/auth/logout") {
        signedIn = false;
        return json(route, 200, { ok: true });
      }
      if (path === prefix + "/access")
        return json(
          route,
          outage ? 503 : owned ? 200 : 403,
          outage
            ? { error: "Temporarily unavailable. Please retry." }
            : owned
              ? { ok: true }
              : {
                  error: "No completed purchase found for this Google account.",
                },
        );
      if (path === prefix + "/checkout") {
        assert(signedIn);
        checkoutCount++;
        return json(
          route,
          checkoutError ? 503 : 200,
          checkoutError
            ? {
                error: "Checkout unavailable. Please retry.",
                detail: "Checkout unavailable. Please retry.",
              }
            : { url: "https://checkout.stripe.com/c/pay/fixture" },
        );
      }
      const relative =
        path === entry || path === entry + "/"
          ? entry + "/index.html"
          : path === "/vst/download"
            ? "/vst/download/index.html"
            : path;
      try {
        return route.fulfill({
          body: await readFile(resolve("dist", "." + relative)),
          contentType: mime[extname(relative)] || "application/octet-stream",
          headers: { "Cross-Origin-Opener-Policy": "same-origin-allow-popups" },
        });
      } catch {
        return route.fulfill({ status: 404 });
      }
    });
    await context.route(
      "https://app.budgie.help/purchase-login.html**",
      (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<button onclick="opener.postMessage({type:'boy-google-credential',credential:'fixture-google-credential'},'${origin}')">Google fixture</button>`,
        }),
    );
    await context.route("https://checkout.stripe.com/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<h1>Stripe fixture</h1>",
      }),
    );
    const page = await context.newPage(),
      errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(origin + entry);
    await expect(page.locator("#google-signin")).toBeEnabled();
    await expect(page.locator(split ? "#buy" : ".download")).toBeHidden();
    await page.screenshot({
      path: `${out}/signed-out-${width}.png`,
      fullPage: true,
    });
    const pop = page.waitForEvent("popup");
    await page.locator("#google-signin").click();
    const popup = await pop;
    await popup.getByText("Google fixture").click();
    await expect(page.locator("#account-status")).toHaveText("buyer@gmail.com");
    const buy = page.locator(split ? "#buy" : ".download");
    await expect(buy).toBeVisible();
    assert.equal(loginCount, 1);
    await page.waitForFunction(() => {
      const button = document.querySelector(".download");
      const canvas = button?.querySelector("canvas");
      return !canvas || (canvas.width > 0 && canvas.height > 0);
    });
    await page.screenshot({
      path: `${out}/new-buyer-${width}.png`,
      fullPage: true,
    });
    checkoutError = true;
    await buy.click();
    await expect(
      page.locator(split ? "#purchase-error" : "#checkout-status"),
    ).toContainText("retry");
    checkoutError = false;
    await buy.click();
    await page.waitForURL("https://checkout.stripe.com/**");
    assert.equal(checkoutCount, 2);
    await page.goto(origin + entry + "?checkout=cancelled");
    await expect(
      page.locator(split ? "#purchase-status" : "#checkout-status"),
    ).toContainText("cancelled");
    owned = true;
    await page.reload();
    await expect(
      page.locator(split ? "#installer" : ".download"),
    ).toContainText("Download for Mac");
    if (!split) {
      await page.locator(".download").click();
      await expect(page.locator("#download-links")).toBeVisible();
    }
    await page.screenshot({
      path: `${out}/owner-${width}.png`,
      fullPage: true,
    });
    await page.locator("#google-signout").click();
    await expect(page.locator("#google-signin")).toBeVisible();
    await expect(
      page.locator(split ? "#installer" : "#download-links"),
    ).toBeHidden();
    // Fresh sign-in without a saved receipt restores the owner UI.
    const again = page.waitForEvent("popup");
    await page.locator("#google-signin").click();
    await (await again).getByText("Google fixture").click();
    await expect(
      page.locator(split ? "#installer" : "#download-links"),
    ).toBeVisible();
    outage = true;
    await page.reload();
    await expect(
      page.locator(split ? "#retry" : "#retry-access"),
    ).toBeVisible();
    await expect(
      page.locator(split ? "#installer" : "#download-links"),
    ).toBeHidden();
    await page.screenshot({
      path: `${out}/error-${width}.png`,
      fullPage: true,
    });
    outage = false;
    await page.locator(split ? "#retry" : "#retry-access").click();
    await expect(
      page.locator(split ? "#installer" : "#download-links"),
    ).toBeVisible();
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log(
    "Desktop and phone: sign-in popup, purchase, checkout retry/cancel, ownership restore, logout, outage/retry and overflow passed (Google/Stripe fixtures).",
  );
} finally {
  await browser.close();
}
