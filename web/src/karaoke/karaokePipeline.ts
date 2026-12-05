/**
 * Karaoke Boy preparation pipeline.
 *
 * One honest, resumable path from "I have a song" to "I can sing it":
 *   fetch YouTube audio (bounded courier) → 2-stem Splitboy separation →
 *   local Whisper transcription of the isolated vocals → saved session.
 *
 * Model residency stays bounded by sequencing: `separateAndSave` terminates
 * its Demucs worker before resolving, and `transcribeVocals` is only invoked
 * afterwards, so the two large inference sessions are never resident
 * together. Errors carry the phase they happened in plus a resume point so
 * retries never redo completed work.
 */

import { getStemBlob, saveKaraokeTranscript, type TrackRecord } from "../db";
import { separateAndSave, type SeparationProgress } from "../separator";
import { downloadYouTubeAudio } from "../youtubeDownload";
import { youtubeVideoId } from "../crateHandoff";
import { KaraokeTranscriptionError, transcribeVocals } from "./transcriber";
import type { KaraokeTranscriptRecord } from "./types";

const MODEL_URL = "/api/model/htdemucs.onnx";

export type KaraokePhase = "downloading" | "splitting" | "transcribing";

export type KaraokeSource =
  | { kind: "youtube"; url: string; sourceKey: string }
  | { kind: "file"; file: File; sourceKey?: string }
  | { kind: "track"; track: TrackRecord };

export interface KaraokePrepareProgress {
  phase: KaraokePhase;
  /** 0..1 across every phase this run still had to do. */
  overall: number;
  detail: string;
  /** True while the running phase cannot be safely cancelled. */
  uncancellable: boolean;
}

export interface KaraokePrepareResult {
  track: TrackRecord;
  transcript: KaraokeTranscriptRecord;
}

export class KaraokePrepareError extends Error {
  readonly phase: KaraokePhase;
  /** Restart from here instead of the original source; completed work is kept. */
  readonly resume: KaraokeSource;
  readonly cancelled: boolean;

  constructor(phase: KaraokePhase, message: string, resume: KaraokeSource, cancelled = false) {
    super(message);
    this.name = "KaraokePrepareError";
    this.phase = phase;
    this.resume = resume;
    this.cancelled = cancelled;
  }
}

/** Mode-aware Splitboy source key, shared with the Crate Boy handoff format. */
export function karaokeSourceKey(url: string): string | null {
  const videoId = youtubeVideoId(url);
  return videoId ? `youtube:${videoId}:2` : null;
}

/** A saved split usable for karaoke: 2 stems with vocals + instrumental. */
export function isKaraokeEligible(track: TrackRecord): boolean {
  return (
    track.stemMode === "2"
    && track.stemNames.includes("vocals")
    && track.stemNames.includes("instrumental")
  );
}

/** Find a saved split that makes re-splitting this YouTube URL unnecessary. */
export function findReusableTrack(
  tracks: readonly TrackRecord[],
  url: string,
): TrackRecord | null {
  const videoId = youtubeVideoId(url);
  if (!videoId) return null;
  const sourceKey = `youtube:${videoId}:2`;
  const legacyKey = `youtube:${videoId}`;
  return (
    tracks.find(
      (track) =>
        isKaraokeEligible(track)
        && (track.sourceKey === sourceKey
          || (track.sourceKey === legacyKey && track.stemMode === "2")),
    ) ?? null
  );
}

interface PhaseWindow {
  from: number;
  to: number;
}

function phaseWindows(source: KaraokeSource): Record<KaraokePhase, PhaseWindow> {
  if (source.kind === "youtube") {
    return {
      downloading: { from: 0, to: 0.12 },
      splitting: { from: 0.12, to: 0.66 },
      transcribing: { from: 0.66, to: 1 },
    };
  }
  if (source.kind === "file") {
    return {
      downloading: { from: 0, to: 0 },
      splitting: { from: 0, to: 0.6 },
      transcribing: { from: 0.6, to: 1 },
    };
  }
  return {
    downloading: { from: 0, to: 0 },
    splitting: { from: 0, to: 0 },
    transcribing: { from: 0, to: 1 },
  };
}

