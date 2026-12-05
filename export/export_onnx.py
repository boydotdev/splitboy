#!/usr/bin/env python3
"""Export HTDemucs model to ONNX format for browser inference.

The key challenge is that torch.stft/torch.istft use complex tensors which ONNX
doesn't support. We rewrite STFT as a 1-D convolution with precomputed DFT kernels,
outputting real and imaginary parts as separate channels, and ISTFT using
conv_transpose1d for overlap-add reconstruction.

Based on the approach validated by:
- sevagh/demucs.onnx
- gianlourbano/demucs-onnx
- Mixxx GSOC 2025 (0.01 dB SDR loss)
"""

import argparse
import math
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F


# ---------------------------------------------------------------------------
# STFT / ISTFT implemented with real-valued convolutions
# ---------------------------------------------------------------------------

def _make_stft_kernels(n_fft: int, win_length: int, normalized: bool):
    """Build windowed DFT basis for conv1d-based STFT.

    Returns (cos_kernel, sin_kernel) each of shape (freq_bins, 1, n_fft).
    Window and optional 1/sqrt(N) normalization are baked in.
    """
    freq_bins = n_fft // 2 + 1
    n = torch.arange(n_fft, dtype=torch.float64)
    k = torch.arange(freq_bins, dtype=torch.float64)
    angles = 2.0 * math.pi * k[:, None] * n[None, :] / n_fft  # (F, N)

    window = torch.hann_window(win_length, dtype=torch.float64)
    if win_length < n_fft:
        left = (n_fft - win_length) // 2
        padded = torch.zeros(n_fft, dtype=torch.float64)
        padded[left : left + win_length] = window
        window = padded

    cos_k = torch.cos(angles) * window[None, :]          # (F, N)
    sin_k = torch.sin(angles) * window[None, :]

    if normalized:
        cos_k /= math.sqrt(n_fft)
        sin_k /= math.sqrt(n_fft)

    return cos_k.float().unsqueeze(1), sin_k.float().unsqueeze(1)  # (F, 1, N)


def _make_istft_kernels(n_fft: int, win_length: int, normalized: bool):
    """Build windowed inverse-DFT basis for conv_transpose1d-based ISTFT.

    Returns (cos_inv, sin_inv) each of shape (freq_bins, 1, n_fft) and
    window_sq of shape (n_fft,).

    The kernels include:
      * IDFT basis  (cos / -sin)
      * Frequency-bin scale  (1/N for DC & Nyquist, 2/N for the rest)
      * sqrt(N) de-normalization  (when normalized=True)
      * Synthesis (Hann) window
    so that a single conv_transpose1d call produces the windowed,
    overlap-added time-domain signal.
    """
    freq_bins = n_fft // 2 + 1
    n = torch.arange(n_fft, dtype=torch.float64)
    k = torch.arange(freq_bins, dtype=torch.float64)
    angles = 2.0 * math.pi * k[:, None] * n[None, :] / n_fft  # (F, N)

    # Real-signal IDFT scale: DC & Nyquist × 1/N, others × 2/N
    scale = torch.full((freq_bins,), 2.0 / n_fft, dtype=torch.float64)
    scale[0] = 1.0 / n_fft
    if n_fft % 2 == 0:
        scale[-1] = 1.0 / n_fft

    window = torch.hann_window(win_length, dtype=torch.float64)
    if win_length < n_fft:
        left = (n_fft - win_length) // 2
        padded = torch.zeros(n_fft, dtype=torch.float64)
        padded[left : left + win_length] = window
        window = padded

    # kernel[k, n] = scale[k] * basis(k,n) * window[n]
    cos_inv = torch.cos(angles) * scale[:, None] * window[None, :]
    sin_inv = torch.sin(angles) * scale[:, None] * window[None, :]

    if normalized:
        cos_inv *= math.sqrt(n_fft)
        sin_inv *= math.sqrt(n_fft)

    cos_inv = cos_inv.float().unsqueeze(1)  # (F, 1, N) for conv_transpose1d
    sin_inv = sin_inv.float().unsqueeze(1)

    window_sq = (window ** 2).float()  # for COLA normalization
    return cos_inv, sin_inv, window_sq


class OnnxSTFT(nn.Module):
    """STFT via conv1d (no complex tensors)."""

    def __init__(self, n_fft: int, hop_length: int, win_length: int, normalized: bool = True):
        super().__init__()
        self.n_fft = n_fft
        self.hop_length = hop_length
        cos_k, sin_k = _make_stft_kernels(n_fft, win_length, normalized)
        self.register_buffer("cos_kernel", cos_k)
        self.register_buffer("sin_kernel", sin_k)


