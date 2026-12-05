import type { StemMode, TrackRecord } from "./db";

interface AndroidStateBridge {
  updateSnapshot(payload: string): void;
  beginProcessing(fileName: string): void;
  endProcessing(): void;
}

interface AndroidDownloadBridge {
  beginDownload(fileName: string, mimeType: string, expectedBytes: number): boolean;
  writeDownloadChunk(base64: string): boolean;
  finishDownload(): boolean;
  failDownload(message: string): void;
}

declare global {
  interface Window {
    SplitboyAndroid?: AndroidStateBridge;
    SplitboyDownloads?: AndroidDownloadBridge;
  }
}

export interface StartOptions {
  native: boolean;
  stemMode?: StemMode;
}

export function parseStartOptions(search: string): StartOptions {
  const params = new URLSearchParams(search);
  const stems = params.get("stems");
  return {
    native: params.get("native") === "1",
    stemMode: stems === "2" || stems === "4" ? stems : undefined,
  };
}

export interface AndroidSnapshotInput {
  modelStatus: "loading" | "ready" | "error";
  processing: boolean;
  online: boolean;
  queueCount: number;
  tracks: TrackRecord[];
  error: string | null;
  currentFile: string | null;
  progress: { progress: number; message: string } | null;
}

export function createAndroidSnapshot(input: AndroidSnapshotInput) {
  return {
    modelStatus: input.modelStatus,
    processing: input.processing,
    online: input.online,
    queueCount: input.queueCount,
    totalCount: input.tracks.length,
    currentFile: input.currentFile,
    progressMessage: input.progress?.message ?? null,
    progressPercent: Math.round(Math.max(0, Math.min(1, input.progress?.progress ?? 0)) * 100),
    recent: input.tracks.slice(0, 10).map((track) => ({
      fileName: track.fileName,
      duration: track.duration,
      stemMode: track.stemMode,
    })),
    error: input.error,
    updatedAt: Date.now(),
  };
}

export function updateAndroidSnapshot(input: AndroidSnapshotInput) {
  const bridge = window.SplitboyAndroid;
  if (!bridge) return;
  bridge.updateSnapshot(JSON.stringify(createAndroidSnapshot(input)));
}

export function beginAndroidProcessing(fileName: string) {
  window.SplitboyAndroid?.beginProcessing(fileName);
}

export function endAndroidProcessing() {
  window.SplitboyAndroid?.endProcessing();
}

/** Streams a browser-local Blob to Android in bounded chunks. Returns false in normal browsers. */
export async function saveBlobWithAndroid(blob: Blob, fileName: string): Promise<boolean> {
  const bridge = window.SplitboyDownloads;
  if (!bridge) return false;
  try {
    if (!bridge.beginDownload(fileName, blob.type || "application/octet-stream", blob.size)) {
      throw new Error("Android could not create the download");
    }
    const chunkSize = 256 * 1024;
    for (let offset = 0; offset < blob.size; offset += chunkSize) {
      const dataUrl = await readAsDataUrl(blob.slice(offset, offset + chunkSize));
      const base64 = dataUrl.substring(dataUrl.indexOf(",") + 1);
      if (!bridge.writeDownloadChunk(base64)) throw new Error("Android could not write the download");
    }
    if (!bridge.finishDownload()) throw new Error("Android could not finish the download");
    return true;
  } catch (error) {
    bridge.failDownload(error instanceof Error ? error.message : String(error));
    throw error;
  }
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read download data"));
    reader.readAsDataURL(blob);
  });
}
