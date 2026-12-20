"""
Decoupled Local Bilingual STT Sidecar for Continuum Meet AI v2.
Runs ONLY faster-whisper (zero TTS / zero GIL lock contention with VieNeu-TTS-Rust).
Exposes OpenAI-compatible POST /v1/audio/transcriptions and GET /health.

Usage:
  pip install fastapi uvicorn python-multipart faster-whisper
  JAVIS_WHISPER_MODEL=small uvicorn stt-sidecar:app --host 127.0.0.1 --port 7891
"""

from __future__ import annotations

import io
import os
import threading
import time
from typing import Any

from fastapi import FastAPI, File, Form, UploadFile

app = FastAPI(title="Continuum Meet Bilingual STT Sidecar", version="2.0.0")

_MODEL_NAME = os.getenv("JAVIS_WHISPER_MODEL", "small")
_DEVICE = os.getenv("JAVIS_WHISPER_DEVICE", "cpu")
_COMPUTE_TYPE = os.getenv("JAVIS_WHISPER_COMPUTE_TYPE", "int8")
_CPU_THREADS = int(os.getenv("JAVIS_WHISPER_THREADS", "4"))

_model: Any = None
_model_lock = threading.Lock()


def _get_model() -> Any:
    global _model
    if _model is None:
        with _model_lock:
            if _model is None:
                from faster_whisper import WhisperModel  # type: ignore[import-not-found]

                _model = WhisperModel(
                    _MODEL_NAME,
                    device=_DEVICE,
                    compute_type=_COMPUTE_TYPE,
                    cpu_threads=_CPU_THREADS,
                )
    return _model


@app.get("/health")
def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "model": _MODEL_NAME,
        "device": _DEVICE,
        "compute_type": _COMPUTE_TYPE,
        "cpu_threads": _CPU_THREADS,
        "loaded": _model is not None,
    }


@app.post("/v1/audio/transcriptions")
async def transcribe(
    file: UploadFile = File(...),
    model: str = Form(default=_MODEL_NAME),
    language: str | None = Form(default=None),
    prompt: str | None = Form(default=None),
    response_format: str = Form(default="verbose_json"),
    temperature: float = Form(default=0.0),
) -> dict[str, Any]:
    del model, response_format
    raw_bytes = await file.read()
    t0 = time.perf_counter()
    whisper = _get_model()
    segments_iter, info = whisper.transcribe(
        io.BytesIO(raw_bytes),
        language=language or None,
        initial_prompt=(prompt or "").strip() or None,
        beam_size=1,
        best_of=1,
        temperature=temperature,
        vad_filter=False,  # Silero VAD already segmented cleanly in HearEngine
        condition_on_previous_text=False,
    )
    segments = []
    texts = []
    for seg in segments_iter:
        txt = (seg.text or "").strip()
        if txt:
            texts.append(txt)
        segments.append(
            {
                "start": round(float(seg.start), 3),
                "end": round(float(seg.end), 3),
                "text": txt,
                "avg_logprob": round(float(seg.avg_logprob), 4),
                "no_speech_prob": round(float(seg.no_speech_prob), 4),
            }
        )
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    return {
        "text": " ".join(texts).strip(),
        "language": getattr(info, "language", language or "vi"),
        "duration": round(float(getattr(info, "duration", 0.0)), 3),
        "elapsed_ms": elapsed_ms,
        "segments": segments,
    }
