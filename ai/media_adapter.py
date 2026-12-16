import base64
import os
import shutil
import time
import urllib.request

import cv2
import numpy as np

from diagnostics import check_ffmpeg_capabilities
from vision import classify_lighting, compute_luma


def _probe_http_endpoint(url: str, timeout: float = 1.2) -> dict:
    if not url:
        return {'configured': False, 'reachable': False, 'detail': 'Not configured in environment'}
    try:
        req = urllib.request.Request(url, method='GET')
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return {'configured': True, 'reachable': True, 'status_code': resp.status, 'detail': f'HTTP {resp.status}'}
    except Exception as exc:
        return {'configured': True, 'reachable': False, 'detail': str(exc)}


def evaluate_video_infrastructure() -> dict:
    """
    Honest runtime & deployment evaluation of open-source CCTV video infrastructure components
    against the current machine and CampusVision architecture.
    """
    ff_caps = check_ffmpeg_capabilities()
    mediamtx_bin = shutil.which('mediamtx')
    go2rtc_bin = shutil.which('go2rtc')
    docker_bin = shutil.which('docker')

    mediamtx_api = os.getenv('MEDIAMTX_API_URL', '').strip()
    go2rtc_api = os.getenv('GO2RTC_API_URL', '').strip()
    frigate_url = os.getenv('FRIGATE_URL', '').strip()

    mediamtx_probe = _probe_http_endpoint(mediamtx_api)
    go2rtc_probe = _probe_http_endpoint(go2rtc_api)
    frigate_probe = _probe_http_endpoint(frigate_url)

    return {
        'evaluated_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'active_media_backend': 'campusvision_opencv_ffmpeg_relay',
        'components': [
            {
                'id': 'opencv_ffmpeg_relay',
                'name': 'CampusVision Built-in OpenCV + FFmpeg Relay',
                'license': 'Apache-2.0 / LGPL FFmpeg libs',
                'installed_binary': bool(ff_caps.get('opencv_ffmpeg')),
                'running': True,
                'recommended_role': 'Active ingestion & single-connection MJPEG/snapshot fanout',
                'hardware_notes': 'Runs natively on macOS ARM64 & Linux; decodes H.264/H.265 in-process with zero Docker overhead.',
                'details': ff_caps,
            },
            {
                'id': 'mediamtx',
                'name': 'MediaMTX (RTSP -> WebRTC / HLS Relay)',
                'license': 'MIT',
                'installed_binary': bool(mediamtx_bin),
                'binary_path': mediamtx_bin or None,
                'endpoint': mediamtx_probe,
                'running': bool(mediamtx_probe.get('reachable')),
                'recommended_role': 'Optional production edge restreamer for 10+ concurrent WebRTC browser viewers',
                'hardware_notes': 'Single Go binary (~25MB RAM). Recommended when scaling >8 cameras or serving external campus VLANs without exposing RTSP credentials.',
            },
            {
                'id': 'go2rtc',
                'name': 'go2rtc (Zero-copy RTSP/WebRTC/MSE Streamer)',
                'license': 'MIT',
                'installed_binary': bool(go2rtc_bin),
                'binary_path': go2rtc_bin or None,
                'endpoint': go2rtc_probe,
                'running': bool(go2rtc_probe.get('reachable')),
                'recommended_role': 'Lightweight MSE/WebRTC alternative for H.265 browser playback without transcoding',
                'hardware_notes': 'Note: Browsers have mixed native H.265 WebRTC support; CampusVision JPEG/MJPEG relay guarantees universal preview across Safari/Chrome/iOS.',
            },
            {
                'id': 'frigate',
                'name': 'Frigate NVR',
                'license': 'MIT',
                'installed_binary': bool(docker_bin),
                'endpoint': frigate_probe,
                'running': bool(frigate_probe.get('reachable')),
                'recommended_role': 'Optional dedicated Linux NVR host for 24/7 disk recording + MQTT object alerts',
                'hardware_notes': 'Requires Docker & Linux host optimization (Coral/OpenVINO/ONNX). Not required on macOS demonstration laptop; CampusVision handles event clips natively.',
            },
            {
                'id': 'bytetrack_inspired',
                'name': 'Two-Stage Multi-Person Face & Track Associator',
                'license': 'Built-in Python/NumPy (MIT-compatible)',
                'installed_binary': True,
                'running': True,
                'recommended_role': 'Active occlusion-resilient Track ID continuity (High-conf + Low-conf two-stage association)',
                'hardware_notes': 'Runs purely on NumPy/OpenCV without Cython/CUDA compilation dependencies; preserves YuNet+SFace biometric accuracy.',
            },
        ],
    }


