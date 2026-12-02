# NestTrack video editor: engine files, part 3 of 3
Write each file below to `~/vs/engine/` under the name in its heading, exactly as given. Then run `node --check` on the .js files, `python3 -m py_compile` on the .py files and `bash -n` on the .sh files, build the sound pack (`bash ~/vs/engine/sfx.sh`), and carry on with the method.

## engine/screen.py
```python
#!/usr/bin/env python3
# Analyze a screen recording (NestTrack demos): cursor track, clicks, activity (typing / panels opening) and suggested zooms.
# Usage: python3 engine/screen.py src/SCREEN.mov [--fps 10] [--from S --to S]
#   -> media/<name>.screen.json  { cursor:[[ms,x,y]], clicks:[{ms,x,y}], activity:[{fromMs,toMs,rect}], zooms:[{fromMs,toMs,rect}] }
#      (x, y, rect = fractions of the source frame) + qa/<name>_screen.jpg (contact sheet with detections drawn — Read it).
# Suggestions only: review the sheet, keep the zooms that follow the story, and copy them into the source's "screen" block.
import cv2, json, os, sys
import numpy as np

a = sys.argv[1:]; path = a[0]
opt = lambda k, d: float(a[a.index(k) + 1]) if k in a else d
FPS = opt('--fps', 10); T0 = opt('--from', 0); T1 = opt('--to', 1e9)
name = os.path.splitext(os.path.basename(path))[0]
cap = cv2.VideoCapture(path)
W0, H0 = cap.get(cv2.CAP_PROP_FRAME_WIDTH), cap.get(cv2.CAP_PROP_FRAME_HEIGHT)
SW = 960; sc = SW / W0; SH = int(round(H0 * sc))

# macOS-style arrow cursor (black, white outline) rendered at several sizes (1x / retina, any recording scale)
def arrow(h):
    s = h / 40.0; pts = (np.array([[2, 2], [2, 32], [9, 25], [14, 37], [19, 35], [14, 23], [24, 23]]) * s).astype(np.int32)
    img = np.full((int(42 * s) + 4, int(28 * s) + 4), 128, np.uint8)
    cv2.fillPoly(img, [pts + 2], 0); cv2.polylines(img, [pts + 2], True, 255, max(1, int(round(2.2 * s))))
    return img
temps = [arrow(h) for h in (14, 18, 22, 28, 36)]

frames, times = [], []
step = max(1, int(round(cap.get(cv2.CAP_PROP_FPS) / FPS))); i = 0
while True:
    ok, f = cap.read()
    if not ok: break
    t = i / cap.get(cv2.CAP_PROP_FPS); i += 1
    if (i - 1) % step or t < T0: continue
    if t > T1: break
    frames.append(cv2.cvtColor(cv2.resize(f, (SW, SH), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)); times.append(int(round(t * 1000)))

cursor = []; best_t = None
for g in frames:
    best = (0, None, None)
    for k, tp in enumerate(temps if best_t is None else [temps[best_t]]):
        r = cv2.matchTemplate(g, tp, cv2.TM_CCOEFF_NORMED); _, mv, _, ml = cv2.minMaxLoc(r)
        if mv > best[0]: best = (mv, ml, k if best_t is None else best_t)
    if best[0] > 0.55:
        if best_t is None: best_t = best[2]
        h = temps[best[2]].shape[0] / 42 * 2
        cursor.append((best[1][0] + 2 + h, best[1][1] + 2 + h))   # arrow tip
    else:
        cursor.append(None)

# Clicks: cursor still for >= 0.2 s, then the screen changes near it within ~0.5 s.
clicks = []; n = len(frames)
def still(j, k=2):
    pts = [cursor[x] for x in range(max(0, j - k), j + 1)]
    return all(p is not None for p in pts) and max(abs(p[0] - pts[-1][0]) + abs(p[1] - pts[-1][1]) for p in pts) < 3
for j in range(2, n - 5):
    if not still(j) or (clicks and times[j] - clicks[-1]['msRaw'] < 700): continue
    cx, cy = cursor[j]
    x0, y0, x1, y1 = int(max(0, cx - 90)), int(max(0, cy - 60)), int(min(SW, cx + 90)), int(min(SH, cy + 60))
    for d in range(1, 5):
        diff = cv2.absdiff(frames[j][y0:y1, x0:x1], frames[j + d][y0:y1, x0:x1])
        cm = np.ones_like(diff, bool); cm[int(cy - y0 - 4):int(cy - y0 + 26), int(cx - x0 - 4):int(cx - x0 + 20)] = False   # ignore the cursor itself
        if (diff[cm] > 25).mean() > 0.012:
            clicks.append({'msRaw': times[j], 'ms': times[j], 'x': round(cx / SW, 4), 'y': round(cy / SH, 4)}); break

# Activity: changed pixels between consecutive samples (cursor masked), grouped into windows.
act = []
for j in range(1, n):
    d = cv2.absdiff(frames[j - 1], frames[j]) > 25
    for c in (cursor[j - 1], cursor[j]):
        if c: d[int(max(0, c[1] - 6)):int(c[1] + 30), int(max(0, c[0] - 6)):int(c[0] + 24)] = False
    if d.mean() < 0.00004 or d.mean() > 0.35: continue        # nothing, or whole-screen change (page switch)
    ys, xs = np.nonzero(d)
    act.append((times[j], xs.min(), ys.min(), xs.max(), ys.max()))
windows = []
for t, x0, y0, x1, y1 in act:
    if windows and t - windows[-1]['to'] <= 400:
        w = windows[-1]; w['to'] = t; w['box'] = [min(w['box'][0], x0), min(w['box'][1], y0), max(w['box'][2], x1), max(w['box'][3], y1)]
    else:
        windows.append({'from': t, 'to': t, 'box': [x0, y0, x1, y1]})
activity = [{'fromMs': w['from'], 'toMs': w['to'], 'rect': [round(w['box'][0] / SW, 4), round(w['box'][1] / SH, 4), round((w['box'][2] - w['box'][0]) / SW, 4), round((w['box'][3] - w['box'][1]) / SH, 4)]}
            for w in windows if w['to'] - w['from'] >= 300]

# Zoom suggestions: around each click and each sustained activity region; ~2x, same aspect as the source, merged when they overlap.
def zrect(cx, cy, z=2.0):
    w, h = 1 / z, 1 / z
    return [round(min(max(cx - w / 2, 0), 1 - w), 4), round(min(max(cy - h / 2, 0), 1 - h), 4), round(w, 4), round(h, 4)]
cands = [{'fromMs': max(0, c['ms'] - 700), 'toMs': c['ms'] + 1600, 'rect': zrect(c['x'], c['y']), 'why': 'click'} for c in clicks]
for w in activity:
    r = w['rect']; z = max(1.4, min(2.5, 0.8 / max(r[2], r[3] * 16 / 9 * (H0 / W0) * (W0 / H0) / (16 / 9) or 0.01)))
    cands.append({'fromMs': max(0, w['fromMs'] - 500), 'toMs': w['toMs'] + 900, 'rect': zrect(r[0] + r[2] / 2, r[1] + r[3] / 2, z), 'why': 'activity'})
cands.sort(key=lambda c: c['fromMs']); zooms = []
for c in cands:
    if zooms and c['fromMs'] <= zooms[-1]['toMs'] + 300:
        z = zooms[-1]; z['toMs'] = max(z['toMs'], c['toMs']); z['why'] += '+' + c['why']
        # union of both windows (so every click/typing inside stays on screen), square-ish in source fractions, zoom >= 1.3x
        x0, y0 = min(z['rect'][0], c['rect'][0]), min(z['rect'][1], c['rect'][1])
        x1, y1 = max(z['rect'][0] + z['rect'][2], c['rect'][0] + c['rect'][2]), max(z['rect'][1] + z['rect'][3], c['rect'][1] + c['rect'][3])
        side = min(1 / 1.3, max(x1 - x0, y1 - y0))
        z['rect'] = zrect((x0 + x1) / 2, (y0 + y1) / 2, 1 / side)
    else:
        zooms.append(dict(c))

out = {'source': path, 'width': int(W0), 'height': int(H0),
       'cursor': [[t, round(c[0] / SW, 4), round(c[1] / SH, 4)] for t, c in zip(times, cursor) if c],
       'clicks': [{k: v for k, v in c.items() if k != 'msRaw'} for c in clicks], 'activity': activity, 'zooms': zooms}
os.makedirs('media', exist_ok=True); os.makedirs('qa', exist_ok=True)
json.dump(out, open(f'media/{name}.screen.json', 'w'), indent=1)

# Contact sheet: 1 frame per second with cursor (green), clicks (red ring), suggested zoom (yellow box)
cap = cv2.VideoCapture(path); tiles = []
for ms in range(int(T0 * 1000), min(int(T1 * 1000), times[-1] + 1), 1000):
    cap.set(cv2.CAP_PROP_POS_MSEC, ms); ok, f = cap.read()
    if not ok: break
    f = cv2.resize(f, (480, int(480 * H0 / W0)))
    tw, th = f.shape[1], f.shape[0]
    j = min(range(len(times)), key=lambda q: abs(times[q] - ms))
    if cursor[j]: cv2.circle(f, (int(cursor[j][0] / SW * tw), int(cursor[j][1] / SH * th)), 7, (0, 255, 0), 2)
    for c in clicks:
        if abs(c['ms'] - ms) < 600: cv2.circle(f, (int(c['x'] * tw), int(c['y'] * th)), 16, (0, 0, 255), 3)
    for z in zooms:
        if z['fromMs'] <= ms <= z['toMs']:
            r = z['rect']; cv2.rectangle(f, (int(r[0] * tw), int(r[1] * th)), (int((r[0] + r[2]) * tw), int((r[1] + r[3]) * th)), (0, 230, 255), 2)
    cv2.putText(f, f'{ms / 1000:.0f}s', (6, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 255, 255), 2); tiles.append(f)
rows = [np.hstack(tiles[k:k + 4] + [np.zeros_like(tiles[0])] * (4 - len(tiles[k:k + 4]))) for k in range(0, len(tiles), 4)]
cv2.imwrite(f'qa/{name}_screen.jpg', np.vstack(rows))
print(json.dumps({'cursorFound': f'{len(out["cursor"])}/{len(times)}', 'clicks': out['clicks'], 'activity': len(activity), 'zooms': zooms}))
```

