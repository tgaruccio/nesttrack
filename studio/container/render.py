"""Nest Studio renderer: turns an edit spec into one MP4.

spec = {
  "aspect": "9:16" | "16:9",
  "look": "bold" | "clean" | "minimal" | "cinematic",
  "headline": "text shown at the start", "headlineSecs": 3,
  "captions": true,
  "items": [
    {"mid": "...", "kind": "video", "keep": [[start, end], ...], "words": [[w, s, e], ...]},
    {"mid": "...", "kind": "photo", "at": seconds-in-output or null, "dur": 3}
  ]
}
Media files live in MEDIA_DIR/<mid>.
"""
import json, os, subprocess, tempfile

MEDIA_DIR = os.environ.get("MEDIA_DIR", "/work/media")

LOOKS = {
    # caption font, size, main colour, highlight colour, words per line, highlight on/off,
    # vertical position (0..1 from top), headline colour, colour grade filter
    "bold":      {"font": "DejaVu Sans", "size": 0.052, "col": "FFFFFF", "hi": "5CFFE6", "per": 3, "hl": True,
                  "y": 0.70, "head": "5CFFE6", "grade": "eq=contrast=1.06:saturation=1.12"},
    "clean":     {"font": "DejaVu Sans", "size": 0.042, "col": "FFFFFF", "hi": "FFFFFF", "per": 4, "hl": False,
                  "y": 0.74, "head": "FFFFFF", "grade": "eq=contrast=1.03:saturation=1.04"},
    "minimal":   {"font": "DejaVu Sans", "size": 0.032, "col": "F2F2F2", "hi": "F2F2F2", "per": 6, "hl": False,
                  "y": 0.86, "head": "F2F2F2", "grade": "eq=saturation=0.98"},
    "cinematic": {"font": "Liberation Serif", "size": 0.044, "col": "F5EBDD", "hi": "FFD27A", "per": 4, "hl": True,
                  "y": 0.78, "head": "F5EBDD",
                  "grade": "eq=contrast=1.08:saturation=0.92,colorbalance=rs=0.04:bs=-0.04:rh=0.03:bh=-0.05"},
}


def run(cmd):
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError((p.stderr or "ffmpeg failed")[-400:])
    return p.stdout


def has_audio(path):
    out = run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", path])
    return bool(out.strip())


def media_path(mid):
    """The working copy of a clip (see ensure_proxy), else the upload itself."""
    px = os.path.join(MEDIA_DIR, mid + ".proxy.mp4")
    return px if os.path.exists(px) else os.path.join(MEDIA_DIR, mid)


def probe_video(path):
    out = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
               "stream=width,height,codec_name,r_frame_rate,color_transfer:stream_side_data=rotation", "-of", "json", path])
    st = (json.loads(out).get("streams") or [{}])[0]
    num, _, den = str(st.get("r_frame_rate", "30/1")).partition("/")
    try: fps = float(num) / float(den or 1)
    except (ValueError, ZeroDivisionError): fps = 30.0
    return {"w": int(st.get("width") or 0), "h": int(st.get("height") or 0), "codec": st.get("codec_name", ""),
            "fps": fps, "hdr": st.get("color_transfer") in ("arib-std-b67", "smpte2084")}


def ensure_proxy(mid):
    """Phones film 4K, HEVC, 60 fps and HDR. Make one light 1080p H.264 copy (HDR toned down to normal
    colour) the first time, so every render and re-render after that is quick."""
    src = os.path.join(MEDIA_DIR, mid)
    px = src + ".proxy.mp4"
    if os.path.exists(px) or not os.path.exists(src):
        return
    v = probe_video(src)
    if v["codec"] == "h264" and max(v["w"], v["h"]) <= 1920 and v["fps"] <= 31 and not v["hdr"]:
        return                                  # already light enough: renders read the upload
    tone = "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv," if v["hdr"] else ""
    vf = tone + "scale='if(gte(iw,ih),min(1920,iw),-2)':'if(gte(iw,ih),-2,min(1920,ih))',fps=30,format=yuv420p"
    tmp = px + ".part.mp4"
    run(["ffmpeg", "-v", "error", "-y", "-i", src, "-vf", vf, "-c:v", "libx264", "-preset", "veryfast", "-crf", "19",
         "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", tmp])
    os.replace(tmp, px)


