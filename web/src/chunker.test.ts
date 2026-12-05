import { describe, expect, it } from "vitest";
import {
  blendChunks,
  createChunkInput,
  createChunks,
  type ChunkConfig,
} from "./chunker";

const config: ChunkConfig = {
  segment: 0.001, // 44 samples
  overlap: 0.25,
  transitionPower: 1,
};

describe("chunk planning", () => {
  it("keeps plans lightweight and centers a short tail", () => {
    const chunks = createChunks(50, config);
    expect(chunks).toEqual([
      { offset: 0, length: 44, cropStart: 0, segmentLength: 44 },
      { offset: 33, length: 17, cropStart: 13, segmentLength: 44 },
    ]);
    expect(chunks[0]).not.toHaveProperty("paddedInput");
  });

  it("places real tail audio at the same crop offset used for output", () => {
    const totalSamples = 10;
    const chunk = createChunks(totalSamples, config)[0]!;
    const audio = new Float32Array(totalSamples * 2);
    for (let i = 0; i < totalSamples; i++) {
      audio[i] = i + 1;
      audio[totalSamples + i] = 101 + i;
    }

    const input = createChunkInput(audio, totalSamples, chunk);
    expect(Array.from(input.slice(chunk.cropStart, chunk.cropStart + totalSamples))).toEqual(
      Array.from(audio.slice(0, totalSamples)),
    );
    expect(
      Array.from(
        input.slice(
          chunk.segmentLength + chunk.cropStart,
          chunk.segmentLength + chunk.cropStart + totalSamples,
        ),
      ),
    ).toEqual(Array.from(audio.slice(totalSamples)));
  });

  it("borrows earlier track context for a short trailing chunk", () => {
    const totalSamples = 50;
    const chunk = createChunks(totalSamples, config)[1]!;
    const audio = new Float32Array(totalSamples * 2);
    for (let i = 0; i < totalSamples; i++) audio[i] = i;

    const input = createChunkInput(audio, totalSamples, chunk);
    // Desired segment starts 13 samples before the chunk's output offset.
    expect(Array.from(input.slice(0, 30))).toEqual(
      Array.from({ length: 30 }, (_, i) => 20 + i),
    );
    // The centered output crop still begins at original sample 33.
    expect(input[chunk.cropStart]).toBe(33);
  });
});

describe("overlap-add", () => {
  it("crops centered padding instead of shifting the final output", () => {
    const totalSamples = 10;
    const chunk = createChunks(totalSamples, config)[0]!;
    const result = new Float32Array(4 * 2 * chunk.segmentLength);
    for (let source = 0; source < 4; source++) {
      for (let channel = 0; channel < 2; channel++) {
        const base = (source * 2 + channel) * chunk.segmentLength;
        for (let i = 0; i < chunk.segmentLength; i++) result[base + i] = i;
      }
    }

    const blended = blendChunks([result], [chunk], totalSamples, config);
    for (let i = 0; i < totalSamples; i++) {
      expect(blended[i]).toBeCloseTo(chunk.cropStart + i, 5);
    }
  });

  it("normalizes overlapping weights without changing a constant signal", () => {
    const totalSamples = 60;
    const chunks = createChunks(totalSamples, config);
    const results = chunks.map((chunk) => {
      const result = new Float32Array(4 * 2 * chunk.segmentLength);
      result.fill(0.75);
      return result;
    });

    const blended = blendChunks(results, chunks, totalSamples, config);
    for (const sample of blended) expect(sample).toBeCloseTo(0.75, 6);
  });
});
