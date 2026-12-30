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
import asyncio, concurrent.futures, json, os, resource, subprocess, threading, time, re, uuid

import render as R
MEDIA = R.MEDIA_DIR
os.makedirs(MEDIA, exist_ok=True)

import numpy as np
from aiohttp import web
from faster_whisper import WhisperModel

MODEL = None
LOCK = asyncio.Lock()          # one heavy job at a time per container
JOBS = {}                      # id -> {"kind", "status", "result", "error", "file", "at", "progress"}
_CUR = {"jid": None}           # the job running now (one at a time, under LOCK)
_PART = {}                     # which video of the job is being made: the main one or short i of n


def _prog(step, **kw):
    """Where the running job is, in plain steps (no time estimates): the app shows it as it happens."""
    j = JOBS.get(_CUR["jid"])
    if j is not None:
        d = dict(_PART); d.update(kw); d["step"] = step
        j["progress"] = d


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


def load_audio(path):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-vn", "-f", "f32le",
                          "-ac", "1", "-ar", "16000", "-"], capture_output=True).stdout
    return np.frombuffer(raw, np.float32)


def transcribe_file(path, with_check=True):
    audio = load_audio(path)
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
    return words, (stutter_check(audio, words) if with_check else None)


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
    if j and j.get("dir"):
        import shutil
        shutil.rmtree(j["dir"], ignore_errors=True)


async def _run(jid, fn, *args):
    t0 = time.time()
    try:
        async with LOCK:
            _CUR["jid"] = jid
            _PART.clear()
            c0 = cpu_now()
            res = await asyncio.get_running_loop().run_in_executor(None, fn, *args)
            res["cpu"] = round(cpu_now() - c0, 1)
        res["wall"] = round(time.time() - t0, 1)
        JOBS[jid].update(status="done", result=res)
    except Exception as e:
        JOBS[jid].update(status="error", error=str(e)[:300])


def _do_transcribe(path, mid):
    dur = probe_duration(path)
    # First listen only: the transcript is ready as soon as this is done. The stutter check runs
    # as its own job right after (POST /jobs/check), and the working copy is made then too.
    words, _ = transcribe_file(path, with_check=False)
    return {"duration": round(dur, 2), "words": words}


def _do_check(mid, words):
    path = os.path.join(MEDIA, mid)
    if not os.path.exists(path):
        raise RuntimeError("missing media " + mid)
    audio = load_audio(path)
    check = stutter_check(audio, words) if audio.size else {"flags": [], "verbatim": []}
    try:
        R.ensure_proxy(mid)      # the light working copy, so the first render is quick too
    except Exception:
        pass
    return {"check": check}


async def handle_job_check(req):
    mid = _mid(req.query.get("mid"))
    if not mid:
        return web.json_response({"ok": False, "error": "bad id"}, status=400)
    if not os.path.exists(os.path.join(MEDIA, mid)):
        return web.json_response({"ok": False, "error": "missing media"}, status=404)
    b = await req.json()
    words = [[str(w[0]), float(w[1]), float(w[2])] for w in (b.get("words") or [])]
    jid = _new_job("check")
    asyncio.get_running_loop().create_task(_run(jid, _do_check, mid, words))
    return web.json_response({"ok": True, "job": jid})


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