function throwIfCancelled(signal: AbortSignal | undefined, phase: KaraokePhase, resume: KaraokeSource): void {
  if (signal?.aborted) {
    throw new KaraokePrepareError(phase, "Cancelled.", resume, true);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Run the full preparation flow. `onProgress` receives one continuous 0..1
 * bar plus honest per-phase copy. Cancellation is honored between phases and
 * inside the download/transcription phases; separation runs to completion
 * once started (its checkpoints make the work durable either way).
 */
export async function prepareKaraokeSession(
  source: KaraokeSource,
  options: {
    language?: string | null;
    onProgress?: (progress: KaraokePrepareProgress) => void;
    signal?: AbortSignal;
  } = {},
): Promise<KaraokePrepareResult> {
  const windows = phaseWindows(source);
  const report = (phase: KaraokePhase, local: number, detail: string, uncancellable = false) => {
    const window = windows[phase];
    const bounded = Math.max(0, Math.min(1, local));
    options.onProgress?.({
      phase,
      overall: window.from + (window.to - window.from) * bounded,
      detail,
      uncancellable,
    });
  };

  // Phase 1 — fetch audio through the existing bounded YouTube courier.
  let file: File | null = null;
  let sourceKey: string | undefined;
  if (source.kind === "youtube") {
    sourceKey = source.sourceKey;
    report("downloading", 0, "Fetching the song's audio from YouTube…");
    try {
      file = await downloadYouTubeAudio("", source.url, (fraction) => {
        report("downloading", fraction, `Fetching audio · ${Math.round(fraction * 100)}%`);
      }, options.signal);
    } catch (error) {
      if (options.signal?.aborted || (error as Error).name === "AbortError") {
        throw new KaraokePrepareError("downloading", "Cancelled.", source, true);
      }
      throw new KaraokePrepareError(
        "downloading",
        `The song could not be fetched: ${messageOf(error)}`,
        source,
      );
    }
  } else if (source.kind === "file") {
    file = source.file;
    sourceKey = source.sourceKey;
  }

  // Phase 2 — 2-stem Splitboy separation, on this device.
  let track: TrackRecord;
  if (source.kind === "track") {
    track = source.track;
  } else {
    const resumeFromFile: KaraokeSource = { kind: "file", file: file!, sourceKey };
    throwIfCancelled(options.signal, "splitting", resumeFromFile);
    report("splitting", 0, "Separating vocals from the band, on this device…", true);
    try {
      track = await separateAndSave(
        file!,
        "2",
        MODEL_URL,
        (progress: SeparationProgress) => {
          report("splitting", progress.progress, progress.message, true);
        },
        undefined,
        undefined,
        sourceKey,
      );
    } catch (error) {
      throw new KaraokePrepareError("splitting", messageOf(error), resumeFromFile);
    }
    // The separation worker and its model session are gone at this point;
    // only now may the transcription model come up.
  }

  // Phase 3 — local transcription of the isolated vocal.
  const resumeFromTrack: KaraokeSource = { kind: "track", track };
  throwIfCancelled(options.signal, "transcribing", resumeFromTrack);
  report("transcribing", 0, "Reading the vocal stem…");
  let vocals: Blob | null;
  try {
    vocals = await getStemBlob(track.id, "vocals");
  } catch (error) {
    throw new KaraokePrepareError("transcribing", messageOf(error), resumeFromTrack);
  }
  if (!vocals) {
    throw new KaraokePrepareError(
      "transcribing",
      "The saved vocals stem is missing from this browser. Re-split the song to sing it.",
      resumeFromTrack,
    );
  }

  const stageWindows = {
    "preparing-audio": { from: 0, to: 0.06 },
    "loading-model": { from: 0.06, to: 0.38 },
    transcribing: { from: 0.38, to: 1 },
    complete: { from: 1, to: 1 },
  } as const;
  try {
    const transcript = await transcribeVocals(vocals, {
      language: options.language ?? null,
      signal: options.signal,
      onProgress: (progress) => {
        const window = stageWindows[progress.stage];
        report(
          "transcribing",
          window.from + (window.to - window.from) * progress.progress,
          progress.message,
        );
      },
    });
    const record = await saveKaraokeTranscript(track.id, transcript);
    report("transcribing", 1, "Timed lyrics ready");
    return { track, transcript: record };
  } catch (error) {
    if (error instanceof KaraokeTranscriptionError && error.code === "cancelled") {
      throw new KaraokePrepareError("transcribing", "Cancelled.", resumeFromTrack, true);
    }
    throw new KaraokePrepareError("transcribing", messageOf(error), resumeFromTrack);
  }
}