## engine/face.py
```python
#!/usr/bin/env python3
# Track the speaker's face through a clip for face-follow crops (16:9 footage -> 9:16 shorts, punch-ins that stay on his face).
# Usage: python3 engine/face.py src/X.mov [--fps 5]  ->  media/<name>.face.json  { path: [[ms, cx, cy, size]] }  (fractions of the frame)
# The path is smoothed like a calm camera operator: a dead zone around the current framing, then a slow, eased follow.
import cv2, json, os, sys
import numpy as np

a = sys.argv[1:]; path = a[0]; FPS = float(a[a.index('--fps') + 1]) if '--fps' in a else 5.0
MODEL = os.path.expanduser('~/vs/models/face_yunet.onnx')
name = os.path.splitext(os.path.basename(path))[0]
det = cv2.FaceDetectorYN.create(MODEL, '', (320, 320), 0.6)
cap = cv2.VideoCapture(path); fps = cap.get(cv2.CAP_PROP_FPS) or 30
step = max(1, int(round(fps / FPS))); raw = []; i = 0
while True:
    ok = cap.grab()
    if not ok: break
    if i % step == 0:
        ok, f = cap.retrieve()                     # OpenCV applies the phone's rotation flag, so portrait clips come out portrait
        h, w = f.shape[:2]; s = 480 / max(w, h); g = cv2.resize(f, (int(w * s), int(h * s)))
        det.setInputSize((g.shape[1], g.shape[0])); _, faces = det.detect(g)
        t = int(round(i / fps * 1000))
        if faces is not None and len(faces):
            x, y, fw, fh = max(faces, key=lambda r: r[2] * r[3])[:4] / s     # biggest face = the speaker
            raw.append([t, (x + fw / 2) / w, (y + fh / 2) / h, fh / h])
        else:
            raw.append([t, None, None, None])
    i += 1
# fill gaps (nearest detection, so a slow start doesn't default to centre), then smooth looking both ways
# (offline, so no lag): Gaussian sigma 0.35 s, then a dead zone so the framing holds while the speaker shifts slightly.
idx = [k for k, r in enumerate(raw) if r[1] is not None]
pts = []
for k, (t, cx, cy, sz) in enumerate(raw):
    if cx is None:
        if not idx: cx, cy, sz = 0.5, 0.4, 0.3
        else: j = min(idx, key=lambda q: abs(q - k)); cx, cy, sz = raw[j][1:]
    pts.append([t, float(cx), float(cy), float(sz)])
arr = np.array([p[1:] for p in pts]) if pts else np.zeros((0, 3))
sig = max(1.0, 0.35 * FPS); rad = int(3 * sig); ker = np.exp(-0.5 * (np.arange(-rad, rad + 1) / sig) ** 2); ker /= ker.sum()
if len(arr):
    pad = np.pad(arr, ((rad, rad), (0, 0)), mode='edge')
    arr = np.stack([np.convolve(pad[:, c], ker, mode='valid') for c in range(3)], 1)
sm = []; cur = None
for (t, *_), v in zip(pts, arr):
    if cur is None: cur = list(v)
    for c in range(3):
        if abs(v[c] - cur[c]) > (0.03 if c < 2 else 0.02): cur[c] = v[c] - np.sign(v[c] - cur[c]) * (0.03 if c < 2 else 0.02)
    sm.append([t, round(float(cur[0]), 4), round(float(cur[1]), 4), round(float(cur[2]), 4)])
found = sum(1 for r in raw if r[1] is not None)
os.makedirs('media', exist_ok=True)
json.dump({'source': path, 'samples': len(raw), 'found': found, 'path': sm}, open(f'media/{name}.face.json', 'w'))
print(json.dumps({'face': name, 'found': f'{found}/{len(raw)}', 'xRange': [min(p[1] for p in sm), max(p[1] for p in sm)] if sm else None}))
```

