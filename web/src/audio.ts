/**
 * Audio processing utilities for decoding, resampling, normalizing,
 * and encoding audio for browser-based source separation.
 */

const TARGET_SAMPLE_RATE = 44100;
const TARGET_CHANNELS = 2;

export const STEM_NAMES_4 = ["drums", "bass", "other", "vocals"] as const;
export type StemName = "drums" | "bass" | "other" | "vocals" | "instrumental";

export interface DecodedAudio {
  data: Float32Array[];
  sampleRate: number;
  channels: number;
  duration: number;
}

export interface NormalizedAudio {
  data: Float32Array;
  samples: number;
  refMean: number;
  refStd: number;
}

// ---------------------------------------------------------------------------
// Decoding & Resampling
// ---------------------------------------------------------------------------

export async function decodeAudioFile(file: File): Promise<DecodedAudio> {
  const arrayBuffer = await file.arrayBuffer();
  const audioContext = new OfflineAudioContext(1, 1, TARGET_SAMPLE_RATE);
  const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);

  let data: Float32Array[];

  if (audioBuffer.sampleRate !== TARGET_SAMPLE_RATE) {
    const resampledBuffer = await resample(audioBuffer, TARGET_SAMPLE_RATE);
    data = extractChannels(resampledBuffer);
  } else {
    data = extractChannels(audioBuffer);
  }

  if (data.length === 1) {
    // Normalization is read-only, so mono can share one channel buffer.
    data = [data[0]!, data[0]!];
  }
  if (data.length > TARGET_CHANNELS) {
    data = data.slice(0, TARGET_CHANNELS);
  }

  return {
    data,
    sampleRate: TARGET_SAMPLE_RATE,
    channels: TARGET_CHANNELS,
    duration: data[0]!.length / TARGET_SAMPLE_RATE,
  };
}

async function resample(buffer: AudioBuffer, targetRate: number): Promise<AudioBuffer> {
  const targetLength = Math.ceil(buffer.duration * targetRate);
  const offlineCtx = new OfflineAudioContext(buffer.numberOfChannels, targetLength, targetRate);
  const source = offlineCtx.createBufferSource();
  source.buffer = buffer;
  source.connect(offlineCtx.destination);
  source.start(0);
  return offlineCtx.startRendering();
}

function extractChannels(buffer: AudioBuffer): Float32Array[] {
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    // getChannelData already returns a stable Float32Array view. Copying it here
    // briefly doubled decoded-audio memory for long tracks.
    channels.push(buffer.getChannelData(ch));
  }
  return channels;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

export function normalizeAudio(audio: DecodedAudio): NormalizedAudio {
  const ch0 = audio.data[0]!;
  const ch1 = audio.data[1]!;
  const samples = ch0.length;

  let refSum = 0;
  for (let i = 0; i < samples; i++) refSum += (ch0[i]! + ch1[i]!) * 0.5;
  const refMean = refSum / samples;

  let refVarSum = 0;
  for (let i = 0; i < samples; i++) {
    const d = (ch0[i]! + ch1[i]!) * 0.5 - refMean;
    refVarSum += d * d;
  }
  const refStd = Math.sqrt(refVarSum / samples);

  const scale = 1 / (refStd + 1e-8);
  const data = new Float32Array(2 * samples);
  for (let i = 0; i < samples; i++) {
    data[i] = (ch0[i]! - refMean) * scale;
    data[samples + i] = (ch1[i]! - refMean) * scale;
  }

  return { data, samples, refMean, refStd };
}

// ---------------------------------------------------------------------------
// Stem extraction — one stem at a time from blended output
// ---------------------------------------------------------------------------

/**
 * Extract a single stem's channels from the blended output buffer and
 * denormalize back to the original scale.
 *
 * @param blended  Flat Float32Array of shape [4, 2, samples]
 * @param stemIndex  0=drums, 1=bass, 2=other, 3=vocals
 * @param samples  Number of samples per channel
 * @param refMean  Normalization mean
 * @param refStd   Normalization std
 */
export function extractStem(
  blended: Float32Array,
  stemIndex: number,
  samples: number,
  refMean: number,
  refStd: number,
): Float32Array[] {
  const scale = refStd + 1e-8;
  const numChannels = 2;
  const channels: Float32Array[] = [];

  for (let c = 0; c < numChannels; c++) {
    const channelData = new Float32Array(samples);
    const srcOffset = stemIndex * numChannels * samples + c * samples;
    for (let i = 0; i < samples; i++) {
      channelData[i] = blended[srcOffset + i]! * scale + refMean;
    }
    channels.push(channelData);
  }

  return channels;
}

// ---------------------------------------------------------------------------
// Peak computation (for waveform display — lightweight, storable)
// ---------------------------------------------------------------------------

const NUM_PEAKS = 200;

