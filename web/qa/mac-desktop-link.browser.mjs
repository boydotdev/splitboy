import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, expect } from "@playwright/test";

const desktop = process.env.SPLITBOY_DESKTOP_WORKTREE;
if (!desktop) throw new Error("Set SPLITBOY_DESKTOP_WORKTREE to the desktop updater worktree.");
const { receivePurchaseLink } = await import(pathToFileURL(join(desktop, "electron/purchase-link.js")));
const base = "http://127.0.0.1:4199";
const account = execFileSync("python3", ["-c",
  "import accounts; from qa_billing_server import config; " +
  "print(accounts.seal(config, {'kind':'account','sub':'googlebuyer','email':'fixture@example.test'}, 120))",
], { cwd: new URL("../../api/", import.meta.url), encoding: "utf8" }).trim();
const proof = randomBytes(32).toString("hex");
const challenge = createHash("sha256").update(proof).digest("hex");

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
let receiver;
try {
  let bearer;
  receiver = await receivePurchaseLink(async (code) => {
    const exchange = await fetch(base + "/api/billing/desktop-token", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, proof }),
    });
    if (!exchange.ok) throw new Error("Fixture purchase exchange failed.");
    bearer = (await exchange.json()).token;
  }, () => {});
  const page = await browser.newPage();
  await page.route((url) => url.hostname !== "127.0.0.1", (route) => route.abort());
  await page.context().addCookies([
    { name: "splitboy_account", value: account, url: base, httpOnly: true },
    { name: "splitboy_purchase", value: "cs_live_ownedxxxxxxxxxxxxxxxxxxx", url: base, httpOnly: true },
  ]);
  const fragment = new URLSearchParams({
    "desktop-update": challenge, state: receiver.state, port: receiver.port,
  });
  await page.goto(base + "/app#" + fragment);
  await page.getByRole("button", { name: "Link this SplitBoy app" }).click();
  await expect(page.getByText("Purchase linked. You can close this tab and return to SplitBoy.")).toBeVisible();
  assert(page.url() === `http://127.0.0.1:${receiver.port}/desktop-update`, "Expected the clean loopback URL.");
  const head = await fetch(base + "/update/macos.pkg", {
    method: "HEAD", headers: { Authorization: "Bearer " + bearer },
  });
  assert.equal(head.status, 200);
  console.log("Browser linked the fixture buyer to the desktop callback and authorized the package.");
} finally {
  receiver?.close();
  await browser.close();
}
