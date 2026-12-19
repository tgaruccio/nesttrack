"""Nest Studio engine (runs inside the Cloudflare container).

POST /transcribe?mid=  body = the video file (streamed); the file is kept for rendering
  -> {"ok":true,"duration":s,"words":[[word,start,end],...],"cpu":s,"wall":s}
HEAD /media/<mid>     200 if this engine already has the file
POST /media/<mid>     body = the file (streamed)
POST /render          body = edit spec (JSON) -> the MP4, stats in X-Stats
GET  /health          -> {"ok":true}
"""
import asyncio, json, os, resource, subprocess, tempfile, time, re

import render as R
MEDIA = R.MEDIA_DIR
os.makedirs(MEDIA, exist_ok=True)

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


def _mid(v):
    v = str(v or "")
    return v if re.fullmatch(r"[A-Za-z0-9_-]{1,40}", v) else ""


def _tidy():
    """Keep the engine's disk under ~10 GB: drop the oldest media first."""
    files = [(os.path.getmtime(os.path.join(MEDIA, f)), os.path.join(MEDIA, f)) for f in os.listdir(MEDIA)]
    total = sum(os.path.getsize(p) for _, p in files)
    for _, p in sorted(files):
        if total < 10 << 30:
            break
        total -= os.path.getsize(p)
        try: os.remove(p)
        except OSError: pass


async def _save_body(req, path):
    tmp = path + ".part"
    with open(tmp, "wb") as f:
        async for chunk in req.content.iter_chunked(1 << 20):
            f.write(chunk)
    os.replace(tmp, path)


async def handle_media_head(req):
    mid = _mid(req.match_info["mid"])
    return web.Response(status=200 if mid and os.path.exists(os.path.join(MEDIA, mid)) else 404)


async def handle_media_put(req):
    mid = _mid(req.match_info["mid"])
    if not mid:
        return web.json_response({"ok": False, "error": "bad id"}, status=400)
    _tidy()
    await _save_body(req, os.path.join(MEDIA, mid))
    return web.json_response({"ok": True})


async def handle_render(req):
    t0, c0 = time.time(), cpu_now()
    out = os.path.join(MEDIA, "out-%d.mp4" % int(t0 * 1000))
    try:
        spec = await req.json()
        async with LOCK:
            info = await asyncio.get_running_loop().run_in_executor(None, R.render, spec, out)
        info.update({"cpu": round(cpu_now() - c0, 1), "wall": round(time.time() - t0, 1), "bytes": os.path.getsize(out)})
        resp = web.StreamResponse(headers={"Content-Type": "video/mp4", "Content-Length": str(info["bytes"]), "X-Stats": json.dumps(info)})
        await resp.prepare(req)
        with open(out, "rb") as f:
            while True:
                b = f.read(1 << 20)
                if not b:
                    break
                await resp.write(b)
        await resp.write_eof()
        return resp
    except Exception as e:
        return web.json_response({"ok": False, "error": str(e)[:300]}, status=500)
    finally:
        try: os.remove(out)
        except OSError: pass


async def handle_transcribe(req):
    t0, c0 = time.time(), cpu_now()
    mid = _mid(req.query.get("mid"))
    keep = bool(mid)
    if keep:
        _tidy(); path = os.path.join(MEDIA, mid)
    else:
        fd, path = tempfile.mkstemp(suffix=".media"); os.close(fd)
    try:
        await _save_body(req, path)
        async with LOCK:
            loop = asyncio.get_running_loop()
            dur = await loop.run_in_executor(None, probe_duration, path)
            words = await loop.run_in_executor(None, transcribe_file, path)
        return web.json_response({"ok": True, "duration": round(dur, 2), "words": words,
                                  "cpu": round(cpu_now() - c0, 1), "wall": round(time.time() - t0, 1)})
    except Exception as e:  # report, don't crash the server
        return web.json_response({"ok": False, "error": str(e)[:300]}, status=500)
    finally:
        if not keep:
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
    app.router.add_route("HEAD", "/media/{mid}", handle_media_head)
    app.router.add_post("/media/{mid}", handle_media_put)
    app.router.add_post("/render", handle_render)
    web.run_app(app, host="0.0.0.0", port=8080)


if __name__ == "__main__":
    main()
