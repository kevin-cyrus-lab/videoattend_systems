import base64
import os
import resource
import sys
import threading
import time

# Force TCP for RTSP before OpenCV initializes FFmpeg
os.environ.setdefault('OPENCV_FFMPEG_CAPTURE_OPTIONS', 'rtsp_transport;tcp|stimeout;4000000')

import cv2
import numpy as np
from flask import Flask, Response, jsonify, request
from flask_cors import CORS

from camera_manager import CameraWorker, EventDispatcher
from config import AI_PORT, DEFAULT_CAMERAS, DEFAULT_SETTINGS, mask_secrets
from diagnostics import discover_onvif_cameras, probe_onvif_endpoint, run_camera_diagnostics
from media_adapter import analyze_staff_video_file, evaluate_video_infrastructure, generate_mediamtx_config
from vision import FaceEngine

app = Flask(__name__)
_raw_origins = os.getenv('AI_CORS_ORIGINS', 'http://localhost:3000,http://127.0.0.1:3000,http://localhost:5173,http://127.0.0.1:5173')
_allowed_origins = [o.strip() for o in _raw_origins.split(',') if o.strip()]
CORS(app, resources={r'/*': {'origins': _allowed_origins}})

engine = FaceEngine()
settings_lock = threading.RLock()
current_settings = dict(DEFAULT_SETTINGS)

dispatcher = EventDispatcher()


def get_settings():
    with settings_lock:
        return dict(current_settings)


workers_lock = threading.RLock()
workers = {
    role: CameraWorker(
        role=role,
        cfg=cfg,
        engine=engine,
        settings_getter=get_settings,
        dispatcher=dispatcher,
        camera_uid=role,
    )
    for role, cfg in DEFAULT_CAMERAS.items()
}


def get_worker(cam_id: str):
    with workers_lock:
        return workers.get(cam_id)


def get_or_create_worker(cam_id: str, cfg: dict = None):
    with workers_lock:
        if cam_id not in workers:
            merged_cfg = dict(cfg or {})
            merged_cfg.setdefault('camera_uid', cam_id)
            merged_cfg.setdefault('role', 'classroom')
            workers[cam_id] = CameraWorker(
                role=merged_cfg['role'],
                cfg=merged_cfg,
                engine=engine,
                settings_getter=get_settings,
                dispatcher=dispatcher,
                camera_uid=cam_id,
            )
        elif cfg:
            workers[cam_id].configure(
                name=cfg.get('name'),
                role=cfg.get('role'),
                ip_address=cfg.get('ip_address'),
                rtsp_url=cfg.get('rtsp_url'),
                substream_url=cfg.get('substream_url'),
                enabled=cfg.get('enabled'),
                zone=cfg.get('zone'),
                management_ip=cfg.get('management_ip'),
                subnet_mask=cfg.get('subnet_mask'),
                gateway=cfg.get('gateway'),
                transport=cfg.get('transport'),
                codec_preference=cfg.get('codec_preference'),
                connect_timeout_ms=cfg.get('connect_timeout_ms'),
                read_timeout_ms=cfg.get('read_timeout_ms'),
                connection_profile=cfg.get('connection_profile'),
            )
        return workers[cam_id]


def get_process_metrics():
    usage = resource.getrusage(resource.RUSAGE_SELF)
    # macOS ru_maxrss is in bytes; Linux is in KiB
    rss_mb = round(usage.ru_maxrss / (1024 * 1024) if sys.platform == 'darwin' else usage.ru_maxrss / 1024, 1)
    return {
        'rss_mb': rss_mb,
        'user_cpu_s': round(usage.ru_utime, 2),
        'sys_cpu_s': round(usage.ru_stime, 2),
        'opencv_version': cv2.__version__,
    }


