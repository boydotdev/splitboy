import {
  canPrepareVocalsAudio,
  prepareVocalsAudio,
  WHISPER_SAMPLE_RATE,
  type PreparedVocalsAudio,
} from "./audioPreparation";
import { mergeTranscriptSegments, type TranscriptSegment } from "./lyrics";
import type {
  TranscriptionWorkerInMessage,
  TranscriptionWorkerOutMessage,
  TranscriptionWorkerReadyMessage,
} from "./transcribeWorker";
import type {
  KaraokeModelIdentity,
  KaraokeTranscript,
  KaraokeTranscriptionDevice,
  KaraokeTranscriptionErrorCode,
  KaraokeTranscriptionProgress,
} from "./types";

export const KARAOKE_MODEL_ID = "onnx-community/whisper-tiny_timestamped";
export const KARAOKE_MODEL_REVISION = "517244293732ee2d58139af5814231b7e6830a0d";
export const TRANSCRIPTION_SEGMENT_SECONDS = 120;
export const TRANSCRIPTION_SEGMENT_OVERLAP_SECONDS = 5;

export interface TranscribeVocalsOptions {
  language?: string | null;
  onProgress?: (progress: KaraokeTranscriptionProgress) => void;
  signal?: AbortSignal;
}

interface PlannedSegment {
  index: number;
  start: number;
  end: number;
  startSample: number;
  endSample: number;
}

interface WorkerRunResult {
  identity: KaraokeModelIdentity;
  segments: TranscriptSegment[];
}

class WorkerRunError extends Error {
  readonly phase: "runtime" | "model" | "download" | "transcription";
  readonly device?: KaraokeTranscriptionDevice;

  constructor(
    phase: WorkerRunError["phase"],
    message: string,
    device?: KaraokeTranscriptionDevice,
  ) {
    super(message);
    this.name = "WorkerRunError";
    this.phase = phase;
    this.device = device;
  }
}

export class KaraokeTranscriptionError extends Error {
  readonly code: KaraokeTranscriptionErrorCode;
  readonly detail: unknown;

  constructor(code: KaraokeTranscriptionErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = "KaraokeTranscriptionError";
    this.code = code;
    this.detail = detail;
  }
}

function clampProgress(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
}

function progressReporter(callback: TranscribeVocalsOptions["onProgress"]) {
  return (progress: KaraokeTranscriptionProgress): void => {
    try {
      callback?.({ ...progress, progress: clampProgress(progress.progress) });
    } catch (error) {
      console.warn("[karaoke] progress callback failed", error);
    }
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new KaraokeTranscriptionError("cancelled", "Lyrics transcription was cancelled.");
  }
}

function planSegments(audio: PreparedVocalsAudio): PlannedSegment[] {
  const stride = TRANSCRIPTION_SEGMENT_SECONDS - TRANSCRIPTION_SEGMENT_OVERLAP_SECONDS;
  const segments: PlannedSegment[] = [];
  for (let start = 0, index = 0; start < audio.duration; start += stride, index++) {
    const end = Math.min(audio.duration, start + TRANSCRIPTION_SEGMENT_SECONDS);
    segments.push({
      index,
      start,
      end,
      startSample: Math.max(0, Math.floor(start * WHISPER_SAMPLE_RATE)),
      endSample: Math.min(audio.samples.length, Math.ceil(end * WHISPER_SAMPLE_RATE)),
    });
    if (end >= audio.duration) break;
  }
  return segments;
}

function preferWebGpu(): boolean {
  const candidate = navigator as Navigator & {
    deviceMemory?: number;
    gpu?: unknown;
  };
  const coarsePointer = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  return Boolean(candidate.gpu) && !coarsePointer && (candidate.deviceMemory ?? 8) > 4;
}

function workerMessage(
  worker: Worker,
  message: TranscriptionWorkerInMessage,
  transfer?: Transferable[],
): void {
  worker.postMessage(message, transfer ?? []);
}