# ---- The full editor (same engine as Tom's Claude editor: engine/compiler.js + engine/render.js) ----
ENGINE_DIR = os.environ.get("ENGINE_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "engine"))
WORK = os.environ.get("WORK_DIR", os.path.join(os.path.dirname(MEDIA), "edits"))


def _display_size(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_streams", "-of", "json", path],
                         capture_output=True, text=True).stdout
    try:
        st = (json.loads(out).get("streams") or [{}])[0]
    except ValueError:
        return 0, 0
    w, h, rot = int(st.get("width") or 0), int(st.get("height") or 0), 0
    for sd in st.get("side_data_list") or []:
        if "rotation" in sd:
            rot = int(sd.get("rotation") or 0)
    rot = rot or int((st.get("tags") or {}).get("rotate", 0) or 0)
    return (h, w) if abs(rot) == 90 else (w, h)


def _photo_jpg(mid):
    """Photos go to the editor as a plain JPEG (it reads .jpg by name; also turns PNG/WebP into JPEG)."""
    src = os.path.join(MEDIA, mid)
    jpg = src + ".jpg"
    if not os.path.exists(jpg):
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", src, "-frames:v", "1", "-vf",
                        "scale='min(2400,iw)':-2", "-q:v", "3", jpg + ".part.jpg"], check=True)
        os.replace(jpg + ".part.jpg", jpg)
    return jpg


