/**
 * ONNX model loader with IndexedDB caching.
 *
 * Downloads the HTDemucs ONNX model, caches it in IndexedDB, and provides
 * the raw ArrayBuffer for worker-based inference.  No InferenceSession is
 * created on the main thread — that only happens inside the Web Worker.
 */

// Model served from API data directory
const DEFAULT_MODEL_URL = "/api/model/htdemucs.onnx";
const IDB_DB_NAME = "demucs-web";
const IDB_STORE_NAME = "models";
const IDB_MODEL_KEY = "htdemucs_v2_fp32";

export interface ModelLoadProgress {
  stage: "download" | "cache-check" | "init";
  progress: number; // 0-1
  message: string;
}

/** Open (or create) the IndexedDB database for model caching. */
let databasePromise: Promise<IDBDatabase> | null = null;
let preloadPromise: Promise<void> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(IDB_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
        db.createObjectStore(IDB_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      databasePromise = null;
      reject(request.error);
    };
  });
  return databasePromise;
}

/** Try to load the model from IndexedDB cache. */
async function loadFromCache(): Promise<ArrayBuffer | null> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE_NAME, "readonly");
      const store = tx.objectStore(IDB_STORE_NAME);
      const request = store.get(IDB_MODEL_KEY);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

/** Save the model to IndexedDB cache. */
async function saveToCache(data: ArrayBuffer): Promise<void> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE_NAME, "readwrite");
      const store = tx.objectStore(IDB_STORE_NAME);
      const request = store.put(data, IDB_MODEL_KEY);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  } catch {
    // Cache failure is non-fatal
  }
}

/** Download the model with progress reporting. */
async function downloadModel(
  url: string,
  onProgress?: (progress: ModelLoadProgress) => void,
): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download model: ${response.status} ${response.statusText}`);
  }

  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (!response.body || contentLength === 0) {
    // No streaming progress available, just get the whole thing
    onProgress?.({
      stage: "download",
      progress: 0,
      message: "Downloading model...",
    });
    const buffer = await response.arrayBuffer();
    onProgress?.({ stage: "download", progress: 1, message: "Download complete" });
    return buffer;
  }

  const reader = response.body.getReader();
  const buffer = new ArrayBuffer(contentLength);
  const bytes = new Uint8Array(buffer);
  let received = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (received + value.byteLength > bytes.byteLength) {
      throw new Error("Model download exceeded its declared size");
    }
    bytes.set(value, received);
    received += value.byteLength;
    const progress = contentLength > 0 ? received / contentLength : 0;
    const mb = (received / (1024 * 1024)).toFixed(1);
    const totalMb = (contentLength / (1024 * 1024)).toFixed(1);
    onProgress?.({
      stage: "download",
      progress,
      message: `Downloading model: ${mb} / ${totalMb} MB`,
    });
  }

  if (received !== contentLength) {
    throw new Error(`Incomplete model download: received ${received} of ${contentLength} bytes`);
  }
  return buffer;
}

/**
 * Ensure the model data is downloaded and cached in IndexedDB.
 * Does NOT create an InferenceSession — that happens in the worker.
 *
 * Resolves after the model is cached. It deliberately does not resolve with the
 * raw model buffer: a settled module-level Promise would retain that large buffer
 * for the lifetime of the Splitboy tab.
 */
export async function preloadModel(
  modelUrl: string = DEFAULT_MODEL_URL,
  onProgress?: (progress: ModelLoadProgress) => void,
): Promise<void> {
  if (preloadPromise) {
    onProgress?.({ stage: "cache-check", progress: 0, message: "Preparing cached model…" });
    await preloadPromise;
    onProgress?.({ stage: "download", progress: 1, message: "Model ready" });
    return;
  }

  preloadPromise = loadModel(modelUrl, onProgress)
    .then(() => undefined)
    .catch((error) => {
      preloadPromise = null;
      throw error;
    });
  return preloadPromise;
}

async function loadModel(
  modelUrl: string,
  onProgress?: (progress: ModelLoadProgress) => void,
): Promise<void> {
  onProgress?.({
    stage: "cache-check",
    progress: 0,
    message: "Checking model cache...",
  });

  let modelData = await loadFromCache();

  if (!modelData) {
    modelData = await downloadModel(modelUrl, onProgress);
    await saveToCache(modelData);
  } else {
    onProgress?.({
      stage: "download",
      progress: 1,
      message: "Loaded from cache",
    });
  }
}

/**
 * Load the model data from cache (must have been preloaded).
 * Falls back to network fetch if cache is empty.
 */
export async function getModelData(modelUrl: string = DEFAULT_MODEL_URL): Promise<ArrayBuffer> {
  const cached = await loadFromCache();
  if (cached) return cached;
  const response = await fetch(modelUrl);
  if (!response.ok) {
    throw new Error(`Failed to download model: ${response.status} ${response.statusText}`);
  }
  return response.arrayBuffer();
}
