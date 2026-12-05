import {
  env,
  pipeline,
  type AutomaticSpeechRecognitionPipeline,
} from "@huggingface/transformers";
import { normalizeWordTimestamps } from "./lyrics";
import type { KaraokeTranscriptionDevice, KaraokeWord } from "./types";

export interface TranscriptionWorkerInitMessage {
  type: "init";
  modelId: string;
  revision: string;
  device: KaraokeTranscriptionDevice;
}

export interface TranscriptionWorkerTranscribeMessage {
  type: "transcribe";
  segmentIndex: number;
  audio: Float32Array;
  offsetSeconds: number;
  durationSeconds: number;
  language: string | null;
}

export interface TranscriptionWorkerDisposeMessage {
  type: "dispose";
}

export type TranscriptionWorkerInMessage =
  | TranscriptionWorkerInitMessage
  | TranscriptionWorkerTranscribeMessage
  | TranscriptionWorkerDisposeMessage;

export interface TranscriptionWorkerModelProgressMessage {
  type: "model-progress";
  progress: number;
  loadedBytes: number;
  totalBytes: number;
  file?: string;
}

export interface TranscriptionWorkerReadyMessage {
  type: "ready";
  modelId: string;
  revision: string;
  runtime: string;
  device: KaraokeTranscriptionDevice;
}

export interface TranscriptionWorkerSegmentResultMessage {
  type: "segment-result";
  segmentIndex: number;
  words: KaraokeWord[];
  language: string | null;
}

export interface TranscriptionWorkerErrorMessage {
  type: "error";
  phase: "runtime" | "model" | "download" | "transcription";
  message: string;
  device?: KaraokeTranscriptionDevice;
}

export interface TranscriptionWorkerDisposedMessage {
  type: "disposed";
}

export type TranscriptionWorkerOutMessage =
  | TranscriptionWorkerModelProgressMessage
  | TranscriptionWorkerReadyMessage
  | TranscriptionWorkerSegmentResultMessage
  | TranscriptionWorkerErrorMessage
  | TranscriptionWorkerDisposedMessage;

let transcriber: AutomaticSpeechRecognitionPipeline | null = null;
let activeDevice: KaraokeTranscriptionDevice | undefined;
let busy = false;

function clampProgress(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
}

function post(message: TranscriptionWorkerOutMessage): void {
  self.postMessage(message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function looksLikeDownloadFailure(error: unknown): boolean {
  const message = errorMessage(error).toLocaleLowerCase();
  return !navigator.onLine
    || message.includes("fetch")
    || message.includes("network")
    || message.includes("download")
    || message.includes("failed to load")
    || /\b(404|408|429|5\d\d)\b/u.test(message);
}

async function webGpuAvailable(): Promise<boolean> {
  const candidate = navigator as Navigator & {
    gpu?: { requestAdapter: () => Promise<unknown | null> };
  };
  if (!candidate.gpu) return false;
  try {
    return (await candidate.gpu.requestAdapter()) !== null;
  } catch {
    return false;
  }
}

function configureRuntime(): void {
  env.allowLocalModels = false;
  env.allowRemoteModels = true;
  env.useBrowserCache = typeof caches !== "undefined";
  env.useWasmCache = typeof caches !== "undefined";
  const wasm = env.backends.onnx.wasm;
  if (wasm) {
    // ORT provides SIMD automatically. Threads require origin isolation, so
    // ordinary phone/Safari contexts stay on the universally safe single thread.
    wasm.numThreads = globalThis.crossOriginIsolated
      ? Math.max(1, Math.min(navigator.hardwareConcurrency ?? 2, 4))
      : 1;
  }
}

async function disposePipeline(): Promise<void> {
  const current = transcriber;
  transcriber = null;
  busy = false;
  if (current) await current.dispose();
}

async function handleInit(message: TranscriptionWorkerInitMessage): Promise<void> {
  activeDevice = message.device;
  try {
    if (typeof WebAssembly === "undefined") throw new Error("WebAssembly is unavailable");
    if (message.device === "webgpu" && !(await webGpuAvailable())) {
      throw new Error("WebGPU is unavailable in this worker");
    }
    configureRuntime();
    let greatestProgress = 0;
    transcriber = await pipeline("automatic-speech-recognition", message.modelId, {
      revision: message.revision,
      device: message.device,
      dtype: message.device === "webgpu"
        ? { encoder_model: "fp32", decoder_model_merged: "q4" }
        : "q8",
      progress_callback: (info) => {
        // Transformers.js emits both per-file and aggregate events. Only the
        // aggregate value is monotonic across tokenizer, encoder, and decoder.
        if (info.status !== "progress_total") return;
        greatestProgress = Math.max(greatestProgress, clampProgress(info.progress / 100));
        post({
          type: "model-progress",
          progress: greatestProgress,
          loadedBytes: Math.max(0, info.loaded),
          totalBytes: Math.max(0, info.total),
        });
      },
    });
    post({
      type: "ready",
      modelId: message.modelId,
      revision: message.revision,
      runtime: env.version,
      device: message.device,
    });
  } catch (error) {
    await disposePipeline().catch(() => undefined);
    post({
      type: "error",
      phase: looksLikeDownloadFailure(error) ? "download" : "model",
      message: errorMessage(error),
      device: message.device,
    });
  }
}

async function handleTranscribe(message: TranscriptionWorkerTranscribeMessage): Promise<void> {
  if (!transcriber) {
    post({ type: "error", phase: "model", message: "The lyrics model is not initialized.", device: activeDevice });
    return;
  }
  if (busy) {
    post({ type: "error", phase: "runtime", message: "The lyrics worker received overlapping work.", device: activeDevice });
    return;
  }
  busy = true;
  try {
    const result = await transcriber(message.audio, {
      return_timestamps: "word",
      chunk_length_s: 28,
      stride_length_s: 5,
      task: "transcribe",
      ...(message.language ? { language: message.language } : {}),
    });
    const words = normalizeWordTimestamps(result.chunks ?? [], {
      durationSeconds: message.offsetSeconds + message.durationSeconds,
      offsetSeconds: message.offsetSeconds,
    });
    post({
      type: "segment-result",
      segmentIndex: message.segmentIndex,
      words,
      language: message.language,
    });
  } catch (error) {
    post({
      type: "error",
      phase: "transcription",
      message: errorMessage(error),
      device: activeDevice,
    });
  } finally {
    busy = false;
  }
}

self.onmessage = (event: MessageEvent<TranscriptionWorkerInMessage>) => {
  const message = event.data;
  if (message.type === "init") {
    void handleInit(message);
  } else if (message.type === "transcribe") {
    void handleTranscribe(message);
  } else {
    void disposePipeline()
      .catch(() => undefined)
      .finally(() => post({ type: "disposed" }));
  }
};
