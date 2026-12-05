# Model Export (PyTorch → ONNX)

## Overview

The HTDemucs model uses complex tensors for STFT/ISTFT which ONNX doesn't support. The export scripts in `export/` rewrite these operations as real-valued conv1d with precomputed DFT kernels.

## Export (`export/export_onnx.py`)

```bash
python export/export_onnx.py \
  --model htdemucs \
  --output models/htdemucs.onnx \
  --opset 17 \
  --no-fp16 \
  --device cpu
```

### STFT Replacement

`OnnxSTFT` replaces `torch.stft` with conv1d using DFT basis kernels:
- cos kernel: `cos(2πkn/N)` weighted by Hann window
- sin kernel: `sin(2πkn/N)` weighted by Hann window
- Shape: `(freq_bins, 1, n_fft)` — one filter per frequency bin

### ISTFT Replacement

`OnnxISTFT` replaces `torch.istft` with conv_transpose1d:
- Overlap-add reconstruction
- COLA normalization (divide by accumulated squared window)
- DC/Nyquist scaling: `1/N`, other bins: `2/N`

### HTDemucsONNX Wrapper

Wraps the original model, replacing:
- `_spec()`: reflect padding → center padding → conv1d STFT → freq/time trim
- `_ispec()`: restore padding → conv_transpose1d ISTFT → COLA → remove center padding
- `_magnitude()`: CAC mode interleaves real/imag as channels
- `_mask()`: phase reconstruction from complex mask

## Validation (`export/validate_onnx.py`)

```bash
python export/validate_onnx.py \
  --model htdemucs \
  --onnx models/htdemucs.onnx
```

Compares PyTorch vs ONNX output using SDR (Signal-to-Distortion Ratio):
- PASS: SDR > 30 dB
- WARN: 20-30 dB
- FAIL: < 20 dB

## Model Parameters

- Input: `[batch, 2, samples]` (stereo audio at 44.1kHz)
- Output: `[batch, 4, 2, samples]` (4 sources × stereo)
- Sources order: drums(0), bass(1), other(2), vocals(3)
- n_fft=4096, hop_length=1024, segment=7.8s
- Model size: ~291MB (fp32)
