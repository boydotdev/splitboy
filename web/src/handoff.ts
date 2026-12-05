// Cross-app handoff to Chop Boy via the splitboy-api /api/handoff courier.
// splitboy-web is same-origin as the API (nginx proxies /api; dev proxies /api
// to :8787), so this POST is same-origin — no CORS concerns here.

const CHOPBOY_URL = import.meta.env.VITE_CHOPBOY_URL ?? "https://chop.boy.dev";

export interface HandoffFile {
  name: string;
  blob: Blob;
}

/** POST stem blob(s) to the courier and continue to Chop Boy with the import token. */
export async function sendToChopboy(files: HandoffFile[]): Promise<void> {
  if (files.length === 0) return;
  const fd = new FormData();
  for (const f of files) fd.append("files", f.blob, f.name);
  fd.append("meta", JSON.stringify({ source: "splitboy", kind: "stems" }));

  const res = await fetch("/api/handoff", { method: "POST", body: fd });
  if (!res.ok) throw new Error(`Handoff failed: ${res.status}`);
  const { token } = (await res.json()) as { token?: string };
  if (!token) throw new Error("Handoff response missing token");

  // Splitboy's separation model is intentionally large. Leaving this page before
  // Chop Boy decodes the WAV releases that memory and avoids popup-blocker races.
  window.location.assign(`${CHOPBOY_URL}/?import=${encodeURIComponent(token)}`);
}
