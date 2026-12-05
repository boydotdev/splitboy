import type { SeparationProgress } from "../separator";

interface Props {
  progress: SeparationProgress;
}

export default function ProgressBar({ progress }: Props) {
  const percentage = Math.round(progress.progress * 100);

  return (
    <div
      className="rounded-lg bg-white/[0.02] border border-white/[0.06] px-3 py-2.5 space-y-2"
      role="progressbar"
      aria-label={progress.message}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percentage}
    >
      <div className="flex items-center justify-between">
        <span className="text-[11px] text-zinc-400">{progress.message}</span>
        <span className="text-[11px] text-zinc-600 tabular-nums">{percentage}%</span>
      </div>

      <div className="h-1 bg-white/[0.06] rounded-full overflow-hidden">
        <div
          className="h-full bg-zinc-400 rounded-full transition-all duration-300 ease-out"
          style={{ width: `${percentage}%` }}
        />
      </div>
    </div>
  );
}
