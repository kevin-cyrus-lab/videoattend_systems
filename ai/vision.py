import base64
import json
import os
import threading
import time
import uuid

import cv2
import numpy as np

from config import CACHE_FILE, DET_MODEL, PHOTOS_DIR, REC_MODEL


def compute_luma(img: np.ndarray) -> float:
    if img is None or img.size == 0:
        return 0.0
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if len(img.shape) == 3 else img
    return float(np.mean(gray))


def classify_lighting(luma: float, low_threshold: float = 55.0) -> str:
    if luma < low_threshold:
        return 'low_light'
    if luma > 215.0:
        return 'overexposed'
    return 'normal'


def enhance_low_light_frame(img: np.ndarray, luma: float, low_threshold: float = 55.0):
    """Apply adaptive CLAHE + gentle gamma lift ONLY when frame is genuinely under-lit."""
    if img is None or img.size == 0 or luma >= low_threshold:
        return img, False
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB)
    l_chan, a_chan, b_chan = cv2.split(lab)
    clahe = cv2.createCLAHE(clipLimit=2.2, tileGridSize=(8, 8))
    l_eq = clahe.apply(l_chan)
    merged = cv2.merge((l_eq, a_chan, b_chan))
    enhanced = cv2.cvtColor(merged, cv2.COLOR_LAB2BGR)
    # Gentle gamma lift for very dark scenes (< 35 luma)
    if luma < 35.0:
        gamma = 0.72
        table = np.array([((i / 255.0) ** gamma) * 255 for i in range(256)], dtype=np.uint8)
        enhanced = cv2.LUT(enhanced, table)
    return enhanced, True


def compute_blur_score(face_crop: np.ndarray) -> float:
    if face_crop is None or face_crop.size == 0:
        return 0.0
    gray = cv2.cvtColor(face_crop, cv2.COLOR_BGR2GRAY) if len(face_crop.shape) == 3 else face_crop
    # Normalize crop size so sharpness metric is invariant to camera resolution/distance
    norm = cv2.resize(gray, (112, 112), interpolation=cv2.INTER_AREA)
    return float(cv2.Laplacian(norm, cv2.CV_64F).var())


def detect_occlusion_hint(face_crop: np.ndarray) -> str:
    """Fast lightweight upper-vs-lower face texture heuristic for mask/eyewear/cap conditions."""
    if face_crop is None or face_crop.size == 0 or face_crop.shape[0] < 24 or face_crop.shape[1] < 24:
        return 'none'
    gray = cv2.cvtColor(face_crop, cv2.COLOR_BGR2GRAY) if len(face_crop.shape) == 3 else face_crop
    norm = cv2.resize(gray, (64, 64), interpolation=cv2.INTER_AREA)
    upper = norm[8:30, 8:56]
    lower = norm[36:58, 10:54]
    upper_var = float(cv2.Laplacian(upper, cv2.CV_64F).var())
    lower_var = float(cv2.Laplacian(lower, cv2.CV_64F).var())
    upper_std = float(np.std(upper))
    lower_std = float(np.std(lower))
    upper_luma = float(np.mean(upper))

    if upper_var > 20.0 and lower_var < upper_var * 0.32 and lower_std < 26.0:
        return 'mask_suspected'
    if lower_var > 20.0 and (upper_luma < 44.0 or (upper_var < lower_var * 0.32 and upper_std < 26.0)):
        return 'eyewear_or_cap'
    return 'none'


def bbox_iou(a, b) -> float:
    ax1, ay1, aw, ah = a
    bx1, by1, bw, bh = b
    ax2, ay2 = ax1 + aw, ay1 + ah
    bx2, by2 = bx1 + bw, by1 + bh
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    iw, ih = max(0, ix2 - ix1), max(0, iy2 - iy1)
    inter = iw * ih
    if inter <= 0:
        return 0.0
    union = aw * ah + bw * bh - inter
    return float(inter / max(union, 1e-6))


