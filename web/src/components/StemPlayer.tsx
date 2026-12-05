import { useCallback, useEffect, useRef, useState } from "react";
import { getStemBlob } from "../db";
import { sendToChopboy } from "../handoff";
import type { StemName } from "../audio";
import { saveBlobWithAndroid } from "../nativeBridge";

const STEM_LABELS: Record<string, string> = {
  drums: "Drums",
  bass: "Bass",
  vocals: "Vocals",
  other: "Other",
  instrumental: "Instrumental",
};

interface Props {
  trackId: number;
  name: StemName;
  fileName: string;
  peaks: number[];
}

function drawWaveform(
  canvas: HTMLCanvasElement,
  peaks: number[],
  progress: number,
) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const pixelWidth = Math.round(w * dpr);
  const pixelHeight = Math.round(h * dpr);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const n = peaks.length;
  const barW = w / n;
  const gap = Math.max(0.8, barW * 0.2);
  const draw = barW - gap;

  for (let i = 0; i < n; i++) {
    const x = i * barW + gap / 2;
    const ph = Math.max(1, (peaks[i] ?? 0) * h * 0.85);
    const y = (h - ph) / 2;
    const played = i / n <= progress;
    ctx.fillStyle = played
      ? "rgba(255,255,255,0.8)"
      : "rgba(255,255,255,0.15)";
    ctx.beginPath();
    ctx.roundRect(x, y, draw, ph, 1);
    ctx.fill();
  }
}

