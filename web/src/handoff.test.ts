import { afterEach, describe, expect, it, vi } from "vitest";
import { sendToChopboy } from "./handoff";

describe("Chop Boy handoff", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uploads stems and continues in the current tab so model memory is released", async () => {
    const assign = vi.fn();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ token: "handoff_token-477" }),
    );
    vi.stubGlobal("window", { location: { assign } });
    vi.stubGlobal("fetch", fetcher);

    await sendToChopboy([
      { name: "dusty-break-drums.wav", blob: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" }) },
    ]);

    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe("/api/handoff");
    expect(init?.method).toBe("POST");
    const form = init?.body as FormData;
    expect(form.get("meta")).toBe(JSON.stringify({ source: "splitboy", kind: "stems" }));
    const uploaded = form.get("files") as File;
    expect(uploaded.name).toBe("dusty-break-drums.wav");
    expect(uploaded.type).toBe("audio/wav");
    expect(uploaded.size).toBe(3);
    expect(assign).toHaveBeenCalledWith(
      "https://chop.boy.dev/?import=handoff_token-477",
    );
  });

  it("does nothing when there is no audio to send", async () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    await sendToChopboy([]);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
