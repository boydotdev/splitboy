import { expect, test } from "@playwright/test";

const YOUTUBE_URL = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";

test("requires an explicit stem choice after a YouTube URL is pasted", async ({ page }) => {
  let downloadRequests = 0;

  await page.route("**/api/model/**", (route) => route.fulfill({ status: 503 }));
  await page.route("**/api/youtube-audio", async (route) => {
    downloadRequests += 1;
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fulfill({
      status: 200,
      contentType: "audio/wav",
      headers: { "Content-Disposition": 'attachment; filename="choice-test.wav"' },
      body: Buffer.from([82, 73, 70, 70]),
    });
  });

  await page.goto("/");
  const input = page.getByRole("textbox", { name: "YouTube URL" });
  await input.evaluate((element, pastedUrl) => {
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", pastedUrl);
    element.dispatchEvent(new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: clipboard,
    }));
  }, YOUTUBE_URL);
  await input.fill(YOUTUBE_URL);
  await page.waitForTimeout(150);

  expect(downloadRequests).toBe(0);
  await expect(page.getByRole("button", { name: "Fetch audio" })).toHaveCount(0);

  await page.getByRole("button", { name: "Split YouTube audio into 4 stems" }).click();

  await expect.poll(() => downloadRequests).toBe(1);
  await expect(page.getByText(/Downloading for 4 stems/)).toBeVisible();
});

test("a Crate Boy handoff honors the chosen stem count", async ({ page }) => {
  let downloadRequests = 0;
  await page.route("**/api/model/**", (route) => route.fulfill({ status: 503 }));
  await page.route("**/api/youtube-audio", async (route) => {
    downloadRequests += 1;
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fulfill({
      status: 200,
      contentType: "audio/wav",
      headers: { "Content-Disposition": 'attachment; filename="crate-choice.wav"' },
      body: Buffer.from([82, 73, 70, 70]),
    });
  });

  await page.goto(`/?source=crate-boy&stems=4&youtube=${encodeURIComponent(YOUTUBE_URL)}`);

  // The stem count chosen inside Crate Boy starts the split immediately —
  // no re-choosing on the Splitboy page.
  await expect.poll(() => downloadRequests).toBe(1);
  await expect(page.getByText(/Downloading for 4 stems/)).toBeVisible();
});
