"""Repeatable Multi-Camera Stream Benchmark (1, 2, 4, 9, 16 Workers) for CampusVision.

Measures real threading, preview relay caching, decode timing, AI attendance inference throughput,
memory growth, CPU usage, and reconnection timing using synthetic camera streams without requiring
physical campus hardware.
"""

import json
import os
import resource
import sys
import time
from unittest.mock import patch

import cv2
import numpy as np

AI_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, AI_DIR)

from camera_manager import CameraWorker, EventDispatcher  # noqa: E402
from config import DEFAULT_SETTINGS  # noqa: E402
from vision import FaceEngine  # noqa: E402


def _rss_mb() -> float:
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return round(rss / (1024 * 1024) if sys.platform == 'darwin' else rss / 1024.0, 2)


class _SimulatedCapture:
    """Thread-safe synthetic RTSP frame source emulating 15 FPS camera delivery & controlled disconnect."""

    def __init__(self, width=1280, height=720, target_fps=15.0, drop_after=None):
        self.width = width
        self.height = height
        self.interval = 1.0 / target_fps
        self.drop_after = drop_after
        self.count = 0
        self.opened = True
        # Pre-render base frame to isolate pipeline overhead cleanly
        self.base_frame = np.full((height, width, 3), 85, dtype=np.uint8)
        cv2.putText(self.base_frame, 'SIM CAM', (32, 64), cv2.FONT_HERSHEY_SIMPLEX, 1.4, (220, 220, 220), 2)

    def isOpened(self):
        return self.opened

    def set(self, *_args):
        return True

    def get(self, _prop):
        return 0.0

    def read(self):
        if not self.opened:
            return False, None
        time.sleep(self.interval)
        self.count += 1
        if self.drop_after and self.count > self.drop_after:
            return False, None
        return True, self.base_frame.copy()

    def release(self):
        self.opened = False


def benchmark_camera_count(cam_count: int, duration_s: float = 3.0, engine=None, profile: str = 'low_latency'):
    settings = dict(DEFAULT_SETTINGS)
    settings['connection_profile'] = profile
    dispatcher = EventDispatcher()
    workers = []

    def fake_capture(_url, *_args, **_kwargs):
        return _SimulatedCapture(1280, 720, target_fps=15.0)

    rss_start = _rss_mb()
    cpu_start = time.process_time()
    wall_start = time.perf_counter()

    with patch('camera_manager.cv2.VideoCapture', side_effect=fake_capture):
        for i in range(cam_count):
            role = 'entry' if i == 0 else ('exit' if i == 1 else 'corridor')
            uid = f'bench-{i + 1}'
            w = CameraWorker(
                role=role,
                cfg={
                    'camera_uid': uid,
                    'role': role,
                    'name': f'Bench Cam {i + 1}',
                    'ip_address': f'172.33.15.{101 + i}',
                    'rtsp_url': f'rtsp://127.0.0.1:554/stream{i + 1}',
                    'transport': 'tcp',
                    'connection_profile': profile,
                },
                engine=engine,
                settings_getter=lambda: settings,
                dispatcher=dispatcher,
                camera_uid=uid,
            )
            w.register_consumer()
            ok, err = w.start(source_mode='rtsp')
            if not ok:
                raise RuntimeError(f'Worker {uid} failed to start: {err}')
            workers.append(w)

        deadline = time.perf_counter() + duration_s
        while time.perf_counter() < deadline:
            # Exercise shared MJPEG preview cache across all active tiles
            for w in workers:
                w.get_annotated_jpeg(max_width=540)
            time.sleep(0.1)

        snapshots = [w.status_dict() for w in workers]
        for w in workers:
            w.unregister_consumer()
            w.stop()

    wall_elapsed = max(0.001, time.perf_counter() - wall_start)
    cpu_elapsed = time.process_time() - cpu_start
    dispatcher.stop_event.set()
    rss_end = _rss_mb()

    connect_vals = [s['connect_ms'] for s in snapshots if s['connect_ms'] is not None]
    first_vals = [s['first_frame_ms'] for s in snapshots if s['first_frame_ms'] is not None]
    fps_vals = [s['fps'] for s in snapshots]
    ai_fps_vals = [s['processing_fps'] for s in snapshots]
    dec_vals = [s['decode_ms'] for s in snapshots]
    p95_vals = [s['p95_decode_ms'] for s in snapshots]
    drops = sum(s['dropped_frames'] for s in snapshots)

    return {
        'cameras': cam_count,
        'profile': profile,
        'duration_s': round(wall_elapsed, 2),
        'avg_connect_ms': round(sum(connect_vals) / max(1, len(connect_vals)), 1),
        'avg_first_frame_ms': round(sum(first_vals) / max(1, len(first_vals)), 1),
        'avg_capture_fps': round(sum(fps_vals) / max(1, len(fps_vals)), 1),
        'avg_ai_fps': round(sum(ai_fps_vals) / max(1, len(ai_fps_vals)), 1),
        'avg_decode_ms': round(sum(dec_vals) / max(1, len(dec_vals)), 1),
        'p95_decode_ms': round(max(p95_vals) if p95_vals else 0.0, 1),
        'total_dropped_frames': drops,
        'cpu_utilization_pct': round((cpu_elapsed / wall_elapsed) * 100.0, 1),
        'rss_mb': rss_end,
        'rss_delta_mb': round(rss_end - rss_start, 2),
    }


