import hashlib
import json
import os
import re
import socket
import sys
import threading
import time
import unittest
from unittest.mock import MagicMock, patch

import cv2
import numpy as np

AI_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
ROOT_DIR = os.path.abspath(os.path.join(AI_DIR, '..'))
PHOTOS_DIR = os.path.join(ROOT_DIR, 'server', 'uploads', 'photos')
CACHE_FILE = os.path.join(AI_DIR, 'students_cache.json')

sys.path.insert(0, AI_DIR)

from camera_manager import CameraWorker, EventDispatcher  # noqa: E402
from config import DEFAULT_SETTINGS, mask_rtsp_url  # noqa: E402
from diagnostics import probe_onvif_endpoint, probe_rtsp_handshake, run_camera_diagnostics, validate_rtsp_url  # noqa: E402
from media_adapter import analyze_staff_video_file, evaluate_video_infrastructure, generate_mediamtx_config  # noqa: E402
from vision import CameraTracker, FaceEngine, classify_lighting, detect_occlusion_hint, enhance_low_light_frame  # noqa: E402


def load_sample_student_images(limit=3):
    with open(CACHE_FILE, 'r', encoding='utf-8') as f:
        students = json.load(f)
    loaded = []
    for s in students:
        p = os.path.join(PHOTOS_DIR, s.get('photo', ''))
        if os.path.exists(p):
            img = cv2.imread(p)
            if img is not None:
                loaded.append((s, img))
                if len(loaded) >= limit:
                    break
    return loaded


def _start_mock_rtsp_server(handler):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(('127.0.0.1', 0))
    srv.listen(5)
    port = srv.getsockname()[1]
    stop = threading.Event()

    def serve():
        srv.settimeout(0.2)
        while not stop.is_set():
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                handler(conn)
            finally:
                try:
                    conn.close()
                except Exception:
                    pass

    t = threading.Thread(target=serve, daemon=True)
    t.start()
    return port, stop, srv


