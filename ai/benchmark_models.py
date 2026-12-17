"""
CampusVision Isolated AI Model & Scale Benchmark (Read-Only)
===========================================================
Evaluates the production YuNet 2023 + SFace 2021 pipeline across input resolutions
and synthetic lighting/blur/occlusion/scale stress conditions WITHOUT modifying
production ONNX models or regenerating database biometric templates.
"""
import argparse
import json
import os
import resource
import sys
import time

import cv2
import numpy as np

AI_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(AI_DIR)
PHOTOS_DIR = os.path.join(ROOT_DIR, 'server', 'uploads', 'photos')
CACHE_FILE = os.path.join(AI_DIR, 'students_cache.json')

sys.path.insert(0, AI_DIR)
from config import DEFAULT_SETTINGS  # noqa: E402
from vision import FaceEngine, classify_lighting, compute_luma, enhance_low_light_frame  # noqa: E402


def load_eval_samples(limit: int = 12):
    if not os.path.exists(CACHE_FILE):
        return []
    with open(CACHE_FILE, 'r', encoding='utf-8') as f:
        students = json.load(f)
    samples = []
    for s in students:
        p = os.path.join(PHOTOS_DIR, s.get('photo', ''))
        if os.path.exists(p):
            img = cv2.imread(p)
            if img is not None:
                samples.append((s, img))
                if len(samples) >= limit:
                    break
    return samples


def degrade_low_light(img: np.ndarray) -> np.ndarray:
    return np.clip(img.astype(np.float32) * 0.28, 0, 255).astype(np.uint8)


def degrade_blur(img: np.ndarray) -> np.ndarray:
    return cv2.GaussianBlur(img, (7, 7), 2.0)


def degrade_occlusion(img: np.ndarray) -> np.ndarray:
    out = img.copy()
    h, w = out.shape[:2]
    cv2.rectangle(out, (0, int(h * 0.62)), (w, h), (35, 35, 35), -1)
    return out


