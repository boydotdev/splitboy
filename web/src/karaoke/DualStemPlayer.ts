/**
 * Synchronized two-element karaoke playback.
 *
 * The instrumental element is the master clock; the optional guide-vocal
 * element trails it and is periodically corrected for drift. Both elements
 * stream straight from IndexedDB Blobs via object URLs — nothing is decoded
 * into PCM, so even a 15-minute track costs near-zero heap during
 * performance. `dispose()` releases the elements and revokes both URLs.
 */

import { getStemBlob } from "../db";

/** Correction interval for the guide-vocal drift loop. */
export const GUIDE_SYNC_INTERVAL_MS = 500;
/** Above this absolute drift the guide clock is hard-set to the master. */
export const GUIDE_HARD_SYNC_SECONDS = 0.06;
/** Between this and the hard threshold, playback rate is trimmed instead. */
export const GUIDE_TRIM_SYNC_SECONDS = 0.025;
/** Rate trim applied for one sync interval to walk small drift back in. */
export const GUIDE_TRIM_RATE = 0.005;

export type GuideSyncAction =
  | { kind: "none" }
  | { kind: "hard" }
  | { kind: "trim"; rate: number };

/**
 * Pure drift decision. `driftSeconds` is guide time minus master time:
 * a positive drift means the guide runs ahead and must be slowed.
 */
export function guideSyncAction(driftSeconds: number): GuideSyncAction {
  const drift = Math.abs(driftSeconds);
  if (!Number.isFinite(driftSeconds) || drift > GUIDE_HARD_SYNC_SECONDS) {
    return { kind: "hard" };
  }
  if (drift > GUIDE_TRIM_SYNC_SECONDS) {
    return { kind: "trim", rate: driftSeconds > 0 ? 1 - GUIDE_TRIM_RATE : 1 + GUIDE_TRIM_RATE };
  }
  return { kind: "none" };
}

export interface DualStemPlayerCallbacks {
  onPlayStateChange?: (playing: boolean) => void;
  onEnded?: () => void;
  onError?: (message: string) => void;
}

export class DualStemPlayer {
  private readonly master: HTMLAudioElement;
  private readonly guide: HTMLAudioElement | null;
  private readonly urls: string[];
  private readonly callbacks: DualStemPlayerCallbacks;
  private readonly cleanupListeners: Array<() => void> = [];
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private guideLevel = 0;
  private disposed = false;

  readonly guideAvailable: boolean;

  private constructor(
    master: HTMLAudioElement,
    guide: HTMLAudioElement | null,
    urls: string[],
    callbacks: DualStemPlayerCallbacks,
  ) {
    this.master = master;
    this.guide = guide;
    this.urls = urls;
    this.callbacks = callbacks;
    this.guideAvailable = guide !== null;

    const on = (
      target: HTMLAudioElement,
      type: string,
      handler: () => void,
    ) => {
      target.addEventListener(type, handler);
      this.cleanupListeners.push(() => target.removeEventListener(type, handler));
    };

    on(master, "ended", () => {
      this.stopGuide();
      this.stopSyncLoop();
      this.callbacks.onPlayStateChange?.(false);
      this.callbacks.onEnded?.();
    });
    on(master, "pause", () => {
      // Covers programmatic pauses and OS-level interruptions (calls,
      // headphone unplug, lock screen) so the UI never shows a stale state.
      if (!master.ended) {
        this.stopGuide();
        this.stopSyncLoop();
        this.callbacks.onPlayStateChange?.(false);
      }
    });
    on(master, "playing", () => {
      this.resumeGuideIfActive();
      this.startSyncLoop();
      this.callbacks.onPlayStateChange?.(true);
    });
    on(master, "waiting", () => {
      // Master stalled — freeze the guide instead of letting it run ahead.
      this.guide?.pause();
    });
    on(master, "error", () => {
      this.callbacks.onError?.("The instrumental could not be played on this device.");
    });
  }