export function computePeaks(channels: Float32Array[], numBars: number = NUM_PEAKS): number[] {
  const ch0 = channels[0]!;
  const ch1 = channels.length > 1 ? channels[1]! : ch0;
  const totalSamples = ch0.length;
  const samplesPerBar = totalSamples / numBars;
  const peaks: number[] = new Array(numBars);

  for (let bar = 0; bar < numBars; bar++) {
    const start = Math.floor(bar * samplesPerBar);
    const end = Math.min(Math.floor((bar + 1) * samplesPerBar), totalSamples);
    let max = 0;
    for (let i = start; i < end; i++) {
      // Average channel magnitudes; summing first incorrectly hides
      // anti-phase stereo content in the waveform.
      const val = (Math.abs(ch0[i]!) + Math.abs(ch1[i]!)) * 0.5;
      if (val > max) max = val;
    }
    peaks[bar] = max;
  }

  let globalMax = 0;
  for (let i = 0; i < numBars; i++) {
    if (peaks[i]! > globalMax) globalMax = peaks[i]!;
  }
  if (globalMax > 0) {
    for (let i = 0; i < numBars; i++) {
      peaks[i] = peaks[i]! / globalMax;
    }
  }

  return peaks;
}

// ---------------------------------------------------------------------------
// Chunked WAV encoder — never allocates a single large buffer
// ---------------------------------------------------------------------------

const WAV_CHUNK_SAMPLES = 16384;

function writeWavHeader(
  view: DataView,
  numChannels: number,
  sampleRate: number,
  dataSize: number,
) {
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  writeString(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, "WAVE");
  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bytesPerSample * 8, true);
  writeString(view, 36, "data");
  view.setUint32(40, dataSize, true);
}

/**
 * Encode channels as a WAV Blob using small chunks.
 * Peak heap overhead: ~64KB per chunk instead of the full WAV buffer.
 */
export function encodeWavChunked(
  channels: Float32Array[],
  sampleRate: number = TARGET_SAMPLE_RATE,
): Blob {
  const numChannels = channels.length;
  const samples = channels[0]!.length;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = samples * blockAlign;

  const header = new ArrayBuffer(44);
  writeWavHeader(new DataView(header), numChannels, sampleRate, dataSize);

  const parts: BlobPart[] = [header];

  for (let offset = 0; offset < samples; offset += WAV_CHUNK_SAMPLES) {
    const chunkLen = Math.min(WAV_CHUNK_SAMPLES, samples - offset);
    const chunk = new ArrayBuffer(chunkLen * blockAlign);
    const view = new DataView(chunk);
    let pos = 0;
    for (let i = 0; i < chunkLen; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const sample = Math.max(-1, Math.min(1, channels[ch]![offset + i]!));
        const int16 = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
        view.setInt16(pos, int16, true);
        pos += 2;
      }
    }
    parts.push(chunk);
  }

  return new Blob(parts, { type: "audio/wav" });
}

// ---------------------------------------------------------------------------
// ZIP from Blobs (loads stem blobs, creates ZIP without raw float data)
// ---------------------------------------------------------------------------

export async function createStemsZipFromBlobs(
  blobs: Record<string, Blob>,
  filename: string,
): Promise<Blob> {
  const baseName = filename.replace(/\.[^.]+$/, "");
  return buildZip(
    Object.entries(blobs).map(([stemName, blob]) => ({
      name: `${baseName}-${stemName}.wav`,
      blob,
    })),
  );
}

function writeString(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

async function buildZip(files: { name: string; blob: Blob }[]): Promise<Blob> {
  const parts: BlobPart[] = [];
  const centralDir: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = new TextEncoder().encode(file.name);
    const size = file.blob.size;
    // CRC requires a read, but only one stem is materialized at a time and the
    // ZIP itself retains the original Blob rather than the temporary bytes.
    const crc = crc32(new Uint8Array(await file.blob.arrayBuffer()));
    const localHeaderSize = 30 + nameBytes.length;

    const localHeader = new ArrayBuffer(localHeaderSize);
    const lh = new DataView(localHeader);
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true); // UTF-8 filenames
    lh.setUint16(8, 0, true);
    lh.setUint16(10, 0, true);
    lh.setUint16(12, 0, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, size, true);
    lh.setUint32(22, size, true);
    lh.setUint16(26, nameBytes.length, true);
    lh.setUint16(28, 0, true);

    const localHeaderBytes = new Uint8Array(localHeader);
    localHeaderBytes.set(nameBytes, 30);

    const cdEntrySize = 46 + nameBytes.length;
    const cdEntry = new ArrayBuffer(cdEntrySize);
    const cd = new DataView(cdEntry);
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true); // UTF-8 filenames
    cd.setUint16(10, 0, true);
    cd.setUint16(12, 0, true);
    cd.setUint16(14, 0, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, size, true);
    cd.setUint32(24, size, true);
    cd.setUint16(28, nameBytes.length, true);
    cd.setUint16(30, 0, true);
    cd.setUint16(32, 0, true);
    cd.setUint16(34, 0, true);
    cd.setUint16(36, 0, true);
    cd.setUint32(38, 0, true);
    cd.setUint32(42, offset, true);

    const cdEntryBytes = new Uint8Array(cdEntry);
    cdEntryBytes.set(nameBytes, 46);
    centralDir.push(cdEntryBytes);

    parts.push(localHeaderBytes);
    parts.push(file.blob);
    offset += localHeaderSize + size;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const entry of centralDir) {
    parts.push(entry);
    cdSize += entry.length;
  }

  const eocd = new ArrayBuffer(22);
  const ev = new DataView(eocd);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);
  ev.setUint16(20, 0, true);
  parts.push(new Uint8Array(eocd));

  return new Blob(parts, { type: "application/zip" });
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
