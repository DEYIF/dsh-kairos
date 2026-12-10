from __future__ import annotations

import io
import math
import wave
from dataclasses import dataclass

import numpy as np


@dataclass(frozen=True)
class AudioCueMatch:
    cue: str
    confidence: float
    rms: float
    zero_crossing_rate: float
    dominant_hz: float


def _wav_to_mono_float(wav_bytes: bytes) -> tuple[int, np.ndarray]:
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        rate = wf.getframerate()
        frames = wf.readframes(wf.getnframes())
    if sampwidth == 2:
        data = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    elif sampwidth == 1:
        data = (np.frombuffer(frames, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError(f"Unsupported WAV sample width: {sampwidth}")
    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)
    return rate, data


def classify_audio_cue(wav_bytes: bytes, target_hz: float = 2000.0, min_confidence: float = 0.65) -> AudioCueMatch | None:
    """Lightweight deterministic acoustic cue classifier for sampled tonal alerts (e.g., timer beep, doorbell chime).

    Computes RMS energy, zero-crossing rate, and FFT spectral concentration around `target_hz` (and harmonics)
    to distinguish tonal prompt cues from broadband background noise or silence.
    """
    rate, samples = _wav_to_mono_float(wav_bytes)
    if len(samples) < max(256, rate // 20):
        return None
    rms = float(np.sqrt(np.mean(samples * samples)))
    if rms < 0.015:
        return None
    zcr = float(np.mean(np.abs(np.diff(np.signbit(samples)))))
    window = np.hanning(len(samples))
    spectrum = np.abs(np.fft.rfft(samples * window))
    freqs = np.fft.rfftfreq(len(samples), d=1.0 / rate)
    total_energy = float(np.sum(spectrum * spectrum)) + 1e-12
    peak_idx = int(np.argmax(spectrum))
    dominant_hz = float(freqs[peak_idx])
    band_mask = np.abs(freqs - target_hz) <= max(120.0, target_hz * 0.12)
    band_energy = float(np.sum(spectrum[band_mask] ** 2))
    tonality = min(1.0, band_energy / total_energy)
    # Confidence blends spectral purity in target band and adequate SNR/RMS
    rms_factor = min(1.0, math.log1p(rms * 20.0) / math.log1p(4.0))
    confidence = round(0.75 * tonality + 0.25 * rms_factor, 4)
    if confidence < min_confidence:
        return None
    return AudioCueMatch(
        cue="environmental_chime",
        confidence=confidence,
        rms=round(rms, 4),
        zero_crossing_rate=round(zcr, 4),
        dominant_hz=round(dominant_hz, 1),
    )
