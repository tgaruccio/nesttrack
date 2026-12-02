# NestTrack video editor: engine files, part 1 of 3
Write each file below to `~/vs/engine/` under the name in its heading, exactly as given. Then call start_video_edit with part "engine_2".

## engine/ingest.py
```python
#!/usr/bin/env python3
# Transcribe clips with word timings and write media/<name>.json.
# Usage: python3 engine/ingest.py [--budget SECONDS] [--fast] [--broll] <clip> [<clip> ...]
#   --broll: b-roll video, stills or music — probe only, no transcript. Voiceovers (audio-only m4a/mp3) are transcribed normally.
#   Resumable: words are appended to media/<name>.words.jsonl as they come; a rerun continues after the last word.
#   --budget 160 on the user's computer (each command is capped at 180 s); omit in the cloud.
#   --fast uses greedy decoding (about 2x faster; use for anything over ~5 minutes).
# Prints DONE <name> plus the transcript when a clip is finished, or PARTIAL <name> <seconds> when the budget ran out.
import json, os, subprocess, sys, time, wave
import numpy as np

args = sys.argv[1:]
budget = None; fast = False; clips = []; nowords = False
i = 0
while i < len(args):
    if args[i] == '--budget': budget = float(args[i + 1]); i += 2
    elif args[i] == '--fast': fast = True; i += 1
    elif args[i] == '--broll': nowords = True; i += 1     # b-roll / stills / music: probe only, no transcript
    else: clips.append(args[i]); i += 1
T0 = time.time()
MODEL = os.path.expanduser("~/model-small")

def probe(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path],
                         capture_output=True, text=True, check=True).stdout
    j = json.loads(out)
    v = next((s for s in j["streams"] if s["codec_type"] == "video" and s.get("disposition", {}).get("attached_pic", 0) == 0), None)
    if v is None:                       # audio-only (voice memo, mp3 voiceover, music)
        return float(j["format"]["duration"]), None, None
    w, h = v["width"], v["height"]
    rot = 0
    for sd in v.get("side_data_list", []):
        if "rotation" in sd: rot = int(sd["rotation"] or 0)
    rot = rot or int(v.get("tags", {}).get("rotate", 0) or 0)
    if abs(rot) == 90: w, h = h, w
    return float(j["format"]["duration"]), w, h

def show(words):
    out, prev = [], None
    for x in words:
        gap = (x["startMs"] - prev["endMs"]) if prev else 0
        if prev is None or gap > 700 or prev["text"][-1:] in ".?!":
            s = x["startMs"] // 1000
            out.append(("\n" if (gap > 700 or prev is None) else " ") + (f"‖{gap/1000:.1f}s " if gap > 700 else "") + f"[{x['i']}|{s//60}:{s%60:02d}]")
        out.append(" " + x["text"]); prev = x
    return "".join(out)

from faster_whisper import WhisperModel
model = None
os.makedirs("audio", exist_ok=True); os.makedirs("media", exist_ok=True)
for p in clips:
    name = os.path.splitext(os.path.basename(p))[0]
    if os.path.exists(f"media/{name}.json"):
        print(f"DONE {name} (already ingested)"); continue
    if nowords:
        dur, w, h = probe(p) if not p.lower().endswith(('.jpg', '.jpeg', '.png', '.webp', '.heic')) else (3600.0, None, None)
        json.dump({"mediaId": name, "path": p, "durationMs": round(dur * 1000), "width": w, "height": h, "hasVideo": w is not None or dur == 3600.0, "words": []},
                  open(f"media/{name}.json", "w"))
        print(f"DONE {name} (b-roll/music, no transcript)  {dur:.1f}s"); continue
    wav = f"audio/{name}.wav"
    if not os.path.exists(wav):
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", p, "-vn", "-ac", "1", "-ar", "16000", wav], check=True)
    jl = f"media/{name}.words.jsonl"
    words = [json.loads(l) for l in open(jl)] if os.path.exists(jl) else []
    # Resume at a clean boundary: drop words after the last sentence end, so Whisper restarts on a fresh sentence
    # (restarting mid-sentence or in a pause makes it invent words).
    # Only cut back if that still moves past where the previous run started (otherwise a long first sentence loops forever).
    rf = f"media/{name}.resume"
    prev_start = float(open(rf).read()) if os.path.exists(rf) else -1.0
    if words:
        cut = max((k for k, x in enumerate(words) if x["text"][-1:] in ".?!"), default=-1)
        if cut >= 0 and words[cut]["endMs"] / 1000 > prev_start + 1.0 and cut < len(words) - 1:
            words = words[:cut + 1]
            with open(jl, "w") as f:
                for x in words: f.write(json.dumps(x) + "\n")
    start = words[-1]["endMs"] / 1000 + 0.05 if words else 0.0
    prompt = "Um, uh, so, like, you know, I mean. " + " ".join(x["text"] for x in words[-40:])
    open(rf, "w").write(f"{start:.3f}")
    wf = wave.open(wav); audio = np.frombuffer(wf.readframes(wf.getnframes()), np.int16).astype(np.float32) / 32768
    total = len(audio) / 16000
    finished = True
    if start < total - 0.5:
        if model is None:
            model = WhisperModel(MODEL, device="cpu", compute_type="int8", cpu_threads=os.cpu_count() or 2)
        segs, _ = model.transcribe(audio[int(start * 16000):], word_timestamps=True, vad_filter=False,
                                   beam_size=1 if fast else 5, language="en",
                                   initial_prompt=prompt)
        with open(jl, "a") as f:
            for s in segs:
                for w in s.words:
                    x = {"i": len(words) + 1, "text": w.word.strip(), "startMs": round((w.start + start) * 1000),
                         "endMs": round((w.end + start) * 1000), "conf": round(w.probability, 2)}
                    words.append(x); f.write(json.dumps(x) + "\n")
                f.flush()
                if budget and time.time() - T0 > budget:
                    finished = s.end + start >= total - 0.5
                    break
    if not finished:
        print(f"PARTIAL {name} {words[-1]['endMs']/1000 if words else 0:.1f}s of {total:.1f}s — run again to continue"); break
    dur, w, h = probe(p)
    json.dump({"mediaId": name, "path": p, "durationMs": round(dur * 1000), "width": w, "height": h, "hasVideo": w is not None, "words": words},
              open(f"media/{name}.json", "w"))
    print(f"DONE {name}  {dur:.1f}s  {f'{w}x{h}' if w else 'audio-only'}  {len(words)} words")
    print(show(words))
```

