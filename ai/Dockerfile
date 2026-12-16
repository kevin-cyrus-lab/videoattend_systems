FROM python:3.12-slim
WORKDIR /app/ai

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg libgl1 libglib2.0-0 libgomp1 \
  && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir \
    flask==3.1.3 \
    flask-cors==6.0.5 \
    numpy==2.2.5 \
    opencv-python-headless==4.11.0.86 \
    python-dotenv==1.1.0

COPY ai/face_detection_yunet_2023mar.onnx ./
COPY ai/face_recognition_sface_2021dec.onnx ./
COPY ai/*.py ./

ENV AI_PORT=5050
ENV EDGE_CLOUD_SYNC=true
EXPOSE 5050

CMD ["python", "face_server.py"]