class FaceEngine:
    def __init__(self):
        for p in (DET_MODEL, REC_MODEL):
            if not os.path.exists(p):
                raise FileNotFoundError(f'Required ONNX model missing: {p}')

        self.detector = cv2.FaceDetectorYN.create(DET_MODEL, '', (320, 320), 0.70, 0.3, 5000)
        self.recognizer = cv2.FaceRecognizerSF.create(REC_MODEL, '')
        self.det_lock = threading.Lock()
        self.rec_lock = threading.Lock()
        self.store_lock = threading.RLock()
        self.students = []  # [{'roll': int, 'student_id': str, 'reg_no': str, 'name': str, 'templates': [np.ndarray]}]
        self.template_count = 0

    def detect_faces(self, img: np.ndarray, min_score: float = 0.80, max_faces: int = 16):
        if img is None or img.size == 0:
            return []
        h, w = img.shape[:2]
        with self.det_lock:
            self.detector.setInputSize((w, h))
            _, faces = self.detector.detect(img)
        if faces is None or len(faces) == 0:
            return []
        filtered = [f for f in faces if float(f[14]) >= min_score]
        filtered.sort(key=lambda f: float(f[2] * f[3]), reverse=True)
        return filtered[:max_faces]

    def extract_feature(self, img: np.ndarray, face) -> np.ndarray:
        with self.rec_lock:
            aligned = self.recognizer.alignCrop(img, face)
            feat = self.recognizer.feature(aligned)
        return feat.copy()

    def assess_face(self, img: np.ndarray, face, settings: dict):
        ih, iw = img.shape[:2]
        x, y, w, h = [int(v) for v in face[:4]]
        det_score = float(face[14])
        x1 = max(0, x)
        y1 = max(0, y)
        x2 = min(iw, x + max(1, w))
        y2 = min(ih, y + max(1, h))
        crop = img[y1:y2, x1:x2]

        blur = compute_blur_score(crop)
        face_luma = compute_luma(crop)
        occlusion_hint = detect_occlusion_hint(crop)
        min_sz = int(settings.get('min_face_size_px', 48))
        blur_th = float(settings.get('blur_threshold', 45.0))
        low_luma_th = float(settings.get('low_light_luma_threshold', 55.0))
        min_score = float(settings.get('min_face_score', 0.80))
        occ_floor = max(0.55, min_score - 0.14)

        issues = []
        if min(w, h) < min_sz:
            issues.append('face_too_small')
        if blur < blur_th:
            issues.append('blurry')
        if face_luma < low_luma_th:
            issues.append('low_light')
        if det_score < min_score:
            if occlusion_hint != 'none' and det_score >= occ_floor and ('blurry' not in issues) and ('face_too_small' not in issues):
                issues.append(occlusion_hint)
            else:
                issues.append('low_detection_confidence')

        # Composite quality score 0..100
        size_score = min(1.0, min(w, h) / max(min_sz * 2.0, 1.0))
        blur_norm = min(1.0, blur / max(blur_th * 2.5, 1.0))
        luma_norm = 1.0 if 55.0 <= face_luma <= 200.0 else max(0.25, min(face_luma / 60.0, 1.0))
        quality_score = round((0.35 * det_score + 0.35 * blur_norm + 0.20 * size_score + 0.10 * luma_norm) * 100.0, 1)

        usable = ('face_too_small' not in issues) and ('blurry' not in issues) and ('low_detection_confidence' not in issues)
        return {
            'bbox': (x1, y1, max(1, x2 - x1), max(1, y2 - y1)),
            'det_score': round(det_score * 100.0, 1),
            'blur_score': round(blur, 1),
            'luma_score': round(face_luma, 1),
            'face_size': min(w, h),
            'quality_score': quality_score,
            'occlusion_hint': occlusion_hint,
            'issues': issues,
            'usable': usable,
            'crop': crop,
        }

    def match_embedding(self, feat: np.ndarray, settings: dict, lighting_status: str = 'normal'):
        threshold = float(settings.get('recognition_threshold', 0.45))
        margin = float(settings.get('recognition_margin', 0.05))
        # Slightly stricter threshold in low-light to prevent noisy false positives
        effective_threshold = threshold + (0.03 if lighting_status == 'low_light' else 0.0)

        with self.store_lock:
            if not self.students:
                return {
                    'matched': False,
                    'roll': None,
                    'name': 'Unknown',
                    'reg_no': '',
                    'student_id': '',
                    'confidence': 0.0,
                    'raw_cosine': 0.0,
                    'margin_delta': 0.0,
                    'reason': 'no_enrolled_students',
                }

            student_scores = []
            for st in self.students:
                best_for_student = -1.0
                for tmpl in st['templates']:
                    sc = float(self.recognizer.match(feat, tmpl, cv2.FaceRecognizerSF_FR_COSINE))
                    if sc > best_for_student:
                        best_for_student = sc
                if best_for_student > -1.0:
                    student_scores.append((best_for_student, st))

        student_scores.sort(key=lambda item: item[0], reverse=True)
        if not student_scores:
            return {
                'matched': False, 'roll': None, 'name': 'Unknown',
                'reg_no': '', 'student_id': '', 'confidence': 0.0,
                'raw_cosine': 0.0, 'margin_delta': 0.0, 'reason': 'no_templates',
            }

        top_score, top_student = student_scores[0]
        second_score = student_scores[1][0] if len(student_scores) > 1 else 0.0
        margin_delta = top_score - second_score if len(student_scores) > 1 else 1.0

        if top_score >= effective_threshold and (len(student_scores) == 1 or margin_delta >= margin):
            return {
                'matched': True,
                'roll': top_student['roll'],
                'name': top_student['name'],
                'reg_no': top_student.get('reg_no', ''),
                'student_id': top_student.get('student_id', ''),
                'confidence': round(max(0.0, min(100.0, top_score * 100.0)), 1),
                'raw_cosine': round(top_score, 4),
                'margin_delta': round(margin_delta, 4),
                'reason': 'matched',
            }

        reason = 'below_threshold' if top_score < effective_threshold else 'ambiguous_margin'
        return {
            'matched': False,
            'roll': None,
            'name': 'Unknown',
            'reg_no': '',
            'student_id': '',
            'confidence': round(max(0.0, min(100.0, top_score * 100.0)), 1),
            'raw_cosine': round(top_score, 4),
            'margin_delta': round(margin_delta, 4),
            'reason': reason,
        }

    def set_templates(self, students_payload: list):
        """Replace in-memory gallery from backend-synced decrypted templates."""
        new_students = []
        total_templates = 0
        for item in students_payload:
            vectors = []
            for vec in item.get('embeddings', []):
                arr = np.array(vec, dtype=np.float32).reshape(1, -1)
                vectors.append(arr)
            if vectors:
                new_students.append({
                    'roll': int(item['roll']),
                    'student_id': item.get('student_id', ''),
                    'reg_no': item.get('reg_no', ''),
                    'name': item.get('name', ''),
                    'templates': vectors,
                })
                total_templates += len(vectors)

        with self.store_lock:
            self.students = new_students
            self.template_count = total_templates
        return len(new_students), total_templates

    def load_from_cache_photos(self, settings: dict):
        """Fallback loader from students_cache.json + server/uploads/photos."""
        if not os.path.exists(CACHE_FILE):
            with self.store_lock:
                self.students = []
                self.template_count = 0
            return 0, 0
        with open(CACHE_FILE, 'r', encoding='utf-8') as f:
            raw_students = json.load(f)

        loaded = []
        total_templates = 0
        for s in raw_students:
            photo = s.get('photo')
            if not photo:
                continue
            path = os.path.join(PHOTOS_DIR, photo)
            if not os.path.exists(path):
                continue
            img = cv2.imread(path)
            if img is None:
                continue
            faces = self.detect_faces(img, min_score=0.65, max_faces=3)
            if not faces:
                continue
            feat = self.extract_feature(img, faces[0])
            loaded.append({
                'roll': int(s['roll']),
                'student_id': s.get('student_id', ''),
                'reg_no': s.get('reg_no', ''),
                'name': s['name'],
                'templates': [feat],
            })
            total_templates += 1

        with self.store_lock:
            self.students = loaded
            self.template_count = total_templates
        return len(loaded), total_templates

    def extract_enrollment_sample(self, img: np.ndarray, settings: dict, exclude_roll=None):
        """Validate enrollment image quality, extract 128-D embedding, and check for duplicate faces."""
        if img is None or img.size == 0:
            return {'ok': False, 'error': 'Invalid or empty image'}

        luma = compute_luma(img)
        lighting = classify_lighting(luma, float(settings.get('low_light_luma_threshold', 55.0)))
        faces = self.detect_faces(img, min_score=0.70, max_faces=5)
        if len(faces) == 0:
            return {'ok': False, 'error': 'No clear face detected in enrollment image.'}
        if len(faces) > 1:
            return {'ok': False, 'error': f'Detected {len(faces)} faces. Enrollment requires exactly one person in frame.'}

        face = faces[0]
        enroll_settings = {
            **settings,
            'min_face_size_px': min(40, int(settings.get('min_face_size_px', 36))),
            'blur_threshold': max(35.0, float(settings.get('blur_threshold', 22.0))),
        }
        assessment = self.assess_face(img, face, enroll_settings)
        if 'blurry' in assessment['issues']:
            return {
                'ok': False,
                'error': f"Face image is too blurry (sharpness {assessment['blur_score']} < {enroll_settings['blur_threshold']}). Upload a sharper photo.",
                'quality': {k: v for k, v in assessment.items() if k != 'crop'},
            }
        if 'face_too_small' in assessment['issues']:
            return {
                'ok': False,
                'error': f"Face resolution is too small ({assessment['face_size']}px). Move closer or use a higher-resolution photo.",
                'quality': {k: v for k, v in assessment.items() if k != 'crop'},
            }

        feat = self.extract_feature(img, face)
        embedding_list = feat.flatten().astype(float).tolist()

        # Check duplicate face against other registered students
        duplicate_warning = None
        with self.store_lock:
            best_other_score = -1.0
            best_other = None
            for st in self.students:
                if exclude_roll is not None and int(st['roll']) == int(exclude_roll):
                    continue
                for tmpl in st['templates']:
                    sc = float(self.recognizer.match(feat, tmpl, cv2.FaceRecognizerSF_FR_COSINE))
                    if sc > best_other_score:
                        best_other_score = sc
                        best_other = st
            if best_other and best_other_score >= float(settings.get('recognition_threshold', 0.45)):
                duplicate_warning = {
                    'roll': best_other['roll'],
                    'name': best_other['name'],
                    'similarity': round(best_other_score * 100.0, 1),
                    'message': f"Face closely matches already enrolled student {best_other['name']} (Roll {best_other['roll']}, {round(best_other_score * 100.0, 1)}%).",
                }

        return {
            'ok': True,
            'embedding': embedding_list,
            'lighting_status': lighting,
            'quality_score': assessment['quality_score'],
            'blur_score': assessment['blur_score'],
            'luma_score': assessment['luma_score'],
            'face_size': assessment['face_size'],
            'det_score': assessment['det_score'],
            'duplicate_warning': duplicate_warning,
        }


