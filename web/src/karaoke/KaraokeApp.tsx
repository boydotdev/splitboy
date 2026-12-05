/**
 * Karaoke Boy — the route root.
 *
 * Lives at /karaoke and at a karaoke.* host root (including karaoke.boy.dev)
 * beside the Splitboy app. This module must never import App.tsx: App starts the
 * ~291 MB Demucs model preload at module scope, and Karaoke Boy only pays
 * for that model when a new song actually needs splitting.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { youtubeVideoId } from "../crateHandoff";
import {
  deleteKaraokeTranscript,
  getAllKaraokeTranscripts,
  getAllTracks,
  type TrackRecord,
} from "../db";
import { acquireKeepAwake, releaseKeepAwake } from "../keepAwake";
import { canPrepareVocalsAudio } from "./audioPreparation";
import {
  findReusableTrack,
  isKaraokeEligible,
  KaraokePrepareError,
  karaokeSourceKey,
  prepareKaraokeSession,
  type KaraokePhase,
  type KaraokeSource,
} from "./karaokePipeline";
import PerformScreen from "./PerformScreen";
import { karaokeBasePath, splitboyHref } from "./route";
import TranscriptReview from "./TranscriptReview";
import type { KaraokeTranscriptRecord } from "./types";
import "./karaoke.css";

type View =
  | { name: "home" }
  | { name: "prepare" }
  | { name: "review"; trackId: number }
  | { name: "perform"; trackId: number };

interface PrepareState {
  title: string;
  phases: KaraokePhase[];
  phase: KaraokePhase;
  overall: number;
  detail: string;
  uncancellable: boolean;
  error: { phase: KaraokePhase; message: string } | null;
}

const PHASE_LABELS: Record<KaraokePhase, string> = {
  downloading: "Fetch the audio",
  splitting: "Split vocals from the band",
  transcribing: "Hear the words",
};

function phasesFor(source: KaraokeSource): KaraokePhase[] {
  if (source.kind === "youtube") return ["downloading", "splitting", "transcribing"];
  if (source.kind === "file") return ["splitting", "transcribing"];
  return ["transcribing"];
}

function titleFor(source: KaraokeSource): string {
  if (source.kind === "file") return source.file.name.replace(/\.[^.]+$/, "");
  if (source.kind === "track") return source.track.fileName.replace(/\.[^.]+$/, "");
  return "Your song";
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export default function KaraokeApp() {
  const base = useMemo(() => karaokeBasePath(window.location.hostname), []);
  const splitboyUrl = useMemo(() => splitboyHref(window.location), []);
  const supported = useMemo(
    () =>
      typeof Worker !== "undefined"
      && typeof WebAssembly !== "undefined"
      && canPrepareVocalsAudio(),
    [],
  );

  const [loaded, setLoaded] = useState(false);
  const [tracks, setTracks] = useState<TrackRecord[]>([]);
  const [transcripts, setTranscripts] = useState<Map<number, KaraokeTranscriptRecord>>(new Map());
  const [view, setView] = useState<View>({ name: "home" });
  const [prepare, setPrepare] = useState<PrepareState | null>(null);
  const [urlInput, setUrlInput] = useState("");
  const [homeNotice, setHomeNotice] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const resumeRef = useRef<KaraokeSource | null>(null);
  const languageRef = useRef<string | null>(null);
  const autoStartedRef = useRef(false);
  const tracksRef = useRef<TrackRecord[]>([]);
  const transcriptsRef = useRef(transcripts);
  tracksRef.current = tracks;
  transcriptsRef.current = transcripts;

  useEffect(() => {
    document.title = "Karaoke Boy · sing anything";
  }, []);

  const openView = useCallback((next: View, push: boolean) => {
    setView(next);
    const url = next.name === "perform" || next.name === "review"
      ? `${base}?track=${next.trackId}`
      : base;
    if (push) {
      window.history.pushState({}, "", url);
    } else {
      window.history.replaceState({}, "", url);
    }
  }, [base]);

  const upsertTrack = useCallback((track: TrackRecord) => {
    setTracks((prev) => {
      if (prev.some((item) => item.id === track.id)) return prev;
      return [track, ...prev];
    });
  }, []);

  // ----- preparation pipeline -----
  const runPrepare = useCallback(async (source: KaraokeSource, language: string | null = null) => {
    resumeRef.current = source;
    languageRef.current = language;
    const controller = new AbortController();
    abortRef.current = controller;
    const phases = phasesFor(source);
    setPrepare({
      title: titleFor(source),
      phases,
      phase: phases[0] ?? "transcribing",
      overall: 0,
      detail: "Getting ready…",
      uncancellable: false,
      error: null,
    });
    setView({ name: "prepare" });
    await acquireKeepAwake();
    try {
      const { track, transcript } = await prepareKaraokeSession(source, {
        language,
        signal: controller.signal,
        onProgress: (progress) => {
          setPrepare((prev) =>
            prev
              ? {
                ...prev,
                phase: progress.phase,
                overall: progress.overall,
                detail: progress.detail,
                uncancellable: progress.uncancellable,
                error: null,
              }
              : prev,
          );
        },
      });
      upsertTrack(track);
      setTranscripts((prev) => new Map(prev).set(track.id, transcript));
      setPrepare(null);
      // A fresh listen deserves a look before the stage; saved sessions skip this.
      openView({ name: "review", trackId: track.id }, true);
    } catch (error) {
      if (error instanceof KaraokePrepareError) {
        resumeRef.current = error.resume;
        if (error.resume.kind === "track") upsertTrack(error.resume.track);
        if (error.cancelled) {
          setPrepare(null);
          openView({ name: "home" }, false);
        } else {
          setPrepare((prev) =>
            prev
              ? { ...prev, error: { phase: error.phase, message: error.message } }
              : prev,
          );
        }
      } else {
        const message = error instanceof Error ? error.message : String(error);
        setPrepare((prev) =>
          prev
            ? { ...prev, error: { phase: prev.phase, message } }
            : prev,
        );
      }
    } finally {
      releaseKeepAwake();
      abortRef.current = null;
    }
  }, [openView, upsertTrack]);

  const startTrack = useCallback((track: TrackRecord, push = true) => {
    const transcript = transcriptsRef.current.get(track.id);
    if (transcript) {
      openView({ name: "perform", trackId: track.id }, push);
    } else {
      void runPrepare({ kind: "track", track });
    }
  }, [openView, runPrepare]);

  const startYouTube = useCallback(() => {
    const url = urlInput.trim();
    setHomeNotice(null);
    if (!youtubeVideoId(url)) {
      setHomeNotice("That doesn't look like a YouTube video link.");
      return;
    }
    const reusable = findReusableTrack(tracksRef.current, url);
    if (reusable) {
      setUrlInput("");
      startTrack(reusable);
      return;
    }
    const sourceKey = karaokeSourceKey(url);
    setUrlInput("");
    void runPrepare({ kind: "youtube", url, sourceKey: sourceKey ?? `youtube:${url}:2` });
  }, [runPrepare, startTrack, urlInput]);

  const startFile = useCallback((file: File) => {
    setHomeNotice(null);
    void runPrepare({ kind: "file", file });
  }, [runPrepare]);

  const cancelPrepare = useCallback(() => {
    abortRef.current?.abort();
    // If nothing is in flight (error state), cancel just returns home.
    if (!abortRef.current) {
      setPrepare(null);
      openView({ name: "home" }, false);
    }
  }, [openView]);

  const retryPrepare = useCallback(() => {
    const source = resumeRef.current;
    if (source) void runPrepare(source, languageRef.current);
  }, [runPrepare]);

  // ----- session housekeeping -----
  const removeLyrics = useCallback(async (trackId: number) => {
    await deleteKaraokeTranscript(trackId);
    setTranscripts((prev) => {
      const next = new Map(prev);
      next.delete(trackId);
      return next;
    });
  }, []);

  const handleTranscriptSaved = useCallback((record: KaraokeTranscriptRecord) => {
    setTranscripts((prev) => new Map(prev).set(record.trackId, record));
  }, []);

  // ----- initial data + deep link -----
  useEffect(() => {
    let cancelled = false;
    void Promise.all([getAllTracks(), getAllKaraokeTranscripts()]).then(([allTracks, allTranscripts]) => {
      if (cancelled) return;
      const sorted = allTracks.sort((a, b) => b.createdAt - a.createdAt);
      setTracks(sorted);
      const map = new Map(allTranscripts.map((record) => [record.trackId, record]));
      setTranscripts(map);
      setLoaded(true);

      if (autoStartedRef.current) return;
      autoStartedRef.current = true;
      const trackParam = Number(new URLSearchParams(window.location.search).get("track"));
      if (!Number.isFinite(trackParam) || trackParam <= 0) return;
      const track = sorted.find((item) => item.id === trackParam);
      if (!track) {
        setHomeNotice("That split isn't saved in this browser anymore.");
        window.history.replaceState({}, "", base);
        return;
      }
      if (!isKaraokeEligible(track)) {
        setHomeNotice("That track isn't a 2-stem split. Re-split it as vocals + instrumental to sing it.");
        window.history.replaceState({}, "", base);
        return;
      }
      if (map.has(track.id)) {
        setView({ name: "perform", trackId: track.id });
      } else if (!supported) {
        setHomeNotice("That split is ready, but this browser can't make its on-device lyrics.");
        window.history.replaceState({}, "", base);
      } else {
        void runPrepare({ kind: "track", track });
      }
    }).catch((error: unknown) => {
      if (cancelled) return;
      setLoaded(true);
      setHomeNotice(
        `Saved songs could not be opened: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    return () => {
      cancelled = true;
    };
  }, [base, runPrepare, supported]);

  // Browser back/forward between home and a session.
  useEffect(() => {
    const onPopState = () => {
      const trackParam = Number(new URLSearchParams(window.location.search).get("track"));
      const track = tracksRef.current.find((item) => item.id === trackParam);
      if (track && transcriptsRef.current.has(track.id)) {
        setView({ name: "perform", trackId: track.id });
      } else {
        setView({ name: "home" });
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // ----- derived lists -----
  const sessions = useMemo(
    () =>
      tracks
        .filter((track) => transcripts.has(track.id))
        .map((track) => ({ track, transcript: transcripts.get(track.id)! })),
    [tracks, transcripts],
  );
  const readyToTranscribe = useMemo(
    () => tracks.filter((track) => isKaraokeEligible(track) && !transcripts.has(track.id)),
    [tracks, transcripts],
  );
  const hasFourStemOnly = useMemo(
    () => tracks.some((track) => !isKaraokeEligible(track)),
    [tracks],
  );

  const viewTrack = view.name === "review" || view.name === "perform"
    ? tracks.find((track) => track.id === view.trackId) ?? null
    : null;
  const viewTranscript = viewTrack ? transcripts.get(viewTrack.id) ?? null : null;

  // ----- screens -----
  if (view.name === "perform" && viewTrack && viewTranscript) {
    return (
      <div className="kb-root kb-root--stage">
        <PerformScreen
          track={viewTrack}
          transcript={viewTranscript}
          onExit={() => openView({ name: "home" }, true)}
          onEdit={() => openView({ name: "review", trackId: viewTrack.id }, false)}
          onTranscriptSaved={handleTranscriptSaved}
        />
      </div>
    );
  }

  if (view.name === "review" && viewTrack && viewTranscript) {
    return (
      <div className="kb-root">
        <TranscriptReview
          track={viewTrack}
          transcript={viewTranscript}
          onSing={() => openView({ name: "perform", trackId: viewTrack.id }, false)}
          onBack={() => openView({ name: "home" }, true)}
          onRetranscribe={(language) => void runPrepare({ kind: "track", track: viewTrack }, language)}
          onDelete={() => {
            void removeLyrics(viewTrack.id).then(() => openView({ name: "home" }, true));
          }}
          onTranscriptSaved={handleTranscriptSaved}
        />
      </div>
    );
  }

  if (view.name === "prepare" && prepare) {
    const doneUpTo = prepare.phases.indexOf(prepare.error ? prepare.error.phase : prepare.phase);
    return (
      <div className="kb-root">
        <main className="flex-1 grid place-items-center px-4 py-8">
          <div className="kb-panel w-full max-w-md p-6 space-y-5 kb-fade-up">
            <div className="flex items-center gap-2.5">
              <span className="kb-live-dot" aria-hidden="true" />
              <p className="kb-kicker">{prepare.error ? "Hit a snag" : "Building your song"}</p>
            </div>
            <h1 className="kb-display text-[26px] break-words" style={{ color: "var(--kb-ink)" }}>
              {prepare.title}
            </h1>

            <ol className="space-y-2" aria-label="Preparation steps">
              {prepare.phases.map((phase, index) => {
                const state = prepare.error && phase === prepare.error.phase
                  ? "failed"
                  : index < doneUpTo
                    ? "done"
                    : phase === prepare.phase && !prepare.error
                      ? "current"
                      : "pending";
                return (
                  <li key={phase} className="flex items-center gap-2.5 text-[13px]">
                    <span
                      aria-hidden="true"
                      className={
                        state === "done" ? "kb-phase-done" : state === "current" ? "kb-phase-current" : "kb-phase-pending"
                      }
                    >
                      {state === "done" ? "●" : state === "failed" ? "✕" : state === "current" ? "◐" : "○"}
                    </span>
                    <span
                      className={state === "current" ? "kb-phase-current" : state === "done" ? "kb-phase-done" : "kb-phase-pending"}
                      style={state === "failed" ? { color: "var(--kb-danger)" } : undefined}
                    >
                      {PHASE_LABELS[phase]}
                    </span>
                  </li>
                );
              })}
            </ol>

            {prepare.error ? (
              <div className="space-y-4">
                <p role="alert" className="text-[13px] leading-relaxed" style={{ color: "var(--kb-danger)" }}>
                  {prepare.error.message}
                </p>
                <p className="text-[11px]" style={{ color: "var(--kb-faint)" }}>
                  Finished steps are kept — retrying continues from "{PHASE_LABELS[prepare.error.phase]}".
                </p>
                <div className="flex gap-2">
                  <button type="button" className="kb-btn kb-btn-primary flex-1" onClick={retryPrepare}>
                    Retry
                  </button>
                  <button
                    type="button"
                    className="kb-btn kb-btn-ghost"
                    onClick={() => {
                      setPrepare(null);
                      openView({ name: "home" }, false);
                    }}
                  >
                    Back
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <div
                  className="kb-progress-track"
                  role="progressbar"
                  aria-label={PHASE_LABELS[prepare.phase]}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(prepare.overall * 100)}
                >
                  <div className="kb-progress-fill" style={{ width: `${Math.round(prepare.overall * 100)}%` }} />
                </div>
                <p className="text-[12px]" style={{ color: "var(--kb-dim)" }}>{prepare.detail}</p>
                <p className="text-[11px] leading-relaxed" style={{ color: "var(--kb-faint)" }}>
                  The lyrics model downloads once and stays cached. Keep this tab open.
                </p>
                <button
                  type="button"
                  className="kb-btn kb-btn-ghost w-full"
                  onClick={cancelPrepare}
                  disabled={prepare.uncancellable}
                >
                  Cancel
                </button>
                {prepare.uncancellable && (
                  <p className="text-[10px] text-center" style={{ color: "var(--kb-faint)" }}>
                    Separation checkpoints as it goes and can't be stopped mid-flight —
                    the finished split lands in your library either way.
                  </p>
                )}
              </div>
            )}
          </div>
        </main>
      </div>
    );
  }

  // ----- home -----
  return (
    <div className="kb-root">
      <main className="flex-1 w-full max-w-xl mx-auto px-4 pb-10">
        {/* Hero */}
        <header className="pt-10 pb-7 text-center kb-fade-up">
          <h1 className="kb-hero-title kb-display">
            Karaoke <em>Boy</em>
          </h1>
          <p className="mt-3 text-[13px] max-w-sm mx-auto leading-relaxed" style={{ color: "var(--kb-dim)" }}>
            Remove the vocals, transcribe the lyrics, and sing.
          </p>
        </header>

        {!supported && (
          <div role="alert" className="kb-panel p-4 mb-4 text-[12px]" style={{ color: "var(--kb-danger)" }}>
            This browser can't run the on-device lyrics model. Use a current
            version of Chrome, Edge, Firefox, or Safari.
          </div>
        )}

        {homeNotice && (
          <div role="status" className="kb-panel px-4 py-3 mb-4 flex items-center gap-3">
            <p className="text-[12px] flex-1" style={{ color: "var(--kb-ember-hot)" }}>{homeNotice}</p>
            <button
              type="button"
              onClick={() => setHomeNotice(null)}
              aria-label="Dismiss notice"
              className="bg-transparent border-0 cursor-pointer text-[14px]"
              style={{ color: "var(--kb-faint)" }}
            >
              ×
            </button>
          </div>
        )}

        {/* Start panel */}
        <section className="kb-panel p-4 sm:p-5 space-y-3" aria-label="Start a new song">
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              startYouTube();
            }}
          >
            <label htmlFor="kb-youtube-url" className="kb-sr-only">YouTube video URL</label>
            <input
              id="kb-youtube-url"
              className="kb-input flex-1"
              type="text"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="Paste a YouTube link"
              value={urlInput}
              onChange={(event) => setUrlInput(event.target.value)}
              disabled={!supported}
            />
            <button type="submit" className="kb-btn kb-btn-primary shrink-0" disabled={!supported || !urlInput.trim()}>
              Sing it
            </button>
          </form>
          <div className="flex items-center gap-2" aria-hidden="true">
            <span className="h-px flex-1" style={{ background: "var(--kb-line)" }} />
            <span className="text-[9px] uppercase tracking-[0.2em]" style={{ color: "var(--kb-faint)" }}>or</span>
            <span className="h-px flex-1" style={{ background: "var(--kb-line)" }} />
          </div>
          <label className={`kb-btn kb-btn-ghost w-full ${supported ? "cursor-pointer" : ""}`}>
            Choose an audio file
            <input
              type="file"
              accept="audio/*"
              className="kb-sr-only"
              disabled={!supported}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) startFile(file);
              }}
            />
          </label>
          <p className="text-[10px]" style={{ color: "var(--kb-faint)" }}>
            Songs up to 15 minutes. First run downloads the split + lyrics models once;
            later runs reuse them from this browser's cache.
          </p>
        </section>

        {/* Loading */}
        {!loaded && (
          <p className="text-center py-8 text-[12px]" style={{ color: "var(--kb-faint)" }}>
            Opening the songbook…
          </p>
        )}

        {/* Tonight's setlist */}
        {loaded && sessions.length > 0 && (
          <section className="mt-6" aria-label="Saved karaoke sessions">
            <h2 className="kb-kicker mb-2.5">Tonight's setlist</h2>
            <ul className="space-y-2">
              {sessions.map(({ track, transcript }) => (
                <li key={track.id} className="kb-panel px-3.5 py-2.5 flex items-center gap-3">
                  <button
                    type="button"
                    className="flex-1 min-w-0 text-left bg-transparent border-0 cursor-pointer p-0"
                    onClick={() => startTrack(track)}
                    title="Open the stage"
                  >
                    <span className="kb-display block truncate text-[15px]" style={{ color: "var(--kb-ink)" }}>
                      {track.fileName.replace(/\.[^.]+$/, "")}
                    </span>
                    <span className="block text-[10px] mt-0.5 tabular-nums" style={{ color: "var(--kb-faint)" }}>
                      {formatDuration(track.duration)} · {transcript.words.length} words
                      {transcript.language ? ` · ${transcript.language}` : ""}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="kb-btn kb-btn-ghost !min-h-[36px] !py-1 !px-3 !text-[11px]"
                    onClick={() => openView({ name: "review", trackId: track.id }, true)}
                  >
                    Words
                  </button>
                  <button type="button" className="kb-btn kb-btn-primary !min-h-[36px] !py-1 !px-3.5 !text-[12px]" onClick={() => startTrack(track)}>
                    Sing
                  </button>
                  <button
                    type="button"
                    className="kb-icon-btn !w-8 !h-8"
                    aria-label={`Remove karaoke lyrics for ${track.fileName}`}
                    title="Remove lyrics (the split stays in Splitboy)"
                    onClick={() => {
                      if (window.confirm("Remove these lyrics? The saved split stays in Splitboy.")) {
                        void removeLyrics(track.id);
                      }
                    }}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Splits ready to become karaoke */}
        {loaded && readyToTranscribe.length > 0 && (
          <section className="mt-6" aria-label="Saved splits without lyrics yet">
            <h2 className="kb-kicker mb-2.5">Splits without lyrics</h2>
            <ul className="space-y-2">
              {readyToTranscribe.map((track) => (
                <li key={track.id} className="kb-panel px-3.5 py-2.5 flex items-center gap-3">
                  <div className="flex-1 min-w-0">
                    <span className="block truncate text-[13px]" style={{ color: "var(--kb-dim)" }}>
                      {track.fileName.replace(/\.[^.]+$/, "")}
                    </span>
                    <span className="block text-[10px] mt-0.5 tabular-nums" style={{ color: "var(--kb-faint)" }}>
                      {formatDuration(track.duration)} · vocals + instrumental saved
                    </span>
                  </div>
                  <button
                    type="button"
                    className="kb-btn kb-btn-ghost !min-h-[36px] !py-1 !px-3 !text-[11px]"
                    onClick={() => startTrack(track)}
                    disabled={!supported}
                  >
                    Make lyrics
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Empty stage */}
        {loaded && sessions.length === 0 && readyToTranscribe.length === 0 && (
          <section className="mt-8 text-center space-y-5" aria-label="How Karaoke Boy works">
            <ol className="space-y-3 max-w-xs mx-auto text-left">
              {[
                ["01", "Paste any YouTube song, or pick a file."],
                ["02", "Splitboy separates voice and band on-device."],
                ["03", "A local model writes timed words. You sing."],
              ].map(([step, copy]) => (
                <li key={step} className="flex items-baseline gap-3">
                  <span className="kb-display text-[15px]" style={{ color: "var(--kb-ember)" }}>{step}</span>
                  <span className="text-[13px]" style={{ color: "var(--kb-dim)" }}>{copy}</span>
                </li>
              ))}
            </ol>
            {hasFourStemOnly && (
              <p className="text-[11px]" style={{ color: "var(--kb-faint)" }}>
                Your saved 4-stem splits can't karaoke directly — re-split a song as
                2 stems in Splitboy to sing it.
              </p>
            )}
          </section>
        )}

        {/* Footer */}
        <footer className="mt-10 pt-4 space-y-3" style={{ borderTop: "1px solid var(--kb-line)" }}>
          <a
            href={splitboyUrl}
            className="inline-block text-[11px] underline underline-offset-2"
            style={{ color: "var(--kb-dim)" }}
          >
            Open Splitboy →
          </a>
        </footer>
      </main>
    </div>
  );
}
