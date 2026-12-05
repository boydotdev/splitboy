export const KARAOKE_TRANSCRIPT_VERSION = 1 as const;

export type KaraokeTranscriptionDevice = "wasm" | "webgpu";

export interface KaraokeWord {
  /** Display text for one timed word. Whitespace-only words are never retained. */
  text: string;
  /** Seconds from the beginning of the vocals stem. */
  start: number;
  /** Seconds from the beginning of the vocals stem; always >= start. */
  end: number;
}

export interface KaraokeLyricLine {
  kind: "lyrics";
  words: KaraokeWord[];
  start: number;
  end: number;
  text: string;
}

/** A deterministic spacer before lyrics after a meaningful instrumental gap. */
export interface KaraokeLeadInLine {
  kind: "lead-in";
  words: [];
  start: number;
  end: number;
  text: "";
}

export type KaraokeLine = KaraokeLyricLine | KaraokeLeadInLine;

export interface KaraokeModelIdentity {
  id: string;
  revision: string;
  runtime: string;
  device: KaraokeTranscriptionDevice;
}

export interface KaraokeTranscript {
  words: KaraokeWord[];
  model: KaraokeModelIdentity;
  language: string | null;
  createdAt: number;
  /** Positive values display lyrics later; negative values display them earlier. */
  offsetMs: number;
}

/** Stored separately from TrackRecord so existing Splitboy metadata stays unchanged. */
export interface KaraokeTranscriptRecord extends KaraokeTranscript {
  trackId: number;
  version: typeof KARAOKE_TRANSCRIPT_VERSION;
}

export type KaraokeTranscriptionStage =
  | "preparing-audio"
  | "loading-model"
  | "transcribing"
  | "complete";

export interface KaraokeTranscriptionProgress {
  stage: KaraokeTranscriptionStage;
  /** Stage-local progress in the inclusive range 0..1. */
  progress: number;
  message: string;
  modelId: string;
  device?: KaraokeTranscriptionDevice;
  loadedBytes?: number;
  totalBytes?: number;
}

export type KaraokeTranscriptionErrorCode =
  | "unsupported"
  | "runtime"
  | "model"
  | "download"
  | "transcription"
  | "cancelled";