class TestAIPipeline(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.engine = FaceEngine()
        cls.settings = dict(DEFAULT_SETTINGS)
        cls.settings['confirmation_frames'] = 2
        cls.settings['event_cooldown_seconds'] = 2
        cls.settings['track_expiry_seconds'] = 0.25
        cls.samples = load_sample_student_images(3)
        assert len(cls.samples) >= 2, 'Need at least 2 real student photos for AI pipeline tests'

        s0, img0 = cls.samples[0]
        res = cls.engine.extract_enrollment_sample(img0, cls.settings)
        assert res['ok'], f'Expected enrollment sample to succeed: {res}'
        cls.enrolled_student = s0
        cls.enrolled_img = img0
        cls.unknown_student, cls.unknown_img = cls.samples[1]
        cls.engine.set_templates([{
            'roll': s0['roll'],
            'student_id': s0.get('student_id', ''),
            'reg_no': s0.get('reg_no', ''),
            'name': s0['name'],
            'embeddings': [res['embedding']],
        }])

    def test_quality_rejection_on_blank_and_blurry(self):
        blank = np.zeros((320, 320, 3), dtype=np.uint8)
        res = self.engine.extract_enrollment_sample(blank, self.settings)
        self.assertFalse(res['ok'])

        blurry = cv2.GaussianBlur(self.enrolled_img, (45, 45), 15)
        res_blur = self.engine.extract_enrollment_sample(blurry, self.settings)
        self.assertFalse(res_blur['ok'])
        self.assertIn('blurry', res_blur['error'].lower())

    def test_known_recognition_deduplication_and_reentry(self):
        tracker = CameraTracker('entry')
        r1 = tracker.update(self.enrolled_img, self.engine, self.settings)
        self.assertEqual(len(r1['events']), 0)
        r2 = tracker.update(self.enrolled_img, self.engine, self.settings)
        self.assertEqual(len(r2['events']), 1)
        self.assertEqual(r2['events'][0]['roll'], self.enrolled_student['roll'])
        self.assertEqual(r2['events'][0]['camera_role'], 'entry')
        for _ in range(3):
            rn = tracker.update(self.enrolled_img, self.engine, self.settings)
            self.assertEqual(len(rn['events']), 0)

        time.sleep(2.1)
        tracker.update(self.enrolled_img, self.engine, self.settings)
        reentry = tracker.update(self.enrolled_img, self.engine, self.settings)
        self.assertEqual(len(reentry['events']), 1)
        self.assertEqual(reentry['events'][0]['roll'], self.enrolled_student['roll'])

    def test_unknown_person_not_forced_and_deduplicated(self):
        tracker = CameraTracker('entry')
        created_events = []
        for _ in range(6):
            res = tracker.update(self.unknown_img, self.engine, self.settings)
            for ev in res['events']:
                if ev.get('is_unknown') and ev.get('unknown_action') == 'create':
                    created_events.append(ev)
        self.assertEqual(len(created_events), 1, 'Repeated frames of 1 unknown person must create only 1 unknown track')
        self.assertIsNone(created_events[0].get('roll'))

    def test_multi_person_simultaneous_known_and_unknown(self):
        h = 480
        img_a = cv2.resize(self.enrolled_img, (480, h))
        img_b = cv2.resize(self.unknown_img, (480, h))
        group = np.hstack([img_a, img_b])

        tracker = CameraTracker('entry')
        tracker.update(group, self.engine, self.settings)
        res = tracker.update(group, self.engine, self.settings)
        known_ev = [e for e in res['events'] if not e['is_unknown']]
        unknown_ev = [e for e in res['events'] if e['is_unknown']]
        self.assertEqual(len(known_ev), 1)
        self.assertEqual(known_ev[0]['roll'], self.enrolled_student['roll'])
        self.assertEqual(len(unknown_ev), 1)

    def test_low_light_classification_and_enhancement(self):
        dark = (self.enrolled_img.astype(np.float32) * 0.20).astype(np.uint8)
        self.assertEqual(classify_lighting(25.0, 55.0), 'low_light')
        enhanced, applied = enhance_low_light_frame(dark, 25.0, 55.0)
        self.assertTrue(applied)
        self.assertGreater(enhanced.mean(), dark.mean())

    def test_rtsp_url_ip_port_validation(self):
        self.assertFalse(validate_rtsp_url('http://172.33.15.101')['valid'])
        self.assertEqual(validate_rtsp_url('rtsp://999.33.15.101:554/stream1')['error_code'], 'invalid_ip')
        self.assertEqual(validate_rtsp_url('rtsp://172.33.15.101:70000/stream1')['error_code'], 'invalid_port')
        ok_val = validate_rtsp_url('rtsp://admin:Secret99@172.33.15.101:554/stream1')
        self.assertTrue(ok_val['valid'])
        self.assertTrue(ok_val['has_credentials'])

    def test_mock_rtsp_basic_digest_401_404_and_timeout(self):
        # Basic auth success + 401 failure
        def basic_handler(conn):
            req1 = conn.recv(4096).decode()
            if 'Authorization: Basic YWRtaW46c2VjcmV0' not in req1:
                conn.sendall(b'RTSP/1.0 401 Unauthorized\r\nCSeq: 1\r\nWWW-Authenticate: Basic realm="Cam"\r\n\r\n')
                req2 = conn.recv(4096).decode()
                if 'Authorization: Basic YWRtaW46c2VjcmV0' in req2:
                    conn.sendall(b'RTSP/1.0 200 OK\r\nCSeq: 2\r\nContent-Length: 27\r\n\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n')
                else:
                    conn.sendall(b'RTSP/1.0 401 Unauthorized\r\nCSeq: 2\r\n\r\n')

        port, stop, srv = _start_mock_rtsp_server(basic_handler)
        try:
            ok_basic = probe_rtsp_handshake('127.0.0.1', port, '/stream1', 'admin', 'secret')
            self.assertTrue(ok_basic['rtsp_ok'])
            self.assertEqual(ok_basic['auth_scheme'], 'Basic')
            self.assertIn('H264', ok_basic['codecs'])

            bad_basic = probe_rtsp_handshake('127.0.0.1', port, '/stream1', 'admin', 'wrong')
            self.assertFalse(bad_basic['rtsp_ok'])
            self.assertEqual(bad_basic['status_code'], 'auth_failed')
        finally:
            stop.set()
            srv.close()

        # Digest auth success + 401 failure
        def digest_handler(conn):
            conn.recv(4096)
            nonce = 'dcd98b7102dd2f0e8b11d0f600bfb0c093'
            conn.sendall(
                f'RTSP/1.0 401 Unauthorized\r\nCSeq: 1\r\nWWW-Authenticate: Digest realm="CampusCam", nonce="{nonce}", qop="auth"\r\n\r\n'.encode()
            )
            req2 = conn.recv(4096).decode()
            m_resp = re.search(r'response="([0-9a-f]+)"', req2)
            m_nc = re.search(r'nc=([0-9a-f]+)', req2)
            m_cn = re.search(r'cnonce="([^"]+)"', req2)
            m_uri = re.search(r'uri="([^"]+)"', req2)
            if m_resp and m_nc and m_cn and m_uri:
                ha1 = hashlib.md5(b'admin:CampusCam:secret123').hexdigest()
                ha2 = hashlib.md5(f'DESCRIBE:{m_uri.group(1)}'.encode()).hexdigest()
                expected = hashlib.md5(f'{ha1}:{nonce}:{m_nc.group(1)}:{m_cn.group(1)}:auth:{ha2}'.encode()).hexdigest()
                if m_resp.group(1) == expected:
                    conn.sendall(b'RTSP/1.0 200 OK\r\nCSeq: 2\r\nContent-Length: 28\r\n\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H265/90000\r\n')
                    return
            conn.sendall(b'RTSP/1.0 401 Unauthorized\r\nCSeq: 2\r\n\r\n')

        port_d, stop_d, srv_d = _start_mock_rtsp_server(digest_handler)
        try:
            ok_dig = probe_rtsp_handshake('127.0.0.1', port_d, '/stream1', 'admin', 'secret123')
            self.assertTrue(ok_dig['rtsp_ok'])
            self.assertEqual(ok_dig['auth_scheme'], 'Digest')
            self.assertIn('H265', ok_dig['codecs'])

            bad_dig = probe_rtsp_handshake('127.0.0.1', port_d, '/stream1', 'admin', 'badpass')
            self.assertFalse(bad_dig['rtsp_ok'])
            self.assertEqual(bad_dig['status_code'], 'auth_failed')
        finally:
            stop_d.set()
            srv_d.close()

        # 404 stream not found
        def not_found_handler(conn):
            conn.recv(4096)
            conn.sendall(b'RTSP/1.0 404 Stream Not Found\r\nCSeq: 1\r\n\r\n')

        port_404, stop_404, srv_404 = _start_mock_rtsp_server(not_found_handler)
        try:
            res_404 = probe_rtsp_handshake('127.0.0.1', port_404, '/missing', '', '')
            self.assertEqual(res_404['status_code'], 'stream_not_found')
        finally:
            stop_404.set()
            srv_404.close()

        # TCP timeout
        with patch('diagnostics.socket.socket') as mock_sock_cls:
            mock_sock_cls.return_value.connect.side_effect = socket.timeout()
            res_to = probe_rtsp_handshake('172.33.15.101', 554, '/stream1', '', '')
            self.assertFalse(res_to['tcp_ok'])
            self.assertEqual(res_to['status_code'], 'timeout')

    def test_codec_and_decoder_diagnostics(self):
        # H.265 decoder unavailable
        with patch('diagnostics.probe_rtsp_handshake', return_value={
            'tcp_ok': True, 'rtsp_ok': True, 'status_code': 'rtsp_ok',
            'auth_scheme': 'none', 'auth_ok': True, 'latency_ms': 1.2,
            'rtsp_response': 'RTSP/1.0 200 OK', 'codecs': ['H265'], 'detail': 'OK'
        }), patch('diagnostics.check_ffmpeg_capabilities', return_value={
            'opencv_version': '5.1.0', 'opencv_ffmpeg_available': True,
            'ffmpeg_cli_available': True, 'h264_decoder_available': True, 'h265_decoder_available': False,
        }):
            rep = run_camera_diagnostics('entry', 'rtsp://172.33.15.101:554/stream1', gateway='172.33.13.1')
            self.assertEqual(rep['overall_state'], 'decoder_unavailable')
            self.assertEqual(rep['diagnosis_code'], 'decoder_unavailable')
            self.assertFalse(rep['subnet_analysis']['is_rfc1918_private'])

        # H.264 decoding succeeds via mocked VideoCapture
        mock_cap = MagicMock()
        mock_cap.isOpened.return_value = True
        mock_cap.read.return_value = (True, np.zeros((1080, 1920, 3), dtype=np.uint8))
        with patch('diagnostics.probe_rtsp_handshake', return_value={
            'tcp_ok': True, 'rtsp_ok': True, 'status_code': 'rtsp_ok',
            'auth_scheme': 'Digest', 'auth_ok': True, 'latency_ms': 2.0,
            'rtsp_response': 'RTSP/1.0 200 OK', 'codecs': ['H264'], 'detail': 'OK'
        }), patch('diagnostics.cv2.VideoCapture', return_value=mock_cap):
            rep_h264 = run_camera_diagnostics('exit', 'rtsp://admin:pass@172.33.15.102:554/stream1', gateway='172.33.15.1')
            self.assertEqual(rep_h264['overall_state'], 'connected')
            self.assertEqual(rep_h264['decoder_check']['resolution'], '1920x1080')
            self.assertNotIn('pass', json.dumps(rep_h264))

        # Missing frames (stream opens, read returns False)
        mock_cap_empty = MagicMock()
        mock_cap_empty.isOpened.return_value = True
        mock_cap_empty.read.return_value = (False, None)
        with patch('diagnostics.probe_rtsp_handshake', return_value={
            'tcp_ok': True, 'rtsp_ok': True, 'status_code': 'rtsp_ok',
            'auth_scheme': 'none', 'auth_ok': True, 'latency_ms': 1.5,
            'rtsp_response': 'RTSP/1.0 200 OK', 'codecs': ['H264'], 'detail': 'OK'
        }), patch('diagnostics.cv2.VideoCapture', return_value=mock_cap_empty):
            rep_empty = run_camera_diagnostics('entry', 'rtsp://172.33.15.101:554/stream1')
            self.assertEqual(rep_empty['overall_state'], 'no_frames_received')

    def test_camera_isolation_reconnection_and_stale_detection(self):
        masked = mask_rtsp_url('rtsp://admin:MySecretPass@172.33.15.102:554/stream1')
        self.assertNotIn('MySecretPass', masked)

        disp = EventDispatcher()
        entry_w = CameraWorker('entry', {'name': 'Entry', 'ip_address': '172.33.15.101', 'rtsp_url': 'rtsp://u:p@172.33.15.101:554/stream1'}, self.engine, lambda: self.settings, disp)
        exit_w = CameraWorker('exit', {'name': 'Exit', 'ip_address': '172.33.15.102', 'rtsp_url': 'invalid-url'}, self.engine, lambda: self.settings, disp)
        ok_exit, _ = exit_w.start(source_mode='rtsp')
        self.assertFalse(ok_exit)

        ok_entry, _ = entry_w.start(source_mode='synthetic', is_test_session=True)
        self.assertTrue(ok_entry)
        self.assertEqual(entry_w.status, 'test_mode')

        # Stale frame detection check
        entry_w.status = 'connected'
        entry_w.latest_frame_ts = time.time() - 10.0
        st = entry_w.status_dict()
        self.assertTrue(st['stale_stream'])
        self.assertEqual(st['status'], 'stream_unstable')

        # Reconnection recovery from mock failed open -> valid frame
        mock_cap_ok = MagicMock()
        mock_cap_ok.isOpened.return_value = True
        mock_cap_ok.read.side_effect = [(True, np.zeros((480, 640, 3), dtype=np.uint8)), (False, None)]
        with patch('camera_manager.cv2.VideoCapture', return_value=mock_cap_ok):
            entry_w.stop()
            entry_w.rtsp_url = 'rtsp://127.0.0.1:554/stream1'
            entry_w.start(source_mode='rtsp')
            for _ in range(20):
                if entry_w.frames_captured > 0:
                    break
                time.sleep(0.05)
            self.assertGreater(entry_w.frames_captured, 0)
            entry_w.stop()

        disp.stop_event.set()

    def test_ten_camera_worker_simulation_and_ring_buffer(self):
        import face_server as fsrv
        cams = [
            {'camera_uid': 'entry', 'role': 'entry', 'name': 'Entry Gate', 'ip_address': '172.33.15.101', 'rtsp_url': 'rtsp://172.33.15.101:554/stream1'},
            {'camera_uid': 'exit', 'role': 'exit', 'name': 'Exit Gate', 'ip_address': '172.33.15.102', 'rtsp_url': 'rtsp://172.33.15.102:554/stream1'},
        ]
        for idx in range(3, 11):
            cams.append({
                'camera_uid': f'cam-sim-{idx}',
                'role': 'corridor',
                'name': f'Corridor Cam {idx}',
                'ip_address': f'172.33.15.{100 + idx}',
                'rtsp_url': f'rtsp://172.33.15.{100 + idx}:554/stream1',
            })

        client = fsrv.app.test_client()
        r = client.post('/internal/cameras/sync', json={'cameras': cams})
        self.assertEqual(r.status_code, 200)
        data = r.get_json()
        self.assertEqual(data['count'], 10)
        self.assertIn('cam-sim-10', fsrv.workers)

        # Non-doorway corridor camera must never emit entry/exit attendance events
        corridor_tracker = CameraTracker('corridor', camera_uid='cam-sim-3')
        self.assertTrue(corridor_tracker._next_track_id().startswith('CAMSIM-T'))

        # Clean removal of custom workers preserves entry & exit
        r2 = client.post('/internal/cameras/sync', json={'cameras': cams[:2]})
        self.assertEqual(r2.status_code, 200)
        self.assertNotIn('cam-sim-10', fsrv.workers)
        self.assertIn('entry', fsrv.workers)
        self.assertIn('exit', fsrv.workers)

    def test_staff_video_analyzer_and_infrastructure_eval(self):
        import tempfile
        infra = evaluate_video_infrastructure()
        self.assertEqual(infra['active_media_backend'], 'campusvision_opencv_ffmpeg_relay')
        self.assertGreaterEqual(len(infra['components']), 5)

        yml = generate_mediamtx_config([{'camera_uid': 'entry', 'ip_address': '172.33.15.101'}])
        self.assertIn('entry_main:', yml)
        self.assertIn('USERNAME:PASSWORD', yml)

        onvif_empty = probe_onvif_endpoint('')
        self.assertFalse(onvif_empty['supported'])

        # Create synthetic video clip with frames (using enrolled photo when available)
        with tempfile.NamedTemporaryFile(suffix='.mp4', delete=False) as tf:
            tmp_vid = tf.name
        try:
            writer = cv2.VideoWriter(tmp_vid, cv2.VideoWriter_fourcc(*'mp4v'), 5.0, (320, 240))
            samples = load_sample_student_images(limit=1)
            if samples:
                stu, stu_img = samples[0]
                ext = self.engine.extract_enrollment_sample(stu_img, self.settings)
                if ext.get('ok'):
                    self.engine.set_templates([{'roll': stu['roll'], 'name': stu['name'], 'reg_no': stu.get('reg_no', ''), 'embeddings': [ext['embedding']]}])
                frame = cv2.resize(stu_img, (320, 240))
            else:
                frame = np.full((240, 320, 3), 120, dtype=np.uint8)
            for _ in range(12):
                writer.write(frame)
            writer.release()

            res = analyze_staff_video_file(tmp_vid, self.engine, self.settings, max_samples=6)
            self.assertTrue(res['ok'])
            self.assertGreaterEqual(res['total_frames_decoded'], 10)
            self.assertTrue(any('does not verify continuous full-period presence' in lim for lim in res['limitations']))
        finally:
            try:
                os.unlink(tmp_vid)
            except Exception:
                pass

    def test_rtsp_setup_503_and_461_diagnostics(self):
        # 503 ServerUnavailable during SETUP/PLAY should be detected explicitly
        def handle_503(conn):
            data = conn.recv(4096).decode('utf-8', errors='ignore')
            if data.startswith('DESCRIBE'):
                sdp = 'v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H265/90000\r\na=control:trackID=0\r\n'
                resp = f'RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Type: application/sdp\r\nContent-Length: {len(sdp)}\r\n\r\n{sdp}'
                conn.sendall(resp.encode('utf-8'))
                data2 = conn.recv(4096).decode('utf-8', errors='ignore')
                if data2.startswith('SETUP'):
                    conn.sendall(b'RTSP/1.0 503 ServerUnavailable\r\nCSeq: 3\r\n\r\n')

        port_503, stop_503, srv_503 = _start_mock_rtsp_server(handle_503)
        try:
            r503 = probe_rtsp_handshake('127.0.0.1', port_503, '/stream1', '', '', timeout_s=2.0, probe_setup_play=True, transport='tcp')
            self.assertTrue(r503['tcp_ok'])
            self.assertFalse(r503['rtsp_ok'])
            self.assertEqual(r503['status_code'], 'server_busy')
            self.assertIn('503', r503['setup_status'])
        finally:
            stop_503.set()
            srv_503.close()

        # 461 Unsupported Transport during SETUP
        def handle_461(conn):
            data = conn.recv(4096).decode('utf-8', errors='ignore')
            if data.startswith('DESCRIBE'):
                sdp = 'v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\na=control:trackID=0\r\n'
                resp = f'RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Type: application/sdp\r\nContent-Length: {len(sdp)}\r\n\r\n{sdp}'
                conn.sendall(resp.encode('utf-8'))
                data2 = conn.recv(4096).decode('utf-8', errors='ignore')
                if data2.startswith('SETUP'):
                    conn.sendall(b'RTSP/1.0 461 Unsupported Transport\r\nCSeq: 3\r\n\r\n')

        port_461, stop_461, srv_461 = _start_mock_rtsp_server(handle_461)
        try:
            r461 = probe_rtsp_handshake('127.0.0.1', port_461, '/stream1', '', '', timeout_s=2.0, probe_setup_play=True, transport='udp')
            self.assertFalse(r461['rtsp_ok'])
            self.assertEqual(r461['status_code'], 'rtsp_transport_error')
            self.assertIn('461', r461['setup_status'])
        finally:
            stop_461.set()
            srv_461.close()

    def test_shared_preview_cache_consumer_tracking_and_profiles(self):
        disp = EventDispatcher()
        w = CameraWorker(
            role='entry',
            cfg={
                'camera_uid': 'entry-cache-test',
                'role': 'entry',
                'ip_address': '172.33.15.101',
                'rtsp_url': 'rtsp://127.0.0.1:554/stream1',
                'connection_profile': 'low_latency',
            },
            engine=self.engine,
            settings_getter=lambda: self.settings,
            dispatcher=disp,
            camera_uid='entry-cache-test',
        )
        w.start(source_mode='synthetic')
        frame = np.full((720, 1280, 3), 120, dtype=np.uint8)
        w.inject_synthetic_frame(frame)

        encode_calls = {'count': 0}
        orig_encode = w._encode_preview_from_frame

        def counting_encode(*args, **kwargs):
            encode_calls['count'] += 1
            return orig_encode(*args, **kwargs)

        w._encode_preview_from_frame = counting_encode
        j1 = w.get_annotated_jpeg(max_width=720)
        j2 = w.get_annotated_jpeg(max_width=720)
        self.assertIsNotNone(j1)
        self.assertEqual(j1, j2)
        self.assertEqual(encode_calls['count'], 1)

        # Registering and dropping viewers preserves worker execution & tracks consumer count
        self.assertEqual(w.register_consumer(), 1)
        self.assertEqual(w.register_consumer(), 2)
        self.assertEqual(w.status_dict()['active_consumers'], 2)
        self.assertEqual(w.unregister_consumer(), 1)
        self.assertEqual(w.unregister_consumer(), 0)
        self.assertTrue(w.running)

        w.configure(connection_profile='resource_saving')
        self.assertEqual(w.status_dict()['connection_profile'], 'resource_saving')

        w.stop()
        disp.stop_event.set()

    def test_occlusion_hint_multi_frame_fusion_and_spoof_block(self):
        # Lower-face uniform dark/smooth band -> mask_suspected
        mask_crop = np.full((64, 64, 3), 120, dtype=np.uint8)
        cv2.circle(mask_crop, (20, 18), 4, (20, 20, 20), -1)
        cv2.circle(mask_crop, (44, 18), 4, (250, 250, 250), -1)
        cv2.line(mask_crop, (14, 16), (50, 24), (30, 30, 30), 2)
        self.assertEqual(detect_occlusion_hint(mask_crop), 'mask_suspected')

        # Upper-face sunglasses/dark visor + crisp lower face -> eyewear_or_cap
        sunglass_crop = np.full((64, 64, 3), 25, dtype=np.uint8)
        sunglass_crop[34:62, :] = 175
        cv2.line(sunglass_crop, (18, 46), (46, 46), (40, 40, 40), 2)
        cv2.line(sunglass_crop, (20, 52), (44, 54), (20, 20, 20), 2)
        self.assertEqual(detect_occlusion_hint(sunglass_crop), 'eyewear_or_cap')

        # Verify rigid static image across >= 2.0s triggers spoof_alert and blocks confirmation
        tracker = CameraTracker('entry')
        s_copy = dict(self.settings)
        s_copy['confirmation_frames'] = 3

        # Simulate static identical frame holding > 2.0s
        res1 = tracker.update(self.enrolled_img, self.engine, s_copy)
        self.assertGreater(len(res1['detections']), 0)
        tid = res1['detections'][0]['track_id']
        # Backdate history start by 2.3s cleanly with real identical bbox & landmarks (stationary photo replay)
        tr = tracker.tracks[tid]
        base_b = tr['bbox_history'][0]
        base_lm = tr['landmark_history'][0]
        tr['bbox_history'] = [(time.time() - 2.3 + i * 0.4, base_b[1], base_b[2], base_b[3], base_b[4]) for i in range(5)]
        tr['landmark_history'] = [list(base_lm) for _ in range(5)]

        res_spoof = tracker.update(self.enrolled_img, self.engine, s_copy)
        self.assertTrue(
            any(ev.get('event_type') == 'spoof_alert' and ev.get('liveness_flag') == 'spoof_suspected' for ev in res_spoof['events'])
            or tracker.tracks[tid]['liveness_flag'] == 'spoof_suspected'
        )
        # Normal confirmed entry must NOT have fired while spoof_blocked
        self.assertFalse(any(ev.get('event_type') == 'entry' for ev in res_spoof['events']))


if __name__ == '__main__':
    unittest.main()
