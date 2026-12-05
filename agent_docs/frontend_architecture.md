# Frontend Architecture

## Tech Stack

React 19, TypeScript (strict), Vite 6, Tailwind CSS 3, onnxruntime-web 1.20+.

## Source Map

```
web/src/
├── App.tsx              Main layout, queue management, track list
├── model.ts             Model download/cache (IDB; NO ort import)
├── separator.ts         Pipeline orchestration: decode → chunk → worker → blend → save
├── worker.ts            Web Worker: creates InferenceSession, runs chunks
├── chunker.ts           Lazy chunk plans + aligned overlap-add blending
├── audio.ts             Decode (Web Audio API), normalize, extract stems, WAV encode, ZIP
├── db.ts                IndexedDB: tracks store (metadata+peaks) + stems store (WAV blobs)
├── karaoke/
│   ├── KaraokeApp.tsx   Karaoke Boy route root: home/setlist, prepare flow, deep links
│   ├── PerformScreen.tsx  Performance stage: rAF lyric engine, transport, keyboard, fullscreen
│   ├── TranscriptReview.tsx  Review/edit screen with timing-preserving line edits
│   ├── DualStemPlayer.ts  Two-element instrumental+guide playback with drift correction
│   ├── karaokePipeline.ts  download → split → transcribe orchestration with phase resume
│   ├── transcriptEdits.ts  Re-fit edited line text onto existing timed word slots
│   ├── route.ts         /karaoke path + karaoke.* host detection (eagerly imported)
│   ├── karaoke.css      Stage visual language, loaded only with the karaoke chunk
│   ├── transcriber.ts   Blob-in orchestration API, bounded progress, cancellation, fallback
│   ├── transcribeWorker.ts  Short-lived Transformers.js Whisper worker
│   ├── audioPreparation.ts  Local mono downmix + 16 kHz resampling
│   ├── lyrics.ts        Timestamp normalization, segment merge, deterministic line grouping
│   └── types.ts         Transcript, line, model, progress, and persistence contracts
└── components/
    ├── DropZone.tsx      Drag-and-drop file upload
    ├── YouTubeInput.tsx  YouTube URL input with explicit 2- or 4-stem start actions
    ├── StemPlayer.tsx    Per-stem playback with canvas waveform, volume, download
    └── ProgressBar.tsx   Progress display with status message
```

## Separation Pipeline (`separator.ts`)

Progress stages and their ranges:

| Range   | Stage          | What happens                                        |
|---------|----------------|-----------------------------------------------------|
| 0-30%   | loading-model  | Check IDB cache → download 291MB model if needed    |
| 30-35%  | loading-model  | Model ready (worker uses WASM)                   |
| 35-40%  | decoding       | Web Audio API decode, normalize (mean/std)           |
| 40-80%  | processing     | Worker creates session (~10-30s), then runs chunks   |
| 80-90%  | saving         | Load checkpoints one at a time and blend chunks       |
| 90-100% | saving         | Extract stems, encode WAV, compute peaks, save       |

The model data flows: `preloadModel()` → ArrayBuffer cached in IDB → transferred to worker via `postMessage(msg, [modelData])` → worker creates the **only** InferenceSession.

## Worker Protocol (`worker.ts`)

Messages main→worker: `init` (with ArrayBuffer), `process` (with chunk data).
Messages worker→main: `ready`, `progress` (start/end per chunk), `result`, `error`.

Key config in worker:
```ts
ort.env.wasm.wasmPaths = "/";  // unhashed files from public/
ort.env.wasm.numThreads = Math.min(navigator.hardwareConcurrency ?? 4, 8);
```

Always uses `["wasm"]` EP — WebGPU hangs in worker contexts.

## Chunking (`chunker.ts`)

Ports demucs `apply.py` overlap-add logic:
- Segment: 7.8s (htdemucs default = Fraction(39,5))
- Overlap: 25%, stride: 5.85s
- Triangular blend weights normalized to [0,1]
- Short final chunks are zero-padded symmetrically and cropped from the matching output offset
- Plans contain metadata only; a single input buffer is allocated and transferred per inference

