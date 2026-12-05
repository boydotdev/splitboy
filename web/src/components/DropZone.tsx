import { useCallback, useRef, useState } from "react";

const ACCEPTED_TYPES = new Set([
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/flac",
  "audio/ogg",
  "audio/aac",
  "audio/mp4",
  "audio/webm",
]);

const ACCEPTED_EXTENSIONS = new Set([
  ".mp3",
  ".wav",
  ".flac",
  ".ogg",
  ".aac",
  ".m4a",
  ".weba",
  ".webm",
]);

interface Props {
  onFiles: (files: File[]) => void;
  onError?: (message: string) => void;
  disabled?: boolean;
  compact?: boolean;
}

function isAccepted(file: File) {
  if (ACCEPTED_TYPES.has(file.type)) return true;
  const ext = "." + file.name.split(".").pop()?.toLowerCase();
  return ACCEPTED_EXTENSIONS.has(ext);
}

export default function DropZone({ onFiles, onError, disabled, compact }: Props) {
  const [isDragging, setIsDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(false);
      if (disabled) return;

      const files = Array.from(e.dataTransfer.files);
      const accepted = files.filter(isAccepted);
      if (accepted.length > 0) {
        onFiles(accepted);
      }
      if (accepted.length !== files.length) {
        onError?.("Some files were skipped. Choose MP3, WAV, FLAC, OGG, AAC, M4A, or WebM audio.");
      }
    },
    [onFiles, onError, disabled],
  );

  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      if (!disabled) setIsDragging(true);
    },
    [disabled],
  );

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDragging(false);
  }, []);

  const handleClick = useCallback(() => {
    if (!disabled) inputRef.current?.click();
  }, [disabled]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        handleClick();
      }
    },
    [handleClick],
  );

  const handleFileInput = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      const accepted = files.filter(isAccepted);
      if (accepted.length > 0) {
        onFiles(accepted);
      }
      if (accepted.length !== files.length) {
        onError?.("Some files were skipped. Choose MP3, WAV, FLAC, OGG, AAC, M4A, or WebM audio.");
      }
      e.target.value = "";
    },
    [onFiles, onError],
  );

  return (
    <div
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled}
      aria-label="Choose audio files to separate"
      className={`
        relative flex flex-col items-center justify-center
        rounded-lg border border-dashed
        transition-all duration-200 cursor-pointer outline-none focus-visible:border-lime-300/50 focus-visible:ring-2 focus-visible:ring-lime-300/10
        ${compact ? "px-4 py-3" : "px-6 py-10"}
        ${disabled ? "opacity-40 cursor-not-allowed" : ""}
        ${
          isDragging
            ? "border-lime-300/60 bg-lime-300/[0.05]"
            : "border-white/[0.1] bg-black/20 hover:border-lime-300/30 hover:bg-white/[0.03]"
        }
      `}
    >
      <input
        ref={inputRef}
        type="file"
        accept=".mp3,.wav,.flac,.ogg,.aac,.m4a,.weba,.webm,audio/*"
        multiple
        onChange={handleFileInput}
        className="hidden"
      />

      {compact ? (
        <div className="flex items-center gap-2.5 text-left">
          <svg
            className="w-4 h-4 text-lime-300/70 shrink-0"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M12 4v16m8-8H4"
            />
          </svg>
          <div>
            <p className="text-[12px] text-zinc-400">
              {isDragging ? "Drop audio files here" : "Drop audio files here or click to browse"}
            </p>
            <p className="mt-0.5 text-[10px] text-zinc-600">
              MP3, WAV, FLAC, OGG, AAC — multiple files, up to 15 min each
            </p>
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-center justify-center w-11 h-11 rounded-xl bg-white/[0.04] border border-white/[0.06] mb-3">
            <svg
              className="w-5 h-5 text-lime-300/70"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1.5}
                d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3"
              />
            </svg>
          </div>

          <p className="text-[13px] text-zinc-300">
            {isDragging
              ? "Drop your audio files here"
              : "Drop audio files here or click to browse"}
          </p>
          <p className="mt-1 text-[11px] text-zinc-600">
            MP3, WAV, FLAC, OGG, AAC — multiple files, up to 15 min each
          </p>
        </>
      )}
    </div>
  );
}
