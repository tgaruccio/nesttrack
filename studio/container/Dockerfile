# Nest Studio editing engine: FFmpeg + faster-whisper (small.en, int8) + the full editor (Node).
FROM python:3.12-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates fonts-dejavu-core fonts-liberation2 fonts-inter nodejs npm git chromium \
 && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir faster-whisper==1.1.1 aiohttp==3.10.11 requests==2.32.3
# Face-follow (YuNet face detector) and background removal (Robust Video Matting).
RUN pip install --no-cache-dir opencv-python-headless==4.10.0.84 onnxruntime==1.20.1 \
 && mkdir -p /models \
 && python -c "import urllib.request as u; u.urlretrieve('https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx', '/models/face_yunet.onnx'); u.urlretrieve('https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/rvm_mobilenetv3_fp32.onnx', '/models/rvm.onnx')" \
 && python -c "import os; assert os.path.getsize('/models/face_yunet.onnx') > 100000 and os.path.getsize('/models/rvm.onnx') > 10000000"


# Bake the speech model into the image so a cold start never downloads it.
# The model host sometimes answers "too many requests" to build servers, so try a few times, waiting longer each time.
RUN for i in 1 2 3 4 5 6; do \
      python -c "from faster_whisper import WhisperModel; WhisperModel('small.en', device='cpu', compute_type='int8', download_root='/models')" && exit 0; \
      echo "model download failed, retry $i"; sleep $((i * 20)); \
    done; exit 1

WORKDIR /app
COPY server.py render.py /app/
# The full editor, the same engine as Tom's Claude editor, and its sound-effect pack (CC0 + synthesized).
COPY engine/ /app/engine/
RUN HOME=/build bash /app/engine/sfx.sh && mv /build/vs/sfx /app/engine/sfx && rm -rf /build && ls /app/engine/sfx
# Animated scenes: the editorial kit (Remotion), bundled once at build time, rendered with Debian's Chromium.
COPY remo/package.json remo/package-lock.json remo/bundle.mjs remo/scene.mjs /app/remo/
COPY remo/src/ /app/remo/src/
RUN cd /app/remo && npm ci --no-audit --no-fund && node bundle.mjs
ENV CHROME_PATH=/usr/bin/chromium
ENV MODEL_DIR=/models PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["python", "/app/server.py"]