## Model Preloading

`App.tsx` calls `preloadModel()` at module load time (before React mounts). This downloads the ~291MB ONNX model in the background and caches it in IDB (`demucs-web` database, `models` store, key `htdemucs_v2_fp32`). The preload promise resolves without the raw buffer so the main tab does not retain a second model-sized allocation after caching. A small spinner shows in the header until complete.

## IndexedDB Schema (`db.ts`)

Database `websplits`, version 3:
- **tracks** store: `{ id (auto), fileName, duration, sampleRate, stemMode, createdAt, peaks, stemNames }` — metadata only, ~1KB each
- **stems** store: key `"trackId:stemName"`, value is WAV Blob — loaded on-demand for playback
- **jobs** and **chunk_results** stores: resumable file jobs and per-chunk checkpoints
- **karaoke_transcripts** store: keyPath `trackId`; versioned timed words plus model identity,
  language, creation time, and user sync offset. The store is additive, cascades with track deletion,
  and participates in local origin migration with collision-aware track-ID remapping.

Model cache is in a separate database `demucs-web` with a `models` store.

## Karaoke transcription pipeline (`karaoke/transcriber.ts`)

The next Karaoke UI calls:

```ts
const transcript = await transcribeVocals(vocalsBlob, {
  language: null,
  signal,
  onProgress,
});
```

The main thread uses Offline Web Audio to decode the already-local vocals Blob, averages all source
channels into mono, and resamples to the Whisper input rate of 16 kHz. It plans 120-second sections
with five-second overlaps, transfers one section at a time to a dedicated module worker, and merges
the absolute word timestamps at deterministic overlap midpoints. The worker uses internal
28-second Whisper chunks with five-second strides, avoiding the timestamp collapse seen at a
30-second chunk boundary.

The worker loads exactly one model:
`onnx-community/whisper-tiny_timestamped@517244293732ee2d58139af5814231b7e6830a0d`
through exactly pinned `@huggingface/transformers` 4.2.0. Quantized WASM is the phone-compatible
baseline; coarse-pointer or <=4 GB devices never request WebGPU. Eligible desktops may try WebGPU
with fp32 encoder/q4 decoder weights and transparently restart once on WASM if initialization or
inference fails. WASM threads are capped at four and enabled only when the page is origin-isolated.

Model-download and section-completion progress values are clamped to 0..1. Cancellation terminates
the worker immediately. Normal completion awaits `pipeline.dispose()` (with a bounded teardown
wait) and then terminates the worker. Call transcription only after the Demucs separation promise
has completed: the separation worker is already gone, and the two ONNX sessions are therefore not
resident at the same time.

Transformers.js downloads model files from Hugging Face and its version-matched ORT WASM runtime
from jsDelivr, caching both in Cache API `transformers-cache`. It never receives a URL or network
handle for the vocals: only transferred Float32Array sections enter the worker. Clearing browser
site data clears the cached model and causes the one-time download to repeat.

## Timed lyrics (`karaoke/lyrics.ts`)

All model and IndexedDB word data passes through `normalizeWordTimestamps()`: blank/malformed
entries are dropped, entries are sorted, negative/out-of-range values are clamped, and missing or
reversed end times receive a bounded fallback. `groupWords()` derives lines rather than persisting
them. It breaks on terminal punctuation, 0.8-second pauses, eight words, 42 display columns, or six
seconds; it inserts explicit blank lead-in rows after gaps of at least 1.5 seconds. Because grouping
is pure and deterministic, future UI changes can regroup every saved transcript without a schema
migration.

## Karaoke Boy UI (`karaoke/KaraokeApp.tsx`)

