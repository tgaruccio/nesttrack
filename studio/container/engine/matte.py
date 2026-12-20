#!/usr/bin/env python3
# Background removal (no green screen): Robust Video Matting person matte for a source range.
# Usage: python3 engine/matte.py src/X.mov <inMs> <outMs> [--budget S]
#   -> media/<name>.matte_<inMs>_<outMs>.mp4  (grayscale alpha, white = Tom), used by segments[].bg in the edit.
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
sess = ort.InferenceSession(os.environ.get('RVM_MODEL') or os.path.expanduser('~/vs/models/rvm_mobilenetv3_fp32.onnx'), providers=['CPUExecutionProvider'])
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
