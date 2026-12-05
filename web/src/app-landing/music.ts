// Try autoplay, then retry browser activation from real page interactions.
// Readiness is independent of resume(): a blocked resume can remain pending.
const button = document.querySelector<HTMLButtonElement>(".sound")!;
let context: AudioContext | null = null;
let gain: GainNode | null = null;
let analyser: AnalyserNode | null = null;
let source: AudioBufferSourceNode | null = null;
let decoded: AudioBuffer | null = null;
let loading: Promise<void> | null = null;
let wanted = true;
let leaving = false;
const samples = new Float32Array(512);

export function readMusicEnergy() {
  if (!wanted || !source || !analyser || context?.state !== "running") return 0;
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.min(1, Math.sqrt(sum / samples.length) * 4);
}
function active() {
  return wanted && context?.state === "running" && Boolean(source || loading);
}
function update() {
  button.setAttribute("aria-pressed", String(active()));
  button.setAttribute("aria-busy", String(Boolean(loading)));
  const label = active() ? "Mute background music" : "Play background music";
  button.setAttribute("aria-label", label);
  button.title = label;
}
function prepare() {
  if (!wanted || leaving || document.hidden || context?.state !== "running") {
    update();
    return;
  }
  if (decoded && gain && analyser) {
    if (!source) {
      source = context.createBufferSource();
      source.buffer = decoded;
      source.loop = true;
      source.connect(analyser);
      source.start();
    }
    gain.gain.cancelScheduledValues(context.currentTime);
    gain.gain.setTargetAtTime(0.16, context.currentTime, 0.3);
  } else if (!loading) {
    loading = fetch("/app-assets/spirit.mp3")
      .then((response) => {
        if (!response.ok) throw new Error("Music unavailable");
        return response.arrayBuffer();
      })
      .then((bytes) => context!.decodeAudioData(bytes))
      .then((buffer) => {
        decoded = buffer;
      })
      .catch(() => {
        /* The next interaction can retry a failed fetch/decode. */
      })
      .finally(() => {
        loading = null;
        if (decoded) prepare();
        else update();
      });
  }
  update();
}
function play() {
  if (leaving || document.hidden) return;
  wanted = true;
  try {
    if (!context) {
      context = new AudioContext();
      gain = context.createGain();
      gain.gain.value = 0;
      analyser = context.createAnalyser();
      analyser.fftSize = samples.length;
      analyser.connect(gain);
      gain.connect(context.destination);
      context.addEventListener("statechange", prepare);
    }
    // Call resume on every eligible gesture, even if an earlier call is pending.
    void context.resume().then(prepare).catch(update);
    prepare();
  } catch {
    update();
  }
}
function mute() {
  wanted = false;
  if (context && gain) {
    gain.gain.cancelScheduledValues(context.currentTime);
    gain.gain.setTargetAtTime(0, context.currentTime, 0.015);
    setTimeout(() => {
      if (!wanted) void context?.suspend();
    }, 80);
  }
  update();
}
button.addEventListener("click", () => {
  if (active()) mute();
  else play();
});
const unlock = (event: Event) => {
  if (
    !wanted ||
    (event.target instanceof Element && event.target.closest(".sound"))
  )
    return;
  if (event instanceof KeyboardEvent && event.repeat) return;
  if (!source || context?.state !== "running") play();
};
// Capture sees gestures even when controls stop propagation. No event is cancelled.
for (const type of ["pointerdown", "pointerup", "touchend", "click", "keydown"])
  window.addEventListener(type, unlock, { capture: true, passive: true });
document.addEventListener("visibilitychange", () => {
  if (document.hidden) void context?.suspend();
  else if (wanted) play();
});
window.addEventListener("pagehide", () => {
  leaving = true;
  void context?.suspend();
});
window.addEventListener("pageshow", () => {
  leaving = false;
  if (wanted) play();
});
update();
play();
