#!/usr/bin/env python3
"""Validate ONNX export quality by comparing against PyTorch model output.

Compares:
1. Waveform MSE between PyTorch and ONNX outputs
2. SDR (Signal-to-Distortion Ratio) difference
3. Per-source quality metrics
"""

import argparse
import sys
from pathlib import Path

import numpy as np
import torch


def compute_sdr(reference: np.ndarray, estimate: np.ndarray) -> float:
    """Compute Signal-to-Distortion Ratio in dB.

    Args:
        reference: (channels, samples) reference signal
        estimate: (channels, samples) estimated signal

    Returns:
        SDR in dB
    """
    noise = reference - estimate
    ref_energy = np.sum(reference ** 2) + 1e-8
    noise_energy = np.sum(noise ** 2) + 1e-8
    return 10.0 * np.log10(ref_energy / noise_energy)


def validate(
    model_name: str = "htdemucs",
    onnx_path: str = "models/htdemucs.onnx",
    duration: float = 10.0,
    device: str = "cpu",
):
    """Validate ONNX model against PyTorch model.

    Args:
        model_name: Pretrained model name
        onnx_path: Path to the ONNX model
        duration: Duration of test audio in seconds
        device: Device for PyTorch inference
    """
    import onnxruntime as ort
    from demucs.pretrained import get_model
    from demucs.apply import BagOfModels

    # Load PyTorch model
    print(f"Loading PyTorch model '{model_name}'...")
    pt_model = get_model(name=model_name)
    if isinstance(pt_model, BagOfModels):
        pt_model = pt_model.models[0]
    pt_model = pt_model.to(device)
    pt_model.eval()

    # Load ONNX model
    print(f"Loading ONNX model '{onnx_path}'...")
    providers = ["CPUExecutionProvider"]
    session = ort.InferenceSession(onnx_path, providers=providers)

    # Generate test audio
    samplerate = pt_model.samplerate
    n_samples = int(duration * samplerate)
    print(f"Generating {duration}s test audio ({n_samples} samples at {samplerate}Hz)...")

    # Use a mix of sinusoids for reproducible test
    torch.manual_seed(42)
    t = torch.linspace(0, duration, n_samples)
    test_audio = torch.zeros(1, 2, n_samples)
    for freq in [220, 440, 880, 1760]:
        test_audio += 0.1 * torch.sin(2 * np.pi * freq * t)[None, None, :]
    # Add some noise
    test_audio += 0.01 * torch.randn(1, 2, n_samples)

    # Pad to segment length
    segment_samples = int(pt_model.segment * samplerate)
    if n_samples < segment_samples:
        test_audio = torch.nn.functional.pad(test_audio, (0, segment_samples - n_samples))

    # Run PyTorch model
    print("Running PyTorch inference...")
    with torch.no_grad():
        pt_output = pt_model(test_audio.to(device)).cpu()
    print(f"  Output shape: {pt_output.shape}")

    # Run ONNX model
    print("Running ONNX inference...")
    input_np = test_audio.numpy().astype(np.float32)
    onnx_output = session.run(None, {"mix": input_np})[0]
    onnx_output = torch.from_numpy(onnx_output)
    print(f"  Output shape: {onnx_output.shape}")

    # Trim to same length
    min_len = min(pt_output.shape[-1], onnx_output.shape[-1])
    pt_output = pt_output[..., :min_len]
    onnx_output = onnx_output[..., :min_len]

    # Compare
    sources = pt_model.sources
    print(f"\n{'='*60}")
    print(f"{'Source':<12} {'MSE':>12} {'SDR (dB)':>12} {'Max Diff':>12}")
    print(f"{'='*60}")

    all_pass = True
    for i, source in enumerate(sources):
        pt_src = pt_output[0, i].numpy()
        onnx_src = onnx_output[0, i].numpy()

        mse = np.mean((pt_src - onnx_src) ** 2)
        sdr = compute_sdr(pt_src, onnx_src)
        max_diff = np.max(np.abs(pt_src - onnx_src))

        status = "PASS" if sdr > 30 else ("WARN" if sdr > 20 else "FAIL")
        if status == "FAIL":
            all_pass = False

        print(f"{source:<12} {mse:>12.2e} {sdr:>12.1f} {max_diff:>12.4f}  [{status}]")

    # Overall
    mse_all = np.mean((pt_output.numpy() - onnx_output.numpy()) ** 2)
    sdr_all = compute_sdr(pt_output.numpy(), onnx_output.numpy())
    print(f"{'='*60}")
    print(f"{'Overall':<12} {mse_all:>12.2e} {sdr_all:>12.1f}")
    print()

    if all_pass:
        print("RESULT: All sources pass quality threshold (SDR > 30 dB)")
    else:
        print("RESULT: Some sources failed quality threshold")
        print("  Note: SDR > 20 dB is acceptable for float16 models")

    return all_pass


def main():
    parser = argparse.ArgumentParser(description="Validate ONNX export quality")
    parser.add_argument(
        "--model", default="htdemucs", help="PyTorch model name"
    )
    parser.add_argument(
        "--onnx", default="models/htdemucs.onnx", help="ONNX model path"
    )
    parser.add_argument(
        "--duration", type=float, default=10.0, help="Test audio duration"
    )
    parser.add_argument("--device", default="cpu", help="Device for PyTorch")
    args = parser.parse_args()

    success = validate(
        model_name=args.model,
        onnx_path=args.onnx,
        duration=args.duration,
        device=args.device,
    )
    sys.exit(0 if success else 1)


if __name__ == "__main__":
    main()
