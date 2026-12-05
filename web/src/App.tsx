import { useCallback, useEffect, useRef, useState } from "react";
import DropZone from "./components/DropZone";
import ProgressBar from "./components/ProgressBar";
import StemPlayer from "./components/StemPlayer";
import { sendToChopboy } from "./handoff";
import YouTubeInput from "./components/YouTubeInput";
import { parseCrateHandoff, type CrateHandoff } from "./crateHandoff";
import {
  createCrateHandoffChannel,
  isHandoffBusy,
  isHandoffMessage,
  isHandoffProbe,
  isHandoffAck,
  type HandoffForward,
} from "./crateHandoffBus";
import { downloadYouTubeAudio } from "./youtubeDownload";
import { createStemsZipFromBlobs, type StemName } from "./audio";
import { acquireKeepAwake, releaseKeepAwake } from "./keepAwake";
import {
  separateAndSave,
  type SeparationProgress,
} from "./separator";
import {
  getAllTracks,
  getTrackStemBlobs,
  deleteTrack,
  clearAll,
  getIncompleteJob,
  deleteJob,
  deleteStaleJobs,
  type TrackRecord,
  type StemMode,
  type JobRecord,
} from "./db";
import { preloadModel } from "./model";
import {
  beginAndroidProcessing,
  endAndroidProcessing,
  parseStartOptions,
  saveBlobWithAndroid,
  updateAndroidSnapshot,
} from "./nativeBridge";

const MODEL_URL = "/api/model/htdemucs.onnx";

// Start preloading model immediately on module load
const modelPreload = preloadModel(MODEL_URL);
const YT_API_BASE = "";

