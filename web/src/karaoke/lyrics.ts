import type {
  KaraokeLeadInLine,
  KaraokeLine,
  KaraokeLyricLine,
  KaraokeWord,
} from "./types";

export const LINE_PAUSE_SECONDS = 0.8;
export const LINE_MAX_WORDS = 8;
export const LINE_MAX_WIDTH = 42;
export const LINE_MAX_DURATION_SECONDS = 6;
export const BLANK_LEAD_IN_SECONDS = 1.5;
export const WORD_FALLBACK_DURATION_SECONDS = 0.8;
export const MAX_SYNC_OFFSET_MS = 30_000;

const TERMINAL_PUNCTUATION = /[.!?;:,…。！？；：，]["'’”)\]]*$/u;
const NO_LEADING_SPACE = /^[,.…!?;:、。！？；：，%"'’”)\]]/u;
const WIDE_CHARACTER = /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/u;

export interface NormalizeWordOptions {
  durationSeconds?: number;
  offsetSeconds?: number;
  fallbackDurationSeconds?: number;
}

export interface GroupWordsOptions {
  pauseSeconds?: number;
  maxWords?: number;
  maxWidth?: number;
  maxDurationSeconds?: number;
  blankLeadInSeconds?: number;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  words: readonly KaraokeWord[];
}

interface WordCandidate {
  text: string;
  start: number;
  end: number | null;
  sourceIndex: number;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function rawWords(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const chunks = (value as { chunks?: unknown }).chunks;
    if (Array.isArray(chunks)) return chunks;
  }
  return [];
}

function wordCandidate(value: unknown, sourceIndex: number, offset: number): WordCandidate | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const text = typeof record.text === "string" ? record.text.trim() : "";
  if (!text) return null;

  let start = finiteNumber(record.start);
  let end = finiteNumber(record.end);
  if (Array.isArray(record.timestamp)) {
    start = finiteNumber(record.timestamp[0]);
    end = finiteNumber(record.timestamp[1]);
  }
  if (start === null) return null;
  return { text, start: start + offset, end: end === null ? null : end + offset, sourceIndex };
}

/**
 * Turns unknown model/storage output into finite, chronological, duration-bounded words.
 * Malformed and blank entries are dropped; missing/reversed ends receive a short fallback.
 */
export function normalizeWordTimestamps(
  value: unknown,
  options: NormalizeWordOptions = {},
): KaraokeWord[] {
  const duration = finiteNumber(options.durationSeconds);
  const upperBound = duration !== null && duration >= 0 ? duration : Number.POSITIVE_INFINITY;
  const offset = finiteNumber(options.offsetSeconds) ?? 0;
  const fallback = Math.max(
    0.01,
    finiteNumber(options.fallbackDurationSeconds) ?? WORD_FALLBACK_DURATION_SECONDS,
  );
  const candidates = rawWords(value)
    .map((item, index) => wordCandidate(item, index, offset))
    .filter((item): item is WordCandidate => item !== null && item.start <= upperBound)
    .sort((left, right) => left.start - right.start || left.sourceIndex - right.sourceIndex);

  return candidates.map((candidate, index) => {
    const start = Math.max(0, Math.min(candidate.start, upperBound));
    const nextStartRaw = candidates[index + 1]?.start;
    const nextStart = nextStartRaw === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(start, Math.min(nextStartRaw, upperBound));
    const proposedEnd = candidate.end !== null && candidate.end >= start
      ? candidate.end
      : Math.min(start + fallback, nextStart);
    const end = Math.max(start, Math.min(proposedEnd, upperBound));
    return { text: candidate.text, start, end };
  });
}

function normalizedToken(text: string): string {
  return text.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Merge overlapping worker segments at their midpoint and remove boundary duplicates. */
export function mergeTranscriptSegments(segments: readonly TranscriptSegment[]): KaraokeWord[] {
  const ordered = [...segments]
    .filter((segment) => Number.isFinite(segment.start) && Number.isFinite(segment.end) && segment.end > segment.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const kept: KaraokeWord[] = [];

  ordered.forEach((segment, index) => {
    const previous = ordered[index - 1];
    const next = ordered[index + 1];
    const lower = previous && previous.end > segment.start
      ? (previous.end + segment.start) / 2
      : segment.start;
    const upper = next && segment.end > next.start
      ? (segment.end + next.start) / 2
      : segment.end;
    const words = normalizeWordTimestamps(segment.words, {
      durationSeconds: segment.end,
    });
    for (const word of words) {
      if (word.start < lower || word.start >= upper) continue;
      const prior = kept[kept.length - 1];
      if (
        prior &&
        normalizedToken(prior.text) === normalizedToken(word.text) &&
        Math.abs(prior.start - word.start) < 0.3
      ) {
        continue;
      }
      kept.push(word);
    }
  });
  return kept.sort((left, right) => left.start - right.start || left.end - right.end);
}

function appendWordText(text: string, word: string): string {
  if (!text || NO_LEADING_SPACE.test(word)) return `${text}${word}`;
  return `${text} ${word}`;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const character of text) width += WIDE_CHARACTER.test(character) ? 2 : 1;
  return width;
}

function lyricLine(words: KaraokeWord[]): KaraokeLyricLine {
  const first = words[0]!;
  const last = words[words.length - 1]!;
  return {
    kind: "lyrics",
    words,
    start: first.start,
    end: last.end,
    text: words.reduce((text, word) => appendWordText(text, word.text), ""),
  };
}

function canMergeSingleWord(
  previous: KaraokeLyricLine,
  current: KaraokeLyricLine,
  options: Required<Omit<GroupWordsOptions, "blankLeadInSeconds">>,
): boolean {
  if (current.words.length !== 1 || current.end - current.start >= 1) return false;
  if (TERMINAL_PUNCTUATION.test(previous.words[previous.words.length - 1]?.text ?? "")) return false;
  if (current.start - previous.end >= options.pauseSeconds) return false;
  const combinedText = appendWordText(previous.text, current.text);
  return previous.words.length + 1 <= options.maxWords
    && displayWidth(combinedText) <= options.maxWidth
    && current.end - previous.start <= options.maxDurationSeconds;
}

function leadIn(start: number, end: number): KaraokeLeadInLine {
  return { kind: "lead-in", words: [], start, end, text: "" };
}

/**
 * Deterministically derives display lines. Lines break on punctuation, pauses,
 * word/width/duration limits, and receive blank lead-ins after long gaps.
 */
export function groupWords(
  value: readonly KaraokeWord[],
  options: GroupWordsOptions = {},
): KaraokeLine[] {
  const settings = {
    pauseSeconds: Math.max(0, options.pauseSeconds ?? LINE_PAUSE_SECONDS),
    maxWords: Math.max(1, Math.floor(options.maxWords ?? LINE_MAX_WORDS)),
    maxWidth: Math.max(1, Math.floor(options.maxWidth ?? LINE_MAX_WIDTH)),
    maxDurationSeconds: Math.max(0.01, options.maxDurationSeconds ?? LINE_MAX_DURATION_SECONDS),
  };
  const blankLeadInSeconds = Math.max(0, options.blankLeadInSeconds ?? BLANK_LEAD_IN_SECONDS);
  const words = normalizeWordTimestamps(value);
  if (words.length === 0) return [];

  const rawLines: KaraokeLyricLine[] = [];
  let current: KaraokeWord[] = [];
  for (const word of words) {
    const previous = current[current.length - 1];
    const proposedText = current.reduce((text, item) => appendWordText(text, item.text), "");
    const nextText = appendWordText(proposedText, word.text);
    const shouldBreak = previous !== undefined && (
      TERMINAL_PUNCTUATION.test(previous.text)
      || word.start - previous.end >= settings.pauseSeconds
      || current.length >= settings.maxWords
      || displayWidth(nextText) > settings.maxWidth
      || word.end - current[0]!.start > settings.maxDurationSeconds
    );
    if (shouldBreak) {
      rawLines.push(lyricLine(current));
      current = [];
    }
    current.push(word);
  }
  if (current.length > 0) rawLines.push(lyricLine(current));

  const merged: KaraokeLyricLine[] = [];
  for (const line of rawLines) {
    const previous = merged[merged.length - 1];
    if (previous && canMergeSingleWord(previous, line, settings)) {
      merged[merged.length - 1] = lyricLine([...previous.words, ...line.words]);
    } else {
      merged.push(line);
    }
  }

  const result: KaraokeLine[] = [];
  let priorEnd = 0;
  for (const line of merged) {
    if (line.start - priorEnd >= blankLeadInSeconds && line.start > priorEnd) {
      result.push(leadIn(priorEnd, line.start));
    }
    result.push(line);
    priorEnd = line.end;
  }
  return result;
}

export function normalizeSyncOffsetMs(value: unknown): number {
  const number = finiteNumber(value) ?? 0;
  return Math.round(Math.max(-MAX_SYNC_OFFSET_MS, Math.min(number, MAX_SYNC_OFFSET_MS)));
}