## engine/matte.py
```python
#!/usr/bin/env python3
# Background removal (no green screen): Robust Video Matting person matte for a source range.
# Usage: python3 engine/matte.py src/X.mov <inMs> <outMs> [--budget S]
#   -> media/<name>.matte_<inMs>_<outMs>.mp4  (grayscale alpha, white = the speaker), used by segments[].bg in the edit.
#   ~3-6 frames/s on 2 CPUs at 1080x1920; resumable with --budget on the Mac (writes PNG chunks, then encodes).
import cv2, json, os, sys, time
import numpy as np
import onnxruntime as ort

a = sys.argv[1:]; path, IN, OUT = a[0], int(a[1]), int(a[2])
budget = float(a[a.index('--budget') + 1]) if '--budget' in a else None
T0 = time.time()
name = os.path.splitext(os.path.basename(path))[0]
tmp = f'media/{name}.matte_{IN}_{OUT}'; os.makedirs(tmp, exist_ok=True)
out = f'{tmp}.mp4'
if os.path.exists(out): print('DONE', out); sys.exit()
sess = ort.InferenceSession(os.path.expanduser('~/vs/models/rvm_mobilenetv3_fp32.onnx'), providers=['CPUExecutionProvider'])
cap = cv2.VideoCapture(path); fps = cap.get(cv2.CAP_PROP_FPS) or 30
cap.set(cv2.CAP_PROP_POS_MSEC, IN)
n = int(round((OUT - IN) / 1000 * fps))
state = json.load(open(f'{tmp}/state.json')) if os.path.exists(f'{tmp}/state.json') else {'done': 0}
rec = [np.zeros([1, 1, 1, 1], np.float32)] * 4
# RVM is recurrent: on resume, re-run a few frames before the restart point to warm the memory up
start = state['done']; warm = max(0, start - 15)
for _ in range(warm): cap.grab()
dr = np.array([0.25], np.float32)
for k in range(warm, n):
    ok, f = cap.read()
    if not ok: break
    src = (cv2.cvtColor(f, cv2.COLOR_BGR2RGB).astype(np.float32) / 255).transpose(2, 0, 1)[None]
    fgr, pha, *rec = sess.run(None, {'src': src, 'r1i': rec[0], 'r2i': rec[1], 'r3i': rec[2], 'r4i': rec[3], 'downsample_ratio': dr})
    if k >= start:
        cv2.imwrite(f'{tmp}/{k:05d}.png', (pha[0, 0] * 255).astype(np.uint8))
        state['done'] = k + 1
        if budget and time.time() - T0 > budget:
            json.dump(state, open(f'{tmp}/state.json', 'w')); print(f'PARTIAL {state["done"]}/{n} — run again'); sys.exit()
json.dump(state, open(f'{tmp}/state.json', 'w'))
os.system(f'ffmpeg -v error -y -framerate {fps} -i {tmp}/%05d.png -start_number 0 -c:v libx264 -preset veryfast -crf 16 -pix_fmt yuv420p {out}')
print('DONE', out, f'{state["done"]} frames')
```

