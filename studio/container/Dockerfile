# Nest Studio editing engine: FFmpeg + faster-whisper (small.en, int8).
FROM python:3.12-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir faster-whisper==1.1.1 aiohttp==3.10.11 requests==2.32.3

# Bake the speech model into the image so a cold start never downloads it.
RUN python -c "from faster_whisper import WhisperModel; WhisperModel('small.en', device='cpu', compute_type='int8', download_root='/models')"

WORKDIR /app
COPY server.py /app/server.py
ENV MODEL_DIR=/models PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["python", "/app/server.py"]
