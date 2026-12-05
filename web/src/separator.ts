/** Browser separation pipeline with resumable, constant-per-chunk inference. */

import {
  computePeaks,
  decodeAudioFile,
  encodeWavChunked,
  extractStem,
  normalizeAudio,
  STEM_NAMES_4,
  type DecodedAudio,
} from "./audio";
import {
  addChunkToBlend,
  createBlendAccumulator,
  createChunkInput,
  createChunks,
  DEFAULT_CHUNK_CONFIG,
  finishBlend,
  type ChunkConfig,
  type ChunkInfo,
} from "./chunker";
import {
  createJob,
  deleteJob,
  deleteTrack,
  getCompletedChunkIndices,
  loadChunkResult,
  saveChunkResult,
  saveStemBlob,
  saveTrack,
  updateTrack,
  type StemMode,
  type TrackRecord,
} from "./db";
import { getModelData, preloadModel, type ModelLoadProgress } from "./model";
import type { WorkerInMessage, WorkerOutMessage } from "./worker";

export type SeparationStage =
  | "idle"
  | "loading-model"
  | "decoding"
  | "processing"
  | "saving"
  | "done"
  | "error";

export interface SeparationProgress {
  stage: SeparationStage;
  progress: number;
  message: string;
}

class WorkerSuspendedError extends Error {
  constructor() {
    super("Worker suspended");
    this.name = "WorkerSuspendedError";
  }
}

const WATCHDOG_TIMEOUT_MS = 45_000;

