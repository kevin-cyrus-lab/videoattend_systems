# CampusVision All-in-One Cloud Container (Render / Docker / Cloud Run)
FROM node:22-bookworm-slim AS client-builder
WORKDIR /app/client
COPY client/package*.json ./
RUN npm ci
COPY client/ ./
RUN npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app

# Install native runtime deps for better-sqlite3, OpenCV, FFmpeg RTSP & Python AI engine
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-venv python3-dev make g++ \
    ffmpeg libgl1 libglib2.0-0 libgomp1 \
  && rm -rf /var/lib/apt/lists/*

# Isolated Python virtualenv for YuNet + SFace + OpenCV FFmpeg RTSP worker
RUN python3 -m venv /opt/ai-venv && /opt/ai-venv/bin/pip install --no-cache-dir \
    flask==3.1.3 \
    flask-cors==6.0.5 \
    numpy==2.2.5 \
    opencv-python-headless==4.11.0.86 \
    python-dotenv==1.1.0

WORKDIR /app/server
COPY server/package*.json ./
RUN npm ci --omit=dev
COPY server/ ./
RUN rm -rf uploads *.db *.db-wal *.db-shm .runtime_secret tests

WORKDIR /app/ai
COPY ai/*.onnx ./
COPY ai/*.py ./

COPY --from=client-builder /app/client/dist /app/client/dist
COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh

ENV NODE_ENV=production
ENV PORT=8080
ENV AI_PORT=5050
ENV AI_SERVER_URL=http://127.0.0.1:5050
ENV DATA_DIR=/var/data
RUN mkdir -p /var/data/uploads/photos /var/data/uploads/staff_videos /var/data/uploads/recordings /var/data/uploads/unknowns

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

WORKDIR /app
CMD ["/app/docker-entrypoint.sh"]
