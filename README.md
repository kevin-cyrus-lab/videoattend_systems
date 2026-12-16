# VideoAttend — Two-Camera CCTV Face-Recognition Attendance System

VideoAttend is a real-time, two-camera IP/RTSP face-recognition attendance and classroom occupancy monitoring system built for campus deployment and live demonstration.

---

## 1. Architecture

```
+-----------------------+        +-----------------------+
| Entry Camera (IN)     |        | Exit Camera (OUT)     |
| 172.33.15.101:554     |        | 172.33.15.102:554     |
+-----------+-----------+        +-----------+-----------+
            | RTSP (TCP)                     | RTSP (TCP)
            v                                v
+--------------------------------------------------------+
| Python AI Engine (ai/face_server.py - Port 5050)       |
| - Isolated CameraWorker threads + backoff reconnect    |
| - YuNet face detection + SFace 128-D embeddings        |
| - Quality checks (size, Laplacian blur, lighting)      |
| - Multi-person IoU/embedding tracker + cooldown        |
| - MJPEG live preview relay + RTSP/TCP diagnostics      |
+---------------------------+----------------------------+
                            | Authenticated HTTP events
                            v
+--------------------------------------------------------+
| Node.js + Express Backend (server/index.js - Port 3000)|
| - SQLite WAL database + non-destructive migrations     |
| - AES-256-GCM encrypted RTSP credentials & embeddings  |
| - Occupancy ledger (inside/exited/re-entry/uncertain)  |
| - Unknown track deduplication & manual review workflow |
| - WebSocket real-time push (/ws) + MJPEG stream relay  |
+---------------------------+----------------------------+
                            | REST + WebSocket + Ticketed MJPEG
                            v
+--------------------------------------------------------+
| React + TypeScript Dashboard (client/ - Port 5173)     |
| Overview · Live Cameras · Attendance · Students        |
| Unknown People · Analytics · Sessions · Health · Config|
+--------------------------------------------------------+
```

---

## 2. Folder Structure

- `ai/`
  - `face_server.py` — Flask AI server, camera control endpoints, template sync
  - `camera_manager.py` — Isolated `CameraWorker` threads for `entry` and `exit`, exponential backoff reconnection, bounded frame buffer, async event dispatcher
  - `vision.py` — YuNet detection, SFace alignment & embeddings, scale-invariant blur/quality scoring, adaptive low-light CLAHE/gamma enhancement, `CameraTracker`
  - `diagnostics.py` — Subnet check, TCP 554 reachability, RTSP `DESCRIBE` auth/stream probe, FFmpeg/OpenCV decode check
  - `config.py` — Environment loading & RTSP credential masking
  - `tests/test_ai_pipeline.py` — Automated AI & tracker test suite
  - `face_detection_yunet_2023mar.onnx`, `face_recognition_sface_2021dec.onnx`
- `server/`
  - `index.js` — HTTP + WebSocket entrypoint & retention scheduler
  - `serverApp.js` — Express routes, RBAC, stream ticket auth, MJPEG proxy, enrollment, test mode
  - `db.js` — Non-destructive SQLite schema migrations & occupancy state transitions
  - `attendanceService.js` — Event ingestion, camera-role invariant enforcement, cooldown deduplication, unknown track updates
  - `aiClient.js` — Backend-to-AI synchronization client
  - `crypto.js` — AES-256-GCM encryption & RTSP credential masking
  - `tests/attendance.test.js` — Automated backend, migration, occupancy & security test suite
- `client/`
  - `src/App.tsx`, `src/api.ts`, `src/types.ts`, `src/App.css`
  - `src/pages/` — `OverviewPage`, `CamerasPage`, `AttendancePage`, `StudentsPage`, `UnknownsPage`, `AnalyticsPage`, `SessionsPage`, `SystemHealthPage`, `SettingsPage`
- `.env.example` — Environment template with placeholder RTSP URLs
- `start_dev.sh` — Combined macOS startup script

---

## 3. Prerequisites

- **macOS** (tested on Apple Silicon macOS)
- **Node.js** `v24+` and `npm`
- **Python** `3.12+` (or `uv` with Python 3.13)
- Local ONNX models already included in `ai/`:
  - `ai/face_detection_yunet_2023mar.onnx`
  - `ai/face_recognition_sface_2021dec.onnx`

---

## 4. Setup Instructions

### 4.1 Environment Configuration
Copy `.env.example` to `.env` and fill in your real campus CCTV credentials and secrets:

```bash
cp .env.example .env
```

