"""Extract local Kairos person features from one WAV or JPEG read on stdin."""

import io
import json
from pathlib import Path
import sys
import wave

import numpy as np


def voice_features(sample, root):
    import sherpa_onnx

    filename = "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"
    with wave.open(io.BytesIO(sample), "rb") as wav:
        if wav.getnchannels() != 1 or wav.getsampwidth() != 2 or wav.getframerate() != 16000:
            return filename, []
        audio = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").astype(np.float32) / 32768.0
    if len(audio) < 24000 or np.sqrt(np.mean(audio**2)) < 0.002:
        return filename, []
    config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(root / filename), num_threads=2)
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
    stream = extractor.create_stream()
    stream.accept_waveform(16000, audio)
    stream.input_finished()
    return filename, [[float(value) for value in extractor.compute(stream)]] if extractor.is_ready(stream) else []


def face_features(sample, root):
    import cv2

    filename = "face_recognition_sface_2021dec_int8.onnx"
    image = cv2.imdecode(np.frombuffer(sample, dtype=np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        return filename, []
    height, width = image.shape[:2]
    detector = cv2.FaceDetectorYN.create(
        str(root / "face_detection_yunet_2023mar.onnx"), "", (width, height), 0.9, 0.3, 12
    )
    _, faces = detector.detect(image)
    if faces is None or len(faces) > 12:
        return filename, []
    recognizer = cv2.FaceRecognizerSF.create(str(root / filename), "")
    return filename, [recognizer.feature(recognizer.alignCrop(image, row)).flatten().tolist() for row in faces]


if __name__ == "__main__":
    modality, directory = sys.argv[1:]
    extract = {"voice": voice_features, "face": face_features}[modality]
    model, vectors = extract(sys.stdin.buffer.read(4 * 1024 * 1024 + 1), Path(directory))
    print(json.dumps({"model": model, "vectors": vectors}, allow_nan=False))
