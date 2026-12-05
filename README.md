# Splitboy

Client-side music stem separation using [Demucs](https://github.com/facebookresearch/demucs) HTDemucs v4 running in the browser via ONNX Runtime Web — plus an optional FastAPI backend and Android wrapper.

Live at **[https://split.boy.dev](https://split.boy.dev)**. Part of the [boy.dev](https://boy.dev) suite.

Separates any song into 4 stems (**drums**, **bass**, **vocals**, and **other**) with chunked multithreaded WASM inference and IndexedDB model caching.

## Layout

```
web/             Browser application (React + TypeScript + Vite + ONNX Runtime Web)
api/             Optional FastAPI server for cross-app audio handoff and model serving
export/          Python scripts to export and validate HTDemucs -> ONNX
android/         Android WebView wrapper project
models/          Generated ONNX models (gitignored)
```

## Features

- **4-Stem Separation** — Splits MP3, WAV, FLAC, OGG, AAC, and M4A tracks into drums, bass, vocals, and other.
- **Local Browser Inference** — Runs HTDemucs in a multithreaded WebAssembly worker using ONNX Runtime Web with 7.8s overlapping chunks and triangular overlap-add blending.
- **Model Caching** — Caches the quantized ONNX model in IndexedDB after first load.
- **Cross-App Handoff** — Send separated stems directly to [Chop Boy](https://chop.boy.dev) via the optional `/api/handoff` courier.

## Quick Start

### 1. Export the ONNX model

```bash
cd export
pip install -r requirements.txt
python export_onnx.py --model htdemucs --output ../models/htdemucs.onnx
```

Optionally validate export quality:

```bash
python validate_onnx.py --model htdemucs --onnx ../models/htdemucs.onnx
```

### 2. Run the web app

```bash
cd web
npm install
# Copy the exported ONNX model into public/
cp ../models/htdemucs.fp16.onnx public/htdemucs.onnx
npm run dev
```

Open `http://localhost:5173` and drop an audio file.

### 3. Build for production

```bash
cd web
npm run build
```

Production deployments require `SharedArrayBuffer` headers for multithreaded WASM:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

### 4. Optional API server

```bash
cd api
pip install -r requirements.txt
uvicorn main:app --reload --port 8787
```

## Browser Support

| Browser | Backend | Status |
|---------|---------|--------|
| Chrome / Edge | Multithreaded WASM | Recommended |
| Firefox | Multithreaded WASM | Supported |
| Safari 18+ | WASM | Supported (more memory-constrained on long tracks) |

## Technical Notes

- **STFT / ISTFT for ONNX**: Complex `torch.stft`/`torch.istft` operations are rewritten as real-valued 1-D convolutions with precomputed Hann-windowed DFT/IDFT basis kernels (<0.01 dB SDR difference).
- **Chunked Processing**: Overlapping segments with triangular blending and symmetric boundary padding keep browser memory bounded.

## Credits

- [Demucs](https://github.com/facebookresearch/demucs) by Meta Research
- [ONNX Runtime Web](https://onnxruntime.ai/) by Microsoft
- ONNX export approach based on [sevagh/demucs.onnx](https://github.com/sevagh/demucs.onnx) and [Mixxx GSOC 2025](https://mixxx.org/news/2025-10-27-gsoc2025-demucs-to-onnx-dhunstack/)

## License

[MIT](LICENSE)