REMO_DIR = os.environ.get("REMO_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "remo"))
SCENE_FACES = ("full", "bubble", "card", "boxed")
SCENE_CANVAS = ("face", "light", "dark", "black")
SCENE_PIECES = ("kicker", "headline", "tag", "stat", "docs", "bigwords", "map", "steps", "icons")


def _scene_props(sc, comp, fps, W, H):
    """An animated scene from the AI's beat sheet (anchored to word numbers) -> the scene kit's props
    (frames, words relative to the scene). Only data: the kit's own code places every piece."""
    src, a, b = str(sc.get("src") or ""), int(sc.get("fromWord") or 0), int(sc.get("toWord") or 0)
    ws = [w for w in comp["words"] if w["src"] == src and a <= w["i"] <= b and w["text"] != ""]
    if not ws:
        raise RuntimeError("A scene has no kept words between word %d and %d." % (a, b))
    fr = 1000.0 / fps
    start = int(max(0, ws[0]["outStartMs"] - 120) // fr * fr)
    end = min(comp["durationMs"], -(-(ws[-1]["outEndMs"] + 250) // fr) * fr)
    words = [{"i": w["i"], "text": w["text"], "s": w["outStartMs"] - start, "e": w["outEndMs"] - start} for w in ws]
    def frame_of(i):
        for w in words:
            if w["i"] >= i:
                return int(round(w["s"] / fr))
        return int(round(words[-1]["s"] / fr))
    nfr = int(round((end - start) / fr))
    beats = []
    for bt in (sc.get("beats") or [])[:40]:
        at = 0 if not beats else frame_of(int(bt.get("atWord") or a))
        pieces = []
        for pc in (bt.get("pieces") or [])[:6]:
            t = pc.get("type")
            if t not in SCENE_PIECES:
                continue
            q = {"type": t}
            for k in ("text", "prefix", "suffix", "label"):
                if pc.get(k) is not None:
                    q[k] = str(pc[k])[:140]
            if pc.get("value") is not None:
                try: q["value"] = float(pc["value"])
                except (TypeError, ValueError): continue
            if isinstance(pc.get("titles"), list):
                q["titles"] = [str(x)[:60] for x in pc["titles"][:4]]
            for k in ("from", "to", "minutes"):
                if pc.get(k) is not None:
                    q[k] = str(pc[k])[:40]
            if isinstance(pc.get("steps"), list):
                q["steps"] = [str(x)[:40] for x in pc["steps"][:4]]
            if isinstance(pc.get("items"), list):
                q["items"] = [{"icon": str((x or {}).get("icon") or "check")[:20], "label": str((x or {}).get("label") or "")[:24]} for x in pc["items"][:4] if isinstance(x, dict)]
            if pc.get("atWord") is not None:
                q["at"] = frame_of(int(pc["atWord"]))
            if pc.get("firstFrame"):
                q["firstFrame"] = True
                q["at"] = at
            pieces.append(q)
        beats.append({"at": at, "face": bt.get("face") if bt.get("face") in SCENE_FACES else "full",
                      "canvas": bt.get("canvas") if bt.get("canvas") in SCENE_CANVAS else None, "pieces": pieces})
    if not beats:
        beats = [{"at": 0, "face": "full", "pieces": []}]
    plain = [[frame_of(int(x[0])), frame_of(int(x[1]))] for x in (sc.get("plain") or []) if isinstance(x, list) and len(x) == 2]
    props = {"width": W, "height": H, "fps": fps, "durationInFrames": max(1, nfr), "words": words,
             "accents": [int(x) for x in (sc.get("accents") or [])][:80], "plain": plain,
             "focus": str(sc.get("focus") or "50% 35%")[:20], "beats": beats}
    return props, start, end


def _add_scenes(ep, out_dir, scenes, args, name="out"):
    """Animated scenes: render the edit once more without burned text (the footage the scene moves around),
    build each scene with the kit, then lay the scenes over the finished video (its sound stays as it is)."""
    clean = os.path.join(out_dir, name + "_clean")
    _prog("scenes", i=0, n=len(scenes))
    r = subprocess.run(["node", os.path.join(ENGINE_DIR, "render.js"), ep, clean, "--all", "--clean"] + (["--draft"] if "--draft" in args else []),
                       capture_output=True, text=True, cwd=out_dir)
    if r.returncode != 0 or not os.path.exists(os.path.join(clean, "render.mp4")):
        raise RuntimeError("The clean pass for the animated scenes did not finish.")
    comp = json.load(open(os.path.join(out_dir, name, "compiled.json")))
    F = comp["format"]
    try:
        brand = json.load(open(ep)).get("brand")
    except Exception:
        brand = None
    # Prepare every scene (its footage and data), then build them. One at a time: a scene peaks near 6 GB, so two
    # at once would not fit on the editing server (SCENES_AT_ONCE can raise it on a bigger one).
    jobs = []
    for k, sc in enumerate(scenes):
        props, a, b = _scene_props(sc, comp, F["fps"], F["width"], F["height"])
        if isinstance(brand, dict):
            props["brand"] = {kk: brand[kk] for kk in ("accent", "base") if isinstance(brand.get(kk), str) and re.match(r"^#[0-9A-Fa-f]{6}$", brand[kk])}
        jd = os.path.join(out_dir, "%s_scene%d" % (name, k))
        os.makedirs(jd, exist_ok=True)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", "%.4f" % (a / 1000.0), "-i", os.path.join(clean, "render.mp4"),
                        "-t", "%.4f" % ((b - a) / 1000.0), "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-an",
                        os.path.join(jd, "src.mp4")], check=True)
        with open(os.path.join(jd, "props.json"), "w") as f:
            json.dump(props, f)
        jobs.append((k, jd, a, b))
    env = dict(os.environ, CHROME_PATH=os.environ.get("CHROME_PATH", "/usr/bin/chromium"))
    at_once = int(os.environ.get("SCENES_AT_ONCE") or 1)
    finished = [0]
    lock = threading.Lock()

    def build(job):
        k, jd, a, b = job
        # A one-off crash (the browser running out of room) gets one more try before the video fails.
        for attempt in (1, 2):
            rr = subprocess.run(["node", os.path.join(REMO_DIR, "scene.mjs"), jd], capture_output=True, text=True, env=env)
            if rr.returncode == 0 and os.path.exists(os.path.join(jd, "scene.mp4")):
                break
            if attempt == 2:
                lines = [l.strip() for l in (rr.stderr or rr.stdout or "").splitlines() if l.strip()]
                why = [l for l in lines if "Error" in l or "error" in l][:1] or lines[-1:] or ["unknown error"]
                raise RuntimeError(("Animated scene %d did not render: %s" % (k + 1, why[0]))[:300])
        with lock:
            finished[0] += 1
            _prog("scenes", i=finished[0], n=len(jobs))
        return (os.path.join(jd, "scene.mp4"), a / 1000.0, b / 1000.0)

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(at_once, len(jobs)))) as ex:
        done = list(ex.map(build, jobs))
    # Overlay every scene at its place; the finished video's sound (voice, sound effects) is kept as it is.
    out = os.path.join(out_dir, name, "render.mp4")
    ins, g, last = ["-i", out], "", "[0:v]"
    for k, (f, a, b) in enumerate(done):
        ins += ["-itsoffset", "%.4f" % a, "-i", f]
        g += "%s[%d:v]overlay=enable='between(t,%.4f,%.4f)':eof_action=pass[v%d];" % (last, k + 1, a, b - 0.001, k)
        last = "[v%d]" % k
    tmp = out + ".scenes.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y"] + ins + ["-filter_complex", g.rstrip(";"), "-map", last, "-map", "0:a",
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "18" if "--draft" not in args else "21", "-pix_fmt", "yuv420p",
                    "-c:a", "copy", "-movflags", "+faststart", tmp], check=True)
    os.replace(tmp, out)


