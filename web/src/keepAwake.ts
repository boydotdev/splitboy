/**
 * Prevents mobile browsers from suspending the tab during long processing.
 *
 * Two mechanisms:
 * 1. Screen Wake Lock API — keeps the screen on so the OS doesn't sleep the tab.
 * 2. Inaudible audio loop — mobile Safari/Chrome keep tabs alive that are playing audio,
 *    even when the user switches to another app.
 *
 * Both are acquired when processing starts and released when it finishes.
 * The wake lock is re-acquired automatically when the tab becomes visible again
 * (browsers release it on visibility change).
 */

let wakeLock: WakeLockSentinel | null = null;
let audioCtx: AudioContext | null = null;
let sourceNode: AudioBufferSourceNode | null = null;
let active = false;

export function fillKeepAliveSignal(channel: Float32Array) {
  channel.fill(0.0003);
}

async function acquireWakeLock() {
  try {
    if ("wakeLock" in navigator) {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => {
        wakeLock = null;
      });
    }
  } catch {
    // Not available or denied — that's fine
  }
}

function startKeepAliveAudio() {
  try {
    if (!audioCtx) {
      audioCtx = new AudioContext();
    }
    if (audioCtx.state === "suspended") {
      audioCtx.resume();
    }
    // Chromium moves a literally silent Web Audio graph to a fake sink after 30 seconds. A tiny
    // DC signal stays above its silence detector while remaining inaudible at the speaker.
    const buffer = audioCtx.createBuffer(1, audioCtx.sampleRate, audioCtx.sampleRate);
    fillKeepAliveSignal(buffer.getChannelData(0));
    sourceNode = audioCtx.createBufferSource();
    sourceNode.buffer = buffer;
    sourceNode.loop = true;
    sourceNode.connect(audioCtx.destination);
    sourceNode.start();
  } catch {
    // AudioContext not available — that's fine
  }
}

function stopKeepAliveAudio() {
  try {
    sourceNode?.stop();
  } catch {
    // Already stopped
  }
  sourceNode?.disconnect();
  sourceNode = null;
}

function onVisibilityChange() {
  if (document.visibilityState === "visible" && active && !wakeLock) {
    acquireWakeLock();
  }
}

export async function acquireKeepAwake() {
  if (active) return;
  active = true;
  // AudioContext resume needs the file-pick gesture's transient activation. Do this before the
  // asynchronous wake-lock request consumes that activation, then acquire the screen lock too.
  startKeepAliveAudio();
  await acquireWakeLock();
  document.addEventListener("visibilitychange", onVisibilityChange);
}

export function releaseKeepAwake() {
  if (!active) return;
  active = false;
  document.removeEventListener("visibilitychange", onVisibilityChange);
  wakeLock?.release();
  wakeLock = null;
  stopKeepAliveAudio();
}