`main.tsx` renders the lazily imported KaraokeApp when `isKaraokeSurface(location)` matches: the
`/karaoke` path on any host, or the root of any `karaoke.*` hostname (`karaoke/route.ts`). In
production, `karaoke.boy.dev` is attached to the same `splitboy-web` app; the path form remains the
same-origin entry point that can reuse Splitboy's origin-scoped IndexedDB stems. The
karaoke chunk (and `karaoke.css`) never load for the Splitboy root, and KaraokeApp never imports
`App.tsx`, keeping the module-scope Demucs preload out of the karaoke surface.

Views are a small state machine — home → prepare → review → perform — with `?track=<id>` deep links
(pushState/popstate) shared with Splitboy's `Sing→` buttons. Preparation
(`karaokePipeline.prepareKaraokeSession`) maps download/split/transcribe onto one continuous 0..1
progress bar with per-phase honest copy, holds the keep-awake locks for the whole run, and throws
`KaraokePrepareError` values carrying the failed phase plus a resume source so Retry continues from
the last completed phase. Cancellation is honored for the download and transcription phases;
separation runs to completion once started (checkpointed by `separateAndSave`) and the UI explains
that. YouTube starts dedupe against saved tracks by the Crate-Boy-compatible `youtube:<id>:2`
source key before any download.

The performance stage:

- `DualStemPlayer` streams instrumental (master clock) and optional guide vocals from IndexedDB
  blob object URLs — no decoded PCM, so long tracks cost near-zero heap. A 500 ms loop corrects
  guide drift: hard-set beyond 60 ms, playback-rate trim between 25–60 ms (`guideSyncAction` is a
  pure exported helper). Muted guide pauses entirely and hard-resyncs on unmute. `dispose()`
  detaches elements and revokes both URLs.
- One `requestAnimationFrame` loop in `PerformScreen` reads the master clock shifted by the saved
  per-session offset, updates active line/word indices through state only when they change, and
  writes the fractional word fill to a CSS custom property directly. Lines render as an `<ol>` with
  `aria-current` on the active line; the only live region announces play state ("Playing · line k of
  n"), never per-word animation. Sung words are underlined as well as recolored, and
  `prefers-reduced-motion` swaps the gradient sweep for whole-line highlight with instant scroll.
- Controls: play/pause, seek slider with `aria-valuetext`, time display, guide-vocal level,
  ±50 ms lyric-offset stepper (persisted via `setKaraokeSyncOffset`), fullscreen (hidden where
  unsupported), and keyboard bindings — Space, ←/→ seek, ↑/↓ line jump, `[`/`]` offset, `G` guide,
  `F` fullscreen. Keep-awake is held only while playing.

`TranscriptReview` shows grouped lines with `· instrumental ·` markers, explains singing-ASR limits
plainly, and offers per-line inline edits: `transcriptEdits.applyLineEdit` re-fits the new text
onto the line's existing timed slots (extra words merge into the last slot, missing words drop
trailing slots), so edits never invent timestamps. Re-transcription with an explicit language
replaces the transcript atomically when the new pass finishes; removing lyrics deletes only the
`karaoke_transcripts` record, never the split.

## YouTube Input (`YouTubeInput.tsx`)

Pasting a YouTube URL only fills the input; the user must click **Split into 2** or **Split into 4** to download audio via `POST /api/youtube-audio`, and that explicit choice travels with the file into the separation queue. A Crate Boy handoff is the exception: the chosen stem count is honored automatically, and the track is forwarded to an already-working tab when one exists (see `CLAUDE.md` → Cross-app entry points). Errors auto-clear after 4 seconds. Downloads can be aborted via the X button. Filename extracted from Content-Disposition header.

## Audio Processing (`audio.ts`)

- Decodes via Web Audio API OfflineAudioContext, resamples to 44.1kHz
- Normalization: `(x - mean) / (std + 1e-8)` matching Python demucs
- Stem extraction denormalizes: `x * (std + 1e-8) + mean`
- WAV encoding is chunked (16KB chunks) to avoid large allocations
- ZIP creation uses custom CRC32 implementation (no external lib)
- 2-stem mode: vocals (index 3) + instrumental (sum of drums+bass+other)
- 4-stem mode: drums(0), bass(1), other(2), vocals(3)