class OnnxISTFT(nn.Module):
    """ISTFT via conv_transpose1d overlap-add (fully ONNX-exportable, no loops)."""

    def __init__(self, n_fft: int, hop_length: int, win_length: int, normalized: bool = True):
        super().__init__()
        self.n_fft = n_fft
        self.hop_length = hop_length
        cos_inv, sin_inv, window_sq = _make_istft_kernels(n_fft, win_length, normalized)
        self.register_buffer("cos_inv", cos_inv)    # (F, 1, N)
        self.register_buffer("sin_inv", sin_inv)
        self.register_buffer("window_sq", window_sq)  # (N,)

    def forward(self, real: torch.Tensor, imag: torch.Tensor, length: int) -> torch.Tensor:
        """Reconstruct time-domain signal from real/imag STFT.

        Args:
            real, imag: (batch, freq_bins, frames) — must be 3-D.
            length: desired output length (after removing center padding).
        Returns:
            signal of shape (batch, length).
        """
        # --- overlap-add via conv_transpose1d ---
        # conv_transpose1d(input, weight, stride) with
        #   input : (B, F, T)   weight : (F, 1, N)  → output : (B, 1, L_out)
        # sums over F (input channels) and places each N-sample frame at stride offsets.
        signal = (
            F.conv_transpose1d(real, self.cos_inv, stride=self.hop_length)
            - F.conv_transpose1d(imag, self.sin_inv, stride=self.hop_length)
        )  # (B, 1, L_raw)
        signal = signal.squeeze(1)  # (B, L_raw)

        # --- COLA normalization (sum of squared synthesis windows) ---
        frames = real.shape[-1]
        win_kernel = self.window_sq.unsqueeze(0).unsqueeze(0)     # (1, 1, N)
        ones = torch.ones(1, 1, frames, device=real.device, dtype=real.dtype)
        win_sum = F.conv_transpose1d(ones, win_kernel, stride=self.hop_length)  # (1, 1, L_raw)
        win_sum = win_sum.squeeze(0).squeeze(0)                    # (L_raw,)

        signal = signal / torch.clamp(win_sum[None, :], min=1e-8)

        # --- remove centre padding (matches torch.istft center=True) ---
        center = self.n_fft // 2
        signal = signal[:, center:]
        if length is not None:
            signal = signal[:, :length]
        return signal


# ---------------------------------------------------------------------------
# HTDemucs ONNX wrapper
# ---------------------------------------------------------------------------