FACE_MODEL = os.environ.get("FACE_MODEL", "/models/face_yunet.onnx")
RVM_MODEL = os.environ.get("RVM_MODEL", "/models/rvm.onnx")


def _link(out_dir, mid, path):
    """The editor's helper scripts name their output after the file: give each clip a link called <mid>.mp4."""
    d = os.path.join(out_dir, "src")
    os.makedirs(d, exist_ok=True)
    ln = os.path.join(d, mid + ".mp4")
    if not os.path.exists(ln):
        os.symlink(path, ln)
    return ln


def _prepare(edit, media, out_dir):
    """Turn the AI's references (clip, photo and track ids) into files, and run the helpers an edit asks for:
    face tracking for face-follow, the person matte for background replacement."""
    env = dict(os.environ, FACE_MODEL=FACE_MODEL, RVM_MODEL=RVM_MODEL)
    paths = {}
    for mid, m in media.items():
        paths[mid] = m["path"]
    A = edit.get("audio") or {}
    mu = A.get("music")
    if isinstance(mu, dict):
        src = _mid(mu.get("src"))
        if src and media.get(src, {}).get("kind") == "audio":
            mu["file"] = paths[src]
        else:
            A.pop("music", None)
    for so in edit.get("sources") or []:
        if so.get("follow") and media.get(so["id"], {}).get("kind") == "video":
            fj = os.path.join(out_dir, "media", so["id"] + ".face.json")
            if not os.path.exists(fj):
                _prog("face")
                subprocess.run(["python3", os.path.join(ENGINE_DIR, "face.py"), _link(out_dir, so["id"], paths[so["id"]])],
                               cwd=out_dir, env=env, capture_output=True, text=True)
            if not os.path.exists(fj):
                so.pop("follow", None)                 # no face found: the normal crop is used
    for seg in edit.get("segments") or []:
        bg = seg.get("bg")
        if not isinstance(bg, dict):
            continue
        src = seg.get("src")
        m = media.get(src) or {}
        if m.get("kind") != "video":
            seg.pop("bg", None); continue
        if bg.get("photo"):
            ph = _mid(bg.pop("photo"))
            if media.get(ph, {}).get("kind") != "photo":
                seg.pop("bg", None); continue
            bg["image"] = paths[ph]
        if not (bg.get("image") or bg.get("src") or bg.get("mode") == "blur"):
            bg["mode"] = "blur"
        if seg.get("inMs") is not None:
            a, b = int(seg["inMs"]), int(seg["outMs"])
        else:
            ws = [w for w in m["words"] if seg.get("startWord", 0) <= w["i"] <= seg.get("endWord", 0)]
            if not ws:
                seg.pop("bg", None); continue
            a, b = max(0, ws[0]["startMs"] - 400), ws[-1]["endMs"] + 400
        mp = os.path.join(out_dir, "media", "%s.matte_%d_%d.mp4" % (src, a, b))
        if not os.path.exists(mp):
            _prog("background")
            r = subprocess.run(["python3", os.path.join(ENGINE_DIR, "matte.py"), _link(out_dir, src, paths[src]), str(a), str(b)],
                               cwd=out_dir, env=env, capture_output=True, text=True)
            if not os.path.exists(mp):
                raise RuntimeError("Background removal did not finish for one part of the video.")
        bg["matte"], bg["matteInMs"] = mp, a


