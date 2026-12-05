import { expect, test, type Page } from "@playwright/test";

const LEGACY = "http://app.splitboy.localhost:5173";
const CANONICAL = "http://split.boy.localhost:5173";

async function seedWorkspace(page: Page, fileName: string) {
  await page.evaluate(async ({ name }) => {
    const request = indexedDB.open("websplits", 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("tracks")) db.createObjectStore("tracks", { keyPath: "id", autoIncrement: true });
      if (!db.objectStoreNames.contains("stems")) db.createObjectStore("stems");
      if (!db.objectStoreNames.contains("jobs")) db.createObjectStore("jobs", { keyPath: "id", autoIncrement: true });
      if (!db.objectStoreNames.contains("chunk_results")) db.createObjectStore("chunk_results");
    };
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction(["tracks", "stems", "jobs", "chunk_results"], "readwrite");
    tx.objectStore("tracks").put({
      id: 1,
      fileName: name,
      duration: 4,
      sampleRate: 44_100,
      stemMode: "2",
      createdAt: Date.now(),
      peaks: { vocals: [0.2] },
      stemNames: ["vocals"],
    });
    tx.objectStore("stems").put(new Blob([new Uint8Array([82, 73, 70, 70])]), "1:vocals");
    tx.objectStore("jobs").put({
      id: 1,
      fileData: new Uint8Array([1, 2, 3]).buffer,
      fileName: name,
      stemMode: "2",
      totalChunks: 1,
      createdAt: Date.now(),
    });
    tx.objectStore("chunk_results").put(new Float32Array([0.25, -0.25]), "1:0");
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, { name: fileName });
}

async function seedModelCache(page: Page) {
  await page.evaluate(async () => {
    const request = indexedDB.open("demucs-web", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("models");
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction("models", "readwrite");
    tx.objectStore("models").put(new Uint8Array([9, 8, 7, 6]).buffer, "htdemucs_v2_fp32");
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });
}

test("moves legacy IndexedDB data locally, resolves ID collisions, then canonicalizes", async ({ context, page }) => {
  await context.route("**/api/model/**", (route) => route.fulfill({ status: 503 }));

  const canonicalSeed = await context.newPage();
  await canonicalSeed.goto(`${CANONICAL}/?native=1`);
  await seedWorkspace(canonicalSeed, "new-origin-song.wav");
  await canonicalSeed.close();

  await page.goto(`${LEGACY}/?native=1`);
  await seedWorkspace(page, "legacy-song.wav");
  await seedModelCache(page);
  await page.goto(`${LEGACY}/session/42?stems=2#saved`);

  await expect(page.getByRole("heading", { name: "Same splits. Better address." })).toBeVisible();
  await expect(page.getByText("1", { exact: true }).first()).toBeVisible();

  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: /Move local workspace/ }).click();
  await popupPromise;

  await page.waitForURL(`${CANONICAL}/session/42?stems=2#saved`, { timeout: 20_000 });
  await expect.poll(() => context.pages().length).toBe(1);

  const imported = await page.evaluate(async () => {
    const request = indexedDB.open("websplits", 2);
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const read = <T>(store: string, key?: IDBValidKey) => new Promise<T>((resolve, reject) => {
      const lookup = db.transaction(store, "readonly").objectStore(store);
      const result = key === undefined ? lookup.getAll() : lookup.get(key);
      result.onsuccess = () => resolve(result.result as T);
      result.onerror = () => reject(result.error);
    });
    const tracks = await read<Array<{ id: number; fileName: string }>>("tracks");
    const legacy = tracks.find((track) => track.fileName === "legacy-song.wav");
    const stem = legacy ? await read<Blob>("stems", `${legacy.id}:vocals`) : null;
    const jobs = await read<Array<{ id: number; fileName: string }>>("jobs");
    const legacyJob = jobs.find((job) => job.fileName === "legacy-song.wav");
    const chunk = legacyJob ? await read<Float32Array>("chunk_results", `${legacyJob.id}:0`) : null;
    db.close();

    const modelRequest = indexedDB.open("demucs-web", 1);
    const modelDb = await new Promise<IDBDatabase>((resolve, reject) => {
      modelRequest.onsuccess = () => resolve(modelRequest.result);
      modelRequest.onerror = () => reject(modelRequest.error);
    });
    const model = await new Promise<ArrayBuffer>((resolve, reject) => {
      const result = modelDb.transaction("models", "readonly").objectStore("models").get("htdemucs_v2_fp32");
      result.onsuccess = () => resolve(result.result as ArrayBuffer);
      result.onerror = () => reject(result.error);
    });
    modelDb.close();
    return {
      trackNames: tracks.map((track) => track.fileName).sort(),
      legacyTrackId: legacy?.id,
      stemBytes: stem ? [...new Uint8Array(await stem.arrayBuffer())] : [],
      legacyJobId: legacyJob?.id,
      chunkValues: chunk ? [...chunk] : [],
      modelBytes: [...new Uint8Array(model)],
    };
  });

  expect(imported.trackNames).toEqual(["legacy-song.wav", "new-origin-song.wav"]);
  expect(imported.legacyTrackId).toBe(2);
  expect(imported.stemBytes).toEqual([82, 73, 70, 70]);
  expect(imported.legacyJobId).toBe(2);
  expect(imported.chunkValues).toEqual([0.25, -0.25]);
  expect(imported.modelBytes).toEqual([9, 8, 7, 6]);

  const legacyCheck = await context.newPage();
  await legacyCheck.goto(`${LEGACY}/?native=1`);
  const legacyNames = await legacyCheck.evaluate(async () => {
    const request = indexedDB.open("websplits", 2);
    const db = await new Promise<IDBDatabase>((resolve) => { request.onsuccess = () => resolve(request.result); });
    const names = await new Promise<string[]>((resolve) => {
      const result = db.transaction("tracks", "readonly").objectStore("tracks").getAll();
      result.onsuccess = () => resolve((result.result as Array<{ fileName: string }>).map((track) => track.fileName));
    });
    db.close();
    return names;
  });
  expect(legacyNames).toContain("legacy-song.wav");
});
