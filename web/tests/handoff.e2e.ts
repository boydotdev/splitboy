import { expect, test } from "@playwright/test";

test("hands a stem to Chop Boy in the current browser tab", async ({ context, page }) => {
  const token = "browser_handoff-477";
  let postedBody = "";

  await page.route("**/api/model/**", (route) => route.fulfill({ status: 503 }));
  await page.route("**/api/handoff", async (route) => {
    postedBody = route.request().postDataBuffer()?.toString("utf8") ?? "";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ token }),
    });
  });
  await page.route(`https://chop.boy.dev/?import=${token}`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>Chop Boy receiver reached</title><h1>Chop Boy receiver reached</h1>",
    }),
  );

  await page.goto("/");
  const pageCount = context.pages().length;
  await page.evaluate((moduleUrl) => {
    void import(moduleUrl).then(({ sendToChopboy }) =>
      sendToChopboy([
        {
          name: "browser-e2e-drums.wav",
          blob: new Blob([new Uint8Array([82, 73, 70, 70])], { type: "audio/wav" }),
        },
      ]),
    );
  }, "/src/handoff.ts");

  await expect(page).toHaveURL(`https://chop.boy.dev/?import=${token}`);
  await expect(page.getByRole("heading", { name: "Chop Boy receiver reached" })).toBeVisible();
  expect(context.pages()).toHaveLength(pageCount);
  expect(postedBody).toContain("browser-e2e-drums.wav");
  expect(postedBody).toContain('{"source":"splitboy","kind":"stems"}');
});
