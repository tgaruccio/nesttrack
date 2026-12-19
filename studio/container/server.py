"""Nest Studio engine (runs inside the Cloudflare container).

POST /transcribe   body = the video file (streamed)
  -> {"ok":true,"duration":s,"words":[[word,start,end],...],"cpu":s,"wall":s}
GET  /health       -> {"ok":true}
"""
import asyncio, json, os, resource, subprocess, tempfile, time

import numpy as np
from aiohttp import web
from faster_whisper import WhisperModel

MODEL = None
LOCK = asyncio.Lock()          # one transcription at a time per container


def model():
    global MODEL
    if MODEL is None:
        MODEL = WhisperModel(os.environ.get("MODEL_PATH") or "small.en", device="cpu", compute_type="int8",
                             download_root=os.environ.get("MODEL_DIR", "/models"),
                             cpu_threads=os.cpu_count() or 2)
    return MODEL


def cpu_now():
    a = resource.getrusage(resource.RUSAGE_SELF)
    b = resource.getrusage(resource.RUSAGE_CHILDREN)
    return a.ru_utime + a.ru_stime + b.ru_utime + b.ru_stime


def probe_duration(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                          "-of", "csv=p=0", path], capture_output=True, text=True).stdout.strip()
    try:
        return float(out)
    except ValueError:
        return 0.0


def transcribe_file(path):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-vn", "-f", "f32le",
                          "-ac", "1", "-ar", "16000", "-"], capture_output=True).stdout
    audio = np.frombuffer(raw, np.float32)
    if audio.size == 0:
        return []                # no sound track
    segs, _ = model().transcribe(audio, language="en", word_timestamps=True,
                                 vad_filter=True, beam_size=5)
    words = []
    for s in segs:
        for w in (s.words or []):
            words.append([w.word.strip(), round(w.start, 2), round(w.end, 2)])
    return words


async def handle_transcribe(req):
    t0, c0 = time.time(), cpu_now()
    fd, path = tempfile.mkstemp(suffix=".media")
    try:
        with os.fdopen(fd, "wb") as f:
            async for chunk in req.content.iter_chunked(1 << 20):
                f.write(chunk)
        async with LOCK:
            loop = asyncio.get_running_loop()
            dur = await loop.run_in_executor(None, probe_duration, path)
            words = await loop.run_in_executor(None, transcribe_file, path)
        return web.json_response({"ok": True, "duration": round(dur, 2), "words": words,
                                  "cpu": round(cpu_now() - c0, 1), "wall": round(time.time() - t0, 1)})
    except Exception as e:  # report, don't crash the server
        return web.json_response({"ok": False, "error": str(e)[:300]}, status=500)
    finally:
        try:
            os.remove(path)
        except OSError:
            pass


async def handle_health(_req):
    return web.json_response({"ok": True})


def main():
    model()                  # load at start so the first job doesn't pay for it
    app = web.Application(client_max_size=8 << 30)
    app.router.add_post("/transcribe", handle_transcribe)
    app.router.add_get("/health", handle_health)
    web.run_app(app, host="0.0.0.0", port=8080)


if __name__ == "__main__":
    main()