def degrade_small_face(img: np.ndarray) -> np.ndarray:
    h, w = img.shape[:2]
    small = cv2.resize(img, (max(48, w // 3), max(48, h // 3)))
    canvas = np.full((h, w, 3), 90, dtype=np.uint8)
    sh, sw = small.shape[:2]
    y0 = max(0, (h - sh) // 2)
    x0 = max(0, (w - sw) // 2)
    canvas[y0:y0 + sh, x0:x0 + sw] = small
    return canvas


def run_benchmark(max_samples: int = 12):
    all_samples = load_eval_samples(limit=max_samples)
    if len(all_samples) < 4:
        raise RuntimeError(f'Need at least 4 consented photos in {PHOTOS_DIR} for split gallery/impostor evaluation')

    # Hold out last 2 samples as strict impostors (never enrolled in benchmark gallery)
    gallery_samples = all_samples[:-2]
    impostor_samples = all_samples[-2:]

    engine = FaceEngine()
    settings = dict(DEFAULT_SETTINGS)

    enrolled = []
    for stu, img in gallery_samples:
        ext = engine.extract_enrollment_sample(img, settings)
        if ext.get('ok'):
            enrolled.append({
                'roll': stu['roll'],
                'name': stu['name'],
                'reg_no': stu.get('reg_no', ''),
                'embeddings': [ext['embedding']],
            })
    engine.set_templates(enrolled)

    scenarios = {
        'baseline_clear': lambda im: im,
        'low_light_enhanced': degrade_low_light,
        'gaussian_blur': degrade_blur,
        'lower_face_occlusion': degrade_occlusion,
        'small_face_scale': degrade_small_face,
    }

    report = {
        'evaluated_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'production_models': {
            'detector': 'face_detection_yunet_2023mar.onnx',
            'recognizer': 'face_recognition_sface_2021dec.onnx',
            'embedding_dim': 128,
            'tracker': 'Custom Two-Stage ByteTrack-Inspired Associator',
        },
        'gallery_count': len(enrolled),
        'impostor_count': len(impostor_samples),
        'max_rss_mb': round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024 * 1024 if sys.platform == 'darwin' else 1024), 1),
        'scenarios': {},
        'candidates_evaluated': [
            {
                'name': 'YuNet 2023 + SFace 2021 (Production Baseline)',
                'license': 'MIT / Apache-2.0',
                'status': 'RETAINED AS PRODUCTION BASELINE',
            },
            {
                'name': 'InsightFace Buffalo_L / ArcFace',
                'license': 'Non-commercial research weights only',
                'status': 'EXCLUDED BY LICENSE POLICY (not deployed in institutional production without commercial license)',
            },
        ],
    }

    # False-detection test on synthetic noise blank frames
    false_det = 0
    for seed in range(5):
        rng = np.random.default_rng(seed)
        noise = rng.integers(0, 255, (360, 640, 3), dtype=np.uint8)
        false_det += len(engine.detect_faces(noise, min_score=float(settings['min_face_score'])))
    report['blank_noise_false_detections_5_frames'] = false_det

    for sc_name, fn in scenarios.items():
        latencies = []
        detected = 0
        tp = 0
        fn_count = 0
        fp_impostor = 0
        cpu_t0 = time.process_time()

        for stu, img in gallery_samples:
            probe = fn(img)
            t0 = time.time()
            luma = compute_luma(probe)
            light = classify_lighting(luma, float(settings['low_light_luma_threshold']))
            work = enhance_low_light_frame(probe, luma, float(settings['low_light_luma_threshold']))[0] if light == 'low_light' else probe
            faces = engine.detect_faces(work, min_score=float(settings['min_face_score']))
            if faces:
                detected += 1
                feat = engine.extract_feature(work, faces[0])
                m = engine.match_embedding(feat, settings, lighting_status=light)
                if m['matched'] and int(m['roll']) == int(stu['roll']):
                    tp += 1
                else:
                    fn_count += 1
            else:
                fn_count += 1
            latencies.append((time.time() - t0) * 1000.0)

        for _, imp_img in impostor_samples:
            probe = fn(imp_img)
            luma = compute_luma(probe)
            light = classify_lighting(luma, float(settings['low_light_luma_threshold']))
            faces = engine.detect_faces(probe, min_score=float(settings['min_face_score']))
            if faces:
                feat = engine.extract_feature(probe, faces[0])
                m = engine.match_embedding(feat, settings, lighting_status=light)
                if m['matched']:
                    fp_impostor += 1

        cpu_ms = round((time.process_time() - cpu_t0) * 1000.0, 1)
        n = max(1, len(gallery_samples))
        avg_lat = round(float(np.mean(latencies)), 2) if latencies else 0.0
        report['scenarios'][sc_name] = {
            'detection_recall_pct': round((detected / n) * 100.0, 1),
            'recognition_recall_pct': round((tp / n) * 100.0, 1),
            'false_rejection_rate_pct': round((fn_count / n) * 100.0, 1),
            'impostor_false_accepts': fp_impostor,
            'impostor_far_pct': round((fp_impostor / max(1, len(impostor_samples))) * 100.0, 1),
            'avg_latency_ms': avg_lat,
            'estimated_max_fps': round(1000.0 / avg_lat, 1) if avg_lat > 0 else 0.0,
            'cpu_time_ms': cpu_ms,
        }

    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='CampusVision Isolated AI Benchmark')
    parser.add_argument('--samples', type=int, default=12)
    parser.add_argument('--out', default=os.path.join(AI_DIR, 'benchmark_report.json'))
    args = parser.parse_args()
    res = run_benchmark(max_samples=args.samples)
    with open(args.out, 'w', encoding='utf-8') as f:
        json.dump(res, f, indent=2)
    print(json.dumps(res, indent=2))