@app.route('/status', methods=['GET', 'OPTIONS'])
@app.route('/health', methods=['GET', 'OPTIONS'])
def status():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    with engine.store_lock:
        loaded_students = len(engine.students)
        loaded_templates = engine.template_count

    with workers_lock:
        cam_states = {cid: w.status_dict() for cid, w in workers.items()}
    any_connected = any(c.get('status') == 'connected' for c in cam_states.values())
    primary_ip = cam_states.get('entry', {}).get('ip_address') or ''
    return jsonify({
        'ok': True,
        'loaded_students': loaded_students,
        'loaded_templates': loaded_templates,
        'models': {
            'detector': 'face_detection_yunet_2023mar.onnx',
            'recognizer': 'face_recognition_sface_2021dec.onnx',
            'tracker': 'Two-Stage ByteTrack-Inspired Face Associator',
            'liveness': 'experimental_heuristic_only',
        },
        'cameras': cam_states,
        'camera_count': len(cam_states),
        'online_cameras': sum(1 for c in cam_states.values() if c.get('status') == 'connected'),
        'cctv_connected': any_connected,
        'cctv_host': primary_ip,
        'dispatcher': {
            'queued': dispatcher.q.qsize(),
            'delivered': dispatcher.delivered_count,
            'rejected': dispatcher.rejected_count,
            'failed': dispatcher.failed_count,
            'last_error': dispatcher.last_error,
        },
        'process': get_process_metrics(),
        'settings': get_settings(),
    })


@app.route('/internal/reset-trackers', methods=['POST', 'OPTIONS'])
def reset_trackers_route():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    with workers_lock:
        cam_items = list(workers.items())
    for _, w in cam_items:
        w.tracker.reset()
        with w.frame_lock:
            w.latest_detections = []
    return jsonify({'ok': True, 'reset_workers': len(cam_items)})


@app.route('/internal/settings', methods=['POST', 'OPTIONS'])
def update_settings():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    data = request.get_json(silent=True) or {}
    with settings_lock:
        for k in list(current_settings.keys()):
            if k in data:
                val = data[k]
                cur = current_settings[k]
                if isinstance(cur, bool):
                    current_settings[k] = str(val).lower() in ('true', '1', 'yes') if not isinstance(val, bool) else val
                elif isinstance(cur, int):
                    current_settings[k] = int(val)
                elif isinstance(cur, float):
                    current_settings[k] = float(val)
                else:
                    current_settings[k] = str(val)
    if 'internal_secret' in data:
        dispatcher.set_secret(data['internal_secret'])
    return jsonify({'ok': True, 'settings': get_settings()})


@app.route('/internal/templates', methods=['POST', 'OPTIONS'])
def load_templates():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    data = request.get_json(silent=True) or {}
    students_payload = data.get('students', [])
    s_count, t_count = engine.set_templates(students_payload)
    return jsonify({'ok': True, 'loaded_students': s_count, 'loaded_templates': t_count})


@app.route('/reload', methods=['POST', 'OPTIONS'])
def reload_data():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    s_count, t_count = engine.load_from_cache_photos(get_settings())
    return jsonify({'ok': True, 'loaded': s_count, 'loaded_templates': t_count})


@app.route('/internal/extract-embedding', methods=['POST', 'OPTIONS'])
def extract_embedding():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    data = request.get_json(silent=True) or {}
    b64 = data.get('image')
    if not b64:
        return jsonify({'ok': False, 'error': 'image field required'}), 400
    try:
        raw = base64.b64decode(b64.split(',')[-1])
        img = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
    except Exception:
        return jsonify({'ok': False, 'error': 'Invalid image encoding'}), 400

    res = engine.extract_enrollment_sample(img, get_settings(), exclude_roll=data.get('exclude_roll'))
    return jsonify(res), (200 if res.get('ok') else 422)


@app.route('/camera/<role>/configure', methods=['POST', 'OPTIONS'])
def configure_camera(role):
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    data = request.get_json(silent=True) or {}
    worker = get_or_create_worker(role, data)
    return jsonify({'ok': True, 'camera': worker.status_dict()})


@app.route('/internal/cameras/sync', methods=['POST', 'OPTIONS'])
def sync_cameras_route():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    data = request.get_json(silent=True) or {}
    cams = data.get('cameras', [])
    active_ids = set()
    synced = []
    for c in cams:
        cid = c.get('camera_uid') or c.get('role')
        if not cid:
            continue
        active_ids.add(cid)
        w = get_or_create_worker(cid, c)
        synced.append(w.status_dict())
    with workers_lock:
        for cid in list(workers.keys()):
            if cid not in ('entry', 'exit') and cid not in active_ids:
                workers[cid].stop()
                del workers[cid]
    return jsonify({'ok': True, 'count': len(synced), 'cameras': synced})