## engine/section.js
```javascript
'use strict';
// Cut a section (whole thought, word to word) out of a CLEAN render and export its word timings for a Remotion scene.
// Usage: node section.js <outDir-with-compiled.json-and-clean-render.mp4> <fromWord> <toWord> <destDir> [--src m1]
//   Writes <destDir>/public/src.mp4 (the footage) and <destDir>/src/data.json ({ words:[{i,text,s,e}], cuts:[ms], startMs, endMs }).
//   Times in data.json are relative to the section start. startMs/endMs are the section's place in the full render (for splice.sh).
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const [dir, a, b, dest] = process.argv.slice(2);
const src = process.argv.includes('--src') ? process.argv[process.argv.indexOf('--src') + 1] : null;
const c = JSON.parse(fs.readFileSync(path.join(dir, 'compiled.json'), 'utf8'));
const fps = c.format.fps, fr = 1000 / fps;
const inRange = w => w.i >= +a && w.i <= +b && w.text !== '' && (!src || w.src === src);
const ws = c.words.filter(inRange);
if (!ws.length) throw new Error('no words in range');
const startMs = Math.floor(Math.max(0, ws[0].outStartMs - 120) / fr) * fr;
const endMs = Math.min(c.durationMs, Math.ceil((ws[ws.length - 1].outEndMs + 250) / fr) * fr);
fs.mkdirSync(path.join(dest, 'public'), { recursive: true }); fs.mkdirSync(path.join(dest, 'src'), { recursive: true });
const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-ss', (startMs / 1000).toFixed(4), '-i', path.join(dir, 'render.mp4'), '-t', ((endMs - startMs) / 1000).toFixed(4),
  '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', path.join(dest, 'public', 'src.mp4')], { stdio: 'inherit' });
if (r.status !== 0) process.exit(1);
const words = ws.map(w => ({ i: w.i, text: w.text, s: w.outStartMs - startMs, e: w.outEndMs - startMs }));
const cuts = c.pieces.filter(p => p.outStartMs + (p.outMs - p.inMs) > startMs && p.outStartMs < endMs).map(p => Math.max(0, p.outStartMs - startMs));
fs.writeFileSync(path.join(dest, 'src', 'data.json'), JSON.stringify({ words, cuts, startMs, endMs, width: c.format.width, height: c.format.height, fps }));
console.log(JSON.stringify({ startMs, endMs, durationS: (endMs - startMs) / 1000, words: words.length, cuts: cuts.length }));
```

