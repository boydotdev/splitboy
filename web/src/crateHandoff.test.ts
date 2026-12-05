import { describe, expect, it } from "vitest";
import { parseCrateHandoff, youtubeVideoId } from "./crateHandoff";

describe("Crate Boy handoff", () => {
  it("creates a stable identity across YouTube URL formats", () => {
    expect(youtubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12")).toBe("dQw4w9WgXcQ");
    expect(youtubeVideoId("https://youtu.be/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    expect(youtubeVideoId("https://m.youtube.com/live/dQw4w9WgXcQ?feature=share")).toBe("dQw4w9WgXcQ");
  });

  it("accepts only an explicit Crate Boy handoff", () => {
    const search = `?source=crate-boy&stems=4&youtube=${encodeURIComponent("https://youtube.com/watch?v=dQw4w9WgXcQ")}`;
    expect(parseCrateHandoff(search)).toEqual({
      youtubeUrl: "https://youtube.com/watch?v=dQw4w9WgXcQ",
      sourceKey: "youtube:dQw4w9WgXcQ:4",
      legacySourceKey: "youtube:dQw4w9WgXcQ",
      stemMode: "4",
    });
    expect(parseCrateHandoff("?youtube=https://example.com/audio")).toBeNull();
  });

  it("defaults older Crate Boy links to two stems", () => {
    const handoff = parseCrateHandoff(`?source=crate-boy&youtube=${encodeURIComponent("https://youtu.be/dQw4w9WgXcQ")}`);
    expect(handoff?.stemMode).toBe("2");
    expect(handoff?.sourceKey).toBe("youtube:dQw4w9WgXcQ:2");
  });
});