@app.route('/camera/<role>/start', methods=['POST', 'OPTIONS'])
def start_camera_route(role):
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    worker = get_worker(role)
    if not worker:
        return jsonify({'ok': False, 'error': 'Camera worker not found'}), 404
    data = request.get_json(silent=True) or {}
    source_mode = data.get('source_mode', 'rtsp')
    if source_mode != 'rtsp' and not get_settings().get('test_mode_enabled'):
        return jsonify({'ok': False, 'error': 'Test mode must be explicitly enabled to use non-RTSP sources'}), 403
    ok, err = worker.start(
        source_mode=source_mode,
        test_video_path=data.get('test_video_path'),
        is_test_session=bool(data.get('is_test_session', source_mode != 'rtsp')),
    )
    return jsonify({'ok': ok, 'error': mask_secrets(err), 'camera': worker.status_dict()})


@app.route('/camera/<role>/stop', methods=['POST', 'OPTIONS'])
def stop_camera_route(role):
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    worker = get_worker(role)
    if not worker:
        return jsonify({'ok': False, 'error': 'Camera worker not found'}), 404
    worker.stop()
    return jsonify({'ok': True, 'camera': worker.status_dict()})


@app.route('/camera/<role>/diagnostics', methods=['POST', 'GET', 'OPTIONS'])
def camera_diagnostics_route(role):
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    w = get_worker(role)
    if not w:
        return jsonify({'ok': False, 'error': 'Camera worker not found'}), 404
    data = request.get_json(silent=True) or {}
    scope = request.args.get('scope') or data.get('scope') or 'all'
    if scope not in ('all', 'network', 'rtsp', 'decoder'):
        scope = 'all'
    report = run_camera_diagnostics(
        role=role,
        rtsp_url=w.rtsp_url,
        management_ip=w.management_ip,
        subnet_mask=w.subnet_mask,
        gateway=w.gateway,
        transport=w.transport,
        codec_preference=w.codec_preference,
        connect_timeout_ms=w.connect_timeout_ms,
        read_timeout_ms=w.read_timeout_ms,
        scope=scope,
        active_worker_state=w.status_dict(),
    )
    return jsonify(report)


@app.route('/camera/<role>/stream')
def camera_stream_route(role):
    worker = get_worker(role)
    if not worker:
        return jsonify({'ok': False, 'error': 'Camera worker not found'}), 404
    max_width = int(request.args.get('width', 720))
    clamped_width = max(240, min(max_width, 1280))

    def generate():
        worker.register_consumer()
        last_seq = 0
        last_emit_ts = 0.0
        try:
            while worker.running:
                _, prof = worker._resolve_profile()
                min_interval = 1.0 / max(2.0, float(prof.get('preview_idle_fps', 12.0)))
                seq, jpg = worker.wait_for_jpeg(last_seq=last_seq, max_width=clamped_width, timeout=0.45)
                if jpg is None or seq == last_seq:
                    continue
                last_seq = seq
                now = time.time()
                wait_rem = min_interval - (now - last_emit_ts)
                if wait_rem > 0.005:
                    time.sleep(wait_rem)
                last_emit_ts = time.time()
                yield b'--frame\r\nContent-Type: image/jpeg\r\n\r\n' + jpg + b'\r\n'
        finally:
            worker.unregister_consumer()

    return Response(generate(), mimetype='multipart/x-mixed-replace; boundary=frame')


@app.route('/camera/<role>/snapshot', methods=['GET'])
def camera_snapshot_route(role):
    worker = get_worker(role)
    if not worker:
        return jsonify({'ok': False, 'error': 'Camera worker not found'}), 404
    max_width = int(request.args.get('width', 720))
    jpg = worker.get_annotated_jpeg(max_width=max(240, min(max_width, 1280)))
    if jpg is None:
        return jsonify({'ok': False, 'error': 'No live frame available'}), 404
    return Response(jpg, mimetype='image/jpeg')


