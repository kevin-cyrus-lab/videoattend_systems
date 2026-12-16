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
from diagnostics import run_camera_diagnostics
from vision import FaceEngine

app = Flask(__name__)
CORS(app, resources={r'/*': {'origins': '*'}})

engine = FaceEngine()
settings_lock = threading.RLock()
current_settings = dict(DEFAULT_SETTINGS)

dispatcher = EventDispatcher()


def get_settings():
    with settings_lock:
        return dict(current_settings)


workers = {
    role: CameraWorker(
        role=role,
        name=cfg['name'],
        ip_address=cfg['ip_address'],
        rtsp_url=cfg['rtsp_url'],
        engine=engine,
        settings_getter=get_settings,
        dispatcher=dispatcher,
    )
    for role, cfg in DEFAULT_CAMERAS.items()
}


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

    cam_states = {role: w.status_dict() for role, w in workers.items()}
    return jsonify({
        'ok': True,
        'loaded_students': loaded_students,
        'loaded_templates': loaded_templates,
        'models': {
            'detector': 'face_detection_yunet_2023mar.onnx',
            'recognizer': 'face_recognition_sface_2021dec.onnx',
            'liveness': 'experimental_heuristic_only',
        },
        'cameras': cam_states,
        'cctv_connected': cam_states['entry']['status'] == 'connected' or cam_states['exit']['status'] == 'connected',
        'cctv_host': cam_states['entry']['ip_address'],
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
    if role not in workers:
        return jsonify({'ok': False, 'error': 'Invalid camera role'}), 404
    data = request.get_json(silent=True) or {}
    workers[role].configure(
        name=data.get('name'),
        ip_address=data.get('ip_address'),
        rtsp_url=data.get('rtsp_url'),
        enabled=data.get('enabled'),
        zone=data.get('zone'),
    )
    return jsonify({'ok': True, 'camera': workers[role].status_dict()})


@app.route('/camera/<role>/start', methods=['POST', 'OPTIONS'])
def start_camera_route(role):
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    if role not in workers:
        return jsonify({'ok': False, 'error': 'Invalid camera role'}), 404
    data = request.get_json(silent=True) or {}
    source_mode = data.get('source_mode', 'rtsp')
    if source_mode != 'rtsp' and not get_settings().get('test_mode_enabled'):
        return jsonify({'ok': False, 'error': 'Test mode must be explicitly enabled to use non-RTSP sources'}), 403
    ok, err = workers[role].start(
        source_mode=source_mode,
        test_video_path=data.get('test_video_path'),
        is_test_session=bool(data.get('is_test_session', source_mode != 'rtsp')),
    )
    return jsonify({'ok': ok, 'error': mask_secrets(err), 'camera': workers[role].status_dict()})


@app.route('/camera/<role>/stop', methods=['POST', 'OPTIONS'])
def stop_camera_route(role):
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    if role not in workers:
        return jsonify({'ok': False, 'error': 'Invalid camera role'}), 404
    workers[role].stop()
    return jsonify({'ok': True, 'camera': workers[role].status_dict()})


@app.route('/camera/<role>/diagnostics', methods=['POST', 'GET', 'OPTIONS'])
def camera_diagnostics_route(role):
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    if role not in workers:
        return jsonify({'ok': False, 'error': 'Invalid camera role'}), 404
    s = get_settings()
    report = run_camera_diagnostics(
        role=role,
        rtsp_url=workers[role].rtsp_url,
        camera_subnet_cidr=s.get('camera_subnet_cidr', '172.33.15.0/24'),
        camera_gateway=s.get('camera_gateway', '172.33.13.1'),
    )
    return jsonify(report)


@app.route('/camera/<role>/stream')
def camera_stream_route(role):
    if role not in workers:
        return jsonify({'ok': False, 'error': 'Invalid camera role'}), 404
    worker = workers[role]

    def generate():
        while worker.running:
            jpg = worker.get_annotated_jpeg()
            if jpg is None:
                time.sleep(0.15)
                continue
            yield b'--frame\r\nContent-Type: image/jpeg\r\n\r\n' + jpg + b'\r\n'
            time.sleep(0.08)

    return Response(generate(), mimetype='multipart/x-mixed-replace; boundary=frame')


@app.route('/camera/<role>/enhance-preview', methods=['GET', 'OPTIONS'])
def camera_enhance_preview(role):
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    if role not in workers:
        return jsonify({'ok': False, 'error': 'Invalid camera role'}), 404
    preview = workers[role].get_enhance_preview()
    if preview is None:
        return jsonify({'ok': False, 'error': 'No live frame available from camera'}), 404
    return jsonify({'ok': True, **preview})


@app.route('/camera/<role>/test-frame', methods=['POST', 'OPTIONS'])
def inject_test_frame(role):
    """Explicit test-mode frame injection for deterministic pipeline testing without physical cameras."""
    if request.method == 'OPTIONS':
        return jsonify({'ok': True})
    if role not in workers:
        return jsonify({'ok': False, 'error': 'Invalid camera role'}), 404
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

    worker = workers[role]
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


if __name__ == '__main__':
    print('Loading student templates from fallback cache...')
    s_count, t_count = engine.load_from_cache_photos(get_settings())
    print(f'Loaded {s_count} students ({t_count} templates).')
    print(f'AI Server starting on http://127.0.0.1:{AI_PORT}')
    app.run(port=AI_PORT, debug=False, host='0.0.0.0', threaded=True)
