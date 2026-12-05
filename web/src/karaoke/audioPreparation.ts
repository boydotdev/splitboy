export const WHISPER_SAMPLE_RATE = 16_000;
export const MAX_TRANSCRIPTION_SECONDS = 15 * 60;

export interface PreparedVocalsAudio {
  samples: Float32Array;
  sampleRate: typeof WHISPER_SAMPLE_RATE;
  duration: number;
}

type OfflineAudioContextConstructor = new (
  numberOfChannels: number,
  length: number,
  sampleRate: number,
) => OfflineAudioContext;

function abortIfNeeded(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Transcription cancelled", "AbortError");
}

function offlineAudioContextConstructor(): OfflineAudioContextConstructor | null {
  if (typeof OfflineAudioContext !== "undefined") return OfflineAudioContext;
  const webkit = globalThis as typeof globalThis & {
    webkitOfflineAudioContext?: OfflineAudioContextConstructor;
  };
  return webkit.webkitOfflineAudioContext ?? null;
}

export function canPrepareVocalsAudio(): boolean {
  return offlineAudioContextConstructor() !== null;
}

/** Decode, explicitly downmix, and resample a local vocals Blob without network I/O. */
export async function prepareVocalsAudio(
  vocals: Blob,
  signal?: AbortSignal,
): Promise<PreparedVocalsAudio> {
  abortIfNeeded(signal);
  if (!(vocals instanceof Blob) || vocals.size === 0) {
    throw new Error("The vocals stem is empty.");
  }
  const Context = offlineAudioContextConstructor();
  if (!Context) throw new Error("Offline Web Audio is not available in this browser.");

  const decoder = new Context(1, 1, WHISPER_SAMPLE_RATE);
  const encoded = await vocals.arrayBuffer();
  abortIfNeeded(signal);
  const decoded = await decoder.decodeAudioData(encoded);
  abortIfNeeded(signal);
  if (!Number.isFinite(decoded.duration) || decoded.duration <= 0 || decoded.length === 0) {
    throw new Error("The vocals stem has no decodable audio.");
  }
  if (decoded.duration > MAX_TRANSCRIPTION_SECONDS) {
    throw new Error("Lyrics transcription supports tracks up to 15 minutes long.");
  }

  const mono = new Float32Array(decoded.length);
  for (let channelIndex = 0; channelIndex < decoded.numberOfChannels; channelIndex++) {
    const channel = decoded.getChannelData(channelIndex);
    for (let sampleIndex = 0; sampleIndex < mono.length; sampleIndex++) {
      mono[sampleIndex] = (mono[sampleIndex] ?? 0) + (channel[sampleIndex] ?? 0) / decoded.numberOfChannels;
    }
  }
  if (decoded.sampleRate === WHISPER_SAMPLE_RATE) {
    return { samples: mono, sampleRate: WHISPER_SAMPLE_RATE, duration: decoded.duration };
  }

  const outputLength = Math.max(1, Math.ceil(decoded.duration * WHISPER_SAMPLE_RATE));
  const resampler = new Context(1, outputLength, WHISPER_SAMPLE_RATE);
  const monoBuffer = resampler.createBuffer(1, mono.length, decoded.sampleRate);
  monoBuffer.copyToChannel(mono, 0);
  const source = resampler.createBufferSource();
  source.buffer = monoBuffer;
  source.connect(resampler.destination);
  source.start();
  const rendered = await resampler.startRendering();
  abortIfNeeded(signal);
  const samples = rendered.getChannelData(0).slice();
  return {
    samples,
    sampleRate: WHISPER_SAMPLE_RATE,
    duration: samples.length / WHISPER_SAMPLE_RATE,
  };
}
