import { describe, expect, it } from "vitest";
import { fillKeepAliveSignal } from "./keepAwake";

describe("background audio keepalive", () => {
  it("uses a tiny non-zero signal so Chromium does not replace it with a silent sink", () => {
    const channel = new Float32Array(128);

    fillKeepAliveSignal(channel);

    expect(channel.every((sample) => sample > 0)).toBe(true);
    expect(channel[0]).toBeCloseTo(0.0003);
  });
});