Key variables:
- `ENTRY_CAMERA_URL=rtsp://USERNAME:PASSWORD@172.33.15.101:554/stream1`
- `EXIT_CAMERA_URL=rtsp://USERNAME:PASSWORD@172.33.15.102:554/stream1`
- `CAMPUS_TIMEZONE=Asia/Kolkata`
- `JWT_SECRET`, `BIOMETRIC_ENCRYPTION_KEY`, `INTERNAL_SERVICE_SECRET`

> **Security:** Never commit `.env` or hardcode camera passwords. Credentials are encrypted at rest with AES-256-GCM and masked in all API responses, UI fields, and logs.

### 4.2 Python AI Environment
```bash
cd ai
uv venv .venv --python 3.13
uv pip install --python .venv/bin/python flask flask-cors numpy opencv-python python-dotenv
```

### 4.3 Node.js Backend & Frontend Dependencies
```bash
cd server && npm install
cd ../client && npm install
```

---

## 5. Running the Application

### Combined Startup (macOS)
```bash
chmod +x start_dev.sh
./start_dev.sh
```

### Individual Services (3 Terminals)
1. **AI Face Engine (`http://127.0.0.1:5050`)**:
   ```bash
   cd ai && .venv/bin/python face_server.py
   ```
2. **Backend API & WebSocket (`http://localhost:3000`)**:
   ```bash
   cd server && npm start
   ```
3. **Frontend Dashboard (`http://localhost:5173`)**:
   ```bash
   cd client && npm run dev
   ```

Default demo accounts:
- **Administrator:** `admin@demo` / `admin123`
- **Operator (Faculty):** `faculty@demo` / `faculty123`
- **Read-Only User:** `reviewer@demo` / `review123`

---

## 6. Camera Configuration & Network Diagnostics

- **Entry Camera:** `172.33.15.101` (`rtsp://USERNAME:PASSWORD@172.33.15.101:554/stream1`) — strictly mapped to `entry` events.
- **Exit Camera:** `172.33.15.102` (`rtsp://USERNAME:PASSWORD@172.33.15.102:554/stream1`) — strictly mapped to `exit` events.

From the **Live Cameras** page, click **Test Connection** on either camera to run live diagnostics:
- Local interface & subnet comparison against `172.33.15.0/24` (notes cross-subnet gateway issues such as `172.33.13.1` outside `172.33.15.0/24`)
- TCP connectivity check on port `554` (classifying `timeout`, `connection_refused`, `unreachable`, `dns_error`)
- RTSP `DESCRIBE` probe (classifying `401 Unauthorized`, `404 Stream Not Found`, SDP codecs)
- FFmpeg/OpenCV frame decode check

If your laptop is on a different subnet or outside the campus VLAN, the diagnostics panel will report the exact subnet/TCP block instead of faking a connection.

---

## 7. Operational Workflow

1. **Enroll / Verify Students:** Go to **Students** (Admin), register students or upload face samples (`Enroll`). Images undergo face count, resolution, and scale-invariant blur checks, plus duplicate-face warnings. Click **Sync AI Gallery** to push encrypted templates to the AI engine.
2. **Create & Start a Session:** Go to **Sessions**, create a session for the subject/period/date, and click **Start**. Live camera events are only recorded when a session is `active`.
3. **Connect Cameras:** Open **Live Cameras** and click **Start Camera** for Entry and Exit cameras (or configure credentials in **Settings**).
4. **Monitor Live Attendance & Unknowns:** View **Overview**, **Attendance**, and **Unknown People**. Unregistered visitors are tracked by unique `track_id` (not duplicated across frames) and never assigned to registered students.
5. **Finalize & Export:** Review flagged/uncertain rows in **Attendance** or **Unknown People**, then **Finalize** the session or export CSV reports.

---

## 8. Running Tests

```bash
# Backend, migration, occupancy, RBAC & security tests
cd server && npm test

# Python AI detection, recognition, tracking, unknown deduplication & camera isolation tests
cd ai && .venv/bin/python -m unittest discover -s tests -v

# Frontend TypeScript check, production build & ESLint
cd client && npm run build && npm run lint
```

---

## 9. Privacy & Known Limitations

- **Biometric Protection:** Face embeddings are encrypted with AES-256-GCM in SQLite and never exposed by public or standard student APIs. Students have consent status (`granted`, `pending`, `revoked`), where revoking purges templates.
- **Unknown Person Retention:** Unknown face thumbnails are disabled by default (`STORE_UNKNOWN_THUMBNAILS=false`) and auto-purged after `UNKNOWN_RETENTION_DAYS`.
- **Anti-Spoofing / Liveness:** No neural Presentation Attack Detection (PAD) model is bundled. The system explicitly labels liveness as `experimental_heuristic_only`, flagging static observations for human review rather than claiming photo-attack prevention.
- **Accuracy Metrics:** Recognition accuracy is marked `Unavailable` in Analytics until calibrated against a labeled campus ground-truth dataset.
