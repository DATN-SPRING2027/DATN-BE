#!/usr/bin/env python3
"""Local Neural Audio Sidecar for Continuum Meeting Javis.

Provides low-latency 48kHz 16-bit LE mono PCM streaming TTS and bilingual (vi+en) STT:
1. Primary TTS (`vieneu`): `pnnbao-ump/VieNeu-TTS-v3-Turbo` ONNX int8 — default voice `Hải Đăng`
   (native 48,000 Hz output, ~430ms first chunk on CPU).
2. Secondary / Selectable Cloud Neural TTS (`edge`): Microsoft Edge Neural TTS (`edge-tts`)
   (`vi-VN-NamMinhNeural` / `vi-VN-HoaiMyNeural`), decoded in-memory via PyAV + soxr to 48kHz PCM.
3. Bilingual Technical STT (`faster-whisper`): `Systran/faster-whisper-small` int8 CPU with
   meeting roster + Continuum domain vocabulary prompting.

Binds strictly to loopback (`127.0.0.1:7891` by default).
"""

from __future__ import annotations

import asyncio
import io
import logging
import os
import queue
import threading
import time
import wave
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

import numpy as np
import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.routing import Route

DEFAULT_HF_CANDIDATES = (
    os.environ.get("JAVIS_HF_CACHE_DIR", "").strip(),
    r"D:\AI-Video\.cache\vieneu-test\hf",
)
for _cand in DEFAULT_HF_CANDIDATES:
    if _cand and Path(_cand).is_dir() and not os.environ.get("HF_HOME"):
        os.environ["HF_HOME"] = _cand
        break

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s [javis-audio] %(message)s")
log = logging.getLogger("javis-audio")

DEFAULT_VIENEU_VOICE = os.environ.get("JAVIS_VIENEU_VOICE", "Hải Đăng").strip() or "Hải Đăng"
DEFAULT_EDGE_VOICE = os.environ.get("JAVIS_EDGE_VOICE", "vi-VN-NamMinhNeural").strip() or "vi-VN-NamMinhNeural"
DEFAULT_TTS_PROVIDER = os.environ.get("JAVIS_TTS_PROVIDER", "auto").strip().lower() or "auto"
CPU_THREADS = max(2, min(8, int(os.environ.get("JAVIS_AUDIO_THREADS", "4") or "4")))

_tts_lock = threading.Lock()
_asr_lock = threading.Lock()
_vieneu_engine = None
_vieneu_error: str | None = None
_whisper_model = None
_whisper_error: str | None = None


def _load_engines_sync() -> None:
    global _vieneu_engine, _vieneu_error, _whisper_model, _whisper_error

    if os.environ.get("JAVIS_DISABLE_VIENEU", "").lower() != "true":
        try:
            t0 = time.perf_counter()
            from vieneu import Vieneu

            _vieneu_engine = Vieneu(backend="onnx", precision="int8", threads=CPU_THREADS)
            # Warm 1 short phrase so ONNX graph & voice preset cache are hot in RAM
            for _ in _vieneu_engine.infer_stream(
                "Sẵn sàng.",
                voice=DEFAULT_VIENEU_VOICE,
                denoise=False,
                apply_watermark=False,
            ):
                break
            log.info(
                "VieNeu-TTS ready in %.0fms (default voice=%r)",
                (time.perf_counter() - t0) * 1000,
                DEFAULT_VIENEU_VOICE,
            )
        except Exception as exc:  # noqa: BLE001
            _vieneu_error = f"{type(exc).__name__}: {exc}"
            log.warning("VieNeu-TTS unavailable, falling back to Edge TTS: %s", _vieneu_error)

    if os.environ.get("JAVIS_DISABLE_WHISPER", "").lower() != "true":
        try:
            t1 = time.perf_counter()
            from faster_whisper import WhisperModel

            _whisper_model = WhisperModel(
                "small",
                device="cpu",
                compute_type="int8",
                cpu_threads=CPU_THREADS,
                local_files_only=bool(os.environ.get("HF_HOME")),
            )
            log.info("faster-whisper (small/int8) ready in %.0fms", (time.perf_counter() - t1) * 1000)
        except Exception as exc:  # noqa: BLE001
            _whisper_error = f"{type(exc).__name__}: {exc}"
            log.warning("faster-whisper unavailable: %s", _whisper_error)


