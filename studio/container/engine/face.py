#!/usr/bin/env python3
# Track Tom's face through a clip for face-follow crops (16:9 footage -> 9:16 shorts, punch-ins that stay on his face).
# Usage: python3 engine/face.py src/X.mov [--fps 5]  ->  media/<name>.face.json  { path: [[ms, cx, cy, size]] }  (fractions of the frame)
# The path is smoothed like a calm camera operator: a dead zone around the current framing, then a slow, eased follow.
import cv2, json, os, sys
import numpy as np

a = sys.argv[1:]; path = a[0]; FPS = float(a[a.index('--fps') + 1]) if '--fps' in a else 5.0
MODEL = os.environ.get('FACE_MODEL') or os.path.expanduser('~/vs/models/face_yunet.onnx')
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
            x, y, fw, fh = max(faces, key=lambda r: r[2] * r[3])[:4] / s     # biggest face = Tom
            raw.append([t, (x + fw / 2) / w, (y + fh / 2) / h, fh / h])
        else:
            raw.append([t, None, None, None])
    i += 1
# fill gaps (nearest detection, so a slow start doesn't default to centre), then smooth looking both ways
# (offline, so no lag): Gaussian sigma 0.35 s, then a dead zone so the framing holds while Tom shifts slightly.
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
