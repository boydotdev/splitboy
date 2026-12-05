import { describe, expect, it } from "vitest";
import { computePeaks, normalizeAudio } from "./audio";

describe("audio analysis", () => {
  it("shows anti-phase stereo content instead of cancelling the waveform", () => {
    const left = new Float32Array([1, 0.5, 0, -0.5]);
    const right = new Float32Array([-1, -0.5, 0, 0.5]);
    expect(computePeaks([left, right], 2)).toEqual([1, 0.5]);
  });

  it("normalizes stereo against the mono reference without allocating it", () => {
    const normalized = normalizeAudio({
      data: [new Float32Array([1, 3]), new Float32Array([1, 3])],
      sampleRate: 44100,
      channels: 2,
      duration: 2 / 44100,
    });
    expect(normalized.refMean).toBe(2);
    expect(normalized.refStd).toBe(1);
    expect(Array.from(normalized.data)).toEqual([-1, 1, -1, 1]);
  });
});
