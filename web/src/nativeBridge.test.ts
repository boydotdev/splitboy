import { describe, expect, it } from "vitest";
import { createAndroidSnapshot, parseStartOptions } from "./nativeBridge";

describe("parseStartOptions", () => {
  it("recognizes Android quick actions", () => {
    expect(parseStartOptions("?native=1&stems=4")).toEqual({ native: true, stemMode: "4" });
    expect(parseStartOptions("?native=1&stems=2")).toEqual({ native: true, stemMode: "2" });
  });

  it("reports bounded native processing progress", () => {
    const payload = createAndroidSnapshot({
      modelStatus: "ready",
      processing: true,
      online: true,
      queueCount: 1,
      tracks: [],
      error: null,
      currentFile: "Song.wav",
      progress: { progress: 1.2, message: "Saving stems" },
    });

    expect(payload).toMatchObject({
      processing: true,
      currentFile: "Song.wav",
      progressMessage: "Saving stems",
      progressPercent: 100,
    });
  });

  it("ignores invalid or ordinary browser options", () => {
    expect(parseStartOptions("?stems=all")).toEqual({ native: false, stemMode: undefined });
    expect(parseStartOptions("")).toEqual({ native: false, stemMode: undefined });
  });
});