class CameraTracker:
    """Per-camera multi-person two-stage (ByteTrack-inspired) face tracker with temporal consistency & deduplication."""

    def __init__(self, camera_role: str, camera_uid: str = None):
        self.camera_role = camera_role
        self.camera_uid = camera_uid or camera_role
        self.tracks = {}  # track_id -> dict
        self.cooldowns = {}  # roll -> last_emitted_ts
        self.track_seq = 0
        self.lock = threading.Lock()

    def _next_track_id(self) -> str:
        self.track_seq += 1
        if self.camera_role == 'entry':
            prefix = 'ENT'
        elif self.camera_role == 'exit':
            prefix = 'EXT'
        else:
            clean = ''.join(ch for ch in str(self.camera_uid).upper() if ch.isalnum())[:6] or 'CAM'
            prefix = clean
        return f'{prefix}-T{self.track_seq:04d}'

    def reset(self):
        with self.lock:
            self.tracks.clear()
            self.cooldowns.clear()

    def active_counts(self):
        with self.lock:
            known_active = sum(1 for t in self.tracks.values() if t['emitted_state'] == 'confirmed_known')
            unknown_active = sum(1 for t in self.tracks.values() if t['emitted_state'] == 'confirmed_unknown')
            return {
                'total_tracks': len(self.tracks),
                'known_tracks': known_active,
                'unknown_tracks': unknown_active,
            }

    def update(self, img: np.ndarray, engine: FaceEngine, settings: dict, zone: dict = None, full_img: np.ndarray = None, det_scale: float = 1.0):
        now = time.time()
        luma = compute_luma(img)
        low_luma_th = float(settings.get('low_light_luma_threshold', 55.0))
        lighting_status = classify_lighting(luma, low_luma_th)

        proc_img = img
        enhanced_applied = False
        if settings.get('enhance_low_light', True) and lighting_status == 'low_light':
            proc_img, enhanced_applied = enhance_low_light_frame(img, luma, low_luma_th)

        min_score = float(settings.get('min_face_score', 0.72))
        occ_floor = max(0.55, min_score - 0.14)
        recovery_score = max(0.45, min(occ_floor - 0.08, 0.56))
        raw_faces = engine.detect_faces(proc_img, min_score=recovery_score)
        ih, iw = proc_img.shape[:2]

        # Optional doorway zone filter (normalized x1,y1,x2,y2)
        if zone and all(k in zone for k in ('x1', 'y1', 'x2', 'y2')):
            zx1, zy1, zx2, zy2 = zone['x1'] * iw, zone['y1'] * ih, zone['x2'] * iw, zone['y2'] * ih
            zone_faces = []
            for f in raw_faces:
                cx = f[0] + f[2] / 2.0
                cy = f[1] + f[3] / 2.0
                if zx1 <= cx <= zx2 and zy1 <= cy <= zy2:
                    zone_faces.append(f)
            raw_faces = zone_faces

        faces = [f for f in raw_faces if len(f) < 15 or float(f[14]) >= occ_floor]
        low_faces = [f for f in raw_faces if len(f) >= 15 and float(f[14]) < occ_floor]

        # Map detected faces back to full-resolution frame when available so SFace & quality run on native pixels
        eval_img = full_img if full_img is not None else proc_img
        if full_img is not None and enhanced_applied:
            eval_img, _ = enhance_low_light_frame(full_img, luma, low_luma_th)
        eih, eiw = eval_img.shape[:2]
        inv_scale = (1.0 / det_scale) if (full_img is not None and det_scale > 0 and det_scale != 1.0) else 1.0

        expiry_s = float(settings.get('track_expiry_seconds', 6.0))
        cooldown_s = float(settings.get('event_cooldown_seconds', 20.0))
        confirm_frames = max(1, int(settings.get('confirmation_frames', 2)))
        store_thumb = bool(settings.get('store_unknown_thumbnails', False))

        with self.lock:
            # Expire stale tracks
            expired_ids = [tid for tid, t in self.tracks.items() if now - t['last_seen'] > expiry_s]
            for tid in expired_ids:
                del self.tracks[tid]

            detections = []
            used_tracks = set()

            for det_face in faces:
                if inv_scale != 1.0:
                    face = det_face.copy()
                    face[:14] = face[:14] * inv_scale
                else:
                    face = det_face
                ass = engine.assess_face(eval_img, face, settings)
                bbox = ass['bbox']
                feat = None
                match_res = None
                if ass['usable']:
                    feat = engine.extract_feature(eval_img, face)
                    match_res = engine.match_embedding(feat, settings, lighting_status=lighting_status)
                else:
                    match_res = {
                        'matched': False, 'roll': None, 'name': 'LowQuality',
                        'reg_no': '', 'student_id': '', 'confidence': 0.0,
                        'reason': ','.join(ass['issues']),
                    }

                # Match to existing track via IoU or centroid + embedding continuity
                best_tid = None
                best_score = 0.0
                cx, cy = bbox[0] + bbox[2] / 2.0, bbox[1] + bbox[3] / 2.0
                diag = max((eiw ** 2 + eih ** 2) ** 0.5, 1.0)

                for tid, tr in self.tracks.items():
                    if tid in used_tracks:
                        continue
                    iou = bbox_iou(bbox, tr['bbox'])
                    tcx, tcy = tr['bbox'][0] + tr['bbox'][2] / 2.0, tr['bbox'][1] + tr['bbox'][3] / 2.0
                    dist_norm = (((cx - tcx) ** 2 + (cy - tcy) ** 2) ** 0.5) / diag
                    spatial = iou if iou > 0.15 else max(0.0, 1.0 - dist_norm * 6.0) * 0.45

                    emb_sim = 0.0
                    if feat is not None and tr['last_embedding'] is not None:
                        emb_sim = float(engine.recognizer.match(feat, tr['last_embedding'], cv2.FaceRecognizerSF_FR_COSINE))
                    combined = spatial * 0.65 + max(0.0, emb_sim) * 0.35
                    if (iou >= 0.2 or dist_norm < 0.12 or emb_sim >= 0.55) and combined > best_score:
                        best_score = combined
                        best_tid = tid

                if best_tid is None:
                    best_tid = self._next_track_id()
                    self.tracks[best_tid] = {
                        'track_id': best_tid,
                        'bbox': bbox,
                        'first_seen': now,
                        'last_seen': now,
                        'observations': 0,
                        'usable_observations': 0,
                        'known_votes': {},  # roll -> {'count': int, 'confs': [], 'meta': dict}
                        'unknown_votes': 0,
                        'best_det_conf': ass['det_score'],
                        'best_quality': ass['quality_score'],
                        'best_match_conf': 0.0,
                        'last_embedding': feat,
                        'embedding_buffer': [],
                        'occlusion_hint': ass.get('occlusion_hint', 'none'),
                        'occluded_observations': 0,
                        'emitted_state': 'pending',  # pending | confirmed_known | confirmed_unknown | cooldown_suppressed | spoof_blocked
                        'emitted_roll': None,
                        'unknown_uid': None,
                        'last_heartbeat': 0.0,
                        'bbox_history': [],
                        'landmark_history': [],
                        'liveness_flag': 'experimental_heuristic_only',
                        'best_crop_b64': None,
                    }

                used_tracks.add(best_tid)
                tr = self.tracks[best_tid]
                tr['bbox'] = bbox
                tr['last_seen'] = now
                tr['observations'] += 1
                tr['best_det_conf'] = max(tr['best_det_conf'], ass['det_score'])
                tr['best_quality'] = max(tr['best_quality'], ass['quality_score'])
                if ass.get('occlusion_hint', 'none') != 'none':
                    tr['occlusion_hint'] = ass['occlusion_hint']
                    if ass['occlusion_hint'] in ass.get('issues', []):
                        tr['occluded_observations'] += 1

                if feat is not None:
                    tr['last_embedding'] = feat
                    norm_val = float(np.linalg.norm(feat))
                    if norm_val > 1e-6:
                        tr['embedding_buffer'].append(feat / norm_val)
                        if len(tr['embedding_buffer']) > 5:
                            tr['embedding_buffer'].pop(0)
                    # Multi-frame temporal embedding fusion improves accuracy under masks, caps & motion
                    if len(tr['embedding_buffer']) >= 2:
                        fused_raw = np.mean(np.vstack(tr['embedding_buffer']), axis=0, keepdims=True).astype(np.float32)
                        fused_norm = float(np.linalg.norm(fused_raw))
                        if fused_norm > 1e-6:
                            fused_match = engine.match_embedding(fused_raw / fused_norm, settings, lighting_status=lighting_status)
                            if fused_match['matched'] and (not match_res['matched'] or fused_match['confidence'] > match_res['confidence']):
                                match_res = fused_match

                tr['bbox_history'].append((now, bbox[0], bbox[1], bbox[2], bbox[3]))
                if len(tr['bbox_history']) > 12:
                    tr['bbox_history'].pop(0)

                if len(face) >= 14 and bbox[2] > 0 and bbox[3] > 0:
                    lm_rel = [
                        (float(face[4]) - bbox[0]) / bbox[2], (float(face[5]) - bbox[1]) / bbox[3],
                        (float(face[6]) - bbox[0]) / bbox[2], (float(face[7]) - bbox[1]) / bbox[3],
                        (float(face[8]) - bbox[0]) / bbox[2], (float(face[9]) - bbox[1]) / bbox[3],
                    ]
                    tr['landmark_history'].append(lm_rel)
                    if len(tr['landmark_history']) > 12:
                        tr['landmark_history'].pop(0)

                # Anti-spoof static-photo/screen heuristic (zero micro-motion + flat landmark parallax >= 2s)
                if len(tr['bbox_history']) >= 5 and (now - tr['bbox_history'][0][0]) >= 2.0:
                    xs = [b[1] for b in tr['bbox_history']]
                    ys = [b[2] for b in tr['bbox_history']]
                    bbox_span_ok = (max(xs) - min(xs)) < 1.5 and (max(ys) - min(ys)) < 1.5
                    lm_span = 1.0
                    if len(tr['landmark_history']) >= 5:
                        arr = np.array(tr['landmark_history'], dtype=np.float32)
                        lm_span = float(np.max(np.ptp(arr, axis=0)))
                    if bbox_span_ok and lm_span < 0.018:
                        tr['liveness_flag'] = 'spoof_suspected'
                    elif not bbox_span_ok:
                        tr['liveness_flag'] = 'live_motion_ok'
                elif len(tr['bbox_history']) >= 3:
                    xs = [b[1] for b in tr['bbox_history']]
                    ys = [b[2] for b in tr['bbox_history']]
                    if (max(xs) - min(xs)) >= 2.0 or (max(ys) - min(ys)) >= 2.0:
                        tr['liveness_flag'] = 'live_motion_ok'

                if ass['usable']:
                    tr['usable_observations'] += 1
                    if match_res['matched']:
                        r = match_res['roll']
                        bucket = tr['known_votes'].setdefault(r, {'count': 0, 'confs': [], 'meta': match_res})
                        bucket['count'] += 1
                        bucket['confs'].append(match_res['confidence'])
                        bucket['meta'] = match_res
                        tr['best_match_conf'] = max(tr['best_match_conf'], match_res['confidence'])
                    else:
                        tr['unknown_votes'] += 1
                        tr['best_match_conf'] = max(tr['best_match_conf'], match_res['confidence'])
                        if store_thumb and tr['best_crop_b64'] is None and ass['crop'].size > 0:
                            thumb = cv2.resize(ass['crop'], (96, 96))
                            ok_jpg, jpg = cv2.imencode('.jpg', thumb, [cv2.IMWRITE_JPEG_QUALITY, 75])
                            if ok_jpg:
                                tr['best_crop_b64'] = base64.b64encode(jpg.tobytes()).decode('ascii')

                detections.append({
                    'track_id': best_tid,
                    'bbox': bbox,
                    'usable': ass['usable'],
                    'quality_score': ass['quality_score'],
                    'det_score': ass['det_score'],
                    'occlusion_hint': ass.get('occlusion_hint', 'none'),
                    'issues': ass['issues'],
                    'matched': match_res['matched'],
                    'roll': match_res['roll'],
                    'name': match_res['name'],
                    'confidence': match_res['confidence'],
                    'emitted_state': tr['emitted_state'],
                    'liveness_flag': tr['liveness_flag'],
                })

            # Stage 2 (ByteTrack-style occlusion recovery): associate low-score detections to unmatched active tracks ONLY
            diag = max((eiw ** 2 + eih ** 2) ** 0.5, 1.0)
            for det_face in low_faces:
                if inv_scale != 1.0:
                    face = det_face.copy()
                    face[:14] = face[:14] * inv_scale
                else:
                    face = det_face
                lb = [int(max(0, round(v))) for v in face[:4]]
                lcx, lcy = lb[0] + lb[2] / 2.0, lb[1] + lb[3] / 2.0
                best_tid = None
                best_spatial = 0.0
                for tid, tr in self.tracks.items():
                    if tid in used_tracks:
                        continue
                    iou = bbox_iou(lb, tr['bbox'])
                    tcx, tcy = tr['bbox'][0] + tr['bbox'][2] / 2.0, tr['bbox'][1] + tr['bbox'][3] / 2.0
                    dist_norm = (((lcx - tcx) ** 2 + (lcy - tcy) ** 2) ** 0.5) / diag
                    spatial = iou if iou > 0.2 else max(0.0, 1.0 - dist_norm * 7.0) * 0.4
                    if (iou >= 0.25 or dist_norm < 0.09) and spatial > best_spatial:
                        best_spatial = spatial
                        best_tid = tid
                if best_tid is not None:
                    used_tracks.add(best_tid)
                    tr = self.tracks[best_tid]
                    tr['bbox'] = tuple(lb)
                    tr['last_seen'] = now

            # Evaluate tracks for confirmed attendance or unknown events
            emitted_events = []
            event_type_val = self.camera_role if self.camera_role in ('entry', 'exit') else 'observation'
            for tid, tr in self.tracks.items():
                needed_frames = confirm_frames + (1 if tr.get('occluded_observations', 0) > 0 and confirm_frames >= 1 else 0)
                if tr['usable_observations'] < needed_frames:
                    continue

                # Check if a registered student has majority consistent votes
                best_roll = None
                best_vote = None
                for r, v in tr['known_votes'].items():
                    if v['count'] >= needed_frames and (best_vote is None or v['count'] > best_vote['count']):
                        best_roll = r
                        best_vote = v

                if best_roll is not None and tr['emitted_state'] in ('pending', 'confirmed_unknown'):
                    if tr['liveness_flag'] == 'spoof_suspected':
                        tr['emitted_state'] = 'spoof_blocked'
                        meta = best_vote['meta']
                        avg_conf = round(sum(best_vote['confs']) / len(best_vote['confs']), 1)
                        emitted_events.append({
                            'event_uid': str(uuid.uuid4()),
                            'camera_uid': self.camera_uid,
                            'camera_role': self.camera_role,
                            'event_type': 'spoof_alert',
                            'is_unknown': False,
                            'roll': best_roll,
                            'name': meta['name'],
                            'reg_no': meta.get('reg_no', ''),
                            'track_id': tid,
                            'confidence': avg_conf,
                            'face_quality': tr['best_quality'],
                            'lighting_status': lighting_status,
                            'liveness_flag': 'spoof_suspected',
                            'occlusion_hint': tr.get('occlusion_hint', 'none'),
                            'occurred_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(now)),
                        })
                        continue

                    last_emit = self.cooldowns.get(best_roll, 0.0)
                    if now - last_emit < cooldown_s:
                        tr['emitted_state'] = 'cooldown_suppressed'
                        continue

                    avg_conf = round(sum(best_vote['confs']) / len(best_vote['confs']), 1)
                    meta = best_vote['meta']
                    self.cooldowns[best_roll] = now
                    tr['emitted_state'] = 'confirmed_known'
                    tr['emitted_roll'] = best_roll
                    emitted_events.append({
                        'event_uid': str(uuid.uuid4()),
                        'camera_uid': self.camera_uid,
                        'camera_role': self.camera_role,
                        'event_type': event_type_val,
                        'is_unknown': False,
                        'roll': best_roll,
                        'name': meta['name'],
                        'reg_no': meta.get('reg_no', ''),
                        'track_id': tid,
                        'confidence': avg_conf,
                        'face_quality': tr['best_quality'],
                        'lighting_status': lighting_status,
                        'liveness_flag': tr['liveness_flag'],
                        'occlusion_hint': tr.get('occlusion_hint', 'none'),
                        'occurred_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(now)),
                    })
                elif best_roll is None and tr['unknown_votes'] >= needed_frames:
                    if tr['emitted_state'] == 'pending':
                        tr['emitted_state'] = 'confirmed_unknown'
                        tr['unknown_uid'] = str(uuid.uuid4())
                        tr['last_heartbeat'] = now
                        emitted_events.append({
                            'event_uid': tr['unknown_uid'],
                            'camera_uid': self.camera_uid,
                            'camera_role': self.camera_role,
                            'event_type': event_type_val,
                            'is_unknown': True,
                            'unknown_action': 'create',
                            'track_id': tid,
                            'confidence': tr['best_match_conf'],
                            'detection_confidence': tr['best_det_conf'],
                            'observation_count': tr['observations'],
                            'lighting_status': lighting_status,
                            'thumbnail_b64': tr['best_crop_b64'] if store_thumb else None,
                            'occurred_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(now)),
                        })
                    elif tr['emitted_state'] == 'confirmed_unknown' and (now - tr['last_heartbeat']) >= 2.5:
                        tr['last_heartbeat'] = now
                        emitted_events.append({
                            'event_uid': tr['unknown_uid'],
                            'camera_uid': self.camera_uid,
                            'camera_role': self.camera_role,
                            'event_type': event_type_val,
                            'is_unknown': True,
                            'unknown_action': 'update',
                            'track_id': tid,
                            'confidence': tr['best_match_conf'],
                            'detection_confidence': tr['best_det_conf'],
                            'observation_count': tr['observations'],
                            'lighting_status': lighting_status,
                            'occurred_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(now)),
                        })

        return {
            'luma': round(luma, 1),
            'lighting_status': lighting_status,
            'enhanced_applied': enhanced_applied,
            'detections': detections,
            'events': emitted_events,
            'tracks': self.active_counts(),
        }
