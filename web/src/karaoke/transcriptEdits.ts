/**
 * Timing-preserving transcript edits.
 *
 * Sung-word ASR is imperfect, so users can rewrite a displayed line. Edits
 * re-fit the new text onto the line's existing timed word slots instead of
 * inventing timestamps: every kept word keeps a start/end the model actually
 * heard, so highlighting stays in sync after any number of edits.
 */

import { groupWords, normalizeWordTimestamps } from "./lyrics";
import type { KaraokeWord } from "./types";

/**
 * Apply an edited line back onto the flat word list.
 *
 * `lineIndex` addresses the output of `groupWords(words)` (lead-in rows
 * included), which is deterministic, so callers can pass the index of the
 * line they rendered. Rules:
 *   - token i takes the timing of word slot i;
 *   - extra tokens merge into the last slot (its timing spans them);
 *   - fewer tokens drop the trailing slots;
 *   - empty text removes the line's words entirely.
 *
 * Returns the new full word list, or null when the index does not address an
 * editable lyric line.
 */
export function applyLineEdit(
  words: readonly KaraokeWord[],
  lineIndex: number,
  newText: string,
): KaraokeWord[] | null {
  const normalized = normalizeWordTimestamps(words);
  const lines = groupWords(normalized);
  const target = lines[lineIndex];
  if (!target || target.kind !== "lyrics") return null;

  // Global offset of this line's first word: lyric lines partition the
  // normalized word sequence in order.
  let offset = 0;
  for (let i = 0; i < lineIndex; i++) {
    const line = lines[i];
    if (line && line.kind === "lyrics") offset += line.words.length;
  }
  const slotCount = target.words.length;

  const tokens = newText.trim().split(/\s+/u).filter((token) => token.length > 0);
  const replacement: KaraokeWord[] = [];
  if (tokens.length > 0) {
    const usedSlots = Math.min(tokens.length, slotCount);
    for (let slot = 0; slot < usedSlots; slot++) {
      const timing = normalized[offset + slot]!;
      const text = slot === usedSlots - 1
        ? tokens.slice(slot).join(" ")
        : tokens[slot]!;
      replacement.push({ text, start: timing.start, end: timing.end });
    }
  }

  return [
    ...normalized.slice(0, offset),
    ...replacement,
    ...normalized.slice(offset + slotCount),
  ];
}