## engine/splice.sh
```bash
#!/bin/bash
# Replace startMs..endMs of a full render with a finished scene clip (same length), keeping audio from the scene clip.
# Usage: splice.sh <full.mp4> <scene.mp4> <startMs> <endMs> <out.mp4>
# Re-encodes the whole video: fine in the cloud workspace (run in background); for long videos on the user's computer,
# render scenes as standalone clips instead (each Mac command is capped at 3 minutes).
set -e
FULL=$1; SCENE=$2; A=$(python3 -c "print($3/1000)"); B=$(python3 -c "print($4/1000)"); OUT=$5
read W H FPS < <(ffprobe -v error -select_streams v:0 -show_entries stream=width,height,r_frame_rate -of csv=p=0 "$FULL" | awk -F, '{split($3,f,"/"); print $1, $2, f[1]/f[2]}')
ffmpeg -v error -y -i "$FULL" -i "$SCENE" -filter_complex "\
[0:v]trim=end=$A,setpts=PTS-STARTPTS[v0];[0:a]atrim=end=$A,asetpts=PTS-STARTPTS[a0];\
[1:v]scale=$W:$H:force_original_aspect_ratio=increase,crop=$W:$H,fps=$FPS,setsar=1,trim=end=$(python3 -c "print($B-$A)"),setpts=PTS-STARTPTS[v1];\
[1:a]aresample=48000,atrim=end=$(python3 -c "print($B-$A)"),asetpts=PTS-STARTPTS[a1];\
[0:v]trim=start=$B,setpts=PTS-STARTPTS[v2];[0:a]atrim=start=$B,asetpts=PTS-STARTPTS[a2];\
[v0][a0][v1][a1][v2][a2]concat=n=3:v=1:a=1[v][a]" -map "[v]" -map "[a]" \
  -c:v libx264 -preset veryfast -crf 18 -pix_fmt yuv420p -c:a aac -b:a 192k -movflags +faststart "$OUT"
echo "SPLICED $OUT"
```
