import base64
import json
import os
import queue
import threading
import time
import urllib.error
import urllib.request

import cv2
import numpy as np

from config import BACKEND_URL, INTERNAL_SERVICE_SECRET, mask_rtsp_url, mask_secrets
from diagnostics import probe_rtsp_handshake, validate_rtsp_url
from vision import CameraTracker, FaceEngine, classify_lighting, compute_luma, enhance_low_light_frame


class EventDispatcher:
    """Bounded async event queue delivering confirmed AI events to Node backend."""

    def __init__(self):
        self.q = queue.Queue(maxsize=300)
        self.secret = INTERNAL_SERVICE_SECRET
        self.stop_event = threading.Event()
        self.delivered_count = 0
        self.rejected_count = 0
        self.failed_count = 0
        self.last_error = ''
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def set_secret(self, secret: str):
        if secret:
            self.secret = secret

    def enqueue(self, event: dict):
        try:
            self.q.put_nowait(event)
        except queue.Full:
            try:
                self.q.get_nowait()
                self.q.put_nowait(event)
            except Exception:
                pass

    def _post(self, event: dict) -> str:
        body = json.dumps(event).encode('utf-8')
        headers = {'Content-Type': 'application/json'}
        if self.secret:
            headers['X-Internal-Secret'] = self.secret
        req = urllib.request.Request(
            f'{BACKEND_URL}/api/internal/events',
            data=body,
            headers=headers,
            method='POST',
        )
        try:
            with urllib.request.urlopen(req, timeout=4) as resp:
                if 200 <= resp.status < 300:
                    self.last_error = ''
                    return 'ok'
                return 'retry'
        except urllib.error.HTTPError as e:
            self.last_error = f'Backend HTTP {e.code}'
            if 400 <= e.code < 500:
                return 'rejected'
            return 'retry'
        except Exception as e:
            self.last_error = mask_secrets(str(e))
            return 'retry'

    def _run(self):
        while not self.stop_event.is_set():
            try:
                ev = self.q.get(timeout=0.5)
            except queue.Empty:
                continue
            outcome = self._post(ev)
            if outcome == 'ok':
                self.delivered_count += 1
            elif outcome == 'rejected':
                self.rejected_count += 1
            else:
                time.sleep(1.5)
                outcome2 = self._post(ev)
                if outcome2 == 'ok':
                    self.delivered_count += 1
                elif outcome2 == 'rejected':
                    self.rejected_count += 1
                else:
                    self.failed_count += 1


