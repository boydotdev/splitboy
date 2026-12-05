/**
 * The Karaoke Boy performance stage.
 *
 * Streams instrumental + optional guide vocal through DualStemPlayer, and
 * drives current/next lyric lines with word-level highlighting from a single
 * requestAnimationFrame loop. All lyric math runs against the master audio
 * clock shifted by the per-session sync offset.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { setKaraokeSyncOffset, type TrackRecord } from "../db";
import { acquireKeepAwake, releaseKeepAwake } from "../keepAwake";
import { DualStemPlayer } from "./DualStemPlayer";
import { groupWords, MAX_SYNC_OFFSET_MS } from "./lyrics";
import type { KaraokeLine, KaraokeTranscriptRecord } from "./types";

const SEEK_STEP_SECONDS = 5;
const OFFSET_STEP_MS = 50;
const LINE_SEEK_LEAD_SECONDS = 0.3;
const DEFAULT_GUIDE_LEVEL = 0.6;

interface Props {
  track: TrackRecord;
  transcript: KaraokeTranscriptRecord;
  onExit: () => void;
  onEdit: () => void;
  onTranscriptSaved: (record: KaraokeTranscriptRecord) => void;
}

function formatTime(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/** Greatest index whose line has started at lyric-clock time `t`, else -1. */
function activeLineIndex(lines: readonly KaraokeLine[], t: number): number {
  let low = 0;
  let high = lines.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if ((lines[mid]?.start ?? Number.POSITIVE_INFINITY) <= t) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

export default function PerformScreen({ track, transcript, onExit, onEdit, onTranscriptSaved }: Props) {
  const lines = useMemo(() => groupWords(transcript.words), [transcript.words]);
  const lyricLineCount = useMemo(
    () => lines.filter((line) => line.kind === "lyrics").length,
    [lines],
  );
  const reducedMotion = useMemo(
    () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches,
    [],
  );
  const fullscreenSupported = typeof document !== "undefined" && document.fullscreenEnabled === true;

  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [duration, setDuration] = useState(track.duration);
  const [timeLabel, setTimeLabel] = useState(0);
  const [guideLevel, setGuideLevel] = useState(0);
  const [offsetMs, setOffsetMs] = useState(transcript.offsetMs);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [activeWordIdx, setActiveWordIdx] = useState(-1);
  const [leadDots, setLeadDots] = useState(3);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const playerRef = useRef<DualStemPlayer | null>(null);
  const rafRef = useRef(0);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLOListElement | null>(null);
  const lineElsRef = useRef<Map<number, HTMLLIElement>>(new Map());
  const activeWordElRef = useRef<HTMLSpanElement | null>(null);
  const offsetMsRef = useRef(offsetMs);
  const activeIdxRef = useRef(-1);
  const activeWordIdxRef = useRef(-1);
  const lastSecondRef = useRef(-1);
  const lastGuideLevelRef = useRef(DEFAULT_GUIDE_LEVEL);
  const offsetWriteRef = useRef<Promise<void>>(Promise.resolve());
  offsetMsRef.current = offsetMs;

  // ----- player lifecycle -----
  useEffect(() => {
    let cancelled = false;
    let player: DualStemPlayer | null = null;
    DualStemPlayer.load(track.id, {
      onPlayStateChange: (isPlaying) => {
        setPlaying(isPlaying);
        if (isPlaying) {
          setEnded(false);
          void acquireKeepAwake();
        } else {
          releaseKeepAwake();
        }
      },
      onEnded: () => setEnded(true),
      onError: (message) => {
        setLoadState("error");
        setLoadError(message);
      },
    })
      .then((loaded) => {
        if (cancelled) {
          loaded.dispose();
          return;
        }
        player = loaded;
        playerRef.current = loaded;
        setLoadState("ready");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoadState("error");
        setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
      player?.dispose();
      playerRef.current = null;
      releaseKeepAwake();
    };
  }, [track.id]);

  // ----- the one rAF loop: clock → line/word state → fill var -----
  useEffect(() => {
    if (loadState !== "ready") return;
    const tick = () => {
      rafRef.current = requestAnimationFrame(tick);
      const player = playerRef.current;
      if (!player) return;

      const total = player.duration;
      if (total > 0 && Math.abs(total - duration) > 0.5) setDuration(total);

      const t = player.currentTime;
      const second = Math.floor(t);
      if (second !== lastSecondRef.current) {
        lastSecondRef.current = second;
        setTimeLabel(second);
      }

      const lyricClock = t - offsetMsRef.current / 1000;
      const lineIdx = activeLineIndex(lines, lyricClock);
      if (lineIdx !== activeIdxRef.current) {
        activeIdxRef.current = lineIdx;
        activeWordIdxRef.current = -1;
        setActiveIdx(lineIdx);
      }

      const line = lines[lineIdx];
      if (line?.kind === "lyrics") {
        let wordIdx = -1;
        for (let i = 0; i < line.words.length; i++) {
          if ((line.words[i]?.start ?? Number.POSITIVE_INFINITY) <= lyricClock) wordIdx = i;
        }
        if (wordIdx !== activeWordIdxRef.current) {
          activeWordIdxRef.current = wordIdx;
          setActiveWordIdx(wordIdx);
        }
        const word = wordIdx >= 0 ? line.words[wordIdx] : undefined;
        const el = activeWordElRef.current;
        if (!reducedMotion && word && el) {
          const span = Math.max(0.05, word.end - word.start);
          const fill = Math.max(0, Math.min(1, (lyricClock - word.start) / span));
          el.style.setProperty("--kb-fill", `${(fill * 100).toFixed(1)}%`);
        }
      } else if (line?.kind === "lead-in") {
        const secondsLeft = Math.max(0, line.end - lyricClock);
        const dots = Math.max(0, Math.min(3, Math.ceil(secondsLeft)));
        setLeadDots((prev) => (prev === dots ? prev : dots));
      }
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [loadState, lines, duration, reducedMotion]);

  // ----- keep the current line under the spotlight -----
  useEffect(() => {
    const container = listRef.current;
    const el = activeIdx >= 0 ? lineElsRef.current.get(activeIdx) : undefined;
    if (!container || !el) return;
    const target = el.offsetTop - container.clientHeight * 0.38;
    container.scrollTo({ top: target, behavior: reducedMotion ? "auto" : "smooth" });
  }, [activeIdx, reducedMotion]);

  // ----- transport -----
  const togglePlay = useCallback(() => {
    const player = playerRef.current;
    if (!player) return;
    if (player.playing) {
      player.pause();
    } else {
      // An autoplay block simply leaves us paused; the next tap is a gesture.
      void player.play().catch(() => undefined);
    }
  }, []);

  const seekBy = useCallback((delta: number) => {
    const player = playerRef.current;
    if (!player) return;
    player.seek(player.currentTime + delta);
  }, []);

  const seekToLine = useCallback((index: number) => {
    const player = playerRef.current;
    const line = lines[index];
    if (!player || !line) return;
    player.seek(Math.max(0, line.start + offsetMsRef.current / 1000 - LINE_SEEK_LEAD_SECONDS));
  }, [lines]);

  const seekToAdjacentLyric = useCallback((direction: 1 | -1) => {
    const from = activeIdxRef.current;
    let index = from + direction;
    while (index >= 0 && index < lines.length && lines[index]?.kind !== "lyrics") {
      index += direction;
    }
    if (index >= 0 && index < lines.length) seekToLine(index);
  }, [lines, seekToLine]);

  const changeGuideLevel = useCallback((level: number) => {
    setGuideLevel(level);
    if (level > 0) lastGuideLevelRef.current = level;
    playerRef.current?.setGuideVolume(level);
  }, []);

  const toggleGuide = useCallback(() => {
    changeGuideLevel(guideLevel > 0 ? 0 : lastGuideLevelRef.current);
  }, [changeGuideLevel, guideLevel]);

  const nudgeOffset = useCallback((deltaMs: number) => {
    const next = Math.max(
      -MAX_SYNC_OFFSET_MS,
      Math.min(MAX_SYNC_OFFSET_MS, offsetMsRef.current + deltaMs),
    );
    offsetMsRef.current = next;
    setOffsetMs(next);
    // Serialize writes so quick keyboard/button nudges cannot finish out of
    // order and leave IndexedDB with an older value than the one on screen.
    offsetWriteRef.current = offsetWriteRef.current
      .then(async () => {
        const record = await setKaraokeSyncOffset(track.id, next);
        if (record) onTranscriptSaved(record);
      })
      .catch(() => undefined);
  }, [onTranscriptSaved, track.id]);

  const toggleFullscreen = useCallback(() => {
    if (!fullscreenSupported) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else if (stageRef.current) {
      void stageRef.current.requestFullscreen().catch(() => undefined);
    }
  }, [fullscreenSupported]);

  useEffect(() => {
    if (!fullscreenSupported) return;
    const onChange = () => setIsFullscreen(document.fullscreenElement !== null);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, [fullscreenSupported]);

  // ----- keyboard controls -----
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target
        && (target.tagName === "INPUT"
          || target.tagName === "TEXTAREA"
          || target.tagName === "SELECT"
          || target.tagName === "BUTTON"
          || target.tagName === "A"
          || target.isContentEditable)
      ) {
        return;
      }
      switch (event.key) {
        case " ":
          event.preventDefault();
          togglePlay();
          break;
        case "ArrowLeft":
          event.preventDefault();
          seekBy(-SEEK_STEP_SECONDS);
          break;
        case "ArrowRight":
          event.preventDefault();
          seekBy(SEEK_STEP_SECONDS);
          break;
        case "ArrowUp":
          event.preventDefault();
          seekToAdjacentLyric(-1);
          break;
        case "ArrowDown":
          event.preventDefault();
          seekToAdjacentLyric(1);
          break;
        case "[":
          nudgeOffset(-OFFSET_STEP_MS);
          break;
        case "]":
          nudgeOffset(OFFSET_STEP_MS);
          break;
        case "g":
        case "G":
          toggleGuide();
          break;
        case "f":
        case "F":
          toggleFullscreen();
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [nudgeOffset, seekBy, seekToAdjacentLyric, toggleFullscreen, toggleGuide, togglePlay]);

  const guideAvailable = playerRef.current?.guideAvailable ?? true;
  const lyricNumber = useMemo(() => {
    if (activeIdx < 0) return 0;
    let count = 0;
    for (let i = 0; i <= activeIdx && i < lines.length; i++) {
      if (lines[i]?.kind === "lyrics") count += 1;
    }
    return count;
  }, [activeIdx, lines]);

  if (loadState === "error") {
    return (
      <div className="flex-1 grid place-items-center px-6">
        <div className="kb-panel max-w-sm w-full p-6 text-center space-y-4">
          <p className="kb-kicker">Stage trouble</p>
          <p className="text-sm" style={{ color: "var(--kb-dim)" }}>{loadError}</p>
          <button type="button" className="kb-btn kb-btn-ghost w-full" onClick={onExit}>
            Back to the setlist
          </button>
        </div>
      </div>
    );
  }

  return (
    <div ref={stageRef} className="kb-stage" style={{ minHeight: 0 }}>
      {/* Header */}
      <header className="flex items-center gap-3 px-4 py-3" style={{ borderBottom: "1px solid var(--kb-line)" }}>
        <button type="button" className="kb-icon-btn" onClick={onExit} aria-label="Back to Karaoke Boy home">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
            <path d="M15 6l-6 6 6 6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <div className="flex-1 min-w-0">
          <h1 className="kb-display truncate text-[16px]" style={{ color: "var(--kb-ink)" }}>
            {track.fileName.replace(/\.[^.]+$/, "")}
          </h1>
          <p className="text-[10px]" style={{ color: "var(--kb-faint)" }}>
            lyrics made on this device
          </p>
        </div>
        <button type="button" className="kb-btn kb-btn-ghost !min-h-[38px] !py-1.5 !px-3 !text-[12px]" onClick={onEdit}>
          Edit lyrics
        </button>
        {fullscreenSupported && (
          <button
            type="button"
            className="kb-icon-btn"
            onClick={toggleFullscreen}
            aria-pressed={isFullscreen}
            aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen stage"}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              {isFullscreen
                ? <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" strokeLinecap="round" strokeLinejoin="round" />
                : <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" strokeLinecap="round" strokeLinejoin="round" />}
            </svg>
          </button>
        )}
      </header>

      {/* Screen-reader play state — deliberately the only live region here. */}
      <div className="kb-sr-only" role="status">
        {playing
          ? `Playing · line ${Math.max(1, lyricNumber)} of ${lyricLineCount}`
          : "Paused"}
      </div>

      {/* Lyrics */}
      <ol ref={listRef} className="kb-lyrics" aria-label="Lyrics">
        {lines.map((line, index) => {
          const isActive = index === activeIdx;
          if (line.kind === "lead-in") {
            return (
              <li
                key={index}
                ref={(el) => {
                  if (el) lineElsRef.current.set(index, el);
                  else lineElsRef.current.delete(index);
                }}
                className="kb-lyric-line kb-leadin"
                aria-current={isActive ? "true" : undefined}
                aria-label="Instrumental break"
                onClick={() => seekToLine(index)}
              >
                {"♪"}{isActive ? ` ${"·".repeat(Math.max(0, leadDots))}` : " · · ·"}
              </li>
            );
          }
          return (
            <li
              key={index}
              ref={(el) => {
                if (el) lineElsRef.current.set(index, el);
                else lineElsRef.current.delete(index);
              }}
              className="kb-lyric-line"
              aria-current={isActive ? "true" : undefined}
              onClick={() => seekToLine(index)}
            >
              {line.words.map((word, wordIndex) => {
                const sung = isActive && wordIndex < activeWordIdx;
                const active = isActive && wordIndex === activeWordIdx;
                return (
                  <span
                    key={wordIndex}
                    className="kb-word"
                    data-sung={sung ? "true" : undefined}
                    data-active={active ? "true" : undefined}
                    ref={active ? (el) => { activeWordElRef.current = el; } : undefined}
                  >
                    {word.text}
                  </span>
                );
              })}
            </li>
          );
        })}
      </ol>

      {/* Finished overlay */}
      {ended && (
        <div className="absolute inset-x-0 top-1/3 grid place-items-center px-6 pointer-events-none">
          <div className="kb-panel p-6 text-center space-y-3 pointer-events-auto kb-fade-up">
            <p className="kb-kicker">That's the song</p>
            <button
              type="button"
              className="kb-btn kb-btn-primary"
              onClick={() => {
                playerRef.current?.seek(0);
                void playerRef.current?.play().catch(() => undefined);
              }}
            >
              Sing it again
            </button>
          </div>
        </div>
      )}

      {/* Control bar */}
      <div className="kb-controlbar space-y-2.5">
        {/* Seek row */}
        <div className="flex items-center gap-3 max-w-2xl mx-auto w-full">
          <span className="text-[11px] tabular-nums w-10 text-right" style={{ color: "var(--kb-dim)" }}>
            {formatTime(timeLabel)}
          </span>
          <input
            type="range"
            className="kb-range flex-1"
            min={0}
            max={Math.max(1, duration)}
            step={0.1}
            value={Math.min(timeLabel, duration)}
            onChange={(event) => playerRef.current?.seek(Number(event.target.value))}
            aria-label="Seek"
            aria-valuetext={`${formatTime(timeLabel)} of ${formatTime(duration)}`}
            disabled={loadState !== "ready"}
          />
          <span className="text-[11px] tabular-nums w-10" style={{ color: "var(--kb-faint)" }}>
            {formatTime(duration)}
          </span>
        </div>

        {/* Transport + adjustments */}
        <div className="flex items-center justify-center gap-2.5 max-w-2xl mx-auto w-full flex-wrap">
          <button
            type="button"
            className="kb-play-btn"
            onClick={togglePlay}
            disabled={loadState !== "ready"}
            aria-label={playing ? "Pause" : "Play"}
          >
            {playing ? (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <rect x="6" y="4" width="4" height="16" rx="1" />
                <rect x="14" y="4" width="4" height="16" rx="1" />
              </svg>
            ) : (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M8 5v14l11-7z" />
              </svg>
            )}
          </button>

          {/* Guide vocal */}
          <div
            className="flex items-center gap-2 rounded-[10px] px-3 h-[44px]"
            style={{ border: "1px solid var(--kb-line)", background: "var(--kb-panel)" }}
            role="group"
            aria-label="Guide vocal"
          >
            <button
              type="button"
              onClick={toggleGuide}
              aria-pressed={guideLevel > 0}
              disabled={loadState !== "ready" || !guideAvailable}
              className="text-[11px] font-bold uppercase tracking-[0.14em] bg-transparent border-0 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 p-0"
              style={{ color: guideLevel > 0 ? "var(--kb-ember)" : "var(--kb-faint)", fontFamily: "var(--kb-display)" }}
              title={guideAvailable ? "Toggle guide vocal (G)" : "No vocals stem saved for this track"}
            >
              Guide
            </button>
            <input
              type="range"
              className="kb-range w-20"
              min={0}
              max={1}
              step={0.05}
              value={guideLevel}
              onChange={(event) => changeGuideLevel(Number(event.target.value))}
              aria-label="Guide vocal level"
              disabled={loadState !== "ready" || !guideAvailable}
            />
          </div>

          {/* Lyric timing nudge */}
          <div
            className="flex items-center gap-1.5 rounded-[10px] px-2 h-[44px]"
            style={{ border: "1px solid var(--kb-line)", background: "var(--kb-panel)" }}
            role="group"
            aria-label="Lyric timing"
          >
            <button
              type="button"
              className="kb-icon-btn !w-8 !h-8 !border-0 !bg-transparent"
              onClick={() => nudgeOffset(-OFFSET_STEP_MS)}
              aria-label="Show lyrics 50 milliseconds earlier"
              title="Lyrics earlier ( [ )"
            >
              −
            </button>
            <span
              className="text-[11px] tabular-nums min-w-[52px] text-center"
              style={{ color: offsetMs === 0 ? "var(--kb-faint)" : "var(--kb-ember)" }}
            >
              {offsetMs === 0 ? "in sync" : `${offsetMs > 0 ? "+" : ""}${(offsetMs / 1000).toFixed(2)}s`}
            </span>
            <button
              type="button"
              className="kb-icon-btn !w-8 !h-8 !border-0 !bg-transparent"
              onClick={() => nudgeOffset(OFFSET_STEP_MS)}
              aria-label="Show lyrics 50 milliseconds later"
              title="Lyrics later ( ] )"
            >
              +
            </button>
          </div>
        </div>

        <p className="text-center text-[9px] tracking-[0.08em] hidden sm:block" style={{ color: "var(--kb-faint)" }}>
          space play · ←→ seek · ↑↓ lines · [ ] timing · G guide · F fullscreen
        </p>
      </div>
    </div>
  );
}