def ass_time(t):
    t = max(0.0, t)
    h = int(t // 3600); m = int(t % 3600 // 60); s = t % 60
    return "%d:%02d:%05.2f" % (h, m, s)


def bgr(hexrgb):
    return hexrgb[4:6] + hexrgb[2:4] + hexrgb[0:2]


def ass_escape(t):
    return t.replace("\\", "").replace("{", "(").replace("}", ")").replace("\n", " ")


def build_ass(words, W, H, look, headline, head_secs, captions):
    L = LOOKS.get(look, LOOKS["bold"])
    fs = int(H * L["size"]) if W < H else int(H * L["size"] * 1.25)
    margin_v = int(H * (1 - L["y"]))
    out = ["[Script Info]", "ScriptType: v4.00+", "PlayResX: %d" % W, "PlayResY: %d" % H, "WrapStyle: 0", "",
           "[V4+ Styles]",
           "Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Outline, Shadow, Alignment, MarginL, MarginR, MarginV",
           "Style: Cap,%s,%d,&H00%s,&H00000000,&H64000000,1,%d,1,2,60,60,%d" % (L["font"], fs, bgr(L["col"]), max(2, fs // 14), margin_v),
           "Style: Head,%s,%d,&H00%s,&H00000000,&H64000000,1,%d,2,8,70,70,%d" % (L["font"], int(fs * 1.35), bgr(L["head"]), max(3, fs // 11), int(H * 0.12)),
           "", "[Events]", "Format: Layer, Start, End, Style, Text"]
    if headline:
        out.append("Dialogue: 1,%s,%s,Head,{\\fad(150,250)}%s" % (ass_time(0), ass_time(head_secs), ass_escape(headline.upper() if look == "bold" else headline)))
    if captions and words:
        per = L["per"]
        groups, cur = [], []
        for w in words:
            if cur and (len(cur) >= per or w[1] - cur[-1][2] > 0.6):
                groups.append(cur); cur = []
            cur.append(w)
        if cur:
            groups.append(cur)
        for g in groups:
            g_end = g[-1][2]
            if L["hl"]:
                for j, w in enumerate(g):
                    end = g[j + 1][1] if j + 1 < len(g) else g_end
                    txt = " ".join(("{\\c&H%s&}%s{\\c&H%s&}" % (bgr(L["hi"]), ass_escape(x[0]), bgr(L["col"]))) if k == j else ass_escape(x[0])
                                   for k, x in enumerate(g))
                    out.append("Dialogue: 0,%s,%s,Cap,%s" % (ass_time(w[1]), ass_time(max(end, w[1] + 0.05)), txt))
            else:
                out.append("Dialogue: 0,%s,%s,Cap,%s" % (ass_time(g[0][1]), ass_time(g_end), " ".join(ass_escape(x[0]) for x in g)))
    return "\n".join(out) + "\n"


def cover(W, H):
    return "scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d,setsar=1" % (W, H, W, H)


def render(spec, out_path):
    W, H = (1920, 1080) if spec.get("aspect") == "16:9" else (1080, 1920)
    look = spec.get("look") or "bold"
    work = tempfile.mkdtemp(prefix="render-", dir=os.path.dirname(out_path))
    segs, words, t = [], [], 0.0
    videos = [i for i in spec.get("items", []) if i.get("kind") == "video"]
    photos = [i for i in spec.get("items", []) if i.get("kind") == "photo"]
    if not videos:
        raise RuntimeError("Add at least one video.")
    for n, it in enumerate(videos):
        ensure_proxy(it["mid"])
        src = media_path(it["mid"])
        if not os.path.exists(src):
            raise RuntimeError("missing media " + it["mid"])
        keep = [k for k in (it.get("keep") or []) if k[1] - k[0] > 0.05]
        if not keep:
            continue
        aud = has_audio(src)
        # Each kept stretch is read on its own (seek, then read only that part), so memory stays flat
        # however long the video is; the stretches are joined in a second step.
        for j, (s, e) in enumerate(keep):
            seg = os.path.join(work, "seg%03d_%03d.mp4" % (n, j))
            vf = "%s,fps=30,format=yuv420p" % cover(W, H)
            cmd = ["ffmpeg", "-v", "error", "-y", "-ss", "%.3f" % s, "-t", "%.3f" % (e - s), "-i", src]
            if aud:
                cmd += ["-vf", vf, "-af", "aresample=48000,aformat=channel_layouts=stereo", "-map", "0:v:0", "-map", "0:a:0"]
            else:
                cmd += ["-f", "lavfi", "-t", "%.3f" % (e - s), "-i", "anullsrc=r=48000:cl=stereo", "-vf", vf, "-map", "0:v:0", "-map", "1:a:0"]
            cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
                    "-video_track_timescale", "30000", seg]
            run(cmd)
            segs.append(seg)
        # move this video's kept words onto the output timeline
        off = t
        for (s, e) in keep:
            for w in it.get("words") or []:
                if w[1] >= s - 0.01 and w[2] <= e + 0.01:
                    words.append([w[0], off + (w[1] - s), off + (w[2] - s)])
            off += e - s
        t = off
    if not segs:
        raise RuntimeError("Nothing left to show after the cuts.")
    lst = os.path.join(work, "list.txt")
    with open(lst, "w") as f:
        for s in segs:
            f.write("file '%s'\n" % s)
    base = os.path.join(work, "base.mp4")
    run(["ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", base])
    total = t

    head = (spec.get("headline") or "").strip()[:90]
    head_secs = float(spec.get("headlineSecs") or 3)
    ass = os.path.join(work, "subs.ass")
    with open(ass, "w") as f:
        f.write(build_ass(sorted(words, key=lambda x: x[1]), W, H, look, head, head_secs, spec.get("captions", True)))

    # photos over the talking: where the edit says, else spread evenly after the headline
    usable = [p for p in photos if os.path.exists(media_path(p["mid"]))]
    free = [p for p in usable if p.get("at") is None]
    if free:
        start, room = min(head_secs + 0.5, total * 0.2), max(0.1, total - min(head_secs + 0.5, total * 0.2) - 1)
        step = room / (len(free) + 1)
        for i, p in enumerate(free):
            p["at"] = start + step * (i + 1) - float(p.get("dur") or 3) / 2
    inputs, fc, last = ["-i", base], [], "[0:v]"
    grade = LOOKS.get(look, LOOKS["bold"])["grade"]
    fc.append("[0:v]%s[g]" % grade); last = "[g]"
    for i, p in enumerate(usable):
        d = float(p.get("dur") or 3)
        at = max(0.0, min(float(p["at"]), max(0.0, total - d)))
        inputs += ["-loop", "1", "-t", "%.2f" % d, "-i", media_path(p["mid"])]
        k = i + 1
        fc.append("[%d:v]%s,format=yuva420p,fade=t=in:st=0:d=0.25:alpha=1,fade=t=out:st=%.2f:d=0.25:alpha=1,setpts=PTS-STARTPTS+%.3f/TB[p%d]"
                  % (k, cover(W, H), max(0, d - 0.25), at, k))
        fc.append("%s[p%d]overlay=enable='between(t,%.3f,%.3f)':eof_action=pass[o%d]" % (last, k, at, at + d, k))
        last = "[o%d]" % k
    fc.append("%sass='%s'[vout]" % (last, ass.replace("'", "")))
    fc.append("[0:a]afftdn=nf=-25,loudnorm=I=-14:TP=-1.5:LRA=11[aout]")
    run(["ffmpeg", "-v", "error", "-y"] + inputs + ["-filter_complex", ";".join(fc), "-map", "[vout]", "-map", "[aout]",
         "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k",
         "-movflags", "+faststart", "-t", "%.3f" % total, out_path])
    for fpath in os.listdir(work):
        try: os.remove(os.path.join(work, fpath))
        except OSError: pass
    try: os.rmdir(work)
    except OSError: pass
    return {"duration": round(total, 2), "width": W, "height": H}