def _float32_to_pcm16le(samples: np.ndarray, gain: float = 0.90) -> bytes:
    arr = np.asarray(samples, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return b""
    clamped = np.clip(arr * gain, -1.0, 1.0)
    return (clamped * 32767.0).astype("<i2").tobytes()


async def _stream_vieneu_pcm48k(text: str, voice: str) -> AsyncIterator[bytes]:
    if _vieneu_engine is None:
        raise RuntimeError(_vieneu_error or "VieNeu engine not loaded")

    loop = asyncio.get_running_loop()
    out_q: asyncio.Queue[bytes | Exception | None] = asyncio.Queue()
    stop_flag = threading.Event()

    def _worker() -> None:
        try:
            with _tts_lock:
                for chunk in _vieneu_engine.infer_stream(
                    text,
                    voice=voice or DEFAULT_VIENEU_VOICE,
                    denoise=False,
                    apply_watermark=False,
                ):
                    if stop_flag.is_set():
                        break
                    pcm = _float32_to_pcm16le(chunk)
                    if pcm:
                        loop.call_soon_threadsafe(out_q.put_nowait, pcm)
            loop.call_soon_threadsafe(out_q.put_nowait, None)
        except Exception as exc:  # noqa: BLE001
            loop.call_soon_threadsafe(out_q.put_nowait, exc)

    threading.Thread(target=_worker, daemon=True).start()
    try:
        while True:
            item = await out_q.get()
            if item is None:
                break
            if isinstance(item, Exception):
                raise item
            yield item
    finally:
        stop_flag.set()


async def _stream_edge_pcm48k(text: str, edge_voice: str) -> AsyncIterator[bytes]:
    import av
    import edge_tts
    import soxr

    primary_voice = (
        edge_voice
        if edge_voice.startswith("vi-") or "Neural" in edge_voice
        else DEFAULT_EDGE_VOICE
    )
    alt_voice = (
        "vi-VN-HoaiMyNeural"
        if primary_voice != "vi-VN-HoaiMyNeural"
        else "vi-VN-NamMinhNeural"
    )
    mp3_buf = bytearray()
    last_exc: Exception | None = None
    for idx, cand_voice in enumerate((primary_voice, alt_voice)):
        mp3_buf.clear()
        try:
            comm = edge_tts.Communicate(text, cand_voice)
            async for chunk in comm.stream():
                if chunk.get("type") == "audio" and chunk.get("data"):
                    mp3_buf.extend(chunk["data"])
            if mp3_buf:
                break
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
            log.warning(
                "Edge TTS attempt %d (%s) failed: %s",
                idx + 1,
                cand_voice,
                exc,
            )
            if idx == 0:
                await asyncio.sleep(0.15)

    if not mp3_buf:
        raise RuntimeError(f"Edge TTS returned empty audio ({last_exc})")

    def _decode() -> bytes:
        container = av.open(io.BytesIO(bytes(mp3_buf)), format="mp3")
        decoded: list[np.ndarray] = []
        sr = 24_000
        for frame in container.decode(audio=0):
            sr = frame.sample_rate or sr
            arr = frame.to_ndarray()
            if arr.ndim > 1:
                arr = arr.mean(axis=0)
            decoded.append(arr.reshape(-1).astype(np.float32))
        if not decoded:
            return b""
        wav = np.concatenate(decoded)
        max_abs = float(np.max(np.abs(wav))) if wav.size else 0.0
        if max_abs > 2.0:
            wav = wav / 32768.0
        wav48 = soxr.resample(wav, sr, 48_000) if sr != 48_000 else wav
        return _float32_to_pcm16le(wav48, gain=0.92)

    pcm_bytes = await asyncio.to_thread(_decode)
    # Yield in ~80ms (7,680-byte) slices for smooth frame assembly
    step = 7680
    for offset in range(0, len(pcm_bytes), step):
        yield pcm_bytes[offset : offset + step]


async def health(_request: Request) -> JSONResponse:
    return JSONResponse(
        {
            "ok": True,
            "defaultProvider": DEFAULT_TTS_PROVIDER,
            "vieneuReady": _vieneu_engine is not None,
            "vieneuVoice": DEFAULT_VIENEU_VOICE,
            "vieneuError": _vieneu_error,
            "edgeVoice": DEFAULT_EDGE_VOICE,
            "whisperReady": _whisper_model is not None,
            "whisperError": _whisper_error,
        }
    )


async def _open_verified_tts_stream(
    text: str,
    requested_provider: str,
    voice: str,
) -> tuple[str, bytes, AsyncIterator[bytes]]:
    candidates: list[tuple[str, AsyncIterator[bytes]]] = []
    if requested_provider == "edge":
        candidates.append(("edge", _stream_edge_pcm48k(text, voice or DEFAULT_EDGE_VOICE)))
        if _vieneu_engine is not None:
            candidates.append(("vieneu", _stream_vieneu_pcm48k(text, DEFAULT_VIENEU_VOICE)))
    elif requested_provider == "vieneu":
        if _vieneu_engine is not None:
            candidates.append(("vieneu", _stream_vieneu_pcm48k(text, voice or DEFAULT_VIENEU_VOICE)))
    else:
        if _vieneu_engine is not None:
            candidates.append(("vieneu", _stream_vieneu_pcm48k(text, voice or DEFAULT_VIENEU_VOICE)))
        candidates.append(("edge", _stream_edge_pcm48k(text, voice or DEFAULT_EDGE_VOICE)))

    last_err: Exception | None = None
    for idx, (prov_name, agen) in enumerate(candidates):
        try:
            first_chunk = await anext(agen, b"")
            if first_chunk:
                if idx > 0:
                    log.warning(
                        "TTS fallback engaged (degraded=true, active=%s, prior_err=%s)",
                        prov_name,
                        last_err,
                    )
                return prov_name, first_chunk, agen
            await agen.aclose()
        except Exception as exc:  # noqa: BLE001
            last_err = exc
            log.warning("TTS provider %s failed before first byte: %s", prov_name, exc)
            try:
                await agen.aclose()
            except Exception:  # noqa: BLE001
                pass
    raise RuntimeError(f"All TTS providers failed ({last_err})")


async def tts_stream(request: Request) -> Response:
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return JSONResponse({"error": "Invalid JSON"}, status_code=400)

    text = str(body.get("text") or "").strip()
    if not text:
        return Response(b"", media_type="application/octet-stream")

    requested_provider = str(body.get("provider") or DEFAULT_TTS_PROVIDER or "auto").strip().lower()
    voice = str(body.get("voice") or "").strip()

    try:
        active_provider, first_chunk, tail_gen = await _open_verified_tts_stream(
            text,
            requested_provider,
            voice,
        )
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"error": str(exc), "degraded": True}, status_code=502)

    async def _body() -> AsyncIterator[bytes]:
        try:
            yield first_chunk
            async for chunk in tail_gen:
                if chunk:
                    yield chunk
        finally:
            try:
                await tail_gen.aclose()
            except Exception:  # noqa: BLE001
                pass

    return StreamingResponse(
        _body(),
        media_type="application/octet-stream",
        headers={
            "Cache-Control": "no-store",
            "X-Javis-Tts-Provider": active_provider,
            "X-Javis-Sample-Rate": "48000",
        },
    )


