# CampusVision — Multi-Camera CCTV VMS, AI Attendance & Staff Video Verification Platform

CampusVision transforms a two-camera CCTV attendance prototype into a dual-experience campus security & academic attendance platform:
- **Dark Security Control Centre (Desktop)** for administrators, campus coordinators, security operators, reviewers, and auditors.
- **Phone-First Mobile Staff Portal (Responsive PWA)** for lecturers to view timetables, capture 15–30s classroom video corroboration, and review pending evidence.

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
  - `face_server.py` — Flask AI server, dynamic multi-camera workers (`entry`, `exit`, plus arbitrary registered cameras), snapshot/clip/ONVIF endpoints, and staff evidence analyzer
  - `camera_manager.py` — Isolated `CameraWorker` threads per `camera_uid`, exponential backoff reconnection, circular frame ring buffer (`45` frames max), and async event dispatcher
  - `media_adapter.py` — Honest CCTV video infrastructure evaluation (`OpenCV+FFmpeg`, `MediaMTX`, `go2rtc`, `Frigate`, Two-Stage Tracker), MediaMTX config generator, and mobile staff clip quality/face analyzer
  - `vision.py` — YuNet detection, SFace alignment & embeddings, scale-invariant blur/quality scoring, adaptive low-light CLAHE/gamma enhancement, Two-Stage ByteTrack-inspired `CameraTracker`
  - `diagnostics.py` — Subnet check, TCP 554 reachability, RTSP `DESCRIBE` auth/stream probe, FFmpeg/OpenCV decode check, ONVIF SOAP & WS-Discovery probes
  - `config.py` — Environment loading & RTSP credential masking
  - `tests/test_ai_pipeline.py` — Automated AI, tracker, 10-camera worker concurrency, and staff video analysis tests
  - `face_detection_yunet_2023mar.onnx`, `face_recognition_sface_2021dec.onnx`
- `server/`
  - `index.js` — HTTP + WebSocket entrypoint & retention scheduler
  - `serverApp.js` — Core Express routes, auth, stream tickets, MJPEG proxy, enrollment, test mode
  - `vmsRoutes.js` — Campus hierarchy, multi-camera registry/discovery, groups/layouts, staff video upload (SHA-256 + AI summary), 3-pane investigation review cases & immutable audit trail, recordings playback (Range), RBAC user management, retention policies
  - `db.js` — Non-destructive SQLite schema migrations (`1..5`) preserving all existing student, biometric, user, and camera records
  - `attendanceService.js` — Event ingestion, camera-role invariant enforcement, cooldown deduplication, unknown track updates, review case auto-creation, retention purge
  - `aiClient.js` — Backend-to-AI synchronization client
  - `crypto.js` — AES-256-GCM encryption & RTSP credential masking
  - `tests/attendance.test.js` — Automated backend, migration, VMS, staff verification, RBAC & security tests
- `client/`
  - `src/App.tsx`, `src/api.ts`, `src/types.ts`, `src/App.css`, `public/manifest.json`
  - `src/pages/` — `OverviewPage`, `LiveWallPage`, `CamerasPage`, `CameraGroupsPage`, `CampusMapPage`, `AttendancePage`, `ReviewQueuePage`, `StaffVerificationPage`, `EventsPage`, `RecordingsPage`, `StudentsPage`, `UnknownsPage`, `AnalyticsPage`, `SessionsPage`, `SystemHealthPage`, `UserManagementPage`, `SettingsPage`, `MobileStaffPortal`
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

Default demo accounts (full RBAC matrix):
- **Super Admin:** `admin@demo` / `admin123`
- **Campus Admin:** `campus@demo` / `campus123`
- **Security Operator:** `security@demo` / `security123`
- **Faculty / Mobile Staff Portal:** `faculty@demo` / `faculty123`
- **Compliance Auditor:** `auditor@demo` / `auditor123`
- **Read-Only Viewer:** `reviewer@demo` / `review123`

> **Mobile Staff Portal Access:** Open `http://<mac-lan-ip>:5173` on iOS/Android Safari/Chrome or click **Mobile Staff Portal** in the bottom-left sidebar. Uses browser `MediaDevices`/`MediaRecorder` for explicit 15–30s classroom corroboration uploads (audio disabled).

---

## 6. Camera Configuration, Ports & Network Diagnostics