def generate_mediamtx_config(cameras: list) -> str:
    """Generate a ready-to-deploy mediamtx.yml block (credentials omitted as placeholders)."""
    lines = [
        '# CampusVision Generated MediaMTX Configuration (place secrets via env or runtime file)',
        'rtsp: yes',
        'webrtc: yes',
        'hls: yes',
        'paths:',
    ]
    for cam in cameras:
        uid = cam.get('camera_uid') or cam.get('role') or 'cam'
        ip = cam.get('ip_address', '172.33.15.101')
        port = cam.get('port', 554)
        path = cam.get('stream_path', '/stream1')
        sub_path = cam.get('substream_path') or ''
        lines.append(f'  {uid}_main:')
        lines.append(f'    source: rtsp://USERNAME:PASSWORD@{ip}:{port}{path}')
        lines.append('    rtspTransport: tcp')
        lines.append('    sourceOnDemand: yes')
        if sub_path:
            lines.append(f'  {uid}_sub:')
            lines.append(f'    source: rtsp://USERNAME:PASSWORD@{ip}:{port}{sub_path}')
            lines.append('    rtspTransport: tcp')
            lines.append('    sourceOnDemand: yes')
    return '\n'.join(lines) + '\n'


def analyze_staff_video_file(video_path: str, engine, settings: dict, max_samples: int = 20) -> dict:
    """
    Analyze a staff-uploaded verification video clip using the existing YuNet + SFace pipeline.
    Explicitly reports quality metrics & limitations and NEVER fabricates attendance certainty.
    """
    if not video_path or not os.path.exists(video_path):
        return {'ok': False, 'error': 'Uploaded video file not found on disk'}

    cap = cv2.VideoCapture(video_path, cv2.CAP_FFMPEG)
    if not cap.isOpened():
        cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        return {'ok': False, 'error': 'Unable to decode uploaded video format with FFmpeg/OpenCV'}

    try:
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
        if fps <= 0 or fps > 240:
            fps = 15.0
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        duration_sec = round(total_frames / fps, 2) if total_frames > 0 else 0.0

        decoded_frames = []
        read_errors = 0
        # Read sequentially so VFR WebM/MP4 clips from mobile MediaRecorder always decode reliably
        while len(decoded_frames) < 450:
            ret, frame = cap.read()
            if not ret:
                break
            if frame is None or frame.size == 0:
                read_errors += 1
                continue
            decoded_frames.append(frame)

        actual_count = len(decoded_frames)
        if actual_count == 0:
            return {'ok': False, 'error': 'Uploaded video contained 0 decodable frames'}

        if duration_sec <= 0 and actual_count > 1:
            duration_sec = round(actual_count / min(fps, 30.0), 2)

        step = max(1, actual_count // max_samples)
        sample_indices = list(range(0, actual_count, step))[:max_samples]

        luma_values = []
        max_faces_in_frame = 0
        usable_face_frames = 0
        total_faces_seen = 0
        matched_by_roll = {}
        unknown_observations = 0
        low_quality_faces = 0
        resolution = f"{decoded_frames[0].shape[1]}x{decoded_frames[0].shape[0]}"
        best_sample_b64 = None
        best_sample_faces = -1

        low_luma_th = float(settings.get('low_light_luma_threshold', 55.0))
        for idx in sample_indices:
            frame = decoded_frames[idx]
            h, w = frame.shape[:2]
            if w > 960:
                scale = 960.0 / w
                work = cv2.resize(frame, (960, max(1, int(h * scale))), interpolation=cv2.INTER_AREA)
            else:
                work = frame

            luma = compute_luma(work)
            luma_values.append(luma)
            lighting_status = classify_lighting(luma, low_luma_th)

            faces = engine.detect_faces(work, min_score=float(settings.get('min_face_score', 0.72)))
            face_count = len(faces)
            total_faces_seen += face_count
            if face_count > max_faces_in_frame:
                max_faces_in_frame = face_count

            if face_count > best_sample_faces:
                best_sample_faces = face_count
                ok_jpg, buf = cv2.imencode('.jpg', work, [int(cv2.IMWRITE_JPEG_QUALITY), 75])
                if ok_jpg:
                    best_sample_b64 = base64.b64encode(buf.tobytes()).decode('ascii')

            frame_had_usable = False
            for face in faces:
                ass = engine.assess_face(work, face, settings)
                if not ass['usable']:
                    low_quality_faces += 1
                    continue
                frame_had_usable = True
                feat = engine.extract_feature(work, face)
                match = engine.match_embedding(feat, settings, lighting_status=lighting_status)
                if match['matched']:
                    roll = int(match['roll'])
                    cur = matched_by_roll.get(roll)
                    if cur is None or match['confidence'] > cur['best_confidence']:
                        matched_by_roll[roll] = {
                            'roll': roll,
                            'name': match['name'],
                            'reg_no': match.get('reg_no', ''),
                            'student_id': match.get('student_id', ''),
                            'best_confidence': round(float(match['confidence']), 4),
                            'face_quality': round(float(ass['quality_score']), 3),
                            'sample_frame': idx,
                            'seen_frames': (cur['seen_frames'] + 1) if cur else 1,
                        }
                    else:
                        cur['seen_frames'] += 1
                else:
                    unknown_observations += 1

            if frame_had_usable:
                usable_face_frames += 1

        avg_luma = round(float(np.mean(luma_values)), 1) if luma_values else 0.0
        lighting_overall = classify_lighting(avg_luma, low_luma_th)

        limitations = [
            'Short mobile video evidence provides point-in-time corroboration only and does not verify continuous full-period presence.',
        ]
        quality_status = 'good'
        if actual_count < 10 or duration_sec < 2.0:
            quality_status = 'marginal'
            limitations.append('Clip duration is very short (<2s or <10 frames).')
        if lighting_overall != 'normal':
            quality_status = 'low_light'
            limitations.append(f'Clip lighting assessed as {lighting_overall} (luma {avg_luma}); match thresholds tightened.')
        if total_faces_seen == 0:
            quality_status = 'no_faces'
            limitations.append('No frontal faces passed YuNet detection threshold in sampled frames.')
        elif usable_face_frames == 0:
            quality_status = 'poor_face_quality'
            limitations.append('Faces were detected but rejected by blur/size quality checks; manual visual inspection required.')
        if read_errors > 0:
            limitations.append(f'{read_errors} frame(s) failed to decode cleanly.')

        candidates = sorted(matched_by_roll.values(), key=lambda x: x['best_confidence'], reverse=True)
        return {
            'ok': True,
            'duration_sec': duration_sec,
            'total_frames_decoded': actual_count,
            'sampled_frames': len(sample_indices),
            'resolution': resolution,
            'avg_luma': avg_luma,
            'lighting_status': lighting_overall,
            'quality_status': quality_status,
            'max_simultaneous_faces': max_faces_in_frame,
            'total_face_observations': total_faces_seen,
            'usable_face_frames': usable_face_frames,
            'low_quality_faces': low_quality_faces,
            'unknown_face_observations': unknown_observations,
            'candidate_matches': candidates,
            'limitations': limitations,
            'sample_thumbnail_b64': best_sample_b64,
        }
    finally:
        cap.release()
