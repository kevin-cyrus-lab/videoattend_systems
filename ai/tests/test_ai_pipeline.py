import json
import os
import sys
import unittest
from unittest.mock import patch

import cv2
import numpy as np

AI_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
ROOT_DIR = os.path.abspath(os.path.join(AI_DIR, '..'))
PHOTOS_DIR = os.path.join(ROOT_DIR, 'server', 'uploads', 'photos')
CACHE_FILE = os.path.join(AI_DIR, 'students_cache.json')

sys.path.insert(0, AI_DIR)

from camera_manager import CameraWorker, EventDispatcher  # noqa: E402
from config import DEFAULT_SETTINGS, mask_rtsp_url  # noqa: E402
from diagnostics import run_camera_diagnostics, validate_rtsp_url  # noqa: E402
from vision import CameraTracker, FaceEngine, classify_lighting, enhance_low_light_frame  # noqa: E402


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

        # Enroll ONLY the first sample; keep the second sample UNREGISTERED to test unknown rejection!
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
        # Frame 1 -> pending (confirmation_frames=2)
        r1 = tracker.update(self.enrolled_img, self.engine, self.settings)
        self.assertEqual(len(r1['events']), 0)
        # Frame 2 -> confirms 1 entry event
        r2 = tracker.update(self.enrolled_img, self.engine, self.settings)
        self.assertEqual(len(r2['events']), 1)
        self.assertEqual(r2['events'][0]['roll'], self.enrolled_student['roll'])
        self.assertEqual(r2['events'][0]['camera_role'], 'entry')
        # Frame 3..5 -> no duplicate events
        for _ in range(3):
            rn = tracker.update(self.enrolled_img, self.engine, self.settings)
            self.assertEqual(len(rn['events']), 0)

        # Wait past track expiry & cooldown, then re-enter -> new valid entry event
        import time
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
        # Composite enrolled face and unregistered face side by side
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

    def test_camera_isolation_and_diagnostics(self):
        # Masking never leaks credentials
        masked = mask_rtsp_url('rtsp://admin:MySecretPass@172.33.15.102:554/stream1')
        self.assertNotIn('MySecretPass', masked)

        val = validate_rtsp_url('http://172.33.15.101')
        self.assertFalse(val['valid'])

        # Mocked unreachable TCP check must never fabricate connected status
        with patch('diagnostics.probe_rtsp_handshake', return_value={
            'tcp_ok': False, 'status_code': 'timeout', 'latency_ms': 2500.0, 'detail': 'Timed out'
        }):
            rep = run_camera_diagnostics('entry', 'rtsp://admin:pass@172.33.15.101:554/stream1')
            self.assertEqual(rep['overall_status'], 'unreachable')
            self.assertEqual(rep['diagnosis_code'], 'timeout')
            self.assertNotIn('pass', json.dumps(rep))

        # CameraWorker isolation: failed exit worker doesn't stop entry worker
        disp = EventDispatcher()
        entry_w = CameraWorker('entry', 'Entry', '172.33.15.101', 'rtsp://u:p@172.33.15.101:554/stream1', self.engine, lambda: self.settings, disp)
        exit_w = CameraWorker('exit', 'Exit', '172.33.15.102', 'invalid-url', self.engine, lambda: self.settings, disp)
        ok_exit, _ = exit_w.start(source_mode='rtsp')
        self.assertFalse(ok_exit)
        ok_entry, _ = entry_w.start(source_mode='synthetic', is_test_session=True)
        self.assertTrue(ok_entry)
        self.assertEqual(entry_w.status, 'test_mode')
        entry_w.stop()
        disp.stop_event.set()


if __name__ == '__main__':
    unittest.main()