def _decode_wav_or_pcm16k(raw_bytes: bytes) -> np.ndarray:
    if len(raw_bytes) >= 44 and raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WAVE":
        with wave.open(io.BytesIO(raw_bytes), "rb") as wf:
            frames = wf.readframes(wf.getnframes())
            pcm16 = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
            if wf.getnchannels() > 1:
                pcm16 = pcm16.reshape(-1, wf.getnchannels()).mean(axis=1)
            sr = wf.getframerate()
            if sr != 16_000:
                import soxr

                pcm16 = soxr.resample(pcm16, sr, 16_000)
            return pcm16
    even_len = len(raw_bytes) & ~1
    return np.frombuffer(raw_bytes[:even_len], dtype="<i2").astype(np.float32) / 32768.0


async def stt_transcribe(request: Request) -> JSONResponse:
    if _whisper_model is None:
        return JSONResponse(
            {"error": _whisper_error or "Whisper model unavailable"},
            status_code=503,
        )
    raw_bytes = await request.body()
    if len(raw_bytes) < 640:
        return JSONResponse({"text": ""})

    hints_raw = request.headers.get("X-Phrase-Hints", "")
    extra_hints = ", ".join(
        part.strip() for part in hints_raw.split(",") if part.strip()
    )[:320]
    prompt_vocab = (
        "Javis ơi, Continuum, dự án, công việc, việc nào đang trễ hạn, quá hạn, "
        "bị kẹt, tồn đọng, tiến độ, phân công, hoàn thành, ưu tiên, hôm nay, ngày mai, "
        "sprint, task, bug, story, API, PR, review, blocked, overdue, "
        "work note, work report, handover, xác nhận, hủy bỏ"
    )
    if extra_hints:
        prompt_vocab = f"{prompt_vocab}, {extra_hints}"

    def _run_asr() -> tuple[str, float]:
        t0 = time.perf_counter()
        samples16k = _decode_wav_or_pcm16k(raw_bytes)
        if samples16k.size < 3200:
            return "", 0.0
        with _asr_lock:
            segments, _info = _whisper_model.transcribe(
                samples16k,
                language="vi",
                beam_size=3,
                best_of=3,
                temperature=0.0,
                condition_on_previous_text=False,
                vad_filter=False,
                initial_prompt=prompt_vocab,
            )
            text = " ".join(seg.text.strip() for seg in segments if seg.text.strip()).strip()
        return text, (time.perf_counter() - t0) * 1000

    text, elapsed_ms = await asyncio.to_thread(_run_asr)
    return JSONResponse({"text": text, "durationMs": round(elapsed_ms, 1)})


@asynccontextmanager
async def _lifespan(_app: Starlette) -> AsyncIterator[None]:
    await asyncio.to_thread(_load_engines_sync)
    yield


app = Starlette(
    debug=False,
    routes=[
        Route("/health", health, methods=["GET"]),
        Route("/tts/stream", tts_stream, methods=["POST"]),
        Route("/stt/transcribe", stt_transcribe, methods=["POST"]),
    ],
    lifespan=_lifespan,
)


if __name__ == "__main__":
    host = os.environ.get("JAVIS_AUDIO_SIDECAR_HOST", "127.0.0.1").strip() or "127.0.0.1"
    port = int(os.environ.get("JAVIS_AUDIO_SIDECAR_PORT", "7891") or "7891")
    uvicorn.run(app, host=host, port=port, log_level="info")