class HTDemucsONNX(nn.Module):
    """Thin wrapper that replaces complex STFT/ISTFT with real-valued ops."""

    def __init__(self, model):
        super().__init__()
        self.nfft = model.nfft
        self.hop_length = model.hop_length
        self.cac = model.cac
        self.use_train_segment = model.use_train_segment
        self.segment = model.segment
        self.samplerate = model.samplerate
        self.sources = model.sources
        self.depth = model.depth

        self.stft = OnnxSTFT(model.nfft, model.hop_length, model.nfft, normalized=True)
        self.istft = OnnxISTFT(model.nfft, model.hop_length, model.nfft, normalized=True)

        # re-use all sub-modules from the original model (shared weights)
        self.encoder = model.encoder
        self.decoder = model.decoder
        self.tencoder = model.tencoder
        self.tdecoder = model.tdecoder
        self.freq_emb = model.freq_emb
        if hasattr(model, "freq_emb_scale"):
            self.freq_emb_scale = model.freq_emb_scale
        self.crosstransformer = model.crosstransformer if model.crosstransformer is not None else None
        self.bottom_channels = model.bottom_channels
        if model.bottom_channels:
            self.channel_upsampler = model.channel_upsampler
            self.channel_downsampler = model.channel_downsampler
            self.channel_upsampler_t = model.channel_upsampler_t
            self.channel_downsampler_t = model.channel_downsampler_t

    # ---- STFT (matches HTDemucs._spec padding logic) ---------------------

    def _spec(self, x):
        hl = self.hop_length
        nfft = self.nfft
        assert hl == nfft // 4

        le = int(math.ceil(x.shape[-1] / hl))
        pad = hl // 2 * 3

        # --- custom reflect padding (replicates pad1d) ---
        length = x.shape[-1]
        pl, pr = pad, pad + le * hl - length
        if length <= max(pl, pr):
            extra = max(pl, pr) - length + 1
            extra_r = min(pr, extra)
            extra_l = extra - extra_r
            x = F.pad(x, (extra_l, extra_r))
            pl -= extra_l
            pr -= extra_r
        x = F.pad(x, (pl, pr), mode="reflect")

        # --- centre padding (matches spectro → torch.stft center=True) ---
        center = nfft // 2
        x = F.pad(x, (center, center), mode="reflect")

        # --- conv1d STFT ---
        B, C, L = x.shape
        x_flat = x.reshape(B * C, 1, L)
        real = F.conv1d(x_flat, self.stft.cos_kernel, stride=hl)
        imag = -F.conv1d(x_flat, self.stft.sin_kernel, stride=hl)

        F_bins, T_frames = real.shape[1], real.shape[2]
        real = real.reshape(B, C, F_bins, T_frames)
        imag = imag.reshape(B, C, F_bins, T_frames)

        # trim freq & time to match original _spec output
        real = real[..., :-1, 2 : 2 + le]
        imag = imag[..., :-1, 2 : 2 + le]
        return real, imag

    # ---- ISTFT (matches HTDemucs._ispec padding logic) -------------------

    def _ispec(self, real, imag, length):
        hl = self.hop_length

        # restore freq & time padding removed by _spec
        real = F.pad(real, (0, 0, 0, 1))   # freq +1
        imag = F.pad(imag, (0, 0, 0, 1))
        real = F.pad(real, (2, 2))          # time +2 each side
        imag = F.pad(imag, (2, 2))

        pad = hl // 2 * 3
        le = hl * int(math.ceil(length / hl)) + 2 * pad

        # flatten arbitrary leading dims → (batch_flat, F, T)
        leading = real.shape[:-2]
        real_flat = real.reshape(-1, real.shape[-2], real.shape[-1])
        imag_flat = imag.reshape(-1, imag.shape[-2], imag.shape[-1])

        x = self.istft(real_flat, imag_flat, le)        # (batch_flat, le)

        x = x.view(*leading, -1)                        # restore leading dims
        x = x[..., pad : pad + length]
        return x

    # ---- magnitude / mask (real-valued equivalents) ----------------------

    def _magnitude(self, real, imag):
        if self.cac:
            B, C, Fr, T = real.shape
            # interleave real/imag as channels: (B, C*2, Fr, T)
            m = torch.stack([real, imag], dim=2).reshape(B, C * 2, Fr, T)
        else:
            m = torch.sqrt(real ** 2 + imag ** 2)
        return m

    def _mask(self, z_real, z_imag, m):
        if self.cac:
            B, S, C, Fr, T = m.shape
            out = m.view(B, S, -1, 2, Fr, T)
            return out[:, :, :, 0, :, :], out[:, :, :, 1, :, :]
        mag = torch.sqrt(z_real ** 2 + z_imag ** 2 + 1e-8)
        pr, pi = z_real / mag, z_imag / mag
        return m * pr[:, None], m * pi[:, None]

    # ---- forward ---------------------------------------------------------

    def forward(self, mix):
        length = mix.shape[-1]
        length_pre_pad = None
        training_length = int(float(self.segment) * self.samplerate)

        if self.use_train_segment:
            if mix.shape[-1] < training_length:
                length_pre_pad = mix.shape[-1]
                mix = F.pad(mix, (0, training_length - length_pre_pad))

        z_real, z_imag = self._spec(mix)
        mag = self._magnitude(z_real, z_imag)
        x = mag

        B, C, Fq, T = x.shape

        mean = x.mean(dim=(1, 2, 3), keepdim=True)
        std = x.std(dim=(1, 2, 3), keepdim=True)
        x = (x - mean) / (1e-5 + std)

        xt = mix
        meant = xt.mean(dim=(1, 2), keepdim=True)
        stdt = xt.std(dim=(1, 2), keepdim=True)
        xt = (xt - meant) / (1e-5 + stdt)

        saved, saved_t = [], []
        lengths, lengths_t = [], []

        for idx, encode in enumerate(self.encoder):
            lengths.append(x.shape[-1])
            inject = None
            if idx < len(self.tencoder):
                lengths_t.append(xt.shape[-1])
                tenc = self.tencoder[idx]
                xt = tenc(xt)
                if not tenc.empty:
                    saved_t.append(xt)
                else:
                    inject = xt
            x = encode(x, inject)
            if idx == 0 and self.freq_emb is not None:
                frs = torch.arange(x.shape[-2], device=x.device)
                emb = self.freq_emb(frs).t()[None, :, :, None].expand_as(x)
                x = x + self.freq_emb_scale * emb
            saved.append(x)

        if self.crosstransformer:
            if self.bottom_channels:
                b, c, f, t = x.shape
                x = x.reshape(b, c, f * t)
                x = self.channel_upsampler(x)
                x = x.reshape(b, -1, f, t)
                xt = self.channel_upsampler_t(xt)
            x, xt = self.crosstransformer(x, xt)
            if self.bottom_channels:
                x = x.reshape(b, -1, f * t)
                x = self.channel_downsampler(x)
                x = x.reshape(b, -1, f, t)
                xt = self.channel_downsampler_t(xt)

        for idx, decode in enumerate(self.decoder):
            skip = saved.pop(-1)
            x, pre = decode(x, skip, lengths.pop(-1))
            offset = self.depth - len(self.tdecoder)
            if idx >= offset:
                tdec = self.tdecoder[idx - offset]
                length_t = lengths_t.pop(-1)
                if tdec.empty:
                    pre = pre[:, :, 0]
                    xt, _ = tdec(pre, None, length_t)
                else:
                    skip = saved_t.pop(-1)
                    xt, _ = tdec(xt, skip, length_t)

        S = len(self.sources)
        x = x.view(B, S, -1, Fq, T)
        x = x * std[:, None] + mean[:, None]

        zout_real, zout_imag = self._mask(z_real, z_imag, x)

        target_length = training_length if self.use_train_segment else length
        x = self._ispec(zout_real, zout_imag, target_length)
        xt = xt.view(B, S, -1, target_length)
        xt = xt * stdt[:, None] + meant[:, None]

        x = xt + x
        if length_pre_pad:
            x = x[..., :length_pre_pad]
        return x