## engine/compiler.js
```javascript
'use strict';
// NestTrack Video Studio — compiler (phase 1).
// Turns a nesttrack.edit/1 document + per-source word timings into exact
// source in/out pieces, an output timeline, caption pages, and outputMs for
// every kept word. Pure function: no I/O, so it can move into the worker as-is.

const DEFAULTS = { maxGapMs: 350, padMs: 120, minRemoveMs: 120 };

// Screen-recording zoom state at source time T (ms): smooth ease into each zoom window and back out.
// screen.zooms: [{ fromMs, toMs, rect: [x, y, w, h] (fractions of the source), easeMs }]. Returns the visible window (fractions).
function screenView(screen, T) {
  let z = 1, cx = 0.5, cy = 0.5;
  for (const w of (screen && screen.zooms) || []) {
    const E = w.easeMs || 450;
    let e = Math.min((T - w.fromMs) / E, (w.toMs - T) / E, 1);
    if (e <= 0) continue;
    e = e * e * (3 - 2 * e);
    const Z = 1 / Math.max(w.rect[2], w.rect[3]);
    z += (Z - 1) * e; cx += (w.rect[0] + w.rect[2] / 2 - 0.5) * e; cy += (w.rect[1] + w.rect[3] / 2 - 0.5) * e;
  }
  const vw = 1 / z, left = Math.min(Math.max(cx - vw / 2, 0), 1 - vw), top = Math.min(Math.max(cy - vw / 2, 0), 1 - vw);
  return { z, left, top, w: vw, h: vw };
}

function snap(ms, fps, dir) {
  const f = 1000 / fps;
  const n = ms / f;
  return (dir === 'down' ? Math.floor(n + 1e-6) : dir === 'up' ? Math.ceil(n - 1e-6) : Math.round(n)) * f;
}

function compile(edit, mediaById) {
  const fps = edit.format.fps;
  const P = Object.assign({}, DEFAULTS, edit.pauses || {});
  const keep = (P.keep || []);
  const srcMap = {};
  for (const s of edit.sources) {
    const m = mediaById[s.mediaId];
    if (!m) throw new Error('missing media for source ' + s.id);
    srcMap[s.id] = m;
  }
  const findings = [];
  const pieces = [];

  for (const seg of edit.segments) {
    const m = srcMap[seg.src];
    if (!m) throw new Error('segment ' + seg.id + ' has unknown src ' + seg.src);

    // Freeze frame: the picture at freeze.atMs held for freeze.holdMs (silent unless keepAudio); pair with a sound effect.
    if (seg.freeze) {
      pieces.push({ seg: seg.id, src: seg.src, inMs: seg.freeze.atMs, outMs: seg.freeze.atMs + seg.freeze.holdMs, gain: 0, words: [], freeze: true });
      continue;
    }
    // Visual hold / B-roll segment: explicit ms range, no words.
    if (seg.inMs != null) {
      pieces.push({ seg: seg.id, src: seg.src, inMs: seg.inMs, outMs: seg.outMs, gain: seg.gain != null ? seg.gain : 1, words: [] });
      continue;
    }

    const words = m.words.filter(w => w.i >= seg.startWord && w.i <= seg.endWord);
    if (!words.length) throw new Error('segment ' + seg.id + ' has no words');
    const before = m.words.find(w => w.i === seg.startWord - 1);
    const after = m.words.find(w => w.i === seg.endWord + 1);

    let curIn = words[0].startMs - P.padMs + (seg.trimHeadMs || 0);
    if (before) curIn = Math.max(curIn, before.endMs + 20);
    curIn = Math.max(0, curIn);
    let curWords = [words[0]];

    for (let k = 0; k < words.length - 1; k++) {
      const a = words[k], b = words[k + 1];
      const gap = b.startMs - a.endMs;
      const kp = keep.find(x => x.src === seg.src && x.afterWord === a.i);
      const allowed = kp ? kp.ms : P.maxGapMs;
      const air = kp ? kp.ms : 2 * P.padMs;
      if (gap > allowed && gap - air >= P.minRemoveMs) {
        const outEdge = a.endMs + (kp ? kp.ms / 2 : P.padMs);
        const inEdge = b.startMs - (kp ? kp.ms / 2 : P.padMs);
        pieces.push({ seg: seg.id, src: seg.src, inMs: curIn, outMs: outEdge, gain: 1, words: curWords });
        findings.push({ type: 'silence_removed', src: seg.src, afterWord: a.i, gapMs: gap, removedMs: Math.round(inEdge - outEdge) });
        curIn = inEdge; curWords = [];
      } else if (gap > 900 && !/[.?!,]$/.test(a.text)) {
        findings.push({ type: 'mid_clause_stall', src: seg.src, afterWord: a.i, gapMs: gap, blocker: true });
      }
      curWords.push(b);
    }
    const last = words[words.length - 1];
    let curOut = last.endMs + P.padMs + (seg.trimTailMs || 0);
    if (after) curOut = Math.min(curOut, after.startMs - 20);
    curOut = Math.min(curOut, m.durationMs);
    pieces.push({ seg: seg.id, src: seg.src, inMs: curIn, outMs: curOut, gain: 1, words: curWords });
  }

  // Frame-snap and lay out the output timeline. segments[].speed (0.25–4; >1 fast, <1 slow-mo) scales the output length.
  let t = 0;
  for (const p of pieces) {
    const seg = edit.segments.find(s => s.id === p.seg);
    p.speed = p.freeze ? 1 : Math.max(0.25, Math.min(4, (seg && seg.speed) || 1));
    p.inMs = snap(p.inMs, fps, 'down');
    p.outMs = snap(p.outMs, fps, 'up');
    if (p.outMs - p.inMs < 1000 / fps) throw new Error('piece shorter than one frame in ' + p.seg);
    p.durMs = Math.max(1, Math.round((p.outMs - p.inMs) / p.speed / (1000 / fps))) * (1000 / fps);
    p.outStartMs = t;
    t += p.durMs;
    if (p.speed > 1.3 && p.words.length) findings.push({ type: 'fast_speech', seg: p.seg, speed: p.speed, note: 'speech above 1.3x sounds rushed — keep speed for B-roll/walkthrough holds' });
  }
  const durationMs = t;

  // Picture source per piece: seg.video = { src, inMs } plays that source's video (advancing with output time)
  // under this segment's audio — used for voiceovers (audio-only source) or narrating over other footage.
  const segFirst = {};
  for (const p of pieces) if (segFirst[p.seg] == null) segFirst[p.seg] = p.outStartMs;
  for (const p of pieces) {
    const seg = edit.segments.find(s => s.id === p.seg);
    if (seg && seg.video) p.video = { src: seg.video.src, inMs: Math.round(seg.video.inMs + (p.outStartMs - segFirst[p.seg]) * p.speed) };
    else if (srcMap[p.src].hasVideo === false) throw new Error('segment ' + p.seg + ' is audio-only: give it video: { src, inMs }');
  }

  // Word fixes (caption text only; transcript stays untouched).
  const fixes = {};
  for (const f of (edit.captions && edit.captions.fixes) || []) fixes[f.src + ':' + f.word] = f.text;

  // outputMs for every kept word.
  const outWords = [];
  for (const p of pieces) {
    for (const w of p.words) {
      const s = Math.max(w.startMs, p.inMs), e = Math.min(w.endMs, p.outMs);
      const key = p.src + ':' + w.i;
      const text = key in fixes ? fixes[key] : w.text;
      outWords.push({ src: p.src, i: w.i, text, outStartMs: Math.round(p.outStartMs + (s - p.inMs) / p.speed), outEndMs: Math.round(p.outStartMs + (e - p.inMs) / p.speed) });
    }
  }

  // Caption pages (phrase mode).
  // Glue transcriber-split tokens ("four" "-bedroom", "2" ".75" "%") onto the previous kept word for captions.
  for (let k = 1; k < outWords.length; k++) {
    const w = outWords[k];
    if (!/^[-.%]/.test(w.text) || w.text === '.') continue;
    let j = k - 1;
    while (j >= 0 && outWords[j].text === '') j--;
    if (j < 0 || outWords[j].src !== w.src || w.i - outWords[j].i > 3) continue;
    outWords[j].text += w.text; w.text = '';
  }

  const C = edit.captions || {};
  const pages = [];
  if (C.enabled || C.srtOnly) {
    const maxWords = C.maxWords || 5;
    const vis = outWords.filter(w => w.text !== '');
    // 1) split into clauses at punctuation, source changes, and long gaps.
    const clauses = [];
    let cl = [];
    for (const w of vis) {
      const prev = cl[cl.length - 1];
      if (prev && (w.outStartMs - prev.outEndMs > 600 || w.src !== prev.src)) { clauses.push(cl); cl = []; }
      cl.push(w);
      if (/[.?!,;:]$/.test(w.text)) { clauses.push(cl); cl = []; }
    }
    if (cl.length) clauses.push(cl);
    // 2) merge a 1-2 word clause into its neighbour when the result still fits one page.
    for (let k = 0; k < clauses.length; k++) {
      const c = clauses[k], nx = clauses[k + 1];
      if (!nx) continue;
      const joinable = nx[0].src === c[c.length - 1].src && nx[0].outStartMs - c[c.length - 1].outEndMs <= 600;
      const fits = Math.min(c.length, nx.length) === 1 || (Math.min(c.length, nx.length) <= 2 && c.length + nx.length <= maxWords);
      if (joinable && fits && !/[.?!]$/.test(c[c.length - 1].text)) {
        clauses.splice(k, 2, c.concat(nx)); k--;
      }
    }
    // 3) chunk each clause into balanced pages of at most maxWords.
    for (const c of clauses) {
      const n = Math.ceil(c.length / maxWords), size = Math.ceil(c.length / n);
      for (let k = 0; k < c.length; k += size) pages.push(c.slice(k, k + size));
    }
  }
  const capPages = pages.map((pg, k) => {
    const next = pages[k + 1];
    let end = pg[pg.length - 1].outEndMs + 250;
    if (next) end = Math.min(end, next[0].outStartMs);
    return { startMs: pg[0].outStartMs, endMs: Math.max(end, pg[pg.length - 1].outEndMs), words: pg };
  });

  const wordOut = {}, wordOutEnd = {};
  for (const w of outWords) { wordOut[w.src + ':' + w.i] = w.outStartMs; wordOutEnd[w.src + ':' + w.i] = w.outEndMs; }
  // Anchor resolution: if the anchor word was cut, use the next kept word from the same source.
  const anchor = (src, i) => {
    for (let k = i; k < i + 50; k++) if (wordOut[src + ':' + k] != null) return wordOut[src + ':' + k];
    return null;
  };
  const chapters = (edit.chapters || []).map(c => ({ title: c.title, atWord: c.atWord, src: c.src, outMs: anchor(c.src, c.atWord) }));
  const anchorEnd = (src, i) => {
    for (let k = i; k > i - 50; k--) if (wordOutEnd[src + ':' + k] != null) return wordOutEnd[src + ':' + k];
    return null;
  };
  // Screen recordings: click ripples, placed where the click lands on screen after zoom + fill-crop.
  const screenOverlays = [];
  for (const so of edit.sources) {
    const sc = so.screen; if (!sc || !sc.clicks) continue;
    const m = srcMap[so.id];
    for (const c of sc.clicks) {
      const p = pieces.find(q => (q.video ? q.video.src : q.src) === so.id && !q.freeze &&
        c.ms >= (q.video ? q.video.inMs : q.inMs) && c.ms < (q.video ? q.video.inMs : q.inMs) + (q.outMs - q.inMs));
      if (!p) continue;
      const pin = p.video ? p.video.inMs : p.inMs;
      const v = screenView(sc, c.ms);
      const u = (c.x - v.left) / v.w, vv = (c.y - v.top) / v.h;            // position in the zoomed picture (0..1)
      const sw = m.width || edit.format.width, sh = m.height || edit.format.height, F = edit.format;
      const k = Math.max(F.width / sw, F.height / sh);                      // fill-crop into the output frame
      const cxp = so.cropX != null ? so.cropX : 0.5, cyp = so.cropY != null ? so.cropY : 0.5;
      const ox = (sw * k - F.width) * cxp, oy = (sh * k - F.height) * cyp;
      const x = (u * sw * k - ox) / F.width, y = (vv * sh * k - oy) / F.height;
      if (x < 0 || x > 1 || y < 0 || y > 1) continue;
      screenOverlays.push({ id: 'click' + c.ms, kind: 'click', props: { x, y }, durMs: 650, outMs: Math.round(p.outStartMs + (c.ms - pin) / p.speed) });
    }
  }
  const overlays = (edit.overlays || []).map(o => {
    // Anchor: a spoken word (src+atWord), a segment start (atSeg + offsetMs — for freeze frames / B-roll holds), or absolute output atMs.
    const segStart = o.atSeg != null ? (pieces.find(q => q.seg === o.atSeg) || {}).outStartMs : null;
    const outMs = o.atMs != null ? o.atMs : segStart != null ? Math.round(segStart + (o.offsetMs || 0)) : anchor(o.src, o.atWord);
    const endMs = o.toWord != null ? anchorEnd(o.src, o.toWord) + (o.tailMs != null ? o.tailMs : 200) : null;
    const dur = endMs != null && outMs != null ? Math.max(500, endMs - outMs) : (o.durMs || 3000);
    return { id: o.id, kind: o.kind, props: o.props || {}, durMs: Math.min(dur, durationMs - (outMs || 0)), outMs, broll: o.broll || null };
  }).filter(o => o.outMs != null).concat(screenOverlays);

  // Sound effects: explicit events (atMs in output time, or src+atWord) plus automatic ones on graphics/transitions.
  const A = edit.audio || {};
  const sfx = [];
  for (const e of A.sfx || []) {
    const segT = e.atSeg != null ? (pieces.find(q => q.seg === e.atSeg) || {}).outStartMs : null;
    const t = e.atMs != null ? e.atMs : segT != null ? segT : anchor(e.src, e.atWord);
    if (t != null) sfx.push({ name: e.name, outMs: Math.max(0, Math.round(t + (e.offsetMs || 0))), gainDb: e.gainDb != null ? e.gainDb : -12 });
  }
  if (A.autoSfx !== false) {
    const AUTO = { stat: ['pop', 0, -11], keyword: ['pop', 0, -12], circle: ['whip', 0, -16], arrow: ['whip', 0, -16], highlight: ['whip', 0, -18],
      listing: ['whoosh', -120, -14], stamp: ['boom', 80, -12], drive: ['whoosh', -120, -14], progress: ['tick', 0, -14], click: ['click', 0, -10] };
    for (const o of overlays) if (AUTO[o.kind] && !(o.props && o.props.sfx === false)) sfx.push({ name: (o.props && o.props.sfx) || AUTO[o.kind][0], outMs: Math.max(0, o.outMs + AUTO[o.kind][1]), gainDb: AUTO[o.kind][2], auto: true });
    if (edit.chapterCards) chapters.forEach((c, k) => { if (k > 0 && c.outMs != null) sfx.push({ name: 'whoosh', outMs: Math.max(0, c.outMs - 50), gainDb: -14, auto: true }); });
    const TS = { whip: ['whoosh', -150, -13], slide: ['whoosh', -150, -15], wipe: ['whoosh', -150, -15], flash: ['whoosh', -180, -15], glitch: ['glitch', 0, -14],
      punch: ['whip', -40, -17], circle: ['whoosh', -150, -16], blur: ['whoosh', -150, -16] };
    for (const seg of edit.segments) {
      const t = seg.transIn; if (!t || !TS[t.type] || t.sfx === false) continue;
      const pc = pieces.find(q => q.seg === seg.id); if (!pc || pc.outStartMs === 0) continue;
      sfx.push({ name: t.sfx || TS[t.type][0], outMs: Math.max(0, Math.round(pc.outStartMs + TS[t.type][1])), gainDb: TS[t.type][2], auto: true });
    }
  }
  // Lint: J/L cuts only make sense across different picture sources (same talking-head shot = lips visibly out of sync).
  edit.segments.forEach((seg, k) => {
    const t = seg.transIn; if (!t || !/^[jl]cut$/.test(t.type) || k === 0) return;
    const pv = edit.segments[k - 1], pic = s => (s.video && s.video.src) || s.src;
    if (pic(pv) === pic(seg)) findings.push({ type: 'jl_cut_same_picture', seg: seg.id, note: 'J/L cut between two pieces of the same shot — lips will be out of sync; use crossfade/punch or a different picture source' });
  });
  sfx.sort((a, b) => a.outMs - b.outMs);

  return {
    schema: 'nesttrack.compiled/1', rev: edit.rev, format: edit.format, durationMs, sfx,
    pieces: pieces.map(p => ({ seg: p.seg, src: p.src, inMs: p.inMs, outMs: p.outMs, outStartMs: p.outStartMs, durMs: p.durMs, speed: p.speed, freeze: !!p.freeze, gain: p.gain, video: p.video || null, firstWord: p.words[0] ? p.words[0].i : null, lastWord: p.words.length ? p.words[p.words.length - 1].i : null })),
    words: outWords, captions: capPages, chapters, overlays, findings,
  };
}

module.exports = { compile, screenView };
```

