import { useCallback, useEffect, useRef, useState } from "react";
import { youtubeVideoId } from "../crateHandoff";
import { downloadYouTubeAudio } from "../youtubeDownload";

const isYouTubeUrl = (value: string) => youtubeVideoId(value) !== null;

interface Props {
  apiBase: string;
  onFile: (file: File, sourceUrl: string, stemMode: "2" | "4") => void;
  initialUrl?: string;
  /** When set alongside initialUrl, start the download/split automatically with this stem mode. */
  autoStartStemMode?: "2" | "4";
  /** Called when an auto-started download fails, so the host can release the worker role. */
  onAutoStartError?: () => void;
}

interface ActiveDownload {
  id: number;
  progress: number | null;
  stemMode: "2" | "4";
}

export default function YouTubeInput({ apiBase, onFile, initialUrl, autoStartStemMode, onAutoStartError }: Props) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [downloads, setDownloads] = useState<ActiveDownload[]>([]);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextIdRef = useRef(0);
  const abortsRef = useRef<Map<number, AbortController>>(new Map());
  const initializedUrlRef = useRef<string | null>(null);
  const autoStartedUrlRef = useRef<string | null>(null);

  // Auto-clear error after 4 seconds
  useEffect(() => {
    if (error) {
      errorTimerRef.current = setTimeout(() => setError(null), 4000);
      return () => {
        if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
      };
    }
  }, [error]);

  const downloadAudio = useCallback(
    async (ytUrl: string, stemMode: "2" | "4"): Promise<boolean> => {
      const id = nextIdRef.current++;
      const controller = new AbortController();
      abortsRef.current.set(id, controller);

      setDownloads((prev) => [...prev, { id, progress: 0, stemMode }]);
      setUrl("");

      try {
        const file = await downloadYouTubeAudio(apiBase, ytUrl, (fraction) => {
          setDownloads((prev) =>
            prev.map((d) => (d.id === id ? { ...d, progress: Math.round(fraction * 100) } : d)),
          );
        }, controller.signal);
        onFile(file, ytUrl, stemMode);
        return true;
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setError(err instanceof Error ? err.message : String(err));
        }
        return false;
      } finally {
        abortsRef.current.delete(id);
        setDownloads((prev) => prev.filter((d) => d.id !== id));
      }
    },
    [apiBase, onFile],
  );

  const triggerDownload = useCallback(
    (ytUrl: string, stemMode: "2" | "4"): Promise<boolean> => {
      const trimmed = ytUrl.trim();
      if (!isYouTubeUrl(trimmed)) {
        setError("Paste a valid YouTube video URL.");
        return Promise.resolve(false);
      }
      setError(null);
      return downloadAudio(trimmed, stemMode);
    },
    [downloadAudio],
  );

  useEffect(() => {
    if (!initialUrl) return;
    if (initializedUrlRef.current !== initialUrl) {
      initializedUrlRef.current = initialUrl;
      setUrl(initialUrl);
    }
    // A Crate Boy handoff already picked the stem count; honor it by starting
    // the download immediately instead of asking the user to choose again.
    // autoStartStemMode may arrive a tick later, after the cross-tab probe.
    if (autoStartStemMode && autoStartedUrlRef.current !== initialUrl) {
      autoStartedUrlRef.current = initialUrl;
      void triggerDownload(initialUrl, autoStartStemMode).then((ok) => {
        if (!ok) onAutoStartError?.();
      });
    }
  }, [initialUrl, autoStartStemMode, triggerDownload, onAutoStartError]);

  const cancelDownload = useCallback((id: number) => {
    abortsRef.current.get(id)?.abort();
  }, []);

  const isValidUrl = isYouTubeUrl(url.trim());

  return (
    <div className="space-y-2">
      <div className="space-y-2">
        <div className="relative">
          <label htmlFor="youtube-url" className="sr-only">
            YouTube video URL
          </label>
          <input
            id="youtube-url"
            type="text"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="Paste a YouTube video URL"
            aria-label="YouTube URL"
            aria-describedby={error ? "youtube-error" : undefined}
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className="w-full px-3 py-2.5 pr-8 text-[12px] rounded-lg bg-black/20 border border-white/[0.08] text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-lime-300/40 focus:ring-2 focus:ring-lime-300/10 transition-colors"
          />
          {url && (
            <button
              type="button"
              onClick={() => setUrl("")}
              aria-label="Clear YouTube URL"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-600 hover:text-zinc-400 transition-colors"
            >
              <svg
                className="w-3.5 h-3.5"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M6 18L18 6M6 6l12 12"
                />
              </svg>
            </button>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2" aria-label="Choose YouTube stem count">
          {(["2", "4"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              data-youtube-stem-action={mode}
              onClick={() => triggerDownload(url, mode)}
              disabled={!url.trim()}
              aria-label={`Split YouTube audio into ${mode} stems`}
              className={`group rounded-lg border px-3 py-2.5 text-left transition-all ${
                isValidUrl
                  ? "border-lime-300/30 bg-lime-300/[0.07] hover:border-lime-200/60 hover:bg-lime-300/[0.13]"
                  : "border-white/[0.08] bg-white/[0.025] disabled:cursor-not-allowed disabled:opacity-45"
              }`}
            >
              <span className={`block text-[11px] font-semibold ${isValidUrl ? "text-lime-200" : "text-zinc-500"}`}>
                Split into {mode}
              </span>
              <span className="mt-0.5 block text-[9px] text-zinc-600">
                {mode === "2" ? "Vocals + instrumental" : "Drums, bass, vocals + other"}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* Active downloads */}
      {downloads.map((dl) => (
        <div key={dl.id} className="space-y-1">
          <div className="h-0.5 rounded-full bg-white/[0.06] overflow-hidden">
            <div
              className="h-full bg-blue-500 transition-all duration-150"
              style={{ width: `${dl.progress ?? 0}%` }}
            />
          </div>
          <div className="flex items-center gap-1.5 px-1">
            <p className="text-[11px] text-zinc-600 flex-1 truncate">
              Downloading for {dl.stemMode} stems...{" "}
              <span className="tabular-nums">{dl.progress ?? 0}%</span>
            </p>
            <button
              type="button"
              onClick={() => cancelDownload(dl.id)}
              aria-label="Cancel YouTube download"
              className="text-zinc-700 hover:text-zinc-400 transition-colors"
            >
              <svg
                className="w-3 h-3"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M6 18L18 6M6 6l12 12"
                />
              </svg>
            </button>
          </div>
        </div>
      ))}

      {/* Error */}
      {error && (
        <p id="youtube-error" role="alert" className="text-[11px] text-red-400 px-1">
          {error}
        </p>
      )}
    </div>
  );
}