@app.route('/camera/<role>/capture-clip', methods=['POST', 'OPTIONS'])
def camera_capture_clip_route(role):
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    worker = get_worker(role)
    if not worker:
        return jsonify({'ok': False, 'error': 'Camera worker not found'}), 404
    data = request.get_json(silent=True) or {}
    mp4_path = data.get('mp4_path')
    thumb_path = data.get('thumb_path')
    if not mp4_path:
        return jsonify({'ok': False, 'error': 'mp4_path required'}), 400
    res = worker.save_clip(mp4_path, thumb_path)
    return jsonify(res), (200 if res.get('ok') else 409)


@app.route('/camera/<role>/onvif-probe', methods=['POST', 'OPTIONS'])
def camera_onvif_probe_route(role):
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    worker = get_worker(role)
    data = request.get_json(silent=True) or {}
    target = data.get('onvif_endpoint') or data.get('ip_address') or (worker.management_ip if worker else '') or (worker.ip_address if worker else '')
    return jsonify(probe_onvif_endpoint(target))


@app.route('/cameras/discover', methods=['POST', 'GET', 'OPTIONS'])
def cameras_discover_route():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    return jsonify(discover_onvif_cameras())


@app.route('/infrastructure', methods=['GET', 'OPTIONS'])
def infrastructure_route():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    report = evaluate_video_infrastructure()
    with workers_lock:
        cam_list = [
            {
                'camera_uid': w.camera_uid,
                'role': w.role,
                'ip_address': w.ip_address,
                'stream_path': '/stream1',
                'substream_path': '/stream2',
            }
            for w in workers.values()
        ]
    report['mediamtx_sample_yml'] = generate_mediamtx_config(cam_list)
    return jsonify(report)


@app.route('/internal/analyze-staff-video', methods=['POST', 'OPTIONS'])
def analyze_staff_video_route():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    data = request.get_json(silent=True) or {}
    video_path = data.get('video_path')
    if not video_path:
        return jsonify({'ok': False, 'error': 'video_path required'}), 400
    res = analyze_staff_video_file(video_path, engine, get_settings())
    return jsonify(res), (200 if res.get('ok') else 422)


@app.route('/camera/<role>/enhance-preview', methods=['GET', 'OPTIONS'])
def camera_enhance_preview(role):
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    worker = get_worker(role)
    if not worker:
        return jsonify({'ok': False, 'error': 'Camera worker not found'}), 404
    preview = worker.get_enhance_preview()
    if preview is None:
        return jsonify({'ok': False, 'error': 'No live frame available from camera'}), 404
    return jsonify({'ok': True, **preview})


@app.route('/camera/<role>/test-frame', methods=['POST', 'OPTIONS'])
def inject_test_frame(role):
    """Explicit test-mode frame injection for deterministic pipeline testing without physical cameras."""
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    worker = get_worker(role)
    if not worker:
        return jsonify({'ok': False, 'error': 'Camera worker not found'}), 404
    if not get_settings().get('test_mode_enabled'):
        return jsonify({'ok': False, 'error': 'Test mode is disabled'}), 403
    data = request.get_json(silent=True) or {}
    b64 = data.get('frame')
    if not b64:
        return jsonify({'ok': False, 'error': 'frame required'}), 400
    raw = base64.b64decode(b64.split(',')[-1])
    img = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return jsonify({'ok': False, 'error': 'Invalid image'}), 400

    if not worker.running or worker.source_mode != 'synthetic':
        worker.start(source_mode='synthetic', is_test_session=True)
    worker.inject_synthetic_frame(img)

    # Optionally run synchronous single step for deterministic unit/integration tests
    if data.get('sync'):
        res = worker.tracker.update(img, engine, get_settings(), zone=worker.zone)
        return jsonify({'ok': True, **res})
    return jsonify({'ok': True})


