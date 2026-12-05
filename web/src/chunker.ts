/**
 * Chunk planning and overlap-add for browser Demucs inference.
 *
 * Plans contain metadata only. A single model input is materialized just before
 * inference, keeping memory use constant as track duration grows.
 */

const SAMPLE_RATE = 44100;
const NUM_SOURCES = 4;
const NUM_CHANNELS = 2;

export interface ChunkConfig {
  segment: number;
  overlap: number;
  transitionPower: number;
}

export const DEFAULT_CHUNK_CONFIG: ChunkConfig = {
  segment: 7.8, // htdemucs default: Fraction(39,5)
  overlap: 0.25,
  transitionPower: 1,
};

export interface ChunkInfo {
  /** Destination offset in the complete track. */
  offset: number;
  /** Number of real (unpadded) samples represented by this chunk. */
  length: number;
  /** Index where the real audio/output begins inside the model segment. */
  cropStart: number;
  segmentLength: number;
}

export interface BlendAccumulator {
  output: Float32Array;
  sumWeight: Float32Array;
  totalSamples: number;
  sourceGroups: readonly (readonly number[])[];
}

function validateConfig(config: ChunkConfig) {
  if (!Number.isFinite(config.segment) || config.segment <= 0) {
    throw new Error("Chunk segment must be greater than zero");
  }
  if (!Number.isFinite(config.overlap) || config.overlap < 0 || config.overlap >= 1) {
    throw new Error("Chunk overlap must be between 0 (inclusive) and 1 (exclusive)");
  }
  if (!Number.isFinite(config.transitionPower) || config.transitionPower < 1) {
    throw new Error("Chunk transition power must be at least one");
  }
}

function createBlendWeight(segmentLength: number, transitionPower: number): Float32Array {
  const weight = new Float32Array(segmentLength);
  const leftLength = Math.floor(segmentLength / 2);
  const rightLength = segmentLength - leftLength;
  const maxWeight = Math.max(leftLength, rightLength);

  for (let i = 0; i < leftLength; i++) weight[i] = i + 1;
  for (let i = 0; i < rightLength; i++) weight[leftLength + i] = rightLength - i;
  for (let i = 0; i < segmentLength; i++) {
    weight[i] = Math.pow(weight[i]! / maxWeight, transitionPower);
  }
  return weight;
}

/** Create lightweight chunk descriptors without allocating audio buffers. */
export function createChunks(
  totalSamples: number,
  config: ChunkConfig = DEFAULT_CHUNK_CONFIG,
): ChunkInfo[] {
  validateConfig(config);
  if (!Number.isInteger(totalSamples) || totalSamples <= 0) return [];

  const segmentLength = Math.round(config.segment * SAMPLE_RATE);
  const stride = Math.max(1, Math.round((1 - config.overlap) * segmentLength));
  const chunks: ChunkInfo[] = [];

  for (let offset = 0; offset < totalSamples; offset += stride) {
    const length = Math.min(segmentLength, totalSamples - offset);
    chunks.push({
      offset,
      length,
      cropStart: Math.floor((segmentLength - length) / 2),
      segmentLength,
    });
  }
  return chunks;
}

/**
 * Materialize one model input using Demucs TensorChunk.padded semantics:
 * borrow surrounding track context where possible, then zero-pad boundaries.
 */
export function createChunkInput(
  inputData: Float32Array,
  totalSamples: number,
  chunk: ChunkInfo,
): Float32Array {
  if (inputData.length !== totalSamples * NUM_CHANNELS) {
    throw new Error("Normalized audio does not match its declared sample count");
  }

  const input = new Float32Array(NUM_CHANNELS * chunk.segmentLength);
  const desiredStart = chunk.offset - chunk.cropStart;
  const sourceStart = Math.max(0, desiredStart);
  const sourceEnd = Math.min(totalSamples, desiredStart + chunk.segmentLength);
  const destinationStart = sourceStart - desiredStart;
  input.set(inputData.subarray(sourceStart, sourceEnd), destinationStart);
  input.set(
    inputData.subarray(totalSamples + sourceStart, totalSamples + sourceEnd),
    chunk.segmentLength + destinationStart,
  );
  return input;
}

export function createBlendAccumulator(
  totalSamples: number,
  sourceGroups: readonly (readonly number[])[] = [[0], [1], [2], [3]],
): BlendAccumulator {
  for (const group of sourceGroups) {
    if (group.length === 0 || group.some((source) => source < 0 || source >= NUM_SOURCES)) {
      throw new Error("Blend source groups must contain valid model source indices");
    }
  }
  return {
    output: new Float32Array(sourceGroups.length * NUM_CHANNELS * totalSamples),
    sumWeight: new Float32Array(totalSamples),
    totalSamples,
    sourceGroups,
  };
}

/** Add one model result, correctly cropping centered padding at the track tail. */
export function addChunkToBlend(
  accumulator: BlendAccumulator,
  result: Float32Array,
  chunk: ChunkInfo,
  config: ChunkConfig = DEFAULT_CHUNK_CONFIG,
): void {
  const { output, sumWeight, totalSamples, sourceGroups } = accumulator;
  const expectedLength = NUM_SOURCES * NUM_CHANNELS * chunk.segmentLength;
  if (result.length !== expectedLength) {
    throw new Error(`Unexpected model output size: ${result.length} (expected ${expectedLength})`);
  }

  const weight = createBlendWeight(chunk.segmentLength, config.transitionPower);
  for (let target = 0; target < sourceGroups.length; target++) {
    const sources = sourceGroups[target]!;
    for (let ch = 0; ch < NUM_CHANNELS; ch++) {
      const dstBase = (target * NUM_CHANNELS + ch) * totalSamples + chunk.offset;
      for (let i = 0; i < chunk.length; i++) {
        // Demucs center-trims the model result, then applies weight[:length].
        const w = weight[i]!;
        let sample = 0;
        for (const source of sources) {
          const srcBase = (source * NUM_CHANNELS + ch) * chunk.segmentLength + chunk.cropStart;
          sample += result[srcBase + i]!;
        }
        output[dstBase + i] = output[dstBase + i]! + w * sample;
      }
    }
  }

  for (let i = 0; i < chunk.length; i++) {
    sumWeight[chunk.offset + i] = sumWeight[chunk.offset + i]! + weight[i]!;
  }
}

/** Normalize the accumulated weighted sum in place and return its audio buffer. */
export function finishBlend(accumulator: BlendAccumulator): Float32Array {
  const { output, sumWeight, totalSamples, sourceGroups } = accumulator;
  for (let target = 0; target < sourceGroups.length; target++) {
    for (let ch = 0; ch < NUM_CHANNELS; ch++) {
      const base = (target * NUM_CHANNELS + ch) * totalSamples;
      for (let i = 0; i < totalSamples; i++) {
        const w = sumWeight[i]!;
        if (w > 0) output[base + i] = output[base + i]! / w;
      }
    }
  }
  return output;
}

/** Convenience helper retained for small inputs and focused tests. */
export function blendChunks(
  chunkResults: Float32Array[],
  chunks: ChunkInfo[],
  totalSamples: number,
  config: ChunkConfig = DEFAULT_CHUNK_CONFIG,
): Float32Array {
  if (chunkResults.length !== chunks.length) {
    throw new Error("Chunk result count does not match the chunk plan");
  }
  const accumulator = createBlendAccumulator(totalSamples);
  for (let i = 0; i < chunks.length; i++) {
    addChunkToBlend(accumulator, chunkResults[i]!, chunks[i]!, config);
  }
  return finishBlend(accumulator);
}
