/**
 * Downloads YouTube audio to a WAV File via the splitboy-api courier.
 *
 * Shared by the YouTube input (which shows per-download progress) and the
 * cross-tab handoff bus (which lets an already-working Splitboy tab fetch a
 * track forwarded from a fresh Crate Boy tab without starting a second model).
 */

export async function downloadYouTubeAudio(
  apiBase: string,
  ytUrl: string,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<File> {
  const res = await fetch(`${apiBase}/api/youtube-audio`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: ytUrl }),
    signal,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(
      (body as { detail?: string } | null)?.detail ??
        `Server error ${res.status}`,
    );
  }

  // Try to extract filename from Content-Disposition header
  let fileName = "youtube-audio.wav";
  const disposition = res.headers.get("Content-Disposition");
  if (disposition) {
    const encodedMatch = disposition.match(/filename\*=UTF-8''([^;\n]+)/i);
    const plainMatch = disposition.match(/filename="?([^";\n]+)"?/i);
    if (encodedMatch?.[1]) {
      try {
        fileName = decodeURIComponent(encodedMatch[1]);
      } catch {
        fileName = encodedMatch[1];
      }
    } else if (plainMatch?.[1]) {
      fileName = plainMatch[1];
    }
  }

  const contentLength = res.headers.get("Content-Length");
  const total = contentLength ? parseInt(contentLength, 10) : null;

  if (!res.body || !total) {
    const blob = await res.blob();
    return new File([blob], fileName, { type: "audio/wav" });
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress?.(loaded / total);
  }

  return new File([new Blob(chunks, { type: "audio/wav" })], fileName, { type: "audio/wav" });
}
