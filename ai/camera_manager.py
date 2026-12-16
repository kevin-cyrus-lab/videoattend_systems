import base64
from collections import deque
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
from diagnostics import check_ffmpeg_capabilities, probe_rtsp_handshake, validate_rtsp_url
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
    """Isolated ingestion + AI inference worker for any campus camera (entry, exit, classroom, corridor, etc.)."""

    def __init__(self, role: str, cfg: dict, engine: FaceEngine, settings_getter, dispatcher: EventDispatcher, camera_uid: str = None):
        self.camera_uid = camera_uid or cfg.get('camera_uid') or role
        self.role = cfg.get('role') or role
        self.name = cfg.get('name', f'{self.camera_uid.title()} Camera')
        self.ip_address = cfg.get('ip_address', '')
        self.management_ip = cfg.get('management_ip', '')
        self.subnet_mask = cfg.get('subnet_mask', '255.255.255.0')
        self.gateway = cfg.get('gateway', '')
        self.transport = cfg.get('transport', 'tcp')
        self.codec_preference = cfg.get('codec_preference', 'auto')
        self.connect_timeout_ms = int(cfg.get('connect_timeout_ms', 8000))
        self.read_timeout_ms = int(cfg.get('read_timeout_ms', 5000))
        self.rtsp_url = cfg.get('rtsp_url', '')
        self.substream_url = cfg.get('substream_url', '')
        self.enabled = bool(cfg.get('enabled', True))
        self.zone = None

        self.engine = engine
        self.get_settings = settings_getter
        self.dispatcher = dispatcher
        self.tracker = CameraTracker(self.role, camera_uid=self.camera_uid)

        self.state_lock = threading.RLock()
        self.frame_lock = threading.Lock()
        self._capture_thread = None
        self._inference_thread = None

        self.running = False
        self.gen = 0
        self.source_mode = 'rtsp'  # 'rtsp' | 'test_video' | 'synthetic'
        self.test_video_path = None

        self.status = 'disconnected'
        self.diagnostic_state = 'disconnected'
        self.last_error = ''
        self.reconnect_attempts = 0
        self.next_retry_in_s = 0.0
        self.codec_detected = ''

        self.latest_frame = None
        self.latest_frame_ts = 0.0
        self.latest_detections = []
        self.latest_lighting = 'normal'
        self.latest_luma = 0.0
        self.enhanced_active = False
        self.ring_buffer = deque(maxlen=45)
        self._last_ring_ts = 0.0

        self.resolution = ''
        self.capture_fps = 0.0
        self.processing_fps = 0.0
        self.latency_ms = 0.0
        self.frames_captured = 0
        self.frames_processed = 0
        self.is_test_session = False

    def configure(
        self,
        name: str = None,
        role: str = None,
        ip_address: str = None,
        rtsp_url: str = None,
        substream_url: str = None,
        enabled: bool = None,
        zone: dict = None,
        management_ip: str = None,
        subnet_mask: str = None,
        gateway: str = None,
        transport: str = None,
        codec_preference: str = None,
        connect_timeout_ms: int = None,
        read_timeout_ms: int = None,
    ):
        with self.state_lock:
            restart_needed = False
            if name is not None:
                self.name = name
            if role is not None and role != self.role:
                self.role = role
                self.tracker.camera_role = role
            if ip_address is not None:
                self.ip_address = ip_address
            if management_ip is not None:
                self.management_ip = management_ip
            if subnet_mask is not None:
                self.subnet_mask = subnet_mask
            if gateway is not None:
                self.gateway = gateway
            if transport in ('tcp', 'udp') and transport != self.transport:
                self.transport = transport
                restart_needed = True
            if codec_preference in ('auto', 'h264', 'h265'):
                self.codec_preference = codec_preference
            if connect_timeout_ms is not None:
                self.connect_timeout_ms = max(1000, min(30000, int(connect_timeout_ms)))
            if read_timeout_ms is not None:
                self.read_timeout_ms = max(1000, min(30000, int(read_timeout_ms)))
            if rtsp_url is not None and rtsp_url != self.rtsp_url:
                self.rtsp_url = rtsp_url
                restart_needed = True
            if substream_url is not None:
                self.substream_url = substream_url
            if enabled is not None:
                self.enabled = bool(enabled)
            if zone is not None:
                self.zone = zone
            was_running = self.running and self.source_mode == 'rtsp'
        if restart_needed and was_running:
            self.stop()
            self.start()

    def start(self, source_mode: str = 'rtsp', test_video_path: str = None, is_test_session: bool = False):
        with self.state_lock:
            if source_mode == 'rtsp':
                val = validate_rtsp_url(self.rtsp_url)
                if not val['valid']:
                    self.status = 'error'
                    self.diagnostic_state = 'rtsp_unavailable'
                    self.last_error = val['message']
                    return False, self.last_error

                ffmpeg_caps = check_ffmpeg_capabilities()
                if not ffmpeg_caps.get('opencv_ffmpeg_available'):
                    self.status = 'error'
                    self.diagnostic_state = 'decoder_unavailable'
                    self.last_error = 'OpenCV FFmpeg backend unavailable.'
                    return False, self.last_error

                if val['placeholder_credentials']:
                    probe = probe_rtsp_handshake(
                        val['host'], val['port'], val['path'], '', '',
                        timeout_s=max(1.5, min(5.0, self.connect_timeout_ms / 1000.0)),
                    )
                    if probe.get('rtsp_ok'):
                        self.rtsp_url = f"rtsp://{val['host']}:{val['port']}{val['path']}"
                        self.codec_detected = ','.join(probe.get('codecs', []))
                    elif probe.get('status_code') == 'auth_failed':
                        self.status = 'error'
                        self.diagnostic_state = 'authentication_failed'
                        self.last_error = 'RTSP authentication required (401). Configure camera username/password in Settings or .env.'
                        return False, self.last_error
                    else:
                        self.status = 'error'
                        self.diagnostic_state = 'network_unreachable' if not probe.get('tcp_ok') else 'rtsp_unavailable'
                        self.last_error = probe.get('detail') or 'Camera unreachable or credentials not configured.'
                        return False, self.last_error

            self.gen += 1
            gen = self.gen
            self.running = True
            self.source_mode = source_mode
            self.test_video_path = test_video_path
            self.is_test_session = is_test_session or (source_mode != 'rtsp')
            self.status = 'test_mode' if source_mode != 'rtsp' else 'connecting'
            self.diagnostic_state = self.status
            self.last_error = ''
            self.reconnect_attempts = 0
            self.next_retry_in_s = 0.0
            self.tracker.reset()

            # Join brief stale worker threads if still unwinding so duplicate threads cannot overlap
            old_cap = self._capture_thread
            old_inf = self._inference_thread

        if old_cap and old_cap.is_alive():
            old_cap.join(timeout=0.5)
        if old_inf and old_inf.is_alive():
            old_inf.join(timeout=0.5)

        with self.state_lock:
            if self.gen != gen:
                return True, ''
            self._capture_thread = threading.Thread(target=self._capture_loop, args=(gen,), daemon=True)
            self._inference_thread = threading.Thread(target=self._inference_loop, args=(gen,), daemon=True)
            self._capture_thread.start()
            self._inference_thread.start()
        return True, ''

    def stop(self):
        with self.state_lock:
            self.gen += 1
            self.running = False
            self.status = 'disconnected'
            self.diagnostic_state = 'disconnected'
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

    def _classify_open_failure(self, url: str):
        val = validate_rtsp_url(url)
        if not val['valid']:
            return 'rtsp_unavailable', val['message']
        probe = probe_rtsp_handshake(
            val['host'], val['port'], val['path'],
            '' if val['placeholder_credentials'] else val['username'],
            '' if val['placeholder_credentials'] else val['password'],
            timeout_s=2.5,
        )
        if not probe.get('tcp_ok'):
            return 'network_unreachable', probe.get('detail', 'Camera unreachable')
        code = probe.get('status_code', '')
        if code == 'auth_failed':
            return 'authentication_failed', probe.get('detail', 'RTSP 401 Unauthorized')
        if code in ('stream_not_found', 'server_busy', 'connection_reset', 'rtsp_transport_error'):
            return 'rtsp_unavailable', probe.get('detail', 'RTSP error')
        if probe.get('codecs'):
            self.codec_detected = ','.join(probe['codecs'])
        return 'decoder_unavailable', (
            f'RTSP DESCRIBE OK ({self.codec_detected or "unknown"}), but FFmpeg/OpenCV failed SETUP/open '
            f'(camera may have reached concurrent client limit [503] or codec {self.codec_detected or "stream"} failed).'
        )

    def _open_rtsp_capture(self, url: str):
        tr = self.transport if self.transport in ('tcp', 'udp') else 'tcp'
        connect_us = max(1000000, int(self.connect_timeout_ms) * 1000)
        os.environ['OPENCV_FFMPEG_CAPTURE_OPTIONS'] = f'rtsp_transport;{tr}|stimeout;{connect_us}'
        cap = cv2.VideoCapture(url, cv2.CAP_FFMPEG)
        if hasattr(cv2, 'CAP_PROP_OPEN_TIMEOUT_MSEC'):
            cap.set(cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, int(self.connect_timeout_ms))
        if hasattr(cv2, 'CAP_PROP_READ_TIMEOUT_MSEC'):
            cap.set(cv2.CAP_PROP_READ_TIMEOUT_MSEC, int(self.read_timeout_ms))
        return cap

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
                        self.diagnostic_state = 'rtsp_unavailable'
                        self.last_error = 'Test video file not found'
                        self.running = False
                    break
                cap = cv2.VideoCapture(vpath)
                try:
                    if not cap.isOpened():
                        with self.state_lock:
                            self.status = 'error'
                            self.diagnostic_state = 'decoder_unavailable'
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
                            self.diagnostic_state = 'test_mode'
                            self.resolution = f'{w}x{h}'
                            self.capture_fps = round(1.0 / delay, 1)
                            self.frames_captured += 1
                        time.sleep(delay)
                finally:
                    cap.release()
                break

            with self.state_lock:
                self.status = 'connecting' if self.reconnect_attempts == 0 else 'reconnecting'
                self.diagnostic_state = self.status

            cap = None
            try:
                cap = self._open_rtsp_capture(url)
                if not cap.isOpened():
                    diag_state, diag_err = self._classify_open_failure(url)
                    with self.state_lock:
                        self.reconnect_attempts += 1
                        self.status = 'reconnecting'
                        self.diagnostic_state = diag_state
                        self.last_error = mask_secrets(diag_err)
                        self.next_retry_in_s = backoff
                    self._sleep_interruptible(gen, backoff)
                    backoff = min(30.0, backoff * 2.0)
                    continue

                backoff = 2.0
                fps_t0 = time.time()
                fps_frames = 0
                got_first_frame = False
                while True:
                    with self.state_lock:
                        if not self.running or self.gen != gen:
                            break
                    ok, frame = cap.read()
                    now = time.time()
                    if not ok or frame is None or frame.size == 0:
                        with self.state_lock:
                            self.diagnostic_state = 'no_frames_received' if not got_first_frame else 'stream_unstable'
                            self.last_error = (
                                'Connected to RTSP stream, but no frames decoded within read timeout.'
                                if not got_first_frame
                                else 'Stream interrupted or returned empty frame; reconnecting...'
                            )
                            self.status = 'reconnecting'
                        break
                    got_first_frame = True
                    h, w = frame.shape[:2]
                    with self.frame_lock:
                        self.latest_frame = frame
                        self.latest_frame_ts = now
                        if (now - self._last_ring_ts) >= 0.25:
                            self._last_ring_ts = now
                            rh, rw = frame.shape[:2]
                            snap = cv2.resize(frame, (640, max(1, int(rh * 640 / rw)))) if rw > 640 else frame
                            ok_r, r_jpg = cv2.imencode('.jpg', snap, [int(cv2.IMWRITE_JPEG_QUALITY), 68])
                            if ok_r:
                                self.ring_buffer.append((now, r_jpg.tobytes()))
                    fps_frames += 1
                    with self.state_lock:
                        self.status = 'connected'
                        self.diagnostic_state = 'connected'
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
            finally:
                if cap is not None:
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
            interval_s = max(0.15, float(settings.get('inference_interval_ms', 250)) / 1000.0)
            stale_limit = float(settings.get('rtsp_stale_frame_seconds', 5.0))

            with self.frame_lock:
                frame = None if self.latest_frame is None else self.latest_frame.copy()
                frame_ts = self.latest_frame_ts

            now = time.time()
            if frame is None or frame_ts <= last_proc_ts or (now - frame_ts) > stale_limit:
                time.sleep(0.08)
                continue

            last_proc_ts = frame_ts
            t0 = time.time()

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
                color = (34, 197, 94)
                label = f"{d['name'].split(' ')[0]} ({d['confidence']:.0f}%) [{d['track_id']}]"
            elif not d['usable']:
                color = (245, 158, 11)
                issue = ','.join(d.get('issues') or []) or 'low_quality'
                label = f"{issue} [{d['track_id']}]"
            else:
                color = (239, 68, 68)
                label = f"UNKNOWN [{d['track_id']}]"

            cv2.rectangle(frame, (x, y), (x + w, y + h), color, 2)
            cv2.putText(frame, label, (x, max(18, y - 6)), cv2.FONT_HERSHEY_SIMPLEX, 0.5, color, 2)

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
        enhanced, _ = enhance_low_light_frame(frame, min(luma, low_th - 1.0), low_th)

        _, orig_jpg = cv2.imencode('.jpg', frame, [cv2.IMWRITE_JPEG_QUALITY, 75])
        _, enh_jpg = cv2.imencode('.jpg', enhanced, [cv2.IMWRITE_JPEG_QUALITY, 75])
        return {
            'luma': round(luma, 1),
            'lighting_status': lighting,
            'would_auto_enhance': luma < low_th,
            'original_b64': base64.b64encode(orig_jpg.tobytes()).decode('ascii'),
            'enhanced_b64': base64.b64encode(enh_jpg.tobytes()).decode('ascii'),
        }

    def save_clip(self, mp4_path: str, thumb_path: str = None):
        """Write buffered frames from the circular ring buffer into an MP4 clip + optional thumbnail."""
        with self.frame_lock:
            samples = list(self.ring_buffer)
            fallback = None if self.latest_frame is None else self.latest_frame.copy()

        frames = []
        for _, jpg_bytes in samples:
            img = cv2.imdecode(np.frombuffer(jpg_bytes, np.uint8), cv2.IMREAD_COLOR)
            if img is not None:
                frames.append(img)

        if not frames and fallback is not None:
            fh, fw = fallback.shape[:2]
            if fw > 640:
                fallback = cv2.resize(fallback, (640, max(1, int(fh * 640 / fw))))
            frames = [fallback]

        if not frames:
            return {'ok': False, 'error': 'No buffered frames available to generate evidence clip'}

        if thumb_path:
            cv2.imwrite(thumb_path, frames[-1])

        h, w = frames[0].shape[:2]
        fourcc = cv2.VideoWriter_fourcc(*'mp4v')
        writer = cv2.VideoWriter(mp4_path, fourcc, 4.0, (w, h))
        if not writer.isOpened():
            return {'ok': False, 'error': 'OpenCV VideoWriter failed to initialize mp4v encoder'}
        try:
            for f in frames:
                if f.shape[1] != w or f.shape[0] != h:
                    f = cv2.resize(f, (w, h))
                writer.write(f)
        finally:
            writer.release()

        duration = round(len(frames) / 4.0, 1)
        size_bytes = os.path.getsize(mp4_path) if os.path.exists(mp4_path) else 0
        return {'ok': True, 'duration_sec': duration, 'frames': len(frames), 'file_size_bytes': size_bytes}

    def status_dict(self):
        with self.state_lock:
            now = time.time()
            stale_limit = float(self.get_settings().get('rtsp_stale_frame_seconds', 5.0))
            stale = self.running and self.status == 'connected' and (now - self.latest_frame_ts > stale_limit)
            freshness_ms = round((now - self.latest_frame_ts) * 1000.0, 1) if self.latest_frame_ts > 0 else None
            effective_status = 'stream_unstable' if stale else self.status
            return {
                'camera_uid': self.camera_uid,
                'role': self.role,
                'name': self.name,
                'ip_address': self.ip_address,
                'management_ip': self.management_ip,
                'subnet_mask': self.subnet_mask,
                'gateway': self.gateway,
                'transport': self.transport,
                'codec_preference': self.codec_preference,
                'codec_detected': self.codec_detected,
                'connect_timeout_ms': self.connect_timeout_ms,
                'read_timeout_ms': self.read_timeout_ms,
                'masked_url': mask_rtsp_url(self.rtsp_url),
                'enabled': self.enabled,
                'running': self.running,
                'source_mode': self.source_mode,
                'status': effective_status,
                'diagnostic_state': 'stream_unstable' if stale else self.diagnostic_state,
                'stale_stream': stale,
                'frame_freshness_ms': freshness_ms,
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
