/**
 * Web Worker for running Demucs ONNX inference off the main thread.
 *
 * Receives audio chunks from the main thread, runs inference via onnxruntime-web,
 * and posts results back with progress updates.
 */

import * as ort from "onnxruntime-web";

// Point ORT to the unhashed WASM files in public/ — Vite's content hashing
// breaks ORT's runtime fetch of WASM binaries.
ort.env.wasm.wasmPaths = "/";
ort.env.wasm.numThreads = Math.max(1, Math.min(navigator.hardwareConcurrency ?? 4, 8));

// Message types from main thread to worker
export interface WorkerInitMessage {
  type: "init";
  modelData: ArrayBuffer;
}

export interface WorkerProcessMessage {
  type: "process";
  /** Chunk index (for ordering) */
  chunkIndex: number;
  /** Total number of chunks (for progress) */
  totalChunks: number;
  /** Float32Array of shape [1, 2, segmentLength] - flattened */
  inputData: Float32Array;
  /** Number of samples in the input */
  samples: number;
}

export interface WorkerPingMessage {
  type: "ping";
}

export type WorkerInMessage = WorkerInitMessage | WorkerProcessMessage | WorkerPingMessage;

// Message types from worker to main thread
export interface WorkerReadyMessage {
  type: "ready";
}

export interface WorkerProgressMessage {
  type: "progress";
  chunkIndex: number;
  totalChunks: number;
  stage: "start" | "end";
}

export interface WorkerResultMessage {
  type: "result";
  chunkIndex: number;
  /** Float32Array of model output */
  outputData: Float32Array;
}

export interface WorkerErrorMessage {
  type: "error";
  message: string;
}

export interface WorkerPongMessage {
  type: "pong";
}

export type WorkerOutMessage =
  | WorkerReadyMessage
  | WorkerProgressMessage
  | WorkerResultMessage
  | WorkerErrorMessage
  | WorkerPongMessage;

let session: ort.InferenceSession | null = null;

async function handleInit(msg: WorkerInitMessage) {
  try {
    console.log(`[worker] init: wasm, modelSize=${(msg.modelData.byteLength / 1e6).toFixed(1)}MB, threads=${ort.env.wasm.numThreads}`);
    const t0 = performance.now();

    // Always use WASM in workers — WebGPU in worker contexts hangs silently
    session = await ort.InferenceSession.create(msg.modelData, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    });

    console.log(`[worker] session created in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
    const response: WorkerReadyMessage = { type: "ready" };
    self.postMessage(response);
  } catch (err) {
    console.warn("[worker] init failed:", err);
    const response: WorkerErrorMessage = {
      type: "error",
      message: `Failed to initialize model: ${err}`,
    };
    self.postMessage(response);
  }
}

async function handleProcess(msg: WorkerProcessMessage) {
  if (!session) {
    const response: WorkerErrorMessage = {
      type: "error",
      message: "Model not initialized",
    };
    self.postMessage(response);
    return;
  }

  try {
    // Signal start
    const startMsg: WorkerProgressMessage = {
      type: "progress",
      chunkIndex: msg.chunkIndex,
      totalChunks: msg.totalChunks,
      stage: "start",
    };
    self.postMessage(startMsg);

    // Create input tensor: [1, 2, samples]
    const inputTensor = new ort.Tensor("float32", msg.inputData, [1, 2, msg.samples]);

    // Run inference
    console.log(`[worker] chunk ${msg.chunkIndex + 1}/${msg.totalChunks}: ${msg.samples} samples, running...`);
    const t0 = performance.now();
    const results = await session.run({ mix: inputTensor });
    console.log(`[worker] chunk ${msg.chunkIndex + 1}/${msg.totalChunks}: done in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
    const output = results["sources"];
    if (!output) {
      throw new Error("Model did not produce 'sources' output");
    }

    // Signal end with result
    const endMsg: WorkerProgressMessage = {
      type: "progress",
      chunkIndex: msg.chunkIndex,
      totalChunks: msg.totalChunks,
      stage: "end",
    };
    self.postMessage(endMsg);

    const resultMsg: WorkerResultMessage = {
      type: "result",
      chunkIndex: msg.chunkIndex,
      outputData: output.data as Float32Array,
    };
    // Transfer ownership instead of cloning ~11 MB for every chunk.
    self.postMessage(resultMsg, { transfer: [resultMsg.outputData.buffer] });
  } catch (err) {
    const response: WorkerErrorMessage = {
      type: "error",
      message: `Inference error on chunk ${msg.chunkIndex}: ${err}`,
    };
    self.postMessage(response);
  }
}

self.onmessage = async (event: MessageEvent<WorkerInMessage>) => {
  const msg = event.data;
  switch (msg.type) {
    case "ping": {
      const pong: WorkerPongMessage = { type: "pong" };
      self.postMessage(pong);
      break;
    }
    case "init":
      await handleInit(msg);
      break;
    case "process":
      await handleProcess(msg);
      break;
  }
};