def _first_frame_fix(path):
    """The first frame is the cover and the feed preview, so it must never be black. If the video opens
    on black (a fade or dip into the first shot, a scene wiping in), hold the first real frame over that
    time. The sound is untouched, so nothing goes out of sync. Returns the seconds of black fixed, or 0."""
    try:
        mv = path.replace("\\", "/").replace(":", "\\:").replace("'", "\\'")
        r = subprocess.run(["ffprobe", "-v", "error", "-f", "lavfi", "-i", "movie='%s',signalstats" % mv, "-read_intervals", "%+2.5",
                            "-show_entries", "frame=pts_time:frame_tags=lavfi.signalstats.YAVG", "-of", "csv=p=0"],
                           capture_output=True, text=True, timeout=120)
        fr = []
        for line in (r.stdout or "").splitlines():
            parts = [x for x in line.split(",") if x.strip()]
            if len(parts) >= 2:
                try:
                    fr.append((float(parts[0]), float(parts[1])))
                except ValueError:
                    pass
        # Black is luma 16. A first frame under 24 is black, or nearly.
        if len(fr) < 3 or fr[0][1] >= 24:
            return 0
        bright = max(y for _, y in fr)
        if bright < 26:
            return 0
        want = max(24.0, 0.85 * bright)
        end = next((t for t, y in fr if y >= want), 0)
        if end < 0.02 or end > 2.5:
            return 0
        tmp = path + ".ff.mp4"
        r = subprocess.run(["ffmpeg", "-hide_banner", "-y", "-i", path, "-vf",
                            "trim=start=%.3f,setpts=PTS-STARTPTS,tpad=start_mode=clone:start_duration=%.3f" % (end, end),
                            "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
                            "-c:a", "copy", "-movflags", "+faststart", tmp], capture_output=True, text=True, timeout=900)
        if r.returncode != 0 or not os.path.exists(tmp):
            return 0
        os.replace(tmp, path)
        return round(end, 2)
    except Exception as e:
        print("first frame fix:", e, flush=True)
        return 0


def _stream_secs(path, sel):
    """Exact length of one stream: frames / frame rate for video, samples / 48000 for audio (decoded, not guessed)."""
    if sel == "v":
        r = subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries",
                            "stream=nb_read_frames,r_frame_rate", "-of", "csv=p=0", path], capture_output=True, text=True)
        try:
            rate, n = r.stdout.strip().split(",")[:2]
            a, b = rate.split("/")
            return int(n) / (float(a) / float(b or 1))
        except (ValueError, ZeroDivisionError):
            return 0.0
    r = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"],
                       capture_output=True)
    return len(r.stdout) / 2 / 48000.0


def _match_lengths(path):
    """Every finished video: the picture must run exactly as long as the sound. If it comes up short (a scene or the
    last shot ended early) the last frame is held; if it runs long, it is trimmed. Returns the seconds fixed (+ held,
    - trimmed), or 0 when they already match within a frame."""
    try:
        v, a = _stream_secs(path, "v"), _stream_secs(path, "a")
        if not v or not a or abs(a - v) < 0.034:
            return 0
        tmp = path + ".len.mp4"
        vf = ("tpad=stop_mode=clone:stop_duration=%.3f," % (a - v + 0.1) if a > v else "") + "trim=end=%.4f,setpts=PTS-STARTPTS" % a
        r = subprocess.run(["ffmpeg", "-hide_banner", "-y", "-i", path, "-vf", vf, "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
                            "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", tmp], capture_output=True, text=True, timeout=1800)
        if r.returncode != 0 or not os.path.exists(tmp):
            return 0
        os.replace(tmp, path)
        return round(a - v, 2)
    except Exception as e:
        print("length check:", e, flush=True)
        return 0


