"""Nest Studio engine (runs inside the Cloudflare container).

Long work runs as a background job, so no single request has to stay open for minutes:
POST /jobs/transcribe?mid=  body = the clip (streamed, kept for rendering) -> {"ok":true,"job":id}
POST /jobs/render            body = edit spec (JSON)                        -> {"ok":true,"job":id}
GET  /jobs/<id>              -> {"ok":true,"status":"running"|"done"|"error", "result":{...}, "error":"..."}
GET  /jobs/<id>/file         -> the finished MP4 (render jobs)
DELETE /jobs/<id>            -> forget the job and its file
HEAD /media/<mid>            200 if this engine already has the file
POST /media/<mid>            body = the file (streamed)
GET  /health                 -> {"ok":true}
"""
import asyncio, json, os, resource, subprocess, time, re, uuid

import render as R
MEDIA = R.MEDIA_DIR
os.makedirs(MEDIA, exist_ok=True)

import numpy as np
from aiohttp import web
from faster_whisper import WhisperModel

MODEL = None
LOCK = asyncio.Lock()          # one heavy job at a time per container
JOBS = {}                      # id -> {"kind", "status", "result", "error", "file", "at"}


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
        return [], {"flags": [], "verbatim": []}   # no sound track
    # Same settings as Tom's Claude editor: no skipping quiet parts, and a prompt that makes Whisper
    # write down the ums, uhs and restarts instead of tidying them away.
    segs, _ = model().transcribe(audio, language="en", word_timestamps=True, vad_filter=False,
                                 beam_size=5, initial_prompt=FILLER_PROMPT)
    words = []
    for s in segs:
        for w in (s.words or []):
            words.append([w.word.strip(), round(float(w.start), 2), round(float(w.end), 2)])
    return words, stutter_check(audio, words)


FILLER_PROMPT = "Um, uh, so, like, you know, I mean."
VERBATIM_PROMPT = ("Verbatim with every false start, repeat and stutter: I, I, uh, seven, seventy, "
                   "a difference of, a difference of.")
SR, FR = 16000, 320


def _silences(audio, a, b, floor=-38, min_s=0.2):
    seg = audio[int(a * SR):int(b * SR)]
    n = len(seg) // FR
    if n < 2:
        return []
    db = 20 * np.log10(np.sqrt(np.mean(seg[:n * FR].reshape(n, FR) ** 2, axis=1)) + 1e-9)
    out, start = [], None
    for i, d in enumerate(db):
        t = a + i * FR / SR
        if d < floor and start is None:
            start = t
        elif d >= floor and start is not None:
            if t - start >= min_s:
                out.append([round(float(start), 2), round(float(t), 2)])
            start = None
    return out


def stutter_check(audio, words):
    """The stutter check from Tom's editor: words that are stretched or hide a silence (often a
    false start Whisper swallowed), plus a second word-for-word pass in overlapping 14 s windows."""
    flags = []
    for i, (t, a, b) in enumerate(words):
        sil = _silences(audio, a, b) if b - a > 0.35 else []
        if b - a > 1.0 or sil:
            flags.append([i, float(a), float(b), t, sil])
    verbatim, end, a = [], len(audio) / SR, 0.0
    while a < end:
        b = min(end, a + 14)
        segs, _ = model().transcribe(audio[int(a * SR):int(b * SR)], language="en", beam_size=5,
                                     vad_filter=False, initial_prompt=VERBATIM_PROMPT,
                                     condition_on_previous_text=False)
        txt = "".join(g.text for g in segs).strip()
        if txt:
            verbatim.append([round(float(a), 1), round(float(b), 1), txt])
        if b >= end:
            break
        a += 12
    return {"flags": flags, "verbatim": verbatim}


def _mid(v):
    v = str(v or "")
    return v if re.fullmatch(r"[A-Za-z0-9_-]{1,40}", v) else ""


