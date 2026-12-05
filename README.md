<h1 align="center">Splitboy</h1>
<p align="center"><strong>Separate a song into stems right in your browser.</strong></p>

<p align="center">
  <a href="https://split.boy.dev"><img src="https://img.shields.io/badge/Live-split.boy.dev-a3cc59?style=flat-square" alt="Open Splitboy"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-24292f?style=flat-square" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/Stack-React%20%2B%20ONNX%20Runtime-24292f?style=flat-square" alt="React + ONNX Runtime">
</p>

<a href="docs/screenshots/four-stem-workbench.png"><img src="docs/screenshots/four-stem-workbench.png" alt="Splitboy showing the four waveform results of separating a local track into drums, bass, vocals and other" width="100%"></a>

## Showcase

<p align="center">
  <a href="docs/screenshots/vocal-split-mobile.png"><img src="docs/screenshots/vocal-split-mobile.png" alt="Splitboy on a phone playing the instrumental from a saved vocal and instrumental split" width="300"></a>
  <br><sub>A two-stem split on a phone, with the instrumental playing.</sub>
</p>

## Separate and audition

- **Two or four stems.** Choose vocals and instrumental for a backing track, or split into drums, bass, vocals and other for remixing.
- **Batch local files.** Add browser-decodable audio files and queue more while separation runs. Preview each saved stem with a waveform, seek control and independent volume.
- **Reuse the results.** Download an individual WAV or the full ZIP, send stems to [Chop Boy](https://chop.boy.dev) through the courier, or open a two-stem result in Karaoke Boy.

## Audio and export

Web Audio decodes imported files. The HTDemucs worker runs ONNX Runtime Web over overlapping 7.8-second chunks and blends the outputs. The model and split results are cached in IndexedDB. Local file separation runs on the device. YouTube imports and the Chop Boy courier use separate server endpoints.

## Local development

Use Node.js 24 LTS and Python 3.12. Export the repository's HTDemucs model once from the repository root:

```sh
python3.12 -m venv .venv
. .venv/bin/activate
python -m pip install -r export/requirements.txt 'torch==2.5.1'
python export/export_onnx.py --model htdemucs --no-fp16 --output models/htdemucs.onnx
```

In one terminal, run the FastAPI model endpoint on port 8787. Vite proxies `/api` to this port in development.

```sh
. .venv/bin/activate
python -m pip install -r api/requirements.txt
SPLITBOY_DATA_DIR="$PWD" python -m uvicorn --app-dir api main:app --port 8787
```

In another terminal:

```sh
cd web
npm ci
npm run dev
npm run build
npm test
```

The production bundle is `web/dist/`. Serve `/api/model/htdemucs.onnx` on the same origin and include the matching ONNX Runtime Web `ort-wasm-simd-threaded*.mjs` files from `web/node_modules/onnxruntime-web/dist/` next to the WASM files. Set `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` for multithreaded WASM. The UI lives in `web/`, the API in `api/`, the model exporter in `export/` and the Android wrapper in `android/`.

Separation uses [Demucs](https://github.com/facebookresearch/demucs) from Meta Research and [ONNX Runtime Web](https://onnxruntime.ai/) from Microsoft.

## License

[MIT](LICENSE). Part of the [boy.dev](https://boy.dev) music and audio suite.