def _render_one(edit, scenes, out_dir, name, final, media):
    _prog("prepare")
    _prepare(edit, media, out_dir)
    edit.setdefault("audio", {})["sfxDir"] = os.path.join(ENGINE_DIR, "sfx")
    ep = os.path.join(out_dir, name + ".json")
    with open(ep, "w") as f:
        json.dump(edit, f)
    args = ["node", os.path.join(ENGINE_DIR, "render.js"), ep, os.path.join(out_dir, name), "--all"]
    if not final:
        args.append("--draft")
    _prog("cut")
    r = subprocess.run(args, capture_output=True, text=True, cwd=out_dir)
    if r.returncode != 0:
        msg = [l for l in (r.stderr or r.stdout or "").strip().splitlines() if l.strip() and not l.strip().startswith("at ")]
        err = [l for l in msg if "Error" in l]
        raise RuntimeError(("The editor stopped: " + ((err or msg or ["unknown error"])[-1]).strip())[:300])
    info = {}
    for line in reversed((r.stdout or "").strip().splitlines()):
        try:
            info = json.loads(line); break
        except ValueError:
            continue
    out = os.path.join(out_dir, name, "render.mp4")
    if not os.path.exists(out):
        raise RuntimeError("The editor finished without a video.")
    scenes = [sc for sc in (scenes or []) if isinstance(sc, dict)][:8]
    if scenes:
        _add_scenes(ep, out_dir, scenes, args, name)
    _prog("final")
    fixed = _first_frame_fix(out)
    matched = _match_lengths(out)
    findings = list(info.get("findings") or [])
    if matched:
        findings.append({"level": "info", "code": "length_matched",
                         "message": "The picture ran %.2f s %s than the sound, so it was matched to the sound."
                                    % (abs(matched), "shorter" if matched > 0 else "longer")})
    if fixed:
        findings.append({"level": "warn", "code": "first_frame_black",
                         "message": "The video opened on %.2f s of black, so its cover and feed preview would have been black. "
                                    "The first real frame was held over that time instead. Don't fade or dip into the first shot." % fixed})
    res = {"duration": round((info.get("durationMs") or 0) / 1000, 2), "findings": findings,
           "sfx": info.get("sfx", 0), "bytes": os.path.getsize(out)}
    srt = os.path.join(out_dir, name, "captions.srt")
    if os.path.exists(srt):
        res["srt"] = open(srt).read()[:200000]
    return res


def _do_edit(payload, out_dir):
    """payload = { edit: nesttrack.edit/1 (sources filled in by Nest Studio), media: { mid: { kind, duration, words } },
    scenes, shorts: [{ edit, scenes, title }], final }. Writes the editor's working folder and runs the same
    renderer Tom's Claude editor uses: the main video, then each short cut from it."""
    os.makedirs(os.path.join(out_dir, "media"), exist_ok=True)
    media = {}
    for mid, info in (payload.get("media") or {}).items():
        mid = _mid(mid)
        if not mid:
            raise RuntimeError("bad media id")
        if not os.path.exists(os.path.join(MEDIA, mid)):
            raise RuntimeError("missing media " + mid)
        kind = info.get("kind")
        has_video = True
        if kind == "photo":
            path, dur = _photo_jpg(mid), 3600000
            w, h = _display_size(path)
        elif kind == "audio":
            path, w, h, has_video = os.path.join(MEDIA, mid), 0, 0, False
            dur = round(probe_duration(path) * 1000)
        else:
            R.ensure_proxy(mid)
            path = R.media_path(mid)
            w, h = _display_size(path)
            dur = round(float(info.get("duration") or probe_duration(path)) * 1000)
        words = [{"i": k + 1, "text": t, "startMs": round(a * 1000), "endMs": round(b * 1000)}
                 for k, (t, a, b) in enumerate(info.get("words") or [])]
        media[mid] = {"kind": kind, "path": path, "words": words}
        with open(os.path.join(out_dir, "media", mid + ".json"), "w") as f:
            json.dump({"mediaId": mid, "path": path, "durationMs": dur, "width": w, "height": h,
                       "hasVideo": has_video, "words": words}, f)
    final = bool(payload.get("final"))
    shorts = [sh for sh in (payload.get("shorts") or [])[:5] if isinstance(sh, dict) and isinstance(sh.get("edit"), dict)]
    _PART.clear(); _PART.update(part="main", shorts=len(shorts))
    res = _render_one(payload["edit"], payload.get("scenes"), out_dir, "out", final, media)
    res["shorts"] = []
    for k, sh in enumerate(shorts):
        _PART.clear(); _PART.update(part="short", si=k + 1, sn=len(shorts))
        r2 = _render_one(sh["edit"], sh.get("scenes"), out_dir, "short%d" % k, final, media)
        res["shorts"].append({"n": k, "title": str(sh.get("title") or "")[:100], "duration": r2["duration"], "bytes": r2["bytes"]})
    return res