# ---------------------------------------------------------------------------
# Export helpers
# ---------------------------------------------------------------------------

def load_htdemucs(model_name: str = "htdemucs", device: str = "cpu"):
    from demucs.pretrained import get_model
    from demucs.apply import BagOfModels
    model = get_model(name=model_name)
    if isinstance(model, BagOfModels):
        model = model.models[0]
    model = model.to(device).eval()
    return model


def export_onnx(
    model_name: str = "htdemucs",
    output_path: str = "models/htdemucs.onnx",
    opset_version: int = 17,
    float16: bool = True,
    device: str = "cpu",
):
    import onnx

    print(f"Loading model '{model_name}'...")
    model = load_htdemucs(model_name, device)
    print(f"  Sources: {model.sources}")
    print(f"  Sample rate: {model.samplerate}")
    print(f"  Segment: {model.segment} ({float(model.segment):.2f}s)")
    print(f"  NFFT: {model.nfft}")
    print(f"  CAC: {model.cac}")

    print("Wrapping model for ONNX export...")
    onnx_model = HTDemucsONNX(model)
    onnx_model.eval()

    # Use the model's actual training segment length
    segment_samples = int(float(model.segment) * model.samplerate)
    dummy_input = torch.randn(1, 2, segment_samples, device=device)

    print(f"Running test forward pass with shape {dummy_input.shape}...")
    with torch.no_grad():
        test_output = onnx_model(dummy_input)
    print(f"  Output shape: {test_output.shape}")

    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    print(f"Exporting to ONNX (opset {opset_version})...")
    torch.onnx.export(
        onnx_model,
        dummy_input,
        str(output_path),
        opset_version=opset_version,
        input_names=["mix"],
        output_names=["sources"],
        do_constant_folding=True,
    )

    # torch may save large models with external data — merge into a single file
    external_data_path = Path(str(output_path) + ".data")
    if external_data_path.exists():
        print("Merging external data into single .onnx file...")
        onnx_proto = onnx.load(str(output_path), load_external_data=True)
        onnx.save_model(onnx_proto, str(output_path),
                        save_as_external_data=False)
        external_data_path.unlink()

    size_mb = output_path.stat().st_size / (1024 * 1024)
    print(f"  Saved: {output_path} ({size_mb:.1f} MB)")

    if float16:
        print("Converting to float16 (proper graph conversion)...")
        try:
            from onnxruntime.transformers import float16 as ort_fp16
            onnx_proto = onnx.load(str(output_path))
            model_fp16 = ort_fp16.convert_float_to_float16(
                onnx_proto, keep_io_types=True
            )
            fp16_path = output_path.with_suffix(".fp16.onnx")
            onnx.save(model_fp16, str(fp16_path))
            size_mb = fp16_path.stat().st_size / (1024 * 1024)
            print(f"  Saved float16: {fp16_path} ({size_mb:.1f} MB)")
        except ImportError:
            print("  onnxruntime.transformers not available — skipping fp16.")
            print("  Install with: pip install onnxruntime-tools")

    print("Done!")


def main():
    parser = argparse.ArgumentParser(description="Export HTDemucs to ONNX")
    parser.add_argument("--model", default="htdemucs", help="Model name")
    parser.add_argument("--output", default="models/htdemucs.onnx", help="Output ONNX path")
    parser.add_argument("--opset", type=int, default=17, help="ONNX opset version")
    parser.add_argument("--no-fp16", action="store_true", help="Skip float16 conversion")
    parser.add_argument("--device", default="cpu", help="Device for export")
    args = parser.parse_args()

    export_onnx(
        model_name=args.model,
        output_path=args.output,
        opset_version=args.opset,
        float16=not args.no_fp16,
        device=args.device,
    )


if __name__ == "__main__":
    main()