- **Entry Camera:** RTSP `172.33.15.101:554/stream1` (Management Web UI: `192.168.1.227`, Subnet `255.255.255.0`, Gateway `172.33.13.1`) — strictly mapped to `entry` events.
- **Exit Camera:** RTSP `172.33.15.102:554/stream1` (Management Web UI: `192.168.1.244`, Subnet `255.255.255.0`, Gateway `172.33.15.1`) — strictly mapped to `exit` events.
- **Recommended initial camera stream profile:** `H.264`, `1920x1080`, `15 FPS`, `2-4 Mbps`, GOP `15-30` frames, `Main` or `Baseline`, RTSP over `TCP`. (H.265 is also supported when decoded by OpenCV's bundled FFmpeg.)

### Firewall & Port Policy
| Service | Port | Access Scope |
|---|---|---|
| React Dev UI | `5173` | Development only |
| Node.js Backend | `3000` | Local / Authorized LAN |
| Python AI Server | `5050` | Internal loopback (`127.0.0.1`) only |
| CCTV RTSP Streams | `554` | AI server to cameras (`TCP` default) |
| Camera Admin Web UI | `80/443` | Admin network only (do not expose publicly) |

From **Live Cameras**, use **Test Network**, **Test RTSP**, and **Test Decoder** on each camera independently without interrupting an active live stream:
- Local interface & subnet comparison (flags non-RFC1918 `172.33.15.x` and per-camera gateway vs `/24` subnet without modifying OS network config)
- TCP port `554` reachability (`timeout`, `connection_refused`, `network_unreachable`)
- RTSP `DESCRIBE` supporting unauthenticated, **Basic**, and **Digest** (`MD5`) challenges (`401`, `404`, `503 ServerUnavailable`, SDP codec detection)
- FFmpeg backend/decoder capability check and single-frame decode verification (or live worker freshness check when already streaming)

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

---

## 10. Open-Source Video Infrastructure Evaluation & Capacity Sizing

### Evaluated Components
- **Built-in OpenCV + FFmpeg Relay (Active Default):** Runs natively on macOS/Linux without Docker, decodes H.264/H.265 once per physical camera, and fans out single-connection MJPEG/snapshots to unlimited UI grid tiles/groups (avoiding camera `503 ServerUnavailable` connection caps).
- **MediaMTX / go2rtc (Optional Edge Relay):** Recommended when scaling beyond ~10 cameras or distributing low-latency WebRTC streams across campus VLANs. Configuration templates can be exported directly from **System Health**.
- **Frigate NVR (Optional Linux NVR Host):** Requires Docker + Linux host acceleration for 24/7 continuous disk NVR; not required for event-driven classroom attendance.
- **Two-Stage Face Tracker (Active):** ByteTrack-inspired high-confidence + low-confidence association maintains Track IDs across temporary occlusions in crowded doorways while never promoting low-confidence detections into identity matches.

### Campus Hardware & Bandwidth Sizing Guide
| Scale | Cameras | AI Inference Strategy | Estimated CPU / RAM (Apple M-series / 8-core x86) | Recommended Network |
|---|---|---|---|---|
| **Demo / Single Room** | 2 cams (`172.33.15.101–102`) | Main stream `<=1280px` scale @ `250ms` | ~18–28% CPU, ~600 MB RAM total | 100 Mbps LAN (4–8 Mbps RTSP TCP) |
| **Wing / Department** | 10 cams | Substream (`640x360`–`1280x720`) for detection, main stream full-res clips on demand | ~55–75% CPU, ~1.8 GB RAM | 1 Gbps PoE switch + MediaMTX on demand |
| **Full Campus** | 25+ cams | Dedicated AI worker host(s) per building + MediaMTX WebRTC edge + GPU/ONNX EP | Multi-node GPU/CPU workers (~4 GB+ RAM) | Isolated Camera VLAN + L3 gateway |

---

## 11. Cloud Deployment (Google Cloud Run, Render & Vercel)

### Important Network Note for Physical Campus CCTV Cameras
Cloud hosts (**Google Cloud Run**, **Render**, **Vercel**) run on the public internet and **cannot reach private campus LAN RTSP cameras (`172.33.15.101` / `192.168.1.x`) directly**. CampusVision supports **Edge-to-Cloud Hybrid Mode**:
1. **Cloud Control Centre (`Dockerfile`):** Serves the React Control Centre, Mobile Staff Portal (`MediaRecorder`), SQLite database, recordings, and investigation workflows over HTTPS (`wss://` WebSocket) anywhere in the world.
2. **Campus Edge AI (`ai/face_server.py`):** Runs on the Mac/PC inside the campus LAN, captures live RTSP CCTV streams locally, and securely pushes confirmed Entry/Exit attendance events + camera telemetry/thumbnails outbound to the Cloud backend (`BACKEND_URL=https://<your-cloud-url>` + matching `INTERNAL_SERVICE_SECRET` + `EDGE_CLOUD_SYNC=true`).

### Option A: Google Cloud Run (Recommended Google Cloud Platform)
Config files included: `Dockerfile`, `.dockerignore`, `cloudbuild.yaml`.
1. Open [Google Cloud Console -> Cloud Run](https://console.cloud.google.com/run) and click **Create Service** -> **Continuously deploy from a repository (GitHub)** (`kevin-cyrus-lab/videoattend_systems`, branch `main`), selecting **Dockerfile** (`cloudbuild.yaml` is also ready for Artifact Registry CI/CD).
2. Set container port **`8080`**, enable **Session Affinity** (for WebSockets), and set environment variables:
   - `NODE_ENV=production`
   - `CAMPUS_TIMEZONE=Asia/Kolkata`
   - `JWT_SECRET=<strong-random>`
   - `BIOMETRIC_ENCRYPTION_KEY=<strong-32-char>`
   - `INTERNAL_SERVICE_SECRET=<strong-random>`
3. Attach a persistent volume at `/var/data` (or Cloud Storage FUSE / disk) and set `DATA_DIR=/var/data` so SQLite & uploads persist across container restarts.

### Option B: Render (1-Click Blueprint via `render.yaml`)
1. In Render Dashboard -> **New +** -> **Blueprint**, connect `kevin-cyrus-lab/videoattend_systems`.
2. Render reads `render.yaml`, builds `Dockerfile`, attaches a 10 GB persistent disk at `/var/data`, auto-generates secrets, and monitors `/healthz`.

### Option C: Vercel (Frontend Only) + Cloud Backend
1. Import the repo in Vercel (`vercel.json` builds `client/dist` automatically).
2. Set **`VITE_API_URL`** to your Google Cloud Run or Render backend URL (`https://<your-backend-domain>/api`), and set `CLIENT_ORIGIN=https://<your-app>.vercel.app` on the backend.

### Connect Local Campus CCTV Edge AI to Your Cloud URL
```bash
BACKEND_URL="https://your-cloud-url.run.app" \
INTERNAL_SERVICE_SECRET="same-secret-as-cloud" \
EDGE_CLOUD_SYNC=true \
./ai/.venv/bin/python ai/face_server.py
```