async def handle_job_edit(req):
    payload = await req.json()
    if not isinstance(payload.get("edit"), dict):
        return web.json_response({"ok": False, "error": "no edit"}, status=400)
    jid = _new_job("edit")
    d = os.path.join(WORK, jid)
    JOBS[jid]["file"] = os.path.join(d, "out", "render.mp4")
    JOBS[jid]["dir"] = d
    asyncio.get_running_loop().create_task(_run(jid, _do_edit, payload, d))
    return web.json_response({"ok": True, "job": jid})


LABEL_FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"


def _frames(mid, times, kind):
    """Stills as one JPEG (up to 12, 4 across), each labeled with its time, for the AI to look at."""
    import shutil, tempfile
    if kind == "photo":
        src = _photo_jpg(mid)
        times = [0]
    elif kind == "render":
        src = os.path.join(MEDIA, mid)
    else:
        R.ensure_proxy(mid)
        src = R.media_path(mid)
    if not os.path.exists(src):
        raise RuntimeError("missing media")
    w, h = _display_size(src)
    cw = 480 if w > h else 360
    d = tempfile.mkdtemp(dir=os.path.dirname(MEDIA))
    try:
        n = 0
        for t in times[:12]:
            label = "drawtext=fontfile=%s:text='%.1fs':x=10:y=10:fontsize=30:fontcolor=yellow:box=1:boxcolor=black@0.6:boxborderw=6" % (LABEL_FONT, t)
            out = os.path.join(d, "f%02d.jpg" % n)
            seek = [] if kind == "photo" else ["-ss", "%.3f" % max(0, t)]   # a seek on a still image gives nothing
            subprocess.run(["ffmpeg", "-v", "error", "-y"] + seek + ["-i", src, "-frames:v", "1",
                            "-vf", "scale=%d:-2,%s" % (cw, label if kind != "photo" else "null"), "-q:v", "4", out])
            if os.path.exists(out):
                n += 1
        if not n:
            raise RuntimeError("no frames at those times")
        cols = min(4, n)
        rows = (n + cols - 1) // cols
        sheet = os.path.join(d, "sheet.jpg")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-framerate", "1", "-i", os.path.join(d, "f%02d.jpg"),
                        "-vf", "tile=%dx%d:padding=6:color=white" % (cols, rows), "-frames:v", "1", "-q:v", "4", sheet], check=True)
        return open(sheet, "rb").read()
    finally:
        shutil.rmtree(d, ignore_errors=True)