function runWorker(
  audio: PreparedVocalsAudio,
  planned: readonly PlannedSegment[],
  device: KaraokeTranscriptionDevice,
  language: string | null,
  report: ReturnType<typeof progressReporter>,
  signal?: AbortSignal,
): Promise<WorkerRunResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./transcribeWorker.ts", import.meta.url), {
      type: "module",
      name: "karaoke-transcription",
    });
    const completed: TranscriptSegment[] = [];
    let ready: TranscriptionWorkerReadyMessage | null = null;
    let cursor = 0;
    let settled = false;
    let disposeTimer: ReturnType<typeof setTimeout> | null = null;
    let greatestModelProgress = 0;

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      worker.onmessage = null;
      worker.onerror = null;
      if (disposeTimer !== null) clearTimeout(disposeTimer);
      worker.terminate();
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const finish = () => {
      if (settled || !ready) return;
      settled = true;
      const result: WorkerRunResult = {
        identity: {
          id: ready.modelId,
          revision: ready.revision,
          runtime: ready.runtime,
          device: ready.device,
        },
        segments: completed,
      };
      cleanup();
      resolve(result);
    };
    const requestDispose = () => {
      workerMessage(worker, { type: "dispose" });
      // A runtime teardown should not keep the UI waiting indefinitely.
      disposeTimer = setTimeout(finish, 5_000);
    };
    const sendNext = () => {
      if (cursor >= planned.length) {
        requestDispose();
        return;
      }
      const segment = planned[cursor]!;
      const segmentAudio = audio.samples.slice(segment.startSample, segment.endSample);
      workerMessage(worker, {
        type: "transcribe",
        segmentIndex: segment.index,
        audio: segmentAudio,
        offsetSeconds: segment.start,
        durationSeconds: segment.end - segment.start,
        language,
      }, [segmentAudio.buffer]);
    };
    function onAbort() {
      fail(new KaraokeTranscriptionError("cancelled", "Lyrics transcription was cancelled."));
    }

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    worker.onerror = (event) => {
      fail(new WorkerRunError("runtime", event.message || "The lyrics worker stopped unexpectedly.", device));
    };
    worker.onmessage = (event: MessageEvent<TranscriptionWorkerOutMessage>) => {
      if (settled) return;
      const message = event.data;
      if (message.type === "model-progress") {
        greatestModelProgress = Math.max(greatestModelProgress, message.progress);
        report({
          stage: "loading-model",
          progress: greatestModelProgress,
          message: message.totalBytes > 0
            ? `Downloading lyrics model · ${Math.round(message.loadedBytes / 1_000_000)} of ${Math.round(message.totalBytes / 1_000_000)} MB`
            : "Downloading lyrics model…",
          modelId: KARAOKE_MODEL_ID,
          device,
          loadedBytes: message.loadedBytes,
          totalBytes: message.totalBytes,
        });
      } else if (message.type === "ready") {
        ready = message;
        report({
          stage: "loading-model",
          progress: 1,
          message: "Lyrics model ready",
          modelId: KARAOKE_MODEL_ID,
          device: message.device,
        });
        report({
          stage: "transcribing",
          progress: 0,
          message: `Listening to section 1 of ${planned.length}`,
          modelId: KARAOKE_MODEL_ID,
          device: message.device,
        });
        sendNext();
      } else if (message.type === "segment-result") {
        const segment = planned[message.segmentIndex];
        if (!segment) {
          fail(new WorkerRunError("runtime", "The lyrics worker returned an unknown section.", device));
          return;
        }
        completed.push({ start: segment.start, end: segment.end, words: message.words });
        cursor += 1;
        report({
          stage: "transcribing",
          progress: cursor / planned.length,
          message: cursor < planned.length
            ? `Listening to section ${cursor + 1} of ${planned.length}`
            : "Finalizing timed lyrics…",
          modelId: KARAOKE_MODEL_ID,
          device,
        });
        sendNext();
      } else if (message.type === "error") {
        fail(new WorkerRunError(message.phase, message.message, message.device));
      } else if (message.type === "disposed") {
        finish();
      }
    };
    report({
      stage: "loading-model",
      progress: 0,
      message: "Loading the on-device lyrics model…",
      modelId: KARAOKE_MODEL_ID,
      device,
    });
    workerMessage(worker, {
      type: "init",
      modelId: KARAOKE_MODEL_ID,
      revision: KARAOKE_MODEL_REVISION,
      device,
    });
  });
}