def _tidy():
    """Keep the engine's disk under ~10 GB: drop the oldest media first."""
    files = [(os.path.getmtime(os.path.join(MEDIA, f)), os.path.join(MEDIA, f)) for f in os.listdir(MEDIA)
             if os.path.isfile(os.path.join(MEDIA, f))]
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


def _new_job(kind):
    # finished jobs nobody collected are forgotten after 6 hours
    for k in [k for k, j in JOBS.items() if time.time() - j["at"] > 6 * 3600]:
        _drop(k)
    jid = uuid.uuid4().hex[:16]
    JOBS[jid] = {"kind": kind, "status": "running", "result": None, "error": "", "file": "", "at": time.time()}
    return jid


def _drop(jid):
    j = JOBS.pop(jid, None)
    if j and j.get("file"):
        try: os.remove(j["file"])
        except OSError: pass


async def _run(jid, fn, *args):
    t0 = time.time()
    try:
        async with LOCK:
            c0 = cpu_now()
            res = await asyncio.get_running_loop().run_in_executor(None, fn, *args)
            res["cpu"] = round(cpu_now() - c0, 1)
        res["wall"] = round(time.time() - t0, 1)
        JOBS[jid].update(status="done", result=res)
    except Exception as e:
        JOBS[jid].update(status="error", error=str(e)[:300])


def _do_transcribe(path, mid):
    dur = probe_duration(path)
    words, check = transcribe_file(path)
    try:
        R.ensure_proxy(mid)      # the light working copy, so the first render is quick too
    except Exception:
        pass
    return {"duration": round(dur, 2), "words": words, "check": check}


def _do_render(spec, out):
    info = R.render(spec, out)
    info["bytes"] = os.path.getsize(out)
    return info


async def handle_job_transcribe(req):
    mid = _mid(req.query.get("mid"))
    if not mid:
        return web.json_response({"ok": False, "error": "bad id"}, status=400)
    _tidy()
    path = os.path.join(MEDIA, mid)
    await _save_body(req, path)
    jid = _new_job("transcribe")
    asyncio.get_running_loop().create_task(_run(jid, _do_transcribe, path, mid))
    return web.json_response({"ok": True, "job": jid})


async def handle_job_render(req):
    spec = await req.json()
    jid = _new_job("render")
    out = os.path.join(MEDIA, "out-%s.mp4" % jid)
    JOBS[jid]["file"] = out
    asyncio.get_running_loop().create_task(_run(jid, _do_render, spec, out))
    return web.json_response({"ok": True, "job": jid})


async def handle_job_get(req):
    j = JOBS.get(req.match_info["jid"])
    if not j:
        return web.json_response({"ok": False, "error": "unknown job"}, status=404)
    return web.json_response({"ok": True, "status": j["status"], "result": j["result"], "error": j["error"]})


async def handle_job_file(req):
    j = JOBS.get(req.match_info["jid"])
    if not j or j["status"] != "done" or not j.get("file") or not os.path.exists(j["file"]):
        return web.json_response({"ok": False, "error": "no file"}, status=404)
    return web.FileResponse(j["file"], headers={"Content-Type": "video/mp4"})


async def handle_job_delete(req):
    _drop(req.match_info["jid"])
    return web.json_response({"ok": True})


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


async def handle_health(_req):
    return web.json_response({"ok": True, "jobs": len(JOBS)})


def main():
    model()                  # load at start so the first job doesn't pay for it
    app = web.Application(client_max_size=8 << 30)
    app.router.add_get("/health", handle_health)
    app.router.add_post("/jobs/transcribe", handle_job_transcribe)
    app.router.add_post("/jobs/render", handle_job_render)
    app.router.add_get("/jobs/{jid}", handle_job_get)
    app.router.add_get("/jobs/{jid}/file", handle_job_file)
    app.router.add_delete("/jobs/{jid}", handle_job_delete)
    app.router.add_route("HEAD", "/media/{mid}", handle_media_head)
    app.router.add_post("/media/{mid}", handle_media_put)
    web.run_app(app, host="0.0.0.0", port=8080)


if __name__ == "__main__":
    main()