async def handle_frames(req):
    b = await req.json()
    mid = _mid(b.get("mid"))
    if not mid:
        return web.json_response({"ok": False, "error": "bad id"}, status=400)
    times = [float(t) for t in (b.get("at") or [])][:12] or [0]
    try:
        # light work (a few single frames): no need to wait for a render or transcription to finish
        data = await asyncio.get_running_loop().run_in_executor(None, _frames, mid, times, b.get("kind") or "clip")
    except Exception as e:
        return web.json_response({"ok": False, "error": str(e)[:200]}, status=400)
    return web.Response(body=data, content_type="image/jpeg")


async def handle_job_keep(req):
    """Keep a finished render on this server (as media <mid>) so the AI can look at its frames."""
    j = JOBS.get(req.match_info["jid"])
    mid = _mid(req.query.get("mid"))
    if not j or not mid or not j.get("file") or not os.path.exists(j["file"]):
        return web.json_response({"ok": False, "error": "no file"}, status=404)
    import shutil
    shutil.copyfile(j["file"], os.path.join(MEDIA, mid))
    return web.json_response({"ok": True})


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
    return web.json_response({"ok": True, "status": j["status"], "result": j["result"], "error": j["error"], "progress": j.get("progress")})


async def handle_job_file(req):
    j = JOBS.get(req.match_info["jid"])
    f = j and j.get("file")
    n = req.query.get("n")
    if f and n is not None and n.isdigit() and j.get("dir"):
        f = os.path.join(j["dir"], "short%d" % int(n), "render.mp4")      # a short cut from the same edit
    if not j or j["status"] != "done" or not f or not os.path.exists(f):
        return web.json_response({"ok": False, "error": "no file"}, status=404)
    return web.FileResponse(f, headers={"Content-Type": "video/mp4"})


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


# The light working copy (see ensure_proxy) moves between this agent's two editing servers through storage:
# the transcribe server makes it during the stutter check, the render server takes it instead of making it again.
async def handle_proxy_head(req):
    mid = _mid(req.match_info["mid"])
    return web.Response(status=200 if mid and os.path.exists(os.path.join(MEDIA, mid + ".proxy.mp4")) else 404)


async def handle_proxy_get(req):
    mid = _mid(req.match_info["mid"])
    px = os.path.join(MEDIA, mid + ".proxy.mp4") if mid else ""
    if not px or not os.path.exists(px):
        return web.Response(status=404)
    return web.FileResponse(px, headers={"Content-Type": "video/mp4"})


async def handle_proxy_put(req):
    mid = _mid(req.match_info["mid"])
    if not mid:
        return web.json_response({"ok": False, "error": "bad id"}, status=400)
    _tidy()
    await _save_body(req, os.path.join(MEDIA, mid + ".proxy.mp4"))
    return web.json_response({"ok": True})


async def handle_health(_req):
    return web.json_response({"ok": True, "jobs": len(JOBS)})


def main():
    model()                  # load at start so the first job doesn't pay for it
    app = web.Application(client_max_size=8 << 30)
    app.router.add_get("/health", handle_health)
    app.router.add_post("/jobs/transcribe", handle_job_transcribe)
    app.router.add_post("/jobs/render", handle_job_render)
    app.router.add_post("/jobs/edit", handle_job_edit)
    app.router.add_post("/jobs/check", handle_job_check)
    app.router.add_post("/jobs/{jid}/keep", handle_job_keep)
    app.router.add_post("/frames", handle_frames)
    app.router.add_get("/jobs/{jid}", handle_job_get)
    app.router.add_get("/jobs/{jid}/file", handle_job_file)
    app.router.add_delete("/jobs/{jid}", handle_job_delete)
    app.router.add_route("HEAD", "/media/{mid}", handle_media_head)
    app.router.add_post("/media/{mid}", handle_media_put)
    app.router.add_route("HEAD", "/media/{mid}/proxy", handle_proxy_head)
    app.router.add_get("/media/{mid}/proxy", handle_proxy_get)
    app.router.add_post("/media/{mid}/proxy", handle_proxy_put)
    web.run_app(app, host="0.0.0.0", port=8080)


if __name__ == "__main__":
    main()