function actionableWorkerError(error: WorkerRunError): KaraokeTranscriptionError {
  if (error.phase === "download") {
    return new KaraokeTranscriptionError(
      "download",
      "The lyrics model could not be downloaded. Reconnect, make sure browser storage is available, and try again.",
      error,
    );
  }
  if (error.phase === "model") {
    return new KaraokeTranscriptionError(
      "model",
      "The on-device lyrics model could not start. Close other audio-heavy tabs, then try again.",
      error,
    );
  }
  if (error.phase === "transcription") {
    return new KaraokeTranscriptionError(
      "transcription",
      "The lyrics model could not transcribe this vocal track. Try a clearer vocals stem or a different language.",
      error,
    );
  }
  return new KaraokeTranscriptionError(
    "runtime",
    "The local lyrics worker stopped unexpectedly. Keep this tab active and try again.",
    error,
  );
}

/**
 * Transcribe an isolated vocals Blob entirely in-browser.
 *
 * Call this only after Demucs separation has finished. The model lives in a
 * short-lived module worker and is disposed/terminated before this resolves.
 */
export async function transcribeVocals(
  vocals: Blob,
  options: TranscribeVocalsOptions = {},
): Promise<KaraokeTranscript> {
  const report = progressReporter(options.onProgress);
  throwIfAborted(options.signal);
  if (
    typeof Worker === "undefined"
    || typeof WebAssembly === "undefined"
    || !canPrepareVocalsAudio()
  ) {
    throw new KaraokeTranscriptionError(
      "unsupported",
      "This browser cannot run the local lyrics model. Use a current version of Chrome, Edge, Firefox, or Safari.",
    );
  }
  report({
    stage: "preparing-audio",
    progress: 0,
    message: "Preparing vocals on this device…",
    modelId: KARAOKE_MODEL_ID,
  });

  let prepared: PreparedVocalsAudio;
  try {
    prepared = await prepareVocalsAudio(vocals, options.signal);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new KaraokeTranscriptionError("cancelled", "Lyrics transcription was cancelled.", error);
    }
    throw new KaraokeTranscriptionError(
      "runtime",
      "The vocals stem could not be decoded on this device. Recreate the split or choose another saved vocals stem.",
      error,
    );
  }
  throwIfAborted(options.signal);
  report({
    stage: "preparing-audio",
    progress: 1,
    message: "Vocals ready for local transcription",
    modelId: KARAOKE_MODEL_ID,
  });

  const planned = planSegments(prepared);
  const language = options.language?.trim() || null;
  const firstDevice: KaraokeTranscriptionDevice = preferWebGpu() ? "webgpu" : "wasm";
  let run: WorkerRunResult;
  try {
    run = await runWorker(prepared, planned, firstDevice, language, report, options.signal);
  } catch (error) {
    throwIfAborted(options.signal);
    if (error instanceof KaraokeTranscriptionError) throw error;
    if (error instanceof WorkerRunError && firstDevice === "webgpu" && error.phase !== "download") {
      report({
        stage: "loading-model",
        progress: 0,
        message: "Using compatibility mode for lyrics…",
        modelId: KARAOKE_MODEL_ID,
        device: "wasm",
      });
      try {
        run = await runWorker(prepared, planned, "wasm", language, report, options.signal);
      } catch (fallbackError) {
        throwIfAborted(options.signal);
        if (fallbackError instanceof KaraokeTranscriptionError) throw fallbackError;
        if (fallbackError instanceof WorkerRunError) throw actionableWorkerError(fallbackError);
        throw new KaraokeTranscriptionError("runtime", "The local lyrics worker could not start.", fallbackError);
      }
    } else if (error instanceof WorkerRunError) {
      throw actionableWorkerError(error);
    } else {
      throw new KaraokeTranscriptionError("runtime", "The local lyrics worker could not start.", error);
    }
  }

  const words = mergeTranscriptSegments(run.segments);
  if (words.length === 0) {
    throw new KaraokeTranscriptionError(
      "transcription",
      "No timed lyrics were found. Try a clearer vocals stem or choose the song's language before retrying.",
    );
  }
  const transcript: KaraokeTranscript = {
    words,
    model: run.identity,
    language,
    createdAt: Date.now(),
    offsetMs: 0,
  };
  report({
    stage: "complete",
    progress: 1,
    message: "Timed lyrics ready",
    modelId: KARAOKE_MODEL_ID,
    device: run.identity.device,
  });
  return transcript;
}

export type {
  KaraokeLine,
  KaraokeModelIdentity,
  KaraokeTranscript,
  KaraokeTranscriptionProgress,
  KaraokeWord,
} from "./types";
export { groupWords, normalizeWordTimestamps, normalizeSyncOffsetMs } from "./lyrics";