## engine/sfx.sh
```bash
#!/bin/bash
# Build the SFX pack in ~/vs/sfx (once per session/machine). All sounds are CC0 (Kenney Interface Sounds) or synthesized here — safe for social/YouTube.
set -e
S=~/vs/sfx; mkdir -p $S; cd $S
if [ ! -d kenney ]; then
  git clone -q --depth 1 https://github.com/Calinou/kenney-interface-sounds /tmp/kis_$$ && mv /tmp/kis_$$/addons/kenney_interface_sounds kenney && cp /tmp/kis_$$/addons/kenney_interface_sounds/../../LICENSE.txt kenney/ 2>/dev/null || true
fi
K=kenney; f() { ffmpeg -v error -y "$@"; }
norm="aresample=48000,aformat=channel_layouts=stereo"
# CC0 picks (Kenney)
f -i $K/drop_002.wav  -af "$norm" pop.wav           # bubbly pop: text/graphic appears
f -i $K/click_002.wav -af "$norm" click.wav         # UI click: screen-recording clicks
f -i $K/tick_002.wav  -af "$norm" tick.wav          # list items / counters
f -i $K/confirmation_002.wav -af "$norm" ding.wav   # positive reveal
f -i $K/glitch_002.wav -af "$norm" glitch.wav       # glitch transition
f -i $K/error_004.wav -af "$norm" wrong.wav         # "nope" / myth busted
# Synthesized (original)
f -f lavfi -i "anoisesrc=d=0.55:c=pink:a=0.9:r=48000" -af "bandpass=f=900:w=1.2,highpass=f=250,lowpass=f=7000,afade=t=in:d=0.28:curve=exp,afade=t=out:st=0.28:d=0.27:curve=qsin,volume=2.2,$norm" whoosh.wav
f -f lavfi -i "anoisesrc=d=0.22:c=white:a=0.9:r=48000" -af "highpass=f=1200,lowpass=f=9000,afade=t=in:d=0.08:curve=exp,afade=t=out:st=0.08:d=0.14,volume=1.6,$norm" whip.wav
f -f lavfi -i "aevalsrc='0.35*sin(2*PI*(200*t+400*t*t))*t/1.6':s=48000:d=1.6" -f lavfi -i "anoisesrc=d=1.6:c=pink:a=0.4:r=48000" -filter_complex "[1]highpass=f=600,volume='t/1.6':eval=frame[n];[0][n]amix=inputs=2:normalize=0,afade=t=out:st=1.5:d=0.1,$norm" riser.wav
f -f lavfi -i "aevalsrc='0.9*sin(2*PI*(70*t-25*t*t))*exp(-t*5)':s=48000:d=0.8" -f lavfi -i "anoisesrc=d=0.12:c=brown:a=0.8:r=48000" -filter_complex "[1]lowpass=f=900,afade=t=out:d=0.12[n];[0][n]amix=inputs=2:normalize=0,$norm" boom.wav

f -f lavfi -i "aevalsrc='0.6*sin(2*PI*(500*t+2200*t*t))*lt(t,0.13)+0.6*sin(2*PI*(900*(t-0.13)-1300*(t-0.13)*(t-0.13)))*gte(t,0.13)':s=48000:d=0.34" -f lavfi -i "anoisesrc=d=0.34:c=white:a=0.35:r=48000" -filter_complex "[1]highpass=f=2000[n];[0][n]amix=inputs=2:duration=first,tremolo=f=28:d=0.6,afade=t=out:st=0.24:d=0.1,$norm" scratch.wav   # record scratch (freeze frames)
# Peak-normalize every effect to -3 dBFS so gainDb means the same thing for all of them
for x in $S/*.wav; do
  pk=$(ffmpeg -i "$x" -af volumedetect -f null - 2>&1 | awk '/max_volume/{print $5}')
  g=$(python3 -c "print(round(-3-($pk),2))"); ffmpeg -v error -y -i "$x" -af "volume=${g}dB" "$x.n.wav" && mv "$x.n.wav" "$x"
done
echo SFX-OK
```