class CameraWorker:
    """Isolated ingestion + AI inference worker for one camera role ('entry' or 'exit')."""

    def __init__(self, role: str, name: str, ip_address: str, rtsp_url: str, engine: FaceEngine, settings_getter, dispatcher: EventDispatcher):
        self.role = role
        self.name = name
        self.ip_address = ip_address
        self.rtsp_url = rtsp_url
        self.enabled = True
        self.zone = None

        self.engine = engine
        self.get_settings = settings_getter
        self.dispatcher = dispatcher
        self.tracker = CameraTracker(role)

        self.state_lock = threading.RLock()
        self.frame_lock = threading.Lock()

        self.running = False
        self.gen = 0
        self.source_mode = 'rtsp'  # 'rtsp' | 'test_video' | 'synthetic'
        self.test_video_path = None
        self.synthetic_frames = []

        self.status = 'disconnected'  # disconnected | connecting | connected | reconnecting | error | test_mode
        self.last_error = ''
        self.reconnect_attempts = 0
        self.next_retry_in_s = 0.0

        self.latest_frame = None
        self.latest_frame_ts = 0.0
        self.latest_detections = []
        self.latest_lighting = 'normal'
        self.latest_luma = 0.0
        self.enhanced_active = False

        self.resolution = ''
        self.capture_fps = 0.0
        self.processing_fps = 0.0
        self.latency_ms = 0.0
        self.frames_captured = 0
        self.frames_processed = 0
        self.is_test_session = False

    def configure(self, name: str = None, ip_address: str = None, rtsp_url: str = None, enabled: bool = None, zone: dict = None):
        with self.state_lock:
            url_changed = False
            if name is not None:
                self.name = name
            if ip_address is not None:
                self.ip_address = ip_address
            if rtsp_url is not None and rtsp_url != self.rtsp_url:
                self.rtsp_url = rtsp_url
                url_changed = True
            if enabled is not None:
                self.enabled = bool(enabled)
            if zone is not None:
                self.zone = zone
            was_running = self.running and self.source_mode == 'rtsp'
        if url_changed and was_running:
            self.stop()
            self.start()

    def start(self, source_mode: str = 'rtsp', test_video_path: str = None, is_test_session: bool = False):
        with self.state_lock:
            if source_mode == 'rtsp':
                val = validate_rtsp_url(self.rtsp_url)
                if not val['valid']:
                    self.status = 'error'
                    self.last_error = val['message']
                    return False, self.last_error
                if val['placeholder_credentials']:
                    # Probe camera without credentials: if anonymous RTSP returns 200 OK, connect cleanly;
                    # if camera enforces auth (401), fail fast and ask admin for real credentials.
                    probe = probe_rtsp_handshake(val['host'], val['port'], val['path'], '', '')
                    if probe.get('rtsp_ok'):
                        self.rtsp_url = f"rtsp://{val['host']}:{val['port']}{val['path']}"
                    elif probe.get('status_code') == 'auth_failed':
                        self.status = 'error'
                        self.last_error = 'RTSP authentication required (401). Configure camera username/password in Settings or .env.'
                        return False, self.last_error
                    else:
                        self.status = 'error'
                        self.last_error = probe.get('detail') or 'Camera unreachable or credentials not configured.'
                        return False, self.last_error

            self.gen += 1
            gen = self.gen
            self.running = True
            self.source_mode = source_mode
            self.test_video_path = test_video_path
            self.is_test_session = is_test_session or (source_mode != 'rtsp')
            self.status = 'test_mode' if source_mode != 'rtsp' else 'connecting'
            self.last_error = ''
            self.reconnect_attempts = 0
            self.next_retry_in_s = 0.0
            self.tracker.reset()

        threading.Thread(target=self._capture_loop, args=(gen,), daemon=True).start()
        threading.Thread(target=self._inference_loop, args=(gen,), daemon=True).start()
        return True, ''

    def stop(self):
        with self.state_lock:
            self.gen += 1
            self.running = False
            self.status = 'disconnected'
            self.next_retry_in_s = 0.0
            self.capture_fps = 0.0
            self.processing_fps = 0.0
        with self.frame_lock:
            self.latest_frame = None
            self.latest_detections = []

    def inject_synthetic_frame(self, img: np.ndarray):
        with self.frame_lock:
            self.latest_frame = img.copy()
            self.latest_frame_ts = time.time()
            h, w = img.shape[:2]
            self.resolution = f'{w}x{h}'
            self.frames_captured += 1

    def _capture_loop(self, gen: int):
        backoff = 2.0
        while True:
            with self.state_lock:
                if not self.running or self.gen != gen:
                    break
                mode = self.source_mode
                url = self.rtsp_url
                vpath = self.test_video_path

            if mode == 'synthetic':
                time.sleep(0.1)
                continue

            if mode == 'test_video':
                if not vpath or not os.path.exists(vpath):
                    with self.state_lock:
                        self.status = 'error'
                        self.last_error = 'Test video file not found'
                        self.running = False
                    break
                cap = cv2.VideoCapture(vpath)
                if not cap.isOpened():
                    with self.state_lock:
                        self.status = 'error'
                        self.last_error = 'Failed to open test video file'
                        self.running = False
                    break
                vid_fps = cap.get(cv2.CAP_PROP_FPS) or 15.0
                delay = max(0.03, min(0.1, 1.0 / vid_fps))
                while True:
                    with self.state_lock:
                        if not self.running or self.gen != gen:
                            break
                    ok, frame = cap.read()
                    if not ok:
                        cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                        continue
                    h, w = frame.shape[:2]
                    with self.frame_lock:
                        self.latest_frame = frame
                        self.latest_frame_ts = time.time()
                    with self.state_lock:
                        self.status = 'test_mode'
                        self.resolution = f'{w}x{h}'
                        self.capture_fps = round(1.0 / delay, 1)
                        self.frames_captured += 1
                    time.sleep(delay)
                cap.release()
                break

            # Real RTSP capture mode (8s timeout supports 2304x1296 H.265 keyframe startup)
            os.environ['OPENCV_FFMPEG_CAPTURE_OPTIONS'] = 'rtsp_transport;tcp|stimeout;8000000'
            with self.state_lock:
                self.status = 'connecting' if self.reconnect_attempts == 0 else 'reconnecting'

            cap = cv2.VideoCapture(url, cv2.CAP_FFMPEG)
            if not cap.isOpened():
                with self.state_lock:
                    self.reconnect_attempts += 1
                    self.status = 'reconnecting'
                    self.last_error = f'Unable to open RTSP stream ({mask_rtsp_url(url)})'
                    self.next_retry_in_s = backoff
                self._sleep_interruptible(gen, backoff)
                backoff = min(30.0, backoff * 2.0)
                continue

            backoff = 2.0
            fps_t0 = time.time()
            fps_frames = 0
            while True:
                with self.state_lock:
                    if not self.running or self.gen != gen:
                        break
                ok, frame = cap.read()
                now = time.time()
                if not ok or frame is None or frame.size == 0:
                    with self.state_lock:
                        self.last_error = 'Stream interrupted or returned empty frame; reconnecting...'
                        self.status = 'reconnecting'
                    break
                h, w = frame.shape[:2]
                with self.frame_lock:
                    self.latest_frame = frame
                    self.latest_frame_ts = now
                fps_frames += 1
                with self.state_lock:
                    self.status = 'connected'
                    self.last_error = ''
                    self.reconnect_attempts = 0
                    self.next_retry_in_s = 0.0
                    self.resolution = f'{w}x{h}'
                    self.frames_captured += 1
                    elapsed = now - fps_t0
                    if elapsed >= 1.0:
                        self.capture_fps = round(fps_frames / elapsed, 1)
                        fps_frames = 0
                        fps_t0 = now
            cap.release()
            with self.state_lock:
                if not self.running or self.gen != gen:
                    break
                self.reconnect_attempts += 1
                self.next_retry_in_s = backoff
            self._sleep_interruptible(gen, backoff)
            backoff = min(30.0, backoff * 2.0)

    def _sleep_interruptible(self, gen: int, seconds: float):
        end = time.time() + seconds
        while time.time() < end:
            with self.state_lock:
                if not self.running or self.gen != gen:
                    return
                self.next_retry_in_s = round(max(0.0, end - time.time()), 1)
            time.sleep(0.25)

    def _inference_loop(self, gen: int):
        last_proc_ts = 0.0
        proc_t0 = time.time()
        proc_count = 0

        while True:
            with self.state_lock:
                if not self.running or self.gen != gen:
                    break
                zone = self.zone
                is_test = self.is_test_session

            settings = self.get_settings()
            interval_s = max(0.15, float(settings.get('inference_interval_ms', 400)) / 1000.0)

            with self.frame_lock:
                frame = None if self.latest_frame is None else self.latest_frame.copy()
                frame_ts = self.latest_frame_ts

            now = time.time()
            # Skip stale or already-processed frames
            if frame is None or frame_ts <= last_proc_ts or (now - frame_ts) > 5.0:
                time.sleep(0.08)
                continue

            last_proc_ts = frame_ts
            t0 = time.time()

            # Detect on up to 1280px wide frame, then extract SFace features from full native frame
            fh, fw = frame.shape[:2]
            scale = 1.0
            proc_frame = frame
            if fw > 1280:
                scale = 1280.0 / fw
                proc_frame = cv2.resize(frame, (1280, int(fh * scale)))

            res = self.tracker.update(proc_frame, self.engine, settings, zone=zone, full_img=frame, det_scale=scale)
            lat_ms = round((time.time() - t0) * 1000.0, 1)

            with self.frame_lock:
                self.latest_detections = list(res['detections'])

            proc_count += 1
            with self.state_lock:
                self.latency_ms = lat_ms
                self.latest_lighting = res['lighting_status']
                self.latest_luma = res['luma']
                self.enhanced_active = res['enhanced_applied']
                self.frames_processed += 1
                elapsed = time.time() - proc_t0
                if elapsed >= 1.5:
                    self.processing_fps = round(proc_count / elapsed, 1)
                    proc_count = 0
                    proc_t0 = time.time()

            for ev in res['events']:
                ev['is_test'] = is_test
                self.dispatcher.enqueue(ev)

            sleep_rem = interval_s - (time.time() - t0)
            if sleep_rem > 0:
                time.sleep(sleep_rem)

    def get_annotated_jpeg(self, max_width: int = 720):
        with self.frame_lock:
            frame = None if self.latest_frame is None else self.latest_frame.copy()
            dets = list(self.latest_detections)
        if frame is None:
            return None

        fh, fw = frame.shape[:2]
        scale = 1.0
        if fw > max_width:
            scale = max_width / float(fw)
            frame = cv2.resize(frame, (max_width, int(fh * scale)))

        for d in dets:
            x, y, w, h = [int(v * scale) for v in d['bbox']]
            if d['matched']:
                color = (34, 197, 94)  # Emerald green
                label = f"{d['name'].split(' ')[0]} ({d['confidence']:.0f}%) [{d['track_id']}]"
            elif not d['usable']:
                color = (245, 158, 11)  # Amber
                issue = ','.join(d.get('issues') or []) or 'low_quality'
                label = f"{issue} [{d['track_id']}]"
            else:
                color = (239, 68, 68)  # Red
                label = f"UNKNOWN [{d['track_id']}]"

            cv2.rectangle(frame, (x, y), (x + w, y + h), color, 2)
            cv2.putText(frame, label, (x, max(18, y - 6)), cv2.FONT_HERSHEY_SIMPLEX, 0.5, color, 2)

        # Camera role watermark
        badge = f"{self.role.upper()} | {self.ip_address}"
        cv2.putText(frame, badge, (10, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 2)

        ok, jpg = cv2.imencode('.jpg', frame, [cv2.IMWRITE_JPEG_QUALITY, 74])
        return jpg.tobytes() if ok else None

    def get_enhance_preview(self):
        with self.frame_lock:
            frame = None if self.latest_frame is None else self.latest_frame.copy()
        if frame is None:
            return None
        settings = self.get_settings()
        fh, fw = frame.shape[:2]
        if fw > 640:
            frame = cv2.resize(frame, (640, int(fh * 640 / fw)))
        luma = compute_luma(frame)
        low_th = float(settings.get('low_light_luma_threshold', 55.0))
        lighting = classify_lighting(luma, low_th)
        enhanced, applied = enhance_low_light_frame(frame, min(luma, low_th - 1.0), low_th)

        _, orig_jpg = cv2.imencode('.jpg', frame, [cv2.IMWRITE_JPEG_QUALITY, 75])
        _, enh_jpg = cv2.imencode('.jpg', enhanced, [cv2.IMWRITE_JPEG_QUALITY, 75])
        return {
            'luma': round(luma, 1),
            'lighting_status': lighting,
            'would_auto_enhance': luma < low_th,
            'original_b64': base64.b64encode(orig_jpg.tobytes()).decode('ascii'),
            'enhanced_b64': base64.b64encode(enh_jpg.tobytes()).decode('ascii'),
        }

    def status_dict(self):
        with self.state_lock:
            now = time.time()
            stale = self.running and self.status == 'connected' and (now - self.latest_frame_ts > 5.0)
            return {
                'role': self.role,
                'name': self.name,
                'ip_address': self.ip_address,
                'masked_url': mask_rtsp_url(self.rtsp_url),
                'enabled': self.enabled,
                'running': self.running,
                'source_mode': self.source_mode,
                'status': 'stale' if stale else self.status,
                'stale_stream': stale,
                'last_error': mask_secrets(self.last_error),
                'reconnect_attempts': self.reconnect_attempts,
                'next_retry_in_s': self.next_retry_in_s,
                'resolution': self.resolution or '—',
                'fps': self.capture_fps,
                'processing_fps': self.processing_fps,
                'latency_ms': self.latency_ms,
                'last_frame_at': (
                    time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(self.latest_frame_ts))
                    if self.latest_frame_ts > 0
                    else None
                ),
                'lighting_status': self.latest_lighting,
                'mean_luma': self.latest_luma,
                'low_light_enhanced': self.enhanced_active,
                'faces_detected': len(self.latest_detections),
                'tracks': self.tracker.active_counts(),
                'frames_captured': self.frames_captured,
                'frames_processed': self.frames_processed,
                'is_test_session': self.is_test_session,
            }