def benchmark_reconnect_recovery(engine) -> dict:
    settings = dict(DEFAULT_SETTINGS)
    settings['connection_profile'] = 'low_latency'
    dispatcher = EventDispatcher()
    attempts = {'n': 0}

    def flaky_capture(_url, *_args, **_kwargs):
        attempts['n'] += 1
        if attempts['n'] == 1:
            return _SimulatedCapture(640, 360, target_fps=15.0, drop_after=3)
        return _SimulatedCapture(640, 360, target_fps=15.0)

    t_reconnect_start = None
    recovered_ms = None
    with patch('camera_manager.cv2.VideoCapture', side_effect=flaky_capture):
        w = CameraWorker(
            role='entry',
            cfg={
                'camera_uid': 'bench-reconn',
                'role': 'entry',
                'name': 'Reconnect Bench',
                'ip_address': '172.33.15.101',
                'rtsp_url': 'rtsp://127.0.0.1:554/stream1',
                'connection_profile': 'low_latency',
            },
            engine=engine,
            settings_getter=lambda: settings,
            dispatcher=dispatcher,
            camera_uid='bench-reconn',
        )
        w.start(source_mode='rtsp')
        t0 = time.perf_counter()
        while time.perf_counter() - t0 < 8.0:
            st = w.status_dict()
            if attempts['n'] == 1 and st['dropped_frames'] > 0 and t_reconnect_start is None:
                t_reconnect_start = time.perf_counter()
            if attempts['n'] >= 2 and st['status'] == 'connected' and t_reconnect_start is not None:
                recovered_ms = round((time.perf_counter() - t_reconnect_start) * 1000.0, 1)
                break
            time.sleep(0.05)
        final_status = w.status_dict()
        w.stop()
    dispatcher.stop_event.set()
    return {
        'attempts': attempts['n'],
        'reconnect_recovery_ms': recovered_ms,
        'final_status': final_status['status'],
        'dropped_before_recovery': final_status['dropped_frames'],
    }


def main():
    engine = FaceEngine()
    counts = [1, 2, 4, 9, 16]
    results = []
    for n in counts:
        dur = 2.5 if n < 16 else 3.0
        results.append(benchmark_camera_count(n, duration_s=dur, engine=engine, profile='low_latency'))

    # Sustained soak check at 4 cameras
    soak_4 = benchmark_camera_count(4, duration_s=6.0, engine=engine, profile='low_latency')
    reconnect = benchmark_reconnect_recovery(engine)

    report = {
        'timestamp': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'matrix_benchmarks': results,
        'sustained_4cam_soak': soak_4,
        'reconnect_recovery': reconnect,
    }
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