// Unique per page load; used so BroadcastChannel handoffs address a single tab.
const TAB_ID =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `tab-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;

const STEM_ORDER_4: StemName[] = ["drums", "bass", "vocals", "other"];
const STEM_ORDER_2: StemName[] = ["vocals", "instrumental"];

interface QueueItem {
  file: File;
  id: number;
  stemMode: StemMode;
  resumeJobId?: number;
  sourceKey?: string;
}

export default function App() {
  const startOptions = parseStartOptions(window.location.search);
  const [progress, setProgress] = useState<SeparationProgress | null>(null);
  const [tracks, setTracks] = useState<TrackRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [currentFile, setCurrentFile] = useState<string | null>(null);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [expandedTracks, setExpandedTracks] = useState<Set<number>>(new Set());
  const [stemMode, setStemMode] = useState<StemMode>(startOptions.stemMode ?? "2");
  const [loaded, setLoaded] = useState(false);
  const [modelStatus, setModelStatus] = useState<"loading" | "ready" | "error">("loading");
  const [incompleteJob, setIncompleteJob] = useState<JobRecord | null>(null);
  const [crateHandoff, setCrateHandoff] = useState<CrateHandoff | null>(null);
  const [handoffNotice, setHandoffNotice] = useState<string | null>(null);
  const [autoStartMode, setAutoStartMode] = useState<StemMode | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  const processingRef = useRef(false);
  const queueRef = useRef<QueueItem[]>([]);
  const nextIdRef = useRef(0);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const isBusyRef = useRef(false);
  const committedWorkerRef = useRef(false);
  const inFlightForwardRef = useRef<Set<string>>(new Set());
  const acceptForwardedRef = useRef<(forward: HandoffForward) => void>(() => {});

  // Hand a forwarded Crate Boy track to the local queue (used by the worker tab
  // that answered a handoff probe). Keep the latest handler in a ref so the
  // BroadcastChannel listener below can stay mounted once.
  useEffect(() => {
    acceptForwardedRef.current = async (forward: HandoffForward) => {
      try {
        if (queueRef.current.some((item) => item.sourceKey === forward.sourceKey)) {
          setHandoffNotice(`Already queued · splitting into ${forward.stemMode} stems`);
          return;
        }
        if (inFlightForwardRef.current.has(forward.sourceKey)) {
          setHandoffNotice(`Already fetching · ${forward.stemMode} stems`);
          return;
        }
        const saved = await getAllTracks();
        const legacySourceKey = forward.sourceKey.split(":").slice(0, 2).join(":");
        const alreadySplit = saved.some((track) =>
          track.sourceKey === forward.sourceKey ||
          (track.sourceKey === legacySourceKey && track.stemMode === forward.stemMode),
        );
        if (alreadySplit) {
          setHandoffNotice(`Already split · opened saved ${forward.stemMode}-stem result from Crate Boy`);
          return;
        }
        committedWorkerRef.current = true;
        inFlightForwardRef.current.add(forward.sourceKey);
        setHandoffNotice(`Crate Boy song added · fetching ${forward.stemMode}-stem audio…`);
        try {
          const file = await downloadYouTubeAudio(YT_API_BASE, forward.youtubeUrl);
          handleFilesRef.current([file], forward.sourceKey, forward.stemMode);
          setHandoffNotice(`Crate Boy song queued · splitting into ${forward.stemMode} stems`);
        } finally {
          inFlightForwardRef.current.delete(forward.sourceKey);
        }
      } catch (err) {
        setError(`Couldn't fetch Crate Boy song: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
  });

  // Cross-tab coordination for Crate Boy handoffs. A working tab answers probes
  // and accepts forwarded tracks so a fresh handoff tab never starts a second,
  // competing model instance.
  useEffect(() => {
    const channel = createCrateHandoffChannel();
    if (!channel) return;
    channelRef.current = channel;

    channel.onmessage = (event: MessageEvent<unknown>) => {
      const message = event.data;
      if (isHandoffProbe(message)) {
        if (isBusyRef.current) {
          channel.postMessage({ type: "splitboy:handoff-busy", tabId: TAB_ID });
        }
      } else if (isHandoffMessage(message)) {
        if (message.targetTabId === TAB_ID) {
          channel.postMessage({ type: "splitboy:handoff-ack", targetTabId: message.targetTabId });
          acceptForwardedRef.current(message.forward);
        }
      }
    };

    return () => channel.close();
  }, []);

  // When a Crate Boy handoff lands in a fresh tab, forward it to an already
  // working Splitboy tab if one exists; otherwise split it right here.
  async function routeHandoffToBusyTab(handoff: CrateHandoff) {
    const channel = channelRef.current;
    if (!channel) {
      setAutoStartMode(handoff.stemMode);
      return;
    }

    const busyTabId = await new Promise<string | null>((resolve) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        channel.removeEventListener("message", listener);
        resolve(null);
      }, 350);
      const listener = (event: MessageEvent<unknown>) => {
        const message = event.data;
        if (settled || !isHandoffBusy(message)) return;
        settled = true;
        window.clearTimeout(timer);
        channel.removeEventListener("message", listener);
        resolve(message.tabId);
      };
      channel.addEventListener("message", listener);
      channel.postMessage({ type: "splitboy:handoff-probe" });
    });

    if (!busyTabId) {
      // No worker exists — this tab takes the role and starts the split, even
      // before the download lands, so a second handoff defers to it.
      committedWorkerRef.current = true;
      setAutoStartMode(handoff.stemMode);
      return;
    }

    const forwarded = await new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        channel.removeEventListener("message", listener);
        resolve(false);
      }, 8000);
      const listener = (event: MessageEvent<unknown>) => {
        const message = event.data;
        if (settled || !isHandoffAck(message) || message.targetTabId !== TAB_ID) return;
        settled = true;
        window.clearTimeout(timer);
        channel.removeEventListener("message", listener);
        resolve(true);
      };
      channel.addEventListener("message", listener);
      channel.postMessage({
        type: "splitboy:handoff",
        targetTabId: busyTabId,
        forward: {
          youtubeUrl: handoff.youtubeUrl,
          stemMode: handoff.stemMode,
          sourceKey: handoff.sourceKey,
        },
      });
    });

    if (forwarded) {
      setHandoffNotice("Added to the other Splitboy tab");
      window.setTimeout(() => {
        try {
          window.close();
        } catch {
          // Some browsers refuse to script-close the tab; the notice remains.
        }
      }, 1200);
    } else {
      // The worker vanished mid-handoff — split it here instead.
      setAutoStartMode(handoff.stemMode);
    }
  }

  // Load existing tracks from IDB on mount + check for incomplete jobs
  useEffect(() => {
    getAllTracks().then((saved) => {
      const sorted = saved.sort((a, b) => b.createdAt - a.createdAt);
      setTracks(sorted);
      const handoff = parseCrateHandoff(window.location.search);
      if (handoff) {
        const cleanUrl = `${window.location.pathname}${window.location.hash}`;
        window.history.replaceState({}, "", cleanUrl);
        const existing = sorted.find((track) =>
          track.sourceKey === handoff.sourceKey ||
          (track.sourceKey === handoff.legacySourceKey && track.stemMode === handoff.stemMode),
        );
        if (existing) {
          setExpandedTracks(new Set([existing.id]));
          setHandoffNotice(`Already split · opened saved ${handoff.stemMode}-stem result from Crate Boy`);
          window.setTimeout(() => {
            document.getElementById(`track-${existing.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
          }, 0);
        } else {
          setStemMode(handoff.stemMode);
          setCrateHandoff(handoff);
          setHandoffNotice(`Opened from Crate Boy · splitting into ${handoff.stemMode} stems`);
          void routeHandoffToBusyTab(handoff);
        }
      }
      setLoaded(true);
    });
    // Clean up stale jobs (>24h) and check for resumable ones
    deleteStaleJobs(24 * 60 * 60 * 1000).then(() =>
      getIncompleteJob().then((job) => setIncompleteJob(job)),
    );
  }, []);

  useEffect(() => {
    const handleOnline = () => setOnline(true);
    const handleOffline = () => setOnline(false);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  useEffect(() => {
    const handleMode = (event: Event) => {
      const requested = (event as CustomEvent<string>).detail;
      if (requested === "2" || requested === "4") setStemMode(requested);
    };
    window.addEventListener("splitboy:set-mode", handleMode);
    return () => window.removeEventListener("splitboy:set-mode", handleMode);
  }, []);

  // Track model preload completion
  useEffect(() => {
    modelPreload
      .then(() => setModelStatus("ready"))
      .catch((err) => {
        console.warn("Model preload failed:", err);
        setModelStatus("error");
      });
  }, []);

  const isProcessing =
    progress !== null && progress.stage !== "done" && progress.stage !== "idle";

  // A tab counts as a worker for cross-tab Crate Boy handoffs while it is
  // processing, has queued work, or has committed to splitting a handoff
  // locally (still downloading). Once idle again it yields the role.
  useEffect(() => {
    if (!isProcessing && queue.length === 0) {
      committedWorkerRef.current = false;
    }
    isBusyRef.current = isProcessing || queue.length > 0 || committedWorkerRef.current;
  }, [isProcessing, queue.length]);

  useEffect(() => {
    if (!loaded) return;
    updateAndroidSnapshot({
      modelStatus,
      processing: isProcessing,
      online,
      queueCount: queue.length,
      tracks,
      error,
      currentFile,
      progress,
    });
  }, [currentFile, error, isProcessing, loaded, modelStatus, online, progress, queue.length, tracks]);

  const processQueue = useCallback(
    async () => {
      if (processingRef.current) return;
      processingRef.current = true;
      beginAndroidProcessing(queueRef.current[0]?.file.name ?? "Audio file");
      await acquireKeepAwake();

      try {
        while (queueRef.current.length > 0) {
          const item = queueRef.current[0]!;
          setCurrentFile(item.file.name);
          setError(null);
          try {
            const track = await separateAndSave(
              item.file,
              item.stemMode,
              MODEL_URL,
              setProgress,
              undefined,
              item.resumeJobId,
              item.sourceKey,
            );
            setTracks((prev) => {
              setExpandedTracks((exp) => new Set([...exp, track.id]));
              return [track, ...prev];
            });
            if (item.sourceKey) {
              setHandoffNotice("Split ready · opened stems from Crate Boy");
              window.setTimeout(() => {
                document.getElementById(`track-${track.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
              }, 0);
            }
          } catch (err) {
            setError(
              `${item.file.name}: ${err instanceof Error ? err.message : String(err)}`,
            );
          } finally {
            queueRef.current.shift();
            setQueue([...queueRef.current]);
          }
        }
      } finally {
        setProgress(null);
        setCurrentFile(null);
        processingRef.current = false;
        endAndroidProcessing();
        releaseKeepAwake();
      }
    },
    [],
  );

  const handleFiles = useCallback(
    (files: File[], sourceKey?: string, requestedStemMode?: StemMode) => {
      const newItems = files.map((file) => ({
        file,
        id: nextIdRef.current++,
        stemMode: requestedStemMode ?? stemMode,
        sourceKey,
      }));
      queueRef.current.push(...newItems);
      setQueue([...queueRef.current]);
      void processQueue();
    },
    [processQueue, stemMode],
  );

  const handleFilesRef = useRef(handleFiles);
  useEffect(() => {
    handleFilesRef.current = handleFiles;
  }, [handleFiles]);

  const handleDownloadAll = useCallback(async (track: TrackRecord) => {
    const blobs = await getTrackStemBlobs(track.id, track.stemNames);
    const zip = await createStemsZipFromBlobs(blobs, track.fileName);
    const fileName = `${track.fileName.replace(/\.[^.]+$/, "")}_stems.zip`;
    if (await saveBlobWithAndroid(zip, fileName)) return;
    const url = URL.createObjectURL(zip);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  }, []);

  const handleChopAll = useCallback(async (track: TrackRecord) => {
    try {
      const blobs = await getTrackStemBlobs(track.id, track.stemNames);
      const base = track.fileName.replace(/\.[^.]+$/, "");
      const files = Object.entries(blobs).map(([stemName, blob]) => ({
        name: `${base}-${stemName}.wav`,
        blob,
      }));
      await sendToChopboy(files);
    } catch (err) {
      alert(`Couldn't open in Chop Boy: ${err instanceof Error ? err.message : "failed"}`);
    }
  }, []);

  const toggleTrack = useCallback((trackId: number) => {
    setExpandedTracks((prev) => {
      const next = new Set(prev);
      if (next.has(trackId)) {
        next.delete(trackId);
      } else {
        next.add(trackId);
      }
      return next;
    });
  }, []);

  const handleRemoveTrack = useCallback(async (track: TrackRecord) => {
    await deleteTrack(track);
    setTracks((prev) => prev.filter((t) => t.id !== track.id));
    setExpandedTracks((prev) => {
      const next = new Set(prev);
      next.delete(track.id);
      return next;
    });
  }, []);

  const handleClearAll = useCallback(async () => {
    if (!window.confirm("Remove all saved splits from this browser? This cannot be undone.")) return;
    await clearAll();
    setTracks([]);
    setExpandedTracks(new Set());
    setProgress(null);
    setError(null);
    setCurrentFile(null);
    queueRef.current = [];
    setQueue([]);
  }, []);

  const handleResumeJob = useCallback(() => {
    if (!incompleteJob) return;
    const job = incompleteJob;
    setIncompleteJob(null);
    const file = new File([job.fileData], job.fileName);
    queueRef.current.push({
      file,
      id: nextIdRef.current++,
      stemMode: job.stemMode,
      resumeJobId: job.id,
      sourceKey: job.sourceKey,
    });
    setQueue([...queueRef.current]);
    void processQueue();
  }, [incompleteJob, processQueue]);

  const handleDiscardJob = useCallback(() => {
    if (!incompleteJob) return;
    deleteJob(incompleteJob.id);
    setIncompleteJob(null);
  }, [incompleteJob]);

  const handleYouTubeFile = useCallback(
    (file: File, sourceUrl: string, requestedStemMode: StemMode) => {
      const handoff = crateHandoff;
      const sourceKey = sourceUrl === handoff?.youtubeUrl && requestedStemMode === handoff.stemMode
        ? handoff.sourceKey
        : undefined;
      handleFiles([file], sourceKey, requestedStemMode);
      setStemMode(requestedStemMode);
      if (sourceUrl === handoff?.youtubeUrl) {
        setCrateHandoff(null);
        setHandoffNotice(`${sourceKey ? "Crate Boy" : "YouTube"} song queued · splitting into ${requestedStemMode} stems`);
      }
    },
    [crateHandoff, handleFiles],
  );

  const hasResults = tracks.length > 0;

  return (
    <div className="min-h-screen flex flex-col bg-transparent text-zinc-100">
      {/* Header */}
      {!startOptions.native && <header className="border-b border-white/[0.06] backdrop-blur-sm bg-zinc-950/80 sticky top-0 z-20">
        <div className="max-w-3xl mx-auto px-4 py-3.5 flex flex-wrap gap-2 items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="grid place-items-center w-8 h-8 rounded-lg bg-lime-300 text-zinc-950 font-black text-[10px] tracking-tighter shadow-[0_0_24px_rgba(190,242,100,0.14)]">
              SB
            </div>
            <div>
              <h1 className="text-sm font-semibold tracking-tight text-zinc-200">splitboy</h1>
              <p className="text-[11px] text-zinc-600 mt-0.5">
                Separate audio locally
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            {/* Karaoke Boy entry */}
            <a
              href="/karaoke"
              title="Karaoke Boy — sing over your splits"
              className="px-2.5 py-1.5 text-[11px] rounded-lg bg-white/[0.04] border border-white/[0.06] hover:bg-white/[0.08] hover:border-amber-300/30 transition-all duration-200 text-zinc-500 hover:text-amber-200"
            >
              Karaoke&nbsp;→
            </a>
            <a href="/app" className="mac-download-link" aria-label="Download SplitBoy for Mac" title="Download for Mac">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 3v12m-5-5 5 5 5-5M5 17v4h14v-4" />
              </svg>
            </a>

            {/* Model loading indicator */}
            <span
              className={`text-[10px] text-zinc-600 flex items-center gap-1 transition-opacity duration-300 ${
                modelStatus !== "ready" && !isProcessing
                  ? "opacity-100"
                  : "opacity-0 pointer-events-none"
              }`}
            >
              <svg className={`w-2.5 h-2.5 ${modelStatus === "loading" ? "animate-spin" : ""}`} fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
              {modelStatus === "error" ? "Model loads on first split" : "Loading model…"}
            </span>

            {/* Clear all — fades in/out without layout shift */}
            <button
              onClick={handleClearAll}
              tabIndex={hasResults && !isProcessing ? 0 : -1}
              className={`px-2.5 py-1.5 text-[11px] rounded-lg bg-white/[0.04] border border-white/[0.06] hover:bg-white/[0.08] transition-all duration-200 text-zinc-500 hover:text-zinc-400 ${
                hasResults && !isProcessing
                  ? "opacity-100"
                  : "opacity-0 pointer-events-none"
              }`}
            >
              Clear all
            </button>
          </div>
        </div>
      </header>}

      {/* Main content */}
      <main className="flex-1 max-w-3xl mx-auto w-full px-4 py-5 space-y-3">
        {/* Source setup */}
        <section id="source" className="scroll-mt-2 rounded-xl border border-white/[0.08] bg-white/[0.025] overflow-hidden shadow-[0_18px_60px_rgba(0,0,0,0.22)]">
          <div className="grid md:grid-cols-[1fr_15rem]">
            <div className="p-3.5 md:p-4 space-y-3">
              <div>
                <p className="text-[10px] font-bold tracking-[0.18em] text-lime-300/70 uppercase">01 · Source</p>
                <h2 className="text-[13px] text-zinc-300 mt-1">Choose a song</h2>
              </div>
              <DropZone
                onFiles={handleFiles}
                onError={setError}
                disabled={false}
                compact={hasResults || isProcessing}
              />
              <div className="flex items-center gap-2" aria-hidden="true">
                <span className="h-px bg-white/[0.06] flex-1" />
                <span className="text-[9px] font-semibold tracking-[0.14em] text-zinc-700 uppercase">or import</span>
                <span className="h-px bg-white/[0.06] flex-1" />
              </div>
              <YouTubeInput
                apiBase={YT_API_BASE}
                onFile={handleYouTubeFile}
                initialUrl={crateHandoff?.youtubeUrl}
                autoStartStemMode={autoStartMode ?? undefined}
                onAutoStartError={() => {
                  committedWorkerRef.current = false;
                }}
              />
            </div>

            <fieldset className="border-t md:border-t-0 md:border-l border-white/[0.06] bg-black/10 p-3.5 md:p-4">
              <legend className="sr-only">Number of output stems</legend>
              <p className="text-[10px] font-bold tracking-[0.18em] text-lime-300/70 uppercase">02 · Output</p>
              <p className="text-[13px] text-zinc-300 mt-1 mb-3">Separate into</p>
              <div className="grid grid-cols-2 md:grid-cols-1 gap-2">
                <button
                  type="button"
                  onClick={() => setStemMode("2")}
                  aria-pressed={stemMode === "2"}
                  className={`text-left rounded-lg border px-3 py-2.5 transition-all ${stemMode === "2" ? "border-lime-300/40 bg-lime-300/[0.08]" : "border-white/[0.07] bg-white/[0.02] hover:border-white/[0.14]"}`}
                >
                  <span className={`block text-[12px] font-semibold ${stemMode === "2" ? "text-lime-200" : "text-zinc-400"}`}>2 stems</span>
                  <span className="block text-[10px] text-zinc-600 mt-0.5">Vocals + instrumental</span>
                </button>
                <button
                  type="button"
                  onClick={() => setStemMode("4")}
                  aria-pressed={stemMode === "4"}
                  className={`text-left rounded-lg border px-3 py-2.5 transition-all ${stemMode === "4" ? "border-lime-300/40 bg-lime-300/[0.08]" : "border-white/[0.07] bg-white/[0.02] hover:border-white/[0.14]"}`}
                >
                  <span className={`block text-[12px] font-semibold ${stemMode === "4" ? "text-lime-200" : "text-zinc-400"}`}>4 stems</span>
                  <span className="block text-[10px] text-zinc-600 mt-0.5">Drums, bass, vocals + other</span>
                </button>
              </div>
              <p className="text-[10px] leading-relaxed text-zinc-700 mt-3">You can add more songs while Splitboy works through the queue.</p>
            </fieldset>
          </div>
        </section>

        {handoffNotice && (
          <div role="status" className="rounded-lg bg-lime-300/[0.07] border border-lime-300/20 px-3.5 py-2.5 flex items-center gap-2.5">
            <span className="grid place-items-center w-5 h-5 rounded bg-lime-300 text-zinc-950 font-black text-[8px] shrink-0">CB</span>
            <p className="text-[11px] text-lime-200/80 flex-1">{handoffNotice}</p>
            <button type="button" onClick={() => setHandoffNotice(null)} aria-label="Dismiss Crate Boy status" className="text-lime-200/40 hover:text-lime-200 transition-colors">×</button>
          </div>
        )}

        {/* Resume interrupted job banner */}
        {incompleteJob && !isProcessing && (
          <div className="rounded-lg bg-amber-500/[0.08] border border-amber-500/20 px-3.5 py-2.5 flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <p className="text-[12px] text-amber-300 truncate">
                Interrupted: {incompleteJob.fileName}
              </p>
            </div>
            <button
              onClick={handleResumeJob}
              className="px-2.5 py-1.5 text-[11px] rounded-lg bg-amber-500/20 border border-amber-500/30 hover:bg-amber-500/30 transition-colors text-amber-300 shrink-0"
            >
              Resume
            </button>
            <button
              onClick={handleDiscardJob}
              className="px-2.5 py-1.5 text-[11px] rounded-lg bg-white/[0.04] border border-white/[0.06] hover:bg-white/[0.08] transition-colors text-zinc-500 shrink-0"
            >
              Discard
            </button>
          </div>
        )}

        {/* Error */}
        {error && (
          <div role="alert" className="rounded-lg bg-red-500/[0.08] border border-red-500/20 px-3 py-2.5">
            <p className="text-[12px] text-red-400">{error}</p>
          </div>
        )}

        {/* Current processing */}
        {isProcessing && currentFile && (
          <div className="space-y-2" aria-live="polite">
            <div className="flex items-center gap-2">
              <svg className="w-3.5 h-3.5 animate-spin text-zinc-500" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
              <span className="text-[12px] text-zinc-400 truncate">{currentFile}</span>
              {queue.length > 1 && (
                <span className="text-[11px] text-zinc-600">
                  +{queue.length - 1} queued
                </span>
              )}
            </div>
            {progress && <ProgressBar progress={progress} />}
          </div>
        )}

        {/* Loading state */}
        {!loaded && (
          <div className="text-center py-8 text-[12px] text-zinc-600">
            Loading saved tracks...
          </div>
        )}

        {/* Track results */}
        {tracks.map((track) => {
          const isExpanded = expandedTracks.has(track.id);
          const stemOrder = track.stemMode === "4" ? STEM_ORDER_4 : STEM_ORDER_2;

          return (
            <div
              key={track.id}
              id={`track-${track.id}`}
              className="rounded-lg border border-white/[0.06] overflow-hidden bg-white/[0.02]"
            >
              {/* Collapsed header */}
              <div
                role="button"
                tabIndex={0}
                onClick={() => toggleTrack(track.id)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") toggleTrack(track.id); }}
                className="w-full flex items-center gap-2 px-3.5 py-2.5 hover:bg-white/[0.03] transition-colors text-left group cursor-pointer"
              >
                <svg
                  className={`w-2.5 h-2.5 text-zinc-600 transition-transform duration-200 ${isExpanded ? "rotate-90" : ""}`}
                  fill="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path d="M8 5v14l11-7z" />
                </svg>
                <span className="text-[12px] text-zinc-300 flex-1 truncate">
                  {track.fileName}
                </span>
                <span className="text-[10px] text-zinc-600 tabular-nums">
                  {formatDuration(track.duration)}
                </span>
                <span className="text-[10px] text-zinc-700 font-mono">
                  {track.stemMode === "4" ? "4s" : "2s"}
                </span>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDownloadAll(track);
                  }}
                  className="text-zinc-600 hover:text-zinc-300 transition-colors p-0.5 opacity-0 group-hover:opacity-100"
                  title="Download all as ZIP"
                >
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v12m0 0l-4-4m4 4l4-4M4 18h16" />
                  </svg>
                </button>
                {track.stemMode === "2"
                  && track.stemNames.includes("vocals")
                  && track.stemNames.includes("instrumental") && (
                  <a
                    href={`/karaoke?track=${track.id}`}
                    onClick={(e) => e.stopPropagation()}
                    className="text-zinc-600 hover:text-amber-200 transition-colors p-0.5 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 text-[10px] font-medium"
                    title="Sing this in Karaoke Boy"
                  >
                    Sing→
                  </a>
                )}
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleChopAll(track);
                  }}
                  className="text-zinc-600 hover:text-zinc-300 transition-colors p-0.5 opacity-0 group-hover:opacity-100 text-[10px] font-medium"
                  title="Open all stems in Chop Boy in this tab"
                >
                  Chop→
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRemoveTrack(track);
                  }}
                  className="text-zinc-700 hover:text-zinc-400 transition-colors p-0.5 opacity-0 group-hover:opacity-100"
                  title="Remove"
                >
                  <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

              {/* Expanded stems */}
              {isExpanded && (
                <div className="px-2.5 pb-2 pt-0 divide-y divide-white/[0.04]">
                  {stemOrder.map((stemName) => {
                    const peaks = track.peaks[stemName];
                    if (!peaks) return null;
                    return (
                      <StemPlayer
                        key={stemName}
                        trackId={track.id}
                        name={stemName}
                        fileName={track.fileName}
                        peaks={peaks}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </main>

      {/* Footer */}
      <footer className="border-t border-white/[0.04]">
        <div className="max-w-3xl mx-auto px-4 py-3 text-[10px] text-zinc-700 text-center">
          Powered by splitboy · built {__BUILD_TIME__}
        </div>
      </footer>
    </div>
  );
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}
