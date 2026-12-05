/**
 * Transcript review & correction.
 *
 * Sung-word ASR is imperfect by nature, so this screen is honest about it
 * and makes fixing cheap: every line is inline-editable, edits re-fit onto
 * the model's timed word slots (timing preserved), and a full re-listen with
 * an explicit language choice is one tap away.
 */

import { useMemo, useState } from "react";
import { saveKaraokeTranscript, type TrackRecord } from "../db";
import { groupWords } from "./lyrics";
import { applyLineEdit } from "./transcriptEdits";
import type { KaraokeTranscriptRecord } from "./types";

const LANGUAGE_CHOICES: Array<{ value: string; label: string }> = [
  { value: "", label: "Auto-detect" },
  { value: "en", label: "English" },
  { value: "es", label: "Spanish" },
  { value: "fr", label: "French" },
  { value: "de", label: "German" },
  { value: "pt", label: "Portuguese" },
  { value: "it", label: "Italian" },
  { value: "ja", label: "Japanese" },
  { value: "ko", label: "Korean" },
];

interface Props {
  track: TrackRecord;
  transcript: KaraokeTranscriptRecord;
  onSing: () => void;
  onBack: () => void;
  onRetranscribe: (language: string | null) => void;
  onDelete: () => void;
  onTranscriptSaved: (record: KaraokeTranscriptRecord) => void;
}

function formatTime(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${(whole % 60).toString().padStart(2, "0")}`;
}

export default function TranscriptReview({
  track,
  transcript,
  onSing,
  onBack,
  onRetranscribe,
  onDelete,
  onTranscriptSaved,
}: Props) {
  const lines = useMemo(() => groupWords(transcript.words), [transcript.words]);
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [language, setLanguage] = useState(transcript.language ?? "");
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const beginEdit = (index: number, text: string) => {
    setEditingIdx(index);
    setDraft(text);
    setSaveError(null);
  };

  const commitEdit = async () => {
    if (editingIdx === null) return;
    const nextWords = applyLineEdit(transcript.words, editingIdx, draft);
    setEditingIdx(null);
    if (!nextWords) return;
    try {
      const record = await saveKaraokeTranscript(track.id, {
        ...transcript,
        words: nextWords,
      });
      onTranscriptSaved(record);
    } catch (error) {
      setSaveError(
        `The edit could not be saved: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  return (
    <main className="flex-1 w-full max-w-xl mx-auto px-4 py-5 space-y-4">
      <div className="flex items-center gap-3">
        <button type="button" className="kb-icon-btn" onClick={onBack} aria-label="Back to Karaoke Boy home">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
            <path d="M15 6l-6 6 6 6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <div className="flex-1 min-w-0">
          <p className="kb-kicker">Check the words</p>
          <h1 className="kb-display text-[22px] truncate" style={{ color: "var(--kb-ink)" }}>
            {track.fileName.replace(/\.[^.]+$/, "")}
          </h1>
        </div>
        <button type="button" className="kb-btn kb-btn-primary" onClick={onSing}>
          Sing it
        </button>
      </div>

      <p className="text-[12px] leading-relaxed" style={{ color: "var(--kb-dim)" }}>
        Tap a line to edit the words.
      </p>

      {saveError && (
        <p role="alert" className="text-[12px] rounded-lg px-3 py-2" style={{ color: "var(--kb-danger)", border: "1px solid rgba(255,93,93,0.3)" }}>
          {saveError}
        </p>
      )}

      {/* Lines */}
      <ol className="kb-panel divide-y divide-white/10 overflow-hidden" aria-label="Transcribed lines">
        {lines.map((line, index) => {
          if (line.kind === "lead-in") {
            return (
              <li key={index} className="px-4 py-2 text-center text-[11px] tracking-[0.4em]" style={{ color: "var(--kb-faint)" }}>
                · instrumental ·
              </li>
            );
          }
          const isEditing = editingIdx === index;
          return (
            <li key={index} className="px-4 py-2.5 flex items-start gap-3">
              <span className="text-[10px] tabular-nums pt-1 w-9 shrink-0 text-right" style={{ color: "var(--kb-faint)" }}>
                {formatTime(line.start)}
              </span>
              {isEditing ? (
                <form
                  className="flex-1 flex items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void commitEdit();
                  }}
                >
                  <label htmlFor={`kb-line-edit-${index}`} className="kb-sr-only">
                    Edit line starting at {formatTime(line.start)}
                  </label>
                  <input
                    id={`kb-line-edit-${index}`}
                    className="kb-input !min-h-[38px] !py-1.5 text-[13px]"
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    autoFocus
                    onKeyDown={(event) => {
                      if (event.key === "Escape") setEditingIdx(null);
                    }}
                  />
                  <button type="submit" className="kb-btn kb-btn-primary !min-h-[38px] !py-1 !px-3 !text-[11px]">
                    Save
                  </button>
                  <button
                    type="button"
                    className="kb-btn kb-btn-ghost !min-h-[38px] !py-1 !px-3 !text-[11px]"
                    onClick={() => setEditingIdx(null)}
                  >
                    Cancel
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  className="flex-1 text-left text-[14px] leading-snug bg-transparent border-0 cursor-text p-0"
                  style={{ color: "var(--kb-ink)" }}
                  onClick={() => beginEdit(index, line.text)}
                >
                  {line.text}
                  <span className="kb-sr-only"> — activate to edit</span>
                </button>
              )}
            </li>
          );
        })}
      </ol>

      {/* Re-listen + housekeeping */}
      <div className="kb-panel p-4 space-y-3">
        <div className="flex items-center gap-2 flex-wrap">
          <label htmlFor="kb-language" className="text-[12px]" style={{ color: "var(--kb-dim)" }}>
            Language
          </label>
          <select
            id="kb-language"
            className="kb-input !w-auto !min-h-[38px] !py-1.5 text-[13px]"
            value={language}
            onChange={(event) => setLanguage(event.target.value)}
          >
            {LANGUAGE_CHOICES.map((choice) => (
              <option key={choice.value} value={choice.value}>{choice.label}</option>
            ))}
          </select>
          <button
            type="button"
            className="kb-btn kb-btn-ghost !text-[12px]"
            onClick={() => onRetranscribe(language || null)}
          >
            Listen again
          </button>
        </div>
        <p className="text-[11px]" style={{ color: "var(--kb-faint)" }}>
          Re-listening replaces these lyrics (and any edits) once the new pass
          finishes. Model: {transcript.model.id.split("/").pop()} · {transcript.model.device}
          {transcript.language ? ` · ${transcript.language}` : " · auto language"}
        </p>
        <div className="pt-1" style={{ borderTop: "1px dashed var(--kb-line)" }}>
          {confirmingDelete ? (
            <div className="flex items-center gap-2 pt-2">
              <span className="text-[12px]" style={{ color: "var(--kb-dim)" }}>
                Remove these lyrics? The saved split stays in Splitboy.
              </span>
              <button type="button" className="kb-btn kb-btn-danger !min-h-[36px] !py-1 !px-3 !text-[11px]" onClick={onDelete}>
                Remove
              </button>
              <button
                type="button"
                className="kb-btn kb-btn-ghost !min-h-[36px] !py-1 !px-3 !text-[11px]"
                onClick={() => setConfirmingDelete(false)}
              >
                Keep
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="text-[11px] bg-transparent border-0 cursor-pointer p-0 pt-2 underline underline-offset-2"
              style={{ color: "var(--kb-faint)" }}
              onClick={() => setConfirmingDelete(true)}
            >
              Remove lyrics for this track
            </button>
          )}
        </div>
      </div>
    </main>
  );
}