# ------------------------------------------------------------------
# Legacy-compatible endpoints (preserved so existing integrations never break)
# ------------------------------------------------------------------
@app.route('/detect', methods=['POST', 'OPTIONS'])
def detect_single():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    try:
        data = request.get_json(silent=True) or {}
        if 'frame' not in data:
            return jsonify({'error': 'frame required'}), 400
        raw = base64.b64decode(data['frame'].split(',')[-1])
        img = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            return jsonify({'matches': [], 'faces_found': 0, 'registered_loaded': len(engine.students)})

        s = get_settings()
        faces = engine.detect_faces(img, min_score=float(s.get('min_face_score', 0.80)))
        matches = []
        for f in faces:
            ass = engine.assess_face(img, f, s)
            if not ass['usable']:
                matches.append({
                    'roll': None, 'name': 'Unknown', 'reg_no': '',
                    'confidence': 0.0, 'matched': False, 'status': 'absent',
                    'issues': ass['issues'],
                })
                continue
            feat = engine.extract_feature(img, f)
            m = engine.match_embedding(feat, s)
            matches.append({
                'roll': m['roll'],
                'name': m['name'],
                'reg_no': m['reg_no'],
                'confidence': m['confidence'],
                'matched': m['matched'],
                'status': 'present' if m['matched'] else 'absent',
                'quality_score': ass['quality_score'],
            })
        return jsonify({'matches': matches, 'faces_found': len(matches), 'registered_loaded': len(engine.students)})
    except Exception as e:
        return jsonify({'error': mask_secrets(str(e)), 'matches': [], 'faces_found': 0}), 500


@app.route('/camera/connect', methods=['POST', 'OPTIONS'])
def legacy_camera_connect():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    ok, err = workers['entry'].start(source_mode='rtsp')
    return jsonify({'ok': ok, 'error': mask_secrets(err)})


@app.route('/camera/disconnect', methods=['POST', 'OPTIONS'])
def legacy_camera_disconnect():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    workers['entry'].stop()
    return jsonify({'ok': True})


@app.route('/camera/stream')
def legacy_camera_stream():
    return camera_stream_route('entry')


@app.route('/detect_rtsp', methods=['POST', 'OPTIONS'])
def legacy_detect_rtsp():
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    w = workers['entry']
    with w.frame_lock:
        dets = list(w.latest_detections)
    matches = [{
        'roll': d['roll'], 'name': d['name'], 'reg_no': '',
        'confidence': d['confidence'], 'matched': d['matched'],
        'status': 'present' if d['matched'] else 'absent',
    } for d in dets]
    return jsonify({'matches': matches, 'faces_found': len(matches), 'registered_loaded': len(engine.students)})


def start_edge_cloud_sync_if_enabled():
    import json
    import urllib.request
    from config import BACKEND_URL

    enabled = os.getenv('EDGE_CLOUD_SYNC', '').lower() in ('true', '1', 'yes') or BACKEND_URL.startswith('https://')
    if not enabled:
        return

    def loop():
        while True:
            time.sleep(2.0)
            try:
                with workers_lock:
                    cam_items = list(workers.items())
                cam_states = {cid: w.status_dict() for cid, w in cam_items}
                snapshots = {}
                for cid, w in cam_items:
                    if w.running:
                        jpg = w.get_annotated_jpeg(max_width=480)
                        if jpg:
                            snapshots[cid] = base64.b64encode(jpg).decode('ascii')
                with engine.store_lock:
                    loaded_students = len(engine.students)
                    loaded_templates = engine.template_count
                payload = json.dumps({
                    'ai_status': {
                        'ok': True,
                        'loaded_students': loaded_students,
                        'loaded_templates': loaded_templates,
                        'cameras': cam_states,
                        'process': get_process_metrics(),
                    },
                    'snapshots': snapshots,
                }).encode('utf-8')
                headers = {'Content-Type': 'application/json'}
                if dispatcher.secret:
                    headers['X-Internal-Secret'] = dispatcher.secret
                req = urllib.request.Request(f'{BACKEND_URL}/api/internal/edge-sync', data=payload, headers=headers, method='POST')
                with urllib.request.urlopen(req, timeout=4):
                    pass
            except Exception:
                pass

    t = threading.Thread(target=loop, daemon=True)
    t.start()
    print(f'Edge-to-Cloud sync active -> {BACKEND_URL}')


if __name__ == '__main__':
    print('Loading student templates from fallback cache...')
    s_count, t_count = engine.load_from_cache_photos(get_settings())
    print(f'Loaded {s_count} students ({t_count} templates).')
    start_edge_cloud_sync_if_enabled()
    print(f'AI Server starting on http://127.0.0.1:{AI_PORT}')
    app.run(port=AI_PORT, debug=False, host='0.0.0.0', threaded=True)