export default function StemPlayer({ trackId, name, fileName, peaks }: Props) {
  const [isPlaying, setIsPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [volume, setVolume] = useState(1);
  const [loading, setLoading] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const urlRef = useRef<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const animRef = useRef<number>(0);
  const audioPromiseRef = useRef<Promise<HTMLAudioElement | null> | null>(null);
  const progressRef = useRef(0);

  // Draw initial waveform from pre-computed peaks (no blob load needed)
  useEffect(() => {
    if (canvasRef.current) drawWaveform(canvasRef.current, peaks, 0);
  }, [peaks]);

  // Load audio blob from IDB on first play
  const ensureAudio = useCallback(async () => {
    if (audioRef.current) return audioRef.current;
    if (audioPromiseRef.current) return audioPromiseRef.current;
    audioPromiseRef.current = (async () => {
      setLoading(true);
      try {
        const blob = await getStemBlob(trackId, name);
        if (!blob) return null;
        const url = URL.createObjectURL(blob);
        urlRef.current = url;
        const audio = new Audio(url);
        audioRef.current = audio;
        audio.volume = volume;
        audio.addEventListener("timeupdate", () => {
          if (audio.duration > 0) {
            progressRef.current = audio.currentTime / audio.duration;
            setProgress(progressRef.current);
          }
        });
        audio.addEventListener("ended", () => {
          progressRef.current = 0;
          setIsPlaying(false);
          setProgress(0);
        });
        return audio;
      } finally {
        setLoading(false);
      }
    })();
    return audioPromiseRef.current;
  }, [trackId, name, volume]);

  // Cleanup on unmount — release blob URL
  useEffect(() => {
    return () => {
      cancelAnimationFrame(animRef.current);
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.src = "";
      }
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
      audioRef.current = null;
      audioPromiseRef.current = null;
      urlRef.current = null;
    };
  }, [trackId, name]);

  // Animate waveform
  useEffect(() => {
    if (!isPlaying) {
      if (canvasRef.current) drawWaveform(canvasRef.current, peaks, progressRef.current);
      return;
    }
    function animate() {
      const audio = audioRef.current;
      if (audio && canvasRef.current && audio.duration > 0) {
        drawWaveform(canvasRef.current, peaks, audio.currentTime / audio.duration);
      }
      animRef.current = requestAnimationFrame(animate);
    }
    animRef.current = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(animRef.current);
  }, [isPlaying, peaks]);

  useEffect(() => {
    progressRef.current = progress;
    if (!isPlaying && canvasRef.current) drawWaveform(canvasRef.current, peaks, progress);
  }, [isPlaying, peaks, progress]);

  // Resize
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(() => drawWaveform(canvas, peaks, progressRef.current));
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [peaks]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = volume;
  }, [volume]);

  const togglePlay = useCallback(async () => {
    if (isPlaying) {
      audioRef.current?.pause();
      setIsPlaying(false);
      return;
    }
    const audio = await ensureAudio();
    if (audio) {
      try {
        await audio.play();
        setIsPlaying(true);
      } catch {
        setIsPlaying(false);
      }
    }
  }, [isPlaying, ensureAudio]);

  const handleSeek = useCallback(
    async (e: React.MouseEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const clientX = e.clientX;
      const audio = await ensureAudio();
      if (!audio || !audio.duration) return;
      const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      audio.currentTime = pct * audio.duration;
      progressRef.current = pct;
      setProgress(pct);
    },
    [ensureAudio],
  );

  const dlFileName = fileName.replace(/\.[^.]+$/, "") + `-${name}.wav`;

  const handleDownload = useCallback(async () => {
    const blob = await getStemBlob(trackId, name);
    if (!blob) return;
    if (await saveBlobWithAndroid(blob, dlFileName)) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = dlFileName;
    a.click();
    requestAnimationFrame(() => URL.revokeObjectURL(url));
  }, [trackId, name, dlFileName]);

  const [chopping, setChopping] = useState(false);
  const handleChop = useCallback(async () => {
    const blob = await getStemBlob(trackId, name);
    if (!blob) return;
    setChopping(true);
    try {
      await sendToChopboy([{ name: dlFileName, blob }]);
    } catch (err) {
      alert(`Couldn't open in Chop Boy: ${err instanceof Error ? err.message : "failed"}`);
    } finally {
      setChopping(false);
    }
  }, [trackId, name, dlFileName]);

  return (
    <div className="flex items-center gap-2 px-1 py-1 min-w-0">
      <span className="text-[11px] font-medium text-zinc-500 w-16 sm:w-[4.5rem] shrink-0 select-none">
        {STEM_LABELS[name] ?? name}
      </span>

      <button
        onClick={togglePlay}
        disabled={loading}
        className="flex items-center justify-center w-7 h-7 rounded-full bg-white/[0.06] hover:bg-white/[0.1] transition-colors shrink-0 disabled:opacity-40"
        title={isPlaying ? "Pause" : "Play"}
        aria-label={`${isPlaying ? "Pause" : "Play"} ${STEM_LABELS[name] ?? name}`}
      >
        {loading ? (
          <svg className="w-3 h-3 animate-spin" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
        ) : isPlaying ? (
          <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 24 24">
            <rect x="6" y="4" width="4" height="16" rx="1" />
            <rect x="14" y="4" width="4" height="16" rx="1" />
          </svg>
        ) : (
          <svg className="w-3 h-3 ml-0.5" fill="currentColor" viewBox="0 0 24 24">
            <path d="M8 5v14l11-7z" />
          </svg>
        )}
      </button>

      <canvas
        ref={canvasRef}
        className="flex-1 min-w-0 h-10 cursor-pointer rounded focus:outline-none focus:ring-1 focus:ring-white/30"
        onClick={handleSeek}
        role="slider"
        tabIndex={0}
        aria-label={`Seek ${STEM_LABELS[name] ?? name}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress * 100)}
        onKeyDown={async (e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          const audio = await ensureAudio();
          if (!audio || !audio.duration) return;
          const direction = e.key === "ArrowRight" ? 1 : -1;
          audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + direction * 5));
          progressRef.current = audio.currentTime / audio.duration;
          setProgress(progressRef.current);
        }}
      />

      <input
        type="range"
        min="0"
        max="1"
        step="0.05"
        value={volume}
        onChange={(e) => setVolume(Number(e.target.value))}
        className="hidden sm:block w-12 h-1 accent-zinc-400 shrink-0"
        title="Volume"
        aria-label={`${STEM_LABELS[name] ?? name} volume`}
      />

      <button
        onClick={handleDownload}
        className="flex items-center gap-1 px-2 py-1 rounded bg-white/[0.06] hover:bg-white/[0.1] transition-colors text-[11px] shrink-0"
        title="Download WAV"
      >
        <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v12m0 0l-4-4m4 4l4-4M4 18h16" />
        </svg>
        <span className="hidden sm:inline">WAV</span>
      </button>

      <button
        onClick={handleChop}
        disabled={chopping}
        className="flex items-center gap-1 px-2 py-1 rounded bg-white/[0.06] hover:bg-white/[0.1] transition-colors text-[11px] shrink-0 disabled:opacity-40"
        title="Open this stem in Chop Boy in this tab"
      >
        <span className="hidden md:inline">Chop →</span>
        <span className="md:hidden">→</span>
      </button>
    </div>
  );
}