  /**
   * Load a track's stems from IndexedDB. The instrumental is required; a
   * missing vocals stem simply disables the guide-vocal control.
   */
  static async load(
    trackId: number,
    callbacks: DualStemPlayerCallbacks = {},
  ): Promise<DualStemPlayer> {
    const [instrumental, vocals] = await Promise.all([
      getStemBlob(trackId, "instrumental"),
      getStemBlob(trackId, "vocals"),
    ]);
    if (!instrumental) {
      throw new Error("The instrumental stem for this track is missing from this browser.");
    }
    const urls: string[] = [];
    const masterUrl = URL.createObjectURL(instrumental);
    urls.push(masterUrl);
    const master = new Audio(masterUrl);
    master.preload = "auto";

    let guide: HTMLAudioElement | null = null;
    if (vocals) {
      const guideUrl = URL.createObjectURL(vocals);
      urls.push(guideUrl);
      guide = new Audio(guideUrl);
      guide.preload = "auto";
      guide.volume = 0;
    }
    return new DualStemPlayer(master, guide, urls, callbacks);
  }

  get duration(): number {
    const value = this.master.duration;
    return Number.isFinite(value) ? value : 0;
  }

  get currentTime(): number {
    return this.master.currentTime;
  }

  get playing(): boolean {
    return !this.master.paused && !this.master.ended;
  }

  get guideVolume(): number {
    return this.guideLevel;
  }

  /** Must be called from a user gesture so iOS unlocks both elements. */
  async play(): Promise<void> {
    if (this.disposed) return;
    if (this.master.ended || this.master.currentTime >= this.duration) {
      this.master.currentTime = 0;
    }
    await this.master.play();
    if (this.guide && this.guideLevel > 0) {
      this.guide.currentTime = this.master.currentTime;
      await this.guide.play().catch(() => undefined);
    }
  }

  pause(): void {
    if (this.disposed) return;
    this.master.pause();
    this.stopGuide();
    this.stopSyncLoop();
  }

  seek(time: number): void {
    if (this.disposed) return;
    const clamped = Math.max(0, Math.min(time, this.duration > 0 ? this.duration - 0.05 : time));
    this.master.currentTime = clamped;
    if (this.guide) {
      this.guide.currentTime = clamped;
      this.guide.playbackRate = 1;
    }
  }

  setGuideVolume(volume: number): void {
    if (this.disposed || !this.guide) return;
    const level = Math.max(0, Math.min(1, volume));
    this.guideLevel = level;
    this.guide.volume = level;
    if (level === 0) {
      // Muted guide: stop it entirely and skip drift work.
      this.guide.pause();
      this.guide.playbackRate = 1;
    } else if (this.playing && this.guide.paused) {
      // Unmuted mid-performance: hard resync once, then rejoin.
      this.guide.currentTime = this.master.currentTime;
      void this.guide.play().catch(() => undefined);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopSyncLoop();
    for (const cleanup of this.cleanupListeners) cleanup();
    this.cleanupListeners.length = 0;
    this.master.pause();
    this.master.removeAttribute("src");
    this.master.load();
    if (this.guide) {
      this.guide.pause();
      this.guide.removeAttribute("src");
      this.guide.load();
    }
    for (const url of this.urls) URL.revokeObjectURL(url);
    this.urls.length = 0;
  }

  private stopGuide(): void {
    if (!this.guide) return;
    this.guide.pause();
    this.guide.playbackRate = 1;
  }

  private resumeGuideIfActive(): void {
    if (!this.guide || this.guideLevel <= 0) return;
    this.guide.currentTime = this.master.currentTime;
    void this.guide.play().catch(() => undefined);
  }

  private startSyncLoop(): void {
    if (this.syncTimer !== null) return;
    this.syncTimer = setInterval(() => this.syncGuide(), GUIDE_SYNC_INTERVAL_MS);
  }

  private stopSyncLoop(): void {
    if (this.syncTimer !== null) clearInterval(this.syncTimer);
    this.syncTimer = null;
  }

  private syncGuide(): void {
    if (this.disposed || !this.guide || this.guideLevel <= 0 || !this.playing) return;
    if (this.guide.paused) return;
    const action = guideSyncAction(this.guide.currentTime - this.master.currentTime);
    if (action.kind === "hard") {
      this.guide.currentTime = this.master.currentTime;
      this.guide.playbackRate = 1;
    } else if (action.kind === "trim") {
      this.guide.playbackRate = action.rate;
    } else {
      this.guide.playbackRate = 1;
    }
  }
}