## engine/retime.py
```python
#!/usr/bin/env python3
# Re-check word timings in a window (Whisper can misplace words after a long pause or a drawn-out word —
# on IMG_4619 "9.5%" was logged 1.1 s late). Run it before anchoring a key graphic, prop or sound effect
# on a word that follows a pause.
# Usage: python3 engine/retime.py <mediaId> <fromS> <toS> [--apply]
#   prints the fresh words; --apply copies their times onto the matching words (same text, same order) in media/<id>.json
import json, os, re, sys, wave
import numpy as np
from faster_whisper import WhisperModel

mid, a, b = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]); apply = '--apply' in sys.argv
wf = wave.open(f'audio/{mid}.wav'); x = np.frombuffer(wf.readframes(wf.getnframes()), np.int16).astype(np.float32) / 32768
model = WhisperModel(os.path.expanduser('~/model-small'), device='cpu', compute_type='int8', cpu_threads=os.cpu_count() or 2)
segs, _ = model.transcribe(x[int(a * 16000):int(b * 16000)], word_timestamps=True, language='en', beam_size=5, vad_filter=False)
fresh = []
for s_ in segs:
    for w in s_.words:
        t = w.word.strip(); st, en = round((w.start + a) * 1000), round((w.end + a) * 1000)
        if fresh and re.match(r'^[.%-]', t) and t != '.': fresh[-1]['text'] += t; fresh[-1]['e'] = en   # glue "9" ".5%"
        else: fresh.append({'text': t, 's': st, 'e': en})
# Whisper's word starts drift after pauses: snap any word that follows a >400 ms gap to the actual sound onset
# (first 20 ms frame within 12 dB of the window's speech level), when that onset is earlier than Whisper's start.
fr = 320; seg = x[int(a * 16000):int(b * 16000)]
db = np.array([20 * np.log10(np.sqrt(np.mean(seg[i:i + fr] ** 2)) + 1e-9) for i in range(0, len(seg) - fr, fr)])
thr = np.percentile(db, 75) - 12
for k, f in enumerate(fresh):
    prev_e = fresh[k - 1]['e'] if k else a * 1000 - 1000
    if f['s'] - prev_e < 400: continue
    lo = int(max(0, (prev_e + 180) / 1000 - a) * 16000 / fr); hi = int(((f['s']) / 1000 - a) * 16000 / fr)   # skip the previous word's tail
    on = next((i for i in range(lo, min(hi, len(db) - 3)) if all(db[i + q] > thr for q in range(4))), None)       # 80 ms of sustained sound
    if on is not None:
        t_on = round((a + on * fr / 16000) * 1000)
        if f['s'] - t_on > 150: f['onset'] = True; f['s'] = t_on
norm = lambda t: re.sub(r'[^a-z0-9%]', '', t.lower())
m = json.load(open(f'media/{mid}.json'))
old = [w for w in m['words'] if a * 1000 - 300 <= w['startMs'] <= b * 1000 + 300]
# glue split tokens in the old transcript ("9" ".5%") for matching
oldg = []
for w in old:
    if oldg and re.match(r'^[.%-]', w['text']) and w['text'] != '.': oldg[-1]['ids'].append(w['i']); oldg[-1]['text'] += w['text']
    else: oldg.append({'ids': [w['i']], 'text': w['text'], 's': w['startMs']})
changes = []; j = 0
for f in fresh:
    for k in range(j, len(oldg)):
        if norm(oldg[k]['text']) == norm(f['text']):
            if abs(oldg[k]['s'] - f['s']) > 120: changes.append((oldg[k], f))
            j = k + 1; break
for f in fresh: print(f"{f['s'] / 1000:7.2f}-{f['e'] / 1000:6.2f}  {f['text']}" + ('   (snapped to sound onset)' if f.get('onset') else ''))
for o, f in changes: print(f"MOVED word {o['ids']} '{o['text']}': {o['s'] / 1000:.2f}s -> {f['s'] / 1000:.2f}s")
if apply and changes:
    byid = {w['i']: w for w in m['words']}
    for o, f in changes:
        ids = o['ids']; span = f['e'] - f['s']
        for n, i in enumerate(ids):   # spread a glued token's pieces across the fresh word
            byid[i]['startMs'] = round(f['s'] + span * n / len(ids)); byid[i]['endMs'] = round(f['s'] + span * (n + 1) / len(ids))
    json.dump(m, open(f'media/{mid}.json', 'w')); print('APPLIED', len(changes))
```