export async function separateAndSave(
  file: File,
  stemMode: StemMode,
  modelUrl: string,
  onProgress: (progress: SeparationProgress) => void,
  config: ChunkConfig = DEFAULT_CHUNK_CONFIG,
  resumeJobId?: number,
  sourceKey?: string,
): Promise<TrackRecord> {
  onProgress({ stage: "loading-model", progress: 0, message: "Loading model…" });

  await preloadModel(modelUrl, (p: ModelLoadProgress) => {
    onProgress({
      stage: "loading-model",
      progress: p.progress * 0.3,
      message: p.message,
    });
  });
  onProgress({ stage: "loading-model", progress: 0.35, message: "Model ready" });

  onProgress({ stage: "decoding", progress: 0.35, message: "Decoding audio…" });
  let decoded: DecodedAudio;
  try {
    decoded = await decodeAudioFile(file);
  } catch (err) {
    throw new Error(`Failed to decode audio: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!Number.isFinite(decoded.duration) || decoded.duration <= 0) {
    throw new Error("The audio file is empty or has an invalid duration.");
  }
  if (decoded.duration > 900) {
    throw new Error(
      `Track is ${Math.ceil(decoded.duration / 60)} minutes long. Please trim it to 15 minutes or less.`,
    );
  }

  const normalized = normalizeAudio(decoded);
  const duration = decoded.duration;
  decoded.data.length = 0;
  const chunks = createChunks(normalized.samples, config);

  onProgress({
    stage: "processing",
    progress: 0.4,
    message: "Initializing separation engine…",
  });

  // Store the Blob directly. IndexedDB can clone it without a second full-size
  // ArrayBuffer living on the JavaScript heap.
  const jobId =
    resumeJobId ??
    (await createJob({
      fileData: file,
      fileName: file.name,
      stemMode,
      totalChunks: chunks.length,
      createdAt: Date.now(),
      sourceKey,
    }));

  await runInferenceWithRecovery(
    jobId,
    modelUrl,
    chunks,
    normalized.data,
    normalized.samples,
    (chunkIndex, totalChunks, stage) => {
      const completed = stage === "end" ? chunkIndex + 1 : chunkIndex;
      onProgress({
        stage: "processing",
        progress: 0.4 + (completed / totalChunks) * 0.4,
        message: `Separating sources · ${Math.min(completed + (stage === "start" ? 1 : 0), totalChunks)} of ${totalChunks}`,
      });
    },
  );

  // Blend one checkpoint at a time. Previously every ~11 MB model result was
  // loaded together, making long tracks require gigabytes of extra heap.
  const accumulator = createBlendAccumulator(
    normalized.samples,
    stemMode === "2" ? [[3], [0, 1, 2]] : undefined,
  );
  for (let i = 0; i < chunks.length; i++) {
    onProgress({
      stage: "saving",
      progress: 0.8 + (i / chunks.length) * 0.1,
      message: "Blending segments…",
    });
    const result = await loadChunkResult(jobId, i);
    if (!result) throw new Error(`Missing separation checkpoint ${i + 1}`);
    addChunkToBlend(accumulator, result, chunks[i]!, config);
  }
  const blended = finishBlend(accumulator);

  const createdAt = Date.now();
  const peaks: Record<string, number[]> = {};
  const stemNames: string[] = [];
  const trackId = await saveTrack({
    fileName: file.name,
    duration,
    sampleRate: 44100,
    stemMode,
    createdAt,
    peaks: {},
    stemNames: [],
    sourceKey,
  });

  try {
    if (stemMode === "4") {
      for (let i = 0; i < STEM_NAMES_4.length; i++) {
        const name = STEM_NAMES_4[i]!;
        onProgress({
          stage: "saving",
          progress: 0.9 + (i / STEM_NAMES_4.length) * 0.09,
          message: `Encoding ${name}…`,
        });
        const channels = extractStem(
          blended,
          i,
          normalized.samples,
          normalized.refMean,
          normalized.refStd,
        );
        peaks[name] = computePeaks(channels);
        await saveStemBlob(trackId, name, encodeWavChunked(channels));
        stemNames.push(name);
      }
    } else {
      onProgress({ stage: "saving", progress: 0.91, message: "Encoding vocals…" });
      const vocals = extractStem(
        blended,
        0,
        normalized.samples,
        normalized.refMean,
        normalized.refStd,
      );
      peaks.vocals = computePeaks(vocals);
      await saveStemBlob(trackId, "vocals", encodeWavChunked(vocals));
      stemNames.push("vocals");

      onProgress({ stage: "saving", progress: 0.95, message: "Encoding instrumental…" });
      const instrumental = extractStem(
        blended,
        1,
        normalized.samples,
        normalized.refMean * 3,
        normalized.refStd,
      );
      peaks.instrumental = computePeaks(instrumental);
      await saveStemBlob(trackId, "instrumental", encodeWavChunked(instrumental));
      stemNames.push("instrumental");
    }

    const track: TrackRecord = {
      id: trackId,
      fileName: file.name,
      duration,
      sampleRate: 44100,
      stemMode,
      createdAt,
      peaks,
      stemNames,
      sourceKey,
    };
    await updateTrack(track);
    await deleteJob(jobId);
    onProgress({ stage: "done", progress: 1, message: "Complete" });
    return track;
  } catch (err) {
    await deleteTrack({
      id: trackId,
      fileName: file.name,
      duration,
      sampleRate: 44100,
      stemMode,
      createdAt,
      peaks,
      stemNames,
      sourceKey,
    }).catch(() => undefined);
    throw err;
  }
}

async function runInferenceWithRecovery(
  jobId: number,
  modelUrl: string,
  chunks: ChunkInfo[],
  normalizedAudio: Float32Array,
  totalSamples: number,
  onChunkProgress: (index: number, total: number, stage: "start" | "end") => void,
): Promise<void> {
  for (;;) {
    const completed = await getCompletedChunkIndices(jobId, chunks.length);
    if (completed.size === chunks.length) return;
    for (const index of completed) onChunkProgress(index, chunks.length, "end");

    const modelData = await getModelData(modelUrl);
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    try {
      await runWorkerInference(
        worker,
        modelData,
        chunks,
        normalizedAudio,
        totalSamples,
        jobId,
        completed,
        onChunkProgress,
      );
      worker.terminate();
      return;
    } catch (err) {
      worker.terminate();
      if (err instanceof WorkerSuspendedError) {
        console.warn("[separator] Worker suspended; resuming from checkpoints");
        continue;
      }
      throw err;
    }
  }
}

function runWorkerInference(
  worker: Worker,
  modelData: ArrayBuffer,
  chunks: ChunkInfo[],
  normalizedAudio: Float32Array,
  totalSamples: number,
  jobId: number,
  alreadyDone: Set<number>,
  onChunkProgress: (index: number, total: number, stage: "start" | "end") => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const remainingIndices = chunks.map((_, i) => i).filter((i) => !alreadyDone.has(i));
    let sendCursor = 0;
    let settled = false;
    let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
    let lastMessageTime = Date.now();

    function clearWatchdog() {
      if (watchdogTimer !== null) clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }

    function cleanup() {
      settled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      worker.onmessage = null;
      worker.onerror = null;
      clearWatchdog();
    }

    function fail(err: unknown) {
      if (settled) return;
      cleanup();
      reject(err);
    }

    function startWatchdog() {
      clearWatchdog();
      const remaining = WATCHDOG_TIMEOUT_MS - (Date.now() - lastMessageTime);
      if (remaining <= 0) {
        fail(new WorkerSuspendedError());
        return;
      }
      watchdogTimer = setTimeout(() => fail(new WorkerSuspendedError()), remaining);
      worker.postMessage({ type: "ping" } satisfies WorkerInMessage);
    }

    function onVisibilityChange() {
      if (settled) return;
      if (document.visibilityState === "visible") {
        // Hidden pages can legitimately be suspended for longer than the watchdog interval.
        // Give the restored worker a fresh response window instead of failing it immediately.
        lastMessageTime = Date.now();
        startWatchdog();
      } else {
        clearWatchdog();
      }
    }
    document.addEventListener("visibilitychange", onVisibilityChange);

    function sendNextChunk() {
      if (sendCursor >= remainingIndices.length) {
        cleanup();
        resolve();
        return;
      }
      const chunkIndex = remainingIndices[sendCursor++]!;
      const chunk = chunks[chunkIndex]!;
      const inputData = createChunkInput(normalizedAudio, totalSamples, chunk);
      const message: WorkerInMessage = {
        type: "process",
        chunkIndex,
        totalChunks: chunks.length,
        inputData,
        samples: chunk.segmentLength,
      };
      worker.postMessage(message, [inputData.buffer]);
    }

    worker.onmessage = async (event: MessageEvent<WorkerOutMessage>) => {
      if (settled) return;
      lastMessageTime = Date.now();
      clearWatchdog();
      const message = event.data;

      if (message.type === "ready") {
        sendNextChunk();
      } else if (message.type === "progress") {
        onChunkProgress(message.chunkIndex, message.totalChunks, message.stage);
      } else if (message.type === "result") {
        try {
          // Await durability before releasing the only main-thread reference or
          // starting the next expensive inference.
          await saveChunkResult(jobId, message.chunkIndex, message.outputData);
          sendNextChunk();
        } catch (err) {
          fail(new Error(`Could not checkpoint chunk ${message.chunkIndex + 1}: ${String(err)}`));
        }
      } else if (message.type === "error") {
        fail(new Error(message.message));
      }
    };

    worker.onerror = (event) => fail(new Error(`Worker error: ${event.message}`));
    const initMessage: WorkerInMessage = { type: "init", modelData };
    worker.postMessage(initMessage, [modelData]);
  });
}
